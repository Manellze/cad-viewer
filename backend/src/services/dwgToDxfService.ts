/**
 * dwgToDxfService.ts — Conversão automática DWG → DXF ASCII no backend
 * com suporte a conversores CLI configuráveis (DWG_CONVERTER_CMD, ODA_CONVERTER_PATH,
 * DWG2DXF_BIN / detecção automática em PATH), motor integrado LibreDWG WASM,
 * diretório temporário isolado (os.tmpdir()) com limpeza garantida em `finally`
 * e cache persistente por revision_id + sha256 + tamanho.
 */

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { config } from '../config/env.js'
import { HttpError } from '../utils/httpError.js'
import { resolveStoragePath } from './storageService.js'

const execFileAsync = promisify(execFile)

export type DwgConverterEngine = 'cli-custom' | 'cli-oda' | 'cli-dwg2dxf' | 'libredwg-wasm' | 'native-dxf'

export interface DwgToDxfResult {
  dxfPath: string
  sizeBytes: number
  converter: DwgConverterEngine
  cached: boolean
}

const CACHE_DIR_NAME = '.dxf-cache'
const CLI_TIMEOUT_MS = 60_000
const inFlightConversions = new Map<string, Promise<DwgToDxfResult>>()

let cachedWasmInstance: Promise<{
  dwg_read_data: (buf: ArrayBuffer, fileType: number) => number | undefined
  convert: (ptr: number) => {
    entities?: Array<Record<string, unknown>>
    tables?: {
      BLOCK_RECORD?: {
        entries?: Array<Record<string, unknown>>
      }
    }
  } | null
  dwg_write_dxf: (buf: ArrayBuffer) => Uint8Array | null
  dwg_free: (ptr: number) => void
  fileTypeDwg: number
}> | null = null

function getCacheDir(): string {
  return path.resolve(config.storageDir, CACHE_DIR_NAME)
}

function buildRevisionCachePath(revisionId: string, fileSha256: string, fileSizeBytes: number): string {
  const safeRev = revisionId.replace(/[^a-zA-Z0-9_-]/g, '')
  const safeHash = fileSha256.replace(/[^a-fA-F0-9]/g, '').slice(0, 16) || 'nohash'
  const safeSize = Math.max(0, Math.round(fileSizeBytes))
  return path.join(getCacheDir(), `v2_${safeRev}_${safeHash}_${safeSize}.dxf`)
}

async function fileExistsNonEmpty(filePath: string): Promise<number | null> {
  try {
    const stat = await fsp.stat(filePath)
    return stat.isFile() && stat.size > 0 ? stat.size : null
  } catch {
    return null
  }
}

async function detectBinaryInPath(names: readonly string[]): Promise<string | null> {
  const cmd = process.platform === 'win32' ? 'where' : 'which'
  for (const name of names) {
    try {
      const { stdout } = await execFileAsync(cmd, [name], { timeout: 3000 })
      const firstLine = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
      if (firstLine) return firstLine
    } catch {
      // Não encontrado no PATH
    }
  }
  return null
}

function tokenizeCommand(cmdTemplate: string, inputPath: string, outputPath: string): { bin: string; args: string[] } | null {
  const tokens: string[] = []
  const regex = /"([^"]+)"|'([^']+)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = regex.exec(cmdTemplate)) !== null) {
    const raw = m[1] ?? m[2] ?? m[3] ?? ''
    tokens.push(raw.replace(/\{input\}/g, inputPath).replace(/\{output\}/g, outputPath))
  }
  if (tokens.length === 0) return null
  return { bin: tokens[0], args: tokens.slice(1) }
}

