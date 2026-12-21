/**
 * ifcParser.ts — Parser IFC sob demanda (`web-ifc` lazy) + extração de
 * estrutura espacial (pavimentos), propriedades quantitativas (Qto_*) e malhas 3D.
 */

import webIfcWasmUrl from 'web-ifc/web-ifc.wasm?url'

type WebIfcModule = typeof import('web-ifc')

export interface IfcMeshGeometryData {
  expressID: number
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  color: [number, number, number, number]
  flatTransformation: number[]
}

export interface IfcElementInfo {
  expressID: number
  ifcClass: string
  name: string
  storey: string
  areaM2: number | null
  volumeM3: number | null
  lengthM: number | null
  hasQuantities: boolean
}

export interface IfcQuantityGroup {
  key: string
  ifcClass: string
  storey: string
  count: number
  totalAreaM2: number | null
  totalVolumeM3: number | null
  totalLengthM: number | null
  expressIds: number[]
  sampleNames: string[]
  missingQuantities: boolean
}

export interface ParsedIfcModel {
  fileName: string
  fileSizeBytes: number
  schema: string
  meshes: IfcMeshGeometryData[]
  elements: IfcElementInfo[]
  quantityGroups: IfcQuantityGroup[]
  storeys: string[]
  totalElements: number
  hasAnyQuantities: boolean
  usedFallbackBoxes: boolean
}

export interface ParseIfcProgress {
  stage: 'init-wasm' | 'read-file' | 'parse-convert'
  percentage: number
  message: string
}

export interface ParseIfcOptions {
  timeoutMs?: number
  onProgress?: (progress: ParseIfcProgress) => void
}

const DEFAULT_WASM_DIR = '/wasm/'
const DEFAULT_WASM_URL = '/wasm/web-ifc.wasm'
const DEFAULT_STAGE_TIMEOUT_MS = 30_000

let webIfcPromise: Promise<WebIfcModule> | null = null
let resolvedWasmUrlPromise: Promise<string> | null = null

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timerId: number | null = null
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = window.setTimeout(() => {
      reject(new Error(timeoutMessage))
    }, timeoutMs)
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId)
    }
  }
}

/**
 * Resolve e valida o caminho absoluto do binário `web-ifc.wasm` (`/wasm/web-ifc.wasm`),
 * verificando se o servidor responde HTTP 200 e não devolve HTML do fallback SPA.
 */
