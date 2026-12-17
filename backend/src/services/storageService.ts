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

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > config.maxUploadBytes) {
        throw badRequest(
          `Arquivo excede o limite máximo permitido (${Math.round(config.maxUploadBytes / (1024 * 1024))} MB).`
        )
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

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > config.maxUploadBytes) {
        throw badRequest(
          `Arquivo excede o limite máximo permitido (${Math.round(config.maxUploadBytes / (1024 * 1024))} MB).`
        )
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