async function tryConvertWithCli(
  inputDwgPath: string,
  tmpDir: string
): Promise<{ dxfPath: string; engine: DwgConverterEngine } | null> {
  const outputDxfPath = path.join(tmpDir, 'output.dxf')

  // 1) Comando personalizado via DWG_CONVERTER_CMD (ex.: dwg2dxf -o {output} {input})
  if (config.dwgConverter.cmd) {
    const parsed = tokenizeCommand(config.dwgConverter.cmd, inputDwgPath, outputDxfPath)
    if (parsed) {
      await execFileAsync(parsed.bin, parsed.args, { timeout: CLI_TIMEOUT_MS, cwd: tmpDir })
      if (await fileExistsNonEmpty(outputDxfPath)) {
        return { dxfPath: outputDxfPath, engine: 'cli-custom' }
      }
    }
  }

  // 2) ODA File Converter (env ODA_CONVERTER_PATH ou auto-detecção)
  const odaBin =
    config.dwgConverter.odaPath ||
    (await detectBinaryInPath(['ODAFileConverter', 'ODAFileConverter.exe']))
  if (odaBin) {
    const odaInDir = path.join(tmpDir, 'oda_in')
    const odaOutDir = path.join(tmpDir, 'oda_out')
    await fsp.mkdir(odaInDir, { recursive: true })
    await fsp.mkdir(odaOutDir, { recursive: true })
    const baseName = 'drawing.dwg'
    await fsp.copyFile(inputDwgPath, path.join(odaInDir, baseName))
    // ODA CLI: ODAFileConverter <InputDir> <OutputDir> <Version> <Type> <Recurse> <Audit>
    await execFileAsync(odaBin, [odaInDir, odaOutDir, 'ACAD2018', 'DXF', '0', '1'], {
      timeout: CLI_TIMEOUT_MS,
      cwd: tmpDir
    })
    const odaOut = path.join(odaOutDir, 'drawing.dxf')
    if (await fileExistsNonEmpty(odaOut)) {
      return { dxfPath: odaOut, engine: 'cli-oda' }
    }
  }

  // 3) LibreDWG CLI `dwg2dxf` (env DWG2DXF_BIN ou auto-detecção)
  const dwg2dxfBin =
    config.dwgConverter.dwg2dxfBin ||
    (await detectBinaryInPath(['dwg2dxf', 'dwg2dxf.exe']))
  if (dwg2dxfBin) {
    await execFileAsync(dwg2dxfBin, ['-o', outputDxfPath, inputDwgPath], {
      timeout: CLI_TIMEOUT_MS,
      cwd: tmpDir
    })
    if (await fileExistsNonEmpty(outputDxfPath)) {
      return { dxfPath: outputDxfPath, engine: 'cli-dwg2dxf' }
    }
  }

  return null
}

async function loadLibreDwgWasm() {
  if (!cachedWasmInstance) {
    cachedWasmInstance = (async () => {
      const mod = await import('@mlightcad/libredwg-web')
      const here = path.dirname(fileURLToPath(import.meta.url))
      const wasmDir = path.resolve(here, '../../node_modules/@mlightcad/libredwg-web/wasm') + path.sep
      const lib = await mod.LibreDwg.create(wasmDir)
      return {
        dwg_read_data: (buf: ArrayBuffer, fileType: number) => lib.dwg_read_data(buf, fileType),
        convert: (ptr: number) =>
          lib.convert(ptr) as unknown as {
            entities?: Array<Record<string, unknown>>
            tables?: {
              BLOCK_RECORD?: {
                entries?: Array<Record<string, unknown>>
              }
            }
          } | null,
        dwg_write_dxf: (buf: ArrayBuffer) => lib.dwg_write_dxf(buf),
        dwg_free: (ptr: number) => lib.dwg_free(ptr),
        fileTypeDwg: mod.Dwg_File_Type.DWG
      }
    })()
  }
  return cachedWasmInstance
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function fmtCoord(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : '0'
}

function sanitizeDxfText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r?\n/g, ' ')
    .slice(0, 240)
}