async function resolveVerifiedWasmUrl(timeoutMs: number): Promise<{ dir: string; url: string }> {
  if (!resolvedWasmUrlPromise) {
    resolvedWasmUrlPromise = (async () => {
      const candidates = [DEFAULT_WASM_URL, webIfcWasmUrl]
      let lastReason = ''
      for (const candidate of candidates) {
        try {
          const controller = new AbortController()
          const tid = window.setTimeout(() => controller.abort(), Math.min(timeoutMs, 10_000))
          const resp = await fetch(candidate, { method: 'HEAD', signal: controller.signal })
          window.clearTimeout(tid)
          const contentType = (resp.headers.get('content-type') || '').toLowerCase()
          if (resp.ok && !contentType.includes('text/html')) {
            return candidate
          }
          lastReason = `${candidate} retornou HTTP ${resp.status} (${contentType || 'sem Content-Type'})`
        } catch (err) {
          lastReason = `${candidate}: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      // Limpa cache em caso de falha transitória de rede para permitir nova tentativa
      resolvedWasmUrlPromise = null
      throw new Error(
        `Não foi possível acessar o módulo WebAssembly do visualizador BIM (web-ifc.wasm). Detalhe: ${lastReason}`
      )
    })()
  }

  const url = await withTimeout(
    resolvedWasmUrlPromise,
    timeoutMs,
    `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido ao verificar o binário web-ifc.wasm.`
  )
  const dir = url.startsWith(DEFAULT_WASM_DIR)
    ? DEFAULT_WASM_DIR
    : url.slice(0, url.lastIndexOf('/') + 1) || DEFAULT_WASM_DIR
  return { dir, url }
}

export async function loadWebIfcLazy(timeoutMs = DEFAULT_STAGE_TIMEOUT_MS): Promise<WebIfcModule> {
  if (!webIfcPromise) {
    webIfcPromise = import('web-ifc').catch((err) => {
      webIfcPromise = null
      throw err
    })
  }
  return withTimeout(
    webIfcPromise,
    timeoutMs,
    `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido ao carregar a biblioteca web-ifc.`
  )
}

const BUILDING_ELEMENT_CLASSES = new Set([
  'IFCWALL',
  'IFCWALLSTANDARDCASE',
  'IFCSLAB',
  'IFCBEAM',
  'IFCCOLUMN',
  'IFCDOOR',
  'IFCWINDOW',
  'IFCROOF',
  'IFCSTAIR',
  'IFCRAILING',
  'IFCSPACE',
  'IFCFOOTING',
  'IFCCOVERING',
  'IFCCURTAINWALL',
  'IFCPLATE',
  'IFCMEMBER',
  'IFCFURNISHINGELEMENT',
  'IFCBUILDINGELEMENTPROXY',
  'IFCFLOWSEGMENT',
  'IFCFLOWTERMINAL',
  'IFCPIPE'
])

function unescapeIfcString(raw: string): string {
  return raw
    .replace(/^'+|'+$/g, '')
    .replace(/''/g, "'")
    .trim()
}

function splitStepArgs(argsStr: string): string[] {
  const result: string[] = []
  let current = ''
  let depth = 0
  let inQuotes = false

  for (let i = 0; i < argsStr.length; i += 1) {
    const ch = argsStr[i]
    if (ch === "'") {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (!inQuotes) {
      if (ch === '(') depth += 1
      else if (ch === ')') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        result.push(current.trim())
        current = ''
        continue
      }
    }
    current += ch
  }
  if (current.trim().length > 0) {
    result.push(current.trim())
  }
  return result
}

function extractRefIds(str: string): number[] {
  const ids: number[] = []
  const re = /#(\d+)/g
  let m: RegExpExecArray | null = re.exec(str)
  while (m) {
    ids.push(Number.parseInt(m[1], 10))
    m = re.exec(str)
  }
  return ids
}

interface StepParsedMetadata {
  schema: string
  elements: Map<number, IfcElementInfo>
  storeys: string[]
}

const METADATA_CLASSES = new Set([
  'IFCBUILDINGSTOREY',
  'IFCRELCONTAINEDINSPATIALSTRUCTURE',
  'IFCQUANTITYAREA',
  'IFCQUANTITYVOLUME',
  'IFCQUANTITYLENGTH',
  'IFCELEMENTQUANTITY',
  'IFCRELDEFINESBYPROPERTIES',
  ...BUILDING_ELEMENT_CLASSES
])

/**
 * Parser STEP ultra-rápido linha-a-linha (sem regex catastrófica em 100% do arquivo):
 * ignora ~99% das linhas geométricas (IFCCARTESIANPOINT, IFCPOLYLOOP, IFCFACE...)
 * antes de alocar substrings, evitando travamento de CPU/RAM em IFCs grandes.
 */
async function parseStepMetadataAsync(
  text: string,
  onProgress?: (pctRatio: number) => void
): Promise<StepParsedMetadata> {
  const schemaMatch = text.slice(0, 4096).match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i)
  const schema = schemaMatch?.[1] ?? 'IFC'

  const storeyNameById = new Map<number, string>()
  const elementToStorey = new Map<number, string>()
  const quantityValueById = new Map<
    number,
    { kind: 'area' | 'volume' | 'length'; value: number }
  >()
  const elementQuantitySetById = new Map<number, number[]>()
  const elementToQtoSets = new Map<number, number[]>()
  const rawElements = new Map<number, { ifcClass: string; name: string }>()

  const totalChars = Math.max(1, text.length)
  let pos = 0
  let linesSinceYield = 0
  let lastYieldAt = performance.now()

  while (pos < totalChars) {
    let nl = text.indexOf('\n', pos)
    if (nl === -1) nl = totalChars

    // Localiza '#' inicial ignorando espaços
    let start = pos
    while (start < nl && text.charCodeAt(start) <= 32) start += 1

    if (start < nl && text.charCodeAt(start) === 35 /* '#' */) {
      const eqIdx = text.indexOf('=', start + 1)
      if (eqIdx > start && eqIdx < nl) {
        let clsStart = eqIdx + 1
        while (clsStart < nl && text.charCodeAt(clsStart) <= 32) clsStart += 1
        const openParen = text.indexOf('(', clsStart)
        if (openParen > clsStart && openParen < nl) {
          const cls = text.slice(clsStart, openParen).trim().toUpperCase()
          if (METADATA_CLASSES.has(cls)) {
            const id = Number.parseInt(text.slice(start + 1, eqIdx).trim(), 10)
            if (Number.isFinite(id)) {
              // Suporta entidades relevantes que eventualmente quebrem em múltiplas linhas até ';'
              let stmtEnd = text.indexOf(';', openParen)
              if (stmtEnd === -1) stmtEnd = nl
              let closeParen = text.lastIndexOf(')', stmtEnd)
              if (closeParen <= openParen) closeParen = stmtEnd
              const argsRaw = text.slice(openParen + 1, closeParen)

              if (cls === 'IFCBUILDINGSTOREY') {
                const args = splitStepArgs(argsRaw)
                const name = args[2] && args[2] !== '$' ? unescapeIfcString(args[2]) : `Pavimento #${id}`
                storeyNameById.set(id, name)
              } else if (cls === 'IFCRELCONTAINEDINSPATIALSTRUCTURE') {
                const args = splitStepArgs(argsRaw)
                if (args.length >= 6) {
                  const relatedIds = extractRefIds(args[4])
                  const containerIds = extractRefIds(args[5])
                  if (containerIds.length > 0) {
                    const storeyId = containerIds[0]
                    for (const relId of relatedIds) {
                      elementToStorey.set(relId, `__STOREY_REF__${storeyId}`)
                    }
                  }
                }
              } else if (cls === 'IFCQUANTITYAREA') {
                const args = splitStepArgs(argsRaw)
                const val = Number.parseFloat(args[3] ?? '')
                if (Number.isFinite(val) && val > 0) {
                  quantityValueById.set(id, { kind: 'area', value: val })
                }
              } else if (cls === 'IFCQUANTITYVOLUME') {
                const args = splitStepArgs(argsRaw)
                const val = Number.parseFloat(args[3] ?? '')
                if (Number.isFinite(val) && val > 0) {
                  quantityValueById.set(id, { kind: 'volume', value: val })
                }
              } else if (cls === 'IFCQUANTITYLENGTH') {
                const args = splitStepArgs(argsRaw)
                const val = Number.parseFloat(args[3] ?? '')
                if (Number.isFinite(val) && val > 0) {
                  quantityValueById.set(id, { kind: 'length', value: val })
                }
              } else if (cls === 'IFCELEMENTQUANTITY') {
                const args = splitStepArgs(argsRaw)
                if (args.length >= 6) {
                  elementQuantitySetById.set(id, extractRefIds(args[5]))
                }
              } else if (cls === 'IFCRELDEFINESBYPROPERTIES') {
                const args = splitStepArgs(argsRaw)
                if (args.length >= 6) {
                  const relObjs = extractRefIds(args[4])
                  const psetRefs = extractRefIds(args[5])
                  for (const objId of relObjs) {
                    const existing = elementToQtoSets.get(objId) ?? []
                    existing.push(...psetRefs)
                    elementToQtoSets.set(objId, existing)
                  }
                }
              } else if (BUILDING_ELEMENT_CLASSES.has(cls)) {
                const args = splitStepArgs(argsRaw)
                const rawName = args[2] && args[2] !== '$' ? unescapeIfcString(args[2]) : `${cls} #${id}`
                rawElements.set(id, { ifcClass: cls, name: rawName })
              }

              if (stmtEnd > nl) {
                const nextNl = text.indexOf('\n', stmtEnd)
                nl = nextNl === -1 ? totalChars : nextNl
              }
            }
          }
        }
      }
    }

    pos = nl + 1
    linesSinceYield += 1
    if (linesSinceYield >= 4000 && performance.now() - lastYieldAt >= 14) {
      linesSinceYield = 0
      onProgress?.(Math.min(1, pos / totalChars))
      await yieldToUi()
      lastYieldAt = performance.now()
    }
  }

  onProgress?.(1)

  const elements = new Map<number, IfcElementInfo>()
  for (const [id, info] of rawElements.entries()) {
    const storeyRef = elementToStorey.get(id)
    let storey = 'Sem pavimento'
    if (storeyRef?.startsWith('__STOREY_REF__')) {
      const sid = Number.parseInt(storeyRef.slice('__STOREY_REF__'.length), 10)
      storey = storeyNameById.get(sid) ?? 'Sem pavimento'
    }

    let areaM2: number | null = null
    let volumeM3: number | null = null
    let lengthM: number | null = null

    const qtoSetIds = elementToQtoSets.get(id) ?? []
    for (const qsetId of qtoSetIds) {
      const qtyIds = elementQuantitySetById.get(qsetId) ?? []
      for (const qid of qtyIds) {
        const qval = quantityValueById.get(qid)
        if (!qval) continue
        if (qval.kind === 'area') {
          areaM2 = (areaM2 ?? 0) + qval.value
        } else if (qval.kind === 'volume') {
          volumeM3 = (volumeM3 ?? 0) + qval.value
        } else if (qval.kind === 'length') {
          lengthM = (lengthM ?? 0) + qval.value
        }
      }
    }

    const hasQuantities = areaM2 !== null || volumeM3 !== null || lengthM !== null
    elements.set(id, {
      expressID: id,
      ifcClass: info.ifcClass,
      name: info.name,
      storey,
      areaM2,
      volumeM3,
      lengthM,
      hasQuantities
    })
  }

  const storeys = Array.from(new Set(Array.from(storeyNameById.values()))).sort()
  return { schema, elements, storeys }
}

