import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { config } from '../config/env.js'
import { badRequest, notFound } from '../utils/httpError.js'

export interface StoredFileResult {
  fileKey: string
  fileName: string
  fileSizeBytes: number
  fileSha256: string
}

const ALLOWED_CAD_EXTENSIONS = new Set(['.dwg', '.dxf', '.pdf', '.ifc'])
const ALLOWED_MARKUP_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.pdf'])

export function sanitizeFilenameForHeader(rawName: string, fallback = 'arquivo'): string {
  const base = path.basename(rawName || '').replace(/[\r\n"]/g, '').trim()
  const safe = base.replace(/[^\w.\- ()[\]]+/g, '_')
  return safe || fallback
}

export function validateFileMagicBytes(ext: string, header: Buffer): void {
  const lowerExt = ext.toLowerCase()
  if (lowerExt === '.pdf') {
    if (header.length < 5 || header.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw badRequest('O conteúdo do arquivo não corresponde a um PDF válido.')
    }
    return
  }
  if (lowerExt === '.png') {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    if (header.length < 8 || !header.subarray(0, 8).equals(pngSig)) {
      throw badRequest('O conteúdo do arquivo não corresponde a uma imagem PNG válida.')
    }
    return
  }
  if (lowerExt === '.jpg' || lowerExt === '.jpeg') {
    if (header.length < 3 || header[0] !== 0xff || header[1] !== 0xd8 || header[2] !== 0xff) {
      throw badRequest('O conteúdo do arquivo não corresponde a uma imagem JPEG válida.')
    }
    return
  }
  if (lowerExt === '.webp') {
    if (
      header.length < 12 ||
      header.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      header.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw badRequest('O conteúdo do arquivo não corresponde a uma imagem WebP válida.')
    }
    return
  }
  if (lowerExt === '.dwg') {
    const sig6 = header.subarray(0, 6).toString('ascii')
    if (header.length < 6 || (!sig6.startsWith('AC10') && !sig6.startsWith('AC1.') && !sig6.startsWith('MC0.'))) {
      throw badRequest('O conteúdo do arquivo não corresponde a um desenho DWG válido.')
    }
    return
  }
  if (lowerExt === '.ifc') {
    const headStr = header.subarray(0, 128).toString('utf8').replace(/^\uFEFF/, '').trimStart()
    if (!headStr.startsWith('ISO-10303-21;')) {
      throw badRequest('O conteúdo do arquivo não corresponde a um modelo IFC (STEP) válido.')
    }
    return
  }
  if (lowerExt === '.dxf') {
    const headAscii = header.subarray(0, 22).toString('ascii')
    if (headAscii.startsWith('AutoCAD Binary DXF')) {
      return
    }
    const sample = header.subarray(0, 256)
    if (sample.includes(0x00)) {
      throw badRequest('O conteúdo do arquivo DXF contém bytes binários inválidos.')
    }
    const textStart = sample.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase()
    if (
      textStart.startsWith('<!doctype') ||
      textStart.startsWith('<html') ||
      textStart.startsWith('<svg') ||
      textStart.startsWith('<script')
    ) {
      throw badRequest('O conteúdo do arquivo não corresponde a um desenho DXF válido.')
    }
  }
}

export function validateMarkupFilename(rawName: string): { safeName: string; ext: string; mimeType: string } {
  const baseName = path.basename(rawName || '').trim()
  const ext = path.extname(baseName).toLowerCase()
  if (!baseName || !ALLOWED_MARKUP_EXTENSIONS.has(ext)) {
    throw badRequest('Formato não suportado. Envie apenas arquivos .png, .jpg, .jpeg, .webp ou .pdf.')
  }
  const safeName = baseName.replace(/[^\w.\- ()[\]]+/g, '_')
  const mimeType =
    ext === '.png'
      ? 'image/png'
      : ext === '.webp'
        ? 'image/webp'
        : ext === '.pdf'
          ? 'application/pdf'
          : 'image/jpeg'
  return { safeName, ext, mimeType }
}

export async function saveMarkupFileImmutable(
  stream: Readable,
  originalFilename: string
): Promise<StoredFileResult & { mimeType: string }> {
  const { safeName, ext, mimeType } = validateMarkupFilename(originalFilename)

  const now = new Date()
  const year = String(now.getUTCFullYear())
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  const fileKey = `markups/${year}/${month}/${crypto.randomUUID()}${ext}`
  const targetPath = resolveStoragePath(fileKey)

  await fsp.mkdir(path.dirname(targetPath), { recursive: true })

  const hash = crypto.createHash('sha256')
  const writeStream = fs.createWriteStream(targetPath, { flags: 'wx' })
  let totalBytes = 0
  let magicValidated = false
  const headerChunks: Buffer[] = []
  let headerCollected = 0

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > config.maxUploadBytes) {
        throw badRequest(
          `Arquivo excede o limite máximo permitido (${Math.round(config.maxUploadBytes / (1024 * 1024))} MB).`
        )
      }
      if (!magicValidated) {
        headerChunks.push(buf)
        headerCollected += buf.length
        if (headerCollected >= 64) {
          validateFileMagicBytes(ext, Buffer.concat(headerChunks))
          magicValidated = true
          headerChunks.length = 0
        }
      }
      hash.update(buf)
      if (!writeStream.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          writeStream.once('drain', resolve)
          writeStream.once('error', reject)
        })
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.end((err?: Error | null) => (err ? reject(err) : resolve()))
    })

    if (totalBytes === 0) {
      throw badRequest('O arquivo enviado está vazio.')
    }
    if (!magicValidated) {
      validateFileMagicBytes(ext, Buffer.concat(headerChunks))
    }

    return {
      fileKey,
      fileName: safeName,
      fileSizeBytes: totalBytes,
      fileSha256: hash.digest('hex'),
      mimeType
    }
  } catch (err) {
    writeStream.destroy()
    await fsp.rm(targetPath, { force: true }).catch(() => {})
    throw err
  }
}