function appendEntityDxfLines(ent: Record<string, unknown>, lines: string[]): void {
  const type = String(ent.type ?? '').toUpperCase()
  const layer = sanitizeDxfText(ent.layer || '0') || '0'
  const handle = ent.handle !== undefined && ent.handle !== null ? sanitizeDxfText(ent.handle) : ''

  const pushHeader = (dxfType: string): void => {
    lines.push('0', dxfType)
    if (handle) lines.push('5', handle)
    lines.push('8', layer)
  }

  if (type === 'LINE') {
    const sp = ent.startPoint as Record<string, unknown> | undefined
    const ep = ent.endPoint as Record<string, unknown> | undefined
    if (!sp || !ep) return
    pushHeader('LINE')
    lines.push(
      '10', fmtCoord(num(sp.x)),
      '20', fmtCoord(num(sp.y)),
      '11', fmtCoord(num(ep.x)),
      '21', fmtCoord(num(ep.y))
    )
    return
  }

  if (type === 'CIRCLE') {
    const c = ent.center as Record<string, unknown> | undefined
    const r = num(ent.radius)
    if (!c || r <= 0) return
    pushHeader('CIRCLE')
    lines.push(
      '10', fmtCoord(num(c.x)),
      '20', fmtCoord(num(c.y)),
      '40', fmtCoord(r)
    )
    return
  }

  if (type === 'ARC') {
    const c = ent.center as Record<string, unknown> | undefined
    const r = num(ent.radius)
    if (!c || r <= 0) return
    const startDeg = (num(ent.startAngle) * 180) / Math.PI
    const endDeg = (num(ent.endAngle) * 180) / Math.PI
    pushHeader('ARC')
    lines.push(
      '10', fmtCoord(num(c.x)),
      '20', fmtCoord(num(c.y)),
      '40', fmtCoord(r),
      '50', fmtCoord(startDeg),
      '51', fmtCoord(endDeg)
    )
    return
  }

  if (type === 'ELLIPSE') {
    const c = ent.center as Record<string, unknown> | undefined
    const maj = ent.majorAxisEndPoint as Record<string, unknown> | undefined
    const ratio = num(ent.axisRatio, 1)
    if (!c || !maj || ratio <= 0) return
    pushHeader('ELLIPSE')
    lines.push(
      '10', fmtCoord(num(c.x)),
      '20', fmtCoord(num(c.y)),
      '11', fmtCoord(num(maj.x)),
      '21', fmtCoord(num(maj.y)),
      '40', fmtCoord(ratio),
      '41', fmtCoord(num(ent.startAngle, 0)),
      '42', fmtCoord(num(ent.endAngle, Math.PI * 2))
    )
    return
  }

  if (type === 'LWPOLYLINE' || type === 'POLYLINE' || type === 'POLYLINE2D' || type === 'POLYLINE3D') {
    const verts = Array.isArray(ent.vertices) ? (ent.vertices as Array<Record<string, unknown>>) : []
    if (verts.length < 2) return
    const flag = num(ent.flag)
    const isClosed = Boolean(ent.closed) || (flag & 1) === 1
    pushHeader('LWPOLYLINE')
    lines.push('90', String(verts.length), '70', isClosed ? '1' : '0')
    for (const v of verts) {
      lines.push('10', fmtCoord(num(v.x)), '20', fmtCoord(num(v.y)))
      const bulge = num(v.bulge, 0)
      if (Math.abs(bulge) > 1e-6) {
        lines.push('42', fmtCoord(bulge))
      }
    }
    return
  }

  if (type === 'SPLINE') {
    const fitPts = Array.isArray(ent.fitPoints) ? (ent.fitPoints as Array<Record<string, unknown>>) : []
    const ctrlPts = Array.isArray(ent.controlPoints) ? (ent.controlPoints as Array<Record<string, unknown>>) : []
    const pts = fitPts.length >= 2 ? fitPts : ctrlPts
    if (pts.length < 2) return
    pushHeader('SPLINE')
    for (const p of pts) {
      lines.push('10', fmtCoord(num(p.x)), '20', fmtCoord(num(p.y)))
    }
    return
  }

  if (type === 'SOLID' || type === '3DFACE' || type === 'TRACE') {
    const c1 = ent.corner1 as Record<string, unknown> | undefined
    const c2 = ent.corner2 as Record<string, unknown> | undefined
    const c3 = ent.corner3 as Record<string, unknown> | undefined
    const c4 = (ent.corner4 ?? c3) as Record<string, unknown> | undefined
    if (!c1 || !c2 || !c3) return
    pushHeader(type === '3DFACE' ? '3DFACE' : 'SOLID')
    lines.push(
      '10', fmtCoord(num(c1.x)), '20', fmtCoord(num(c1.y)),
      '11', fmtCoord(num(c2.x)), '21', fmtCoord(num(c2.y)),
      '12', fmtCoord(num(c3.x)), '22', fmtCoord(num(c3.y)),
      '13', fmtCoord(num(c4?.x)), '23', fmtCoord(num(c4?.y))
    )
    return
  }

  if (type === 'LEADER') {
    const verts = Array.isArray(ent.vertices) ? (ent.vertices as Array<Record<string, unknown>>) : []
    if (verts.length < 2) return
    pushHeader('LWPOLYLINE')
    lines.push('90', String(verts.length), '70', '0')
    for (const v of verts) {
      lines.push('10', fmtCoord(num(v.x)), '20', fmtCoord(num(v.y)))
    }
    return
  }

  if (type === 'TEXT' || type === 'MTEXT' || type === 'ATTRIB') {
    const pos = (ent.startPoint ?? ent.insertionPoint ?? ent.position) as Record<string, unknown> | undefined
    const textVal = sanitizeDxfText(ent.text ?? ent.contents ?? '')
    if (!pos || !textVal) return
    const height = num(ent.textHeight ?? ent.height ?? ent.nominalTextHeight, 0)
    const rotRad = num(ent.rotation, 0)
    const rotDeg = Math.abs(rotRad) <= Math.PI * 2 + 0.01 ? (rotRad * 180) / Math.PI : rotRad
    pushHeader(type === 'MTEXT' ? 'MTEXT' : 'TEXT')
    lines.push(
      '10', fmtCoord(num(pos.x)),
      '20', fmtCoord(num(pos.y)),
      '40', fmtCoord(height > 0 ? height : 2.5),
      '50', fmtCoord(rotDeg),
      '1', textVal
    )
    return
  }

  if (type === 'DIMENSION') {
    const blockName = sanitizeDxfText(ent.name ?? '')
    if (!blockName) return
    const dp = ent.definitionPoint as Record<string, unknown> | undefined
    pushHeader('DIMENSION')
    lines.push(
      '2', blockName,
      '10', fmtCoord(num(dp?.x)),
      '20', fmtCoord(num(dp?.y))
    )
    return
  }

  if (type === 'INSERT') {
    const pos = (ent.insertionPoint ?? ent.position) as Record<string, unknown> | undefined
    const blockName = sanitizeDxfText(ent.name ?? ent.blockName ?? '')
    if (!pos || !blockName) return
    const xScale = num(ent.xScale, 1) || 1
    const yScale = num(ent.yScale, 1) || 1
    const rotRad = num(ent.rotation, 0)
    const rotDeg = (rotRad * 180) / Math.PI
    const colCount = Math.max(1, Math.round(num(ent.columnCount, 1)))
    const rowCount = Math.max(1, Math.round(num(ent.rowCount, 1)))
    const colSpacing = num(ent.columnSpacing, 0)
    const rowSpacing = num(ent.rowSpacing, 0)
    pushHeader('INSERT')
    lines.push(
      '2', blockName,
      '10', fmtCoord(num(pos.x)),
      '20', fmtCoord(num(pos.y)),
      '41', fmtCoord(xScale),
      '42', fmtCoord(yScale),
      '50', fmtCoord(rotDeg)
    )
    if (colCount > 1) lines.push('70', String(colCount), '44', fmtCoord(colSpacing))
    if (rowCount > 1) lines.push('71', String(rowCount), '45', fmtCoord(rowSpacing))
  }
}