function buildFallbackBoxMesh(
  expressID: number,
  ifcClass: string,
  index: number,
  storeyIndex: number
): IfcMeshGeometryData {
  // Gera caixa prismática limpa apenas quando o IFC não possui geometria BREP explícita
  const col = index % 4
  const row = Math.floor(index / 4)
  const cx = col * 4.5
  const cz = row * 4.5
  const cy = storeyIndex * 3.4

  let sx = 3.2
  let sy = 2.8
  let sz = 0.25
  let color: [number, number, number, number] = [0.76, 0.8, 0.86, 1]

  if (ifcClass.includes('SLAB') || ifcClass.includes('ROOF')) {
    sx = 3.8
    sy = 0.28
    sz = 3.8
    color = [0.58, 0.65, 0.74, 1]
  } else if (ifcClass.includes('COLUMN')) {
    sx = 0.45
    sy = 3.0
    sz = 0.45
    color = [0.95, 0.62, 0.22, 1]
  } else if (ifcClass.includes('BEAM')) {
    sx = 3.6
    sy = 0.45
    sz = 0.3
    color = [0.92, 0.52, 0.18, 1]
  } else if (ifcClass.includes('DOOR')) {
    sx = 0.9
    sy = 2.1
    sz = 0.15
    color = [0.65, 0.42, 0.24, 1]
  } else if (ifcClass.includes('WINDOW')) {
    sx = 1.4
    sy = 1.2
    sz = 0.12
    color = [0.32, 0.72, 0.96, 0.75]
  }

  const hx = sx / 2
  const hy = sy / 2
  const hz = sz / 2
  const yMid = cy + hy

  const positions = new Float32Array([
    // Front
    cx - hx, yMid - hy, cz + hz, cx + hx, yMid - hy, cz + hz, cx + hx, yMid + hy, cz + hz, cx - hx, yMid + hy, cz + hz,
    // Back
    cx + hx, yMid - hy, cz - hz, cx - hx, yMid - hy, cz - hz, cx - hx, yMid + hy, cz - hz, cx + hx, yMid + hy, cz - hz,
    // Top
    cx - hx, yMid + hy, cz + hz, cx + hx, yMid + hy, cz + hz, cx + hx, yMid + hy, cz - hz, cx - hx, yMid + hy, cz - hz,
    // Bottom
    cx - hx, yMid - hy, cz - hz, cx + hx, yMid - hy, cz - hz, cx + hx, yMid - hy, cz + hz, cx - hx, yMid - hy, cz + hz,
    // Right
    cx + hx, yMid - hy, cz + hz, cx + hx, yMid - hy, cz - hz, cx + hx, yMid + hy, cz - hz, cx + hx, yMid + hy, cz + hz,
    // Left
    cx - hx, yMid - hy, cz - hz, cx - hx, yMid - hy, cz + hz, cx - hx, yMid + hy, cz + hz, cx - hx, yMid + hy, cz - hz
  ])

  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
    0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
    0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
    1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
    -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0
  ])

  const indices = new Uint32Array([
    0, 1, 2, 0, 2, 3,
    4, 5, 6, 4, 6, 7,
    8, 9, 10, 8, 10, 11,
    12, 13, 14, 12, 14, 15,
    16, 17, 18, 16, 18, 19,
    20, 21, 22, 20, 22, 23
  ])

  return {
    expressID,
    positions,
    normals,
    indices,
    color,
    flatTransformation: [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1
    ]
  }
}