export function validateCadFilename(rawName: string): { safeName: string; ext: string } {
  const baseName = path.basename(rawName || '').trim()
  const ext = path.extname(baseName).toLowerCase()
  if (!baseName || !ALLOWED_CAD_EXTENSIONS.has(ext)) {
    throw badRequest('Formato não suportado. Envie apenas arquivos .dwg, .dxf, .pdf ou .ifc.')
  }
  const safeName = baseName.replace(/[^\w.\- ()[\]]+/g, '_')
  return { safeName, ext }
}

export function resolveStoragePath(fileKey: string): string {
  const normalized = path.normalize(fileKey).replace(/^(\.\.(\/|\\|$))+/, '')
  const fullPath = path.resolve(config.storageDir, normalized)
  const root = path.resolve(config.storageDir)
  if (!fullPath.startsWith(root + path.sep) && fullPath !== root) {
    throw badRequest('Chave de arquivo inválida.')
  }
  return fullPath
}

/**
 * Streams a CAD upload to an immutable disk path (`YYYY/MM/<uuid>.<ext>`),
 * computing SHA-256 and enforcing `maxUploadBytes` in a single pass.
 */
export async function saveCadFileImmutable(
  stream: Readable,
  originalFilename: string
): Promise<StoredFileResult> {
  const { safeName, ext } = validateCadFilename(originalFilename)

  const now = new Date()
  const year = String(now.getUTCFullYear())
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  const fileKey = `${year}/${month}/${crypto.randomUUID()}${ext}`
  const targetPath = resolveStoragePath(fileKey)

  await fsp.mkdir(path.dirname(targetPath), { recursive: true })

  const hash = crypto.createHash('sha256')
  const writeStream = fs.createWriteStream(targetPath, { flags: 'wx' })
  let totalBytes = 0
  let magicValidated = false
  const headerChunks: Buffer[] = []
  let headerCollected = 0

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > config.maxUploadBytes) {
        throw badRequest(
          `Arquivo excede o limite máximo permitido (${Math.round(config.maxUploadBytes / (1024 * 1024))} MB).`
        )
      }
      if (!magicValidated) {
        headerChunks.push(buf)
        headerCollected += buf.length
        if (headerCollected >= 256) {
          validateFileMagicBytes(ext, Buffer.concat(headerChunks))
          magicValidated = true
          headerChunks.length = 0
        }
      }
      hash.update(buf)
      if (!writeStream.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          writeStream.once('drain', resolve)
          writeStream.once('error', reject)
        })
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.end((err?: Error | null) => (err ? reject(err) : resolve()))
    })

    if (totalBytes === 0) {
      throw badRequest('O arquivo CAD enviado está vazio.')
    }
    if (!magicValidated) {
      validateFileMagicBytes(ext, Buffer.concat(headerChunks))
    }

    return {
      fileKey,
      fileName: safeName,
      fileSizeBytes: totalBytes,
      fileSha256: hash.digest('hex')
    }
  } catch (error) {
    writeStream.destroy()
    await fsp.unlink(targetPath).catch(() => {})
    throw error
  }
}

export async function openCadFileStream(fileKey: string): Promise<{
  stream: fs.ReadStream
  sizeBytes: number
}> {
  const targetPath = resolveStoragePath(fileKey)
  try {
    const stat = await fsp.stat(targetPath)
    if (!stat.isFile()) {
      throw notFound('Arquivo CAD não encontrado no armazenamento.')
    }
    return {
      stream: fs.createReadStream(targetPath),
      sizeBytes: stat.size
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw notFound('Arquivo CAD não encontrado no armazenamento.')
    }
    throw error
  }
}

/**
 * Removes a stored CAD/PDF/IFC file from STORAGE_DIR safely.
 * Returns true if the file existed and was deleted, false if already absent.
 */
export async function deleteStoredCadFile(fileKey: string): Promise<boolean> {
  if (!fileKey) return false
  try {
    const targetPath = resolveStoragePath(fileKey)
    await fsp.unlink(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
}