/**
 * Serializa a base completa extraída pelo LibreDWG (BLOCKS + ENTITIES) para DXF ASCII,
 * preservando blocos (INSERT com posição/escala/rotação), cotas (DIMENSION), curvas e textos.
 */
function serializeDatabaseToAsciiDxf(db: {
  entities?: Array<Record<string, unknown>>
  tables?: {
    BLOCK_RECORD?: {
      entries?: Array<Record<string, unknown>>
    }
  }
}): string {
  const lines: string[] = []
  const blockRecords = Array.isArray(db.tables?.BLOCK_RECORD?.entries)
    ? db.tables!.BLOCK_RECORD!.entries!
    : []

  if (blockRecords.length > 0) {
    lines.push('0', 'SECTION', '2', 'BLOCKS')
    for (const blk of blockRecords) {
      const name = sanitizeDxfText(blk.name ?? '')
      if (!name) continue
      const upper = name.toUpperCase()
      if (upper === '*MODEL_SPACE' || upper.startsWith('*PAPER_SPACE')) continue
      const blkEntities = Array.isArray(blk.entities) ? (blk.entities as Array<Record<string, unknown>>) : []
      if (blkEntities.length === 0) continue
      const bp = blk.basePoint as Record<string, unknown> | undefined
      lines.push(
        '0', 'BLOCK',
        '8', '0',
        '2', name,
        '10', fmtCoord(num(bp?.x)),
        '20', fmtCoord(num(bp?.y))
      )
      for (const child of blkEntities) {
        appendEntityDxfLines(child, lines)
      }
      lines.push('0', 'ENDBLK', '8', '0')
    }
    lines.push('0', 'ENDSEC')
  }

  lines.push('0', 'SECTION', '2', 'ENTITIES')
  const entities = Array.isArray(db.entities) ? db.entities : []
  for (const ent of entities) {
    appendEntityDxfLines(ent, lines)
  }
  lines.push('0', 'ENDSEC', '0', 'EOF', '')
  return lines.join('\n')
}