export function groupIfcQuantities(elements: IfcElementInfo[]): IfcQuantityGroup[] {
  const groups = new Map<string, IfcQuantityGroup>()

  for (const el of elements) {
    const key = `${el.ifcClass}::${el.storey}`
    let g = groups.get(key)
    if (!g) {
      g = {
        key,
        ifcClass: el.ifcClass,
        storey: el.storey,
        count: 0,
        totalAreaM2: null,
        totalVolumeM3: null,
        totalLengthM: null,
        expressIds: [],
        sampleNames: [],
        missingQuantities: true
      }
      groups.set(key, g)
    }

    g.count += 1
    g.expressIds.push(el.expressID)
    if (g.sampleNames.length < 3) {
      g.sampleNames.push(el.name)
    }
    if (el.areaM2 !== null) {
      g.totalAreaM2 = (g.totalAreaM2 ?? 0) + el.areaM2
      g.missingQuantities = false
    }
    if (el.volumeM3 !== null) {
      g.totalVolumeM3 = (g.totalVolumeM3 ?? 0) + el.volumeM3
      g.missingQuantities = false
    }
    if (el.lengthM !== null) {
      g.totalLengthM = (g.totalLengthM ?? 0) + el.lengthM
      g.missingQuantities = false
    }
  }

  return Array.from(groups.values()).sort((a, b) => {
    const byStorey = a.storey.localeCompare(b.storey)
    if (byStorey !== 0) return byStorey
    return a.ifcClass.localeCompare(b.ifcClass)
  })
}