async function convertWithLibreDwgWasm(inputDwgPath: string, tmpDir: string): Promise<string> {
  const lib = await loadLibreDwgWasm()
  const buf = await fsp.readFile(inputDwgPath)
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)

  let dxfText = ''
  const ptr = lib.dwg_read_data(ab, lib.fileTypeDwg)
  if (ptr) {
    try {
      const db = lib.convert(ptr)
      const entities = Array.isArray(db?.entities) ? db.entities : []
      if (db && entities.length > 0) {
        dxfText = serializeDatabaseToAsciiDxf(db)
      }
    } finally {
      lib.dwg_free(ptr)
    }
  }

  if (!dxfText) {
    const rawDxf = lib.dwg_write_dxf(ab)
    if (rawDxf && rawDxf.byteLength > 0) {
      dxfText = new TextDecoder('utf-8').decode(rawDxf)
    }
  }

  if (!dxfText || !dxfText.includes('ENTITIES')) {
    throw new HttpError(
      422,
      'DWG_CONVERSION_FAILED',
      'Não foi possível converter este arquivo .dwg automaticamente (versão não suportada ou arquivo corrompido). Configure ODA_CONVERTER_PATH ou DWG2DXF_BIN no ambiente para versões proprietárias.'
    )
  }

  const outPath = path.join(tmpDir, 'wasm-converted.dxf')
  await fsp.writeFile(outPath, dxfText, 'utf-8')
  return outPath
}

async function runDwgConversionPipeline(inputDwgPath: string, outputCachePath: string): Promise<DwgToDxfResult> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'accad-dwg2dxf-'))
  try {
    let producedPath: string | null = null
    let engine: DwgConverterEngine = 'libredwg-wasm'
    let cliErrorDetail: string | null = null

    // 1) Tenta conversor CLI configurado/detectado (ODA / dwg2dxf / DWG_CONVERTER_CMD)
    try {
      const cliResult = await tryConvertWithCli(inputDwgPath, tmpDir)
      if (cliResult) {
        producedPath = cliResult.dxfPath
        engine = cliResult.engine
      }
    } catch (err) {
      cliErrorDetail = err instanceof Error ? err.message : String(err)
      console.warn('[dwgToDxf] Conversor CLI falhou, usando fallback LibreDWG WASM:', cliErrorDetail)
    }

    // 2) Fallback automático integrado em LibreDWG WASM (dispensa instalação manual de CLI)
    if (!producedPath) {
      try {
        producedPath = await convertWithLibreDwgWasm(inputDwgPath, tmpDir)
        engine = 'libredwg-wasm'
      } catch (err) {
        if (err instanceof HttpError) throw err
        console.error('[dwgToDxf] Falha no motor LibreDWG WASM:', err)
        throw new HttpError(
          422,
          'DWG_CONVERSION_UNAVAILABLE',
          'Falha na conversão automática DWG → DXF. Verifique se o arquivo .dwg está íntegro ou configure um conversor CLI (ODA_CONVERTER_PATH / DWG2DXF_BIN) no servidor.'
        )
      }
    }

    await fsp.mkdir(path.dirname(outputCachePath), { recursive: true })
    const atomicTmp = `${outputCachePath}.${crypto.randomUUID()}.tmp`
    await fsp.copyFile(producedPath, atomicTmp)
    await fsp.rename(atomicTmp, outputCachePath)

    const sizeBytes = (await fileExistsNonEmpty(outputCachePath)) ?? 0
    return {
      dxfPath: outputCachePath,
      sizeBytes,
      converter: engine,
      cached: false
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Resolve uma revisão armazenada (`.dwg` ou `.dxf`) para um arquivo DXF ASCII pronto
 * para o comparador, reutilizando o cache por `revision_id` + `sha256` + `sizeBytes`.
 */
export async function resolveRevisionAsAsciiDxf(params: {
  revisionId: string
  fileKey: string
  fileName: string
  fileSha256: string
  fileSizeBytes: number
}): Promise<DwgToDxfResult> {
  const sourcePath = resolveStoragePath(params.fileKey)
  const sourceSize = await fileExistsNonEmpty(sourcePath)
  if (!sourceSize) {
    throw new HttpError(404, 'NOT_FOUND', 'Arquivo da revisão não encontrado no armazenamento.')
  }

  const ext = path.extname(params.fileName || params.fileKey).toLowerCase()
  if (ext === '.dxf') {
    return {
      dxfPath: sourcePath,
      sizeBytes: sourceSize,
      converter: 'native-dxf',
      cached: true
    }
  }

  if (ext !== '.dwg') {
    throw new HttpError(
      400,
      'UNSUPPORTED_COMPARE_FORMAT',
      `Formato "${ext || 'desconhecido'}" não suporta conversão DWG → DXF.`
    )
  }

  const cachePath = buildRevisionCachePath(params.revisionId, params.fileSha256, params.fileSizeBytes)
  const cachedSize = await fileExistsNonEmpty(cachePath)
  if (cachedSize) {
    return {
      dxfPath: cachePath,
      sizeBytes: cachedSize,
      converter: 'libredwg-wasm',
      cached: true
    }
  }

  const existingJob = inFlightConversions.get(cachePath)
  if (existingJob) {
    return existingJob
  }

  const job = runDwgConversionPipeline(sourcePath, cachePath).finally(() => {
    inFlightConversions.delete(cachePath)
  })
  inFlightConversions.set(cachePath, job)
  return job
}

/**
 * Converte um buffer `.dwg` avulso (comparação de arquivos locais) em DXF ASCII
 * usando diretório temporário isolado e cache por SHA-256 + tamanho.
 */
export async function convertAdHocDwgBufferToDxf(dwgBuffer: Buffer): Promise<DwgToDxfResult> {
  if (dwgBuffer.byteLength === 0) {
    throw new HttpError(400, 'EMPTY_FILE', 'O arquivo .dwg enviado está vazio.')
  }
  const sha256 = crypto.createHash('sha256').update(dwgBuffer).digest('hex')
  const cachePath = buildRevisionCachePath('adhoc', sha256, dwgBuffer.byteLength)
  const cachedSize = await fileExistsNonEmpty(cachePath)
  if (cachedSize) {
    return {
      dxfPath: cachePath,
      sizeBytes: cachedSize,
      converter: 'libredwg-wasm',
      cached: true
    }
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'accad-dwg-upload-'))
  try {
    const inputPath = path.join(tmpDir, 'input.dwg')
    await fsp.writeFile(inputPath, dwgBuffer)
    return await runDwgConversionPipeline(inputPath, cachePath)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}