/**
 * Abre um arquivo `.ifc`, valida cabeçalho STEP, extrai geometria 3D via `web-ifc`
 * (carregado sob demanda com caminho absoluto `/wasm/` e timeout de 30s) e consolida
 * quantitativos por classe IFC e pavimento sem travar tablets/celulares.
 */
export async function parseIfcFile(
  file: File,
  options: ParseIfcOptions = {}
): Promise<ParsedIfcModel> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS
  const report = (
    stage: ParseIfcProgress['stage'],
    percentage: number,
    message: string
  ): void => {
    options.onProgress?.({ stage, percentage, message })
  }

  report('read-file', 14, `Lendo arquivo "${file.name}"...`)
  const buffer = await withTimeout(
    file.arrayBuffer(),
    timeoutMs,
    `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido ao ler "${file.name}" na memória do dispositivo.`
  )
  if (buffer.byteLength === 0) {
    throw new Error(`O arquivo IFC "${file.name}" está vazio.`)
  }

  const bytes = new Uint8Array(buffer)
  // Valida rapidamente os primeiros 8 KB antes de decodificar o texto completo
  const headerSlice = new TextDecoder('utf-8', { fatal: false }).decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 8192))
  )
  if (!headerSlice.includes('ISO-10303-21')) {
    throw new Error(
      `O arquivo "${file.name}" não possui um cabeçalho IFC STEP válido (ISO-10303-21). Verifique se o arquivo não está corrompido ou em formato incompatível.`
    )
  }

  report('parse-convert', 20, 'Lendo estrutura de pavimentos e quantitativos IFC...')
  await yieldToUi()

  let text: string | null = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  if (!text.includes('DATA;')) {
    text = null
    throw new Error(
      `O arquivo "${file.name}" não contém seção DATA; válida de modelo IFC.`
    )
  }

  const stepMeta = await parseStepMetadataAsync(text, (ratio) => {
    const pct = Math.round(20 + ratio * 18)
    report('parse-convert', pct, `Analisando entidades IFC (${Math.round(ratio * 100)}%)...`)
  })
  // Libera string UTF-16 grande da RAM antes de inicializar o heap WebAssembly no tablet
  text = null
  await yieldToUi()

  const meshes: IfcMeshGeometryData[] = []
  let wasmFailureReason: string | null = null

  try {
    report('init-wasm', 42, 'Inicializando motor WebAssembly (web-ifc)...')
    const [webIfc, wasmLoc] = await Promise.all([
      loadWebIfcLazy(timeoutMs),
      resolveVerifiedWasmUrl(timeoutMs)
    ])

    const ifcApi = new webIfc.IfcAPI()
    // Aponta explicitamente para caminho absoluto acessível em produção (/wasm/)
    ifcApi.SetWasmPath(wasmLoc.dir, true)
    await withTimeout(
      ifcApi.Init((fileName: string) =>
        fileName.endsWith('.wasm') ? wasmLoc.url : `${wasmLoc.dir}${fileName}`
      ),
      timeoutMs,
      `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido ao inicializar o motor WASM (web-ifc.wasm).`
    )

    report('parse-convert', 54, 'Extraindo geometria 3D do modelo IFC...')
    await yieldToUi()

    const modelID = ifcApi.OpenModel(bytes, { COORDINATE_TO_ORIGIN: true })
    try {
      const parseStartedAt = performance.now()
      ifcApi.StreamAllMeshes(modelID, (flatMesh) => {
        if (performance.now() - parseStartedAt > timeoutMs) {
          throw new Error(
            `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido durante a extração de malhas 3D do modelo.`
          )
        }
        const placedGeometries = flatMesh.geometries
        const size = placedGeometries.size()
        for (let i = 0; i < size; i += 1) {
          const placed = placedGeometries.get(i)
          const geom = ifcApi.GetGeometry(modelID, placed.geometryExpressID)
          const verts = ifcApi.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize())
          const inds = ifcApi.GetIndexArray(geom.GetIndexData(), geom.GetIndexDataSize())

          const vertexCount = Math.floor(verts.length / 6)
          if (vertexCount > 0 && inds.length > 0) {
            const positions = new Float32Array(vertexCount * 3)
            const normals = new Float32Array(vertexCount * 3)
            for (let v = 0; v < vertexCount; v += 1) {
              positions[v * 3] = verts[v * 6]
              positions[v * 3 + 1] = verts[v * 6 + 1]
              positions[v * 3 + 2] = verts[v * 6 + 2]
              normals[v * 3] = verts[v * 6 + 3]
              normals[v * 3 + 1] = verts[v * 6 + 4]
              normals[v * 3 + 2] = verts[v * 6 + 5]
            }

            meshes.push({
              expressID: flatMesh.expressID,
              positions,
              normals,
              indices: new Uint32Array(inds),
              color: [placed.color.x, placed.color.y, placed.color.z, placed.color.w],
              flatTransformation: Array.from(placed.flatTransformation)
            })
          }
          geom.delete()
        }
      })
    } finally {
      try {
        ifcApi.CloseModel(modelID)
      } catch {
        // Ignora erro ao encerrar modelo caso tenha ocorrido OOM no WASM
      }
    }
    report('parse-convert', 72, `Geometria extraída (${meshes.length} malhas). Preparando cena 3D...`)
    await yieldToUi()
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    const isOom =
      err instanceof RangeError ||
      /out of memory|memory access out of bounds|cannot enlarge memory|allocation failed/i.test(rawMsg)
    wasmFailureReason = isOom
      ? `Memória insuficiente no dispositivo para processar a geometria 3D de "${file.name}" (${(file.size / (1024 * 1024)).toFixed(1)} MB). Tente em um desktop ou com um modelo mais leve.`
      : rawMsg
    console.error('[IFCParser] Falha ao extrair geometria via web-ifc WASM:', err)
    if (stepMeta.elements.size === 0 || isOom || /tempo limite|wasm|webassembly/i.test(rawMsg)) {
      throw new Error(wasmFailureReason)
    }
  }

  // Se o IFC tiver elementos mas não tiver geometria BREP explícita, sintetiza caixas selecionáveis
  let usedFallbackBoxes = false
  const elements = Array.from(stepMeta.elements.values())

  if (meshes.length === 0 && elements.length > 0) {
    usedFallbackBoxes = true
    const storeyOrder = new Map<string, number>()
    elements.forEach((el, idx) => {
      if (!storeyOrder.has(el.storey)) {
        storeyOrder.set(el.storey, storeyOrder.size)
      }
      meshes.push(
        buildFallbackBoxMesh(el.expressID, el.ifcClass, idx, storeyOrder.get(el.storey) ?? 0)
      )
    })
  }

  if (meshes.length === 0 && elements.length === 0) {
    throw new Error(
      `O arquivo IFC "${file.name}" não contém elementos construtivos ou geometria 3D reconhecível.`
    )
  }

  const quantityGroups = groupIfcQuantities(elements)
  const hasAnyQuantities = elements.some((e) => e.hasQuantities)

  return {
    fileName: file.name,
    fileSizeBytes: file.size,
    schema: stepMeta.schema,
    meshes,
    elements,
    quantityGroups,
    storeys: stepMeta.storeys,
    totalElements: elements.length,
    hasAnyQuantities,
    usedFallbackBoxes
  }
}
