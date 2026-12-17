import { acdbIsBinaryDxf } from '@mlightcad/data-model'
import type { SupportedFormat } from '../state/appState'
import {
  formatMaxFileLimitLabel,
  getEffectiveMaxFileSizeBytes
} from '../state/performanceSettings'
import type { CadErrorCategory } from './cadError'

export const ALLOWED_CAD_EXTENSIONS = ['.dwg', '.dxf', '.pdf'] as const
export const ALLOWED_3D_EXTENSIONS = ['.ifc', '.glb', '.gltf'] as const
export const CAD_FILE_INPUT_ACCEPT = [...ALLOWED_CAD_EXTENSIONS, ...ALLOWED_3D_EXTENSIONS].join(',')
export const MAX_CAD_FILE_SIZE_BYTES = 500 * 1024 * 1024 // 500 MB padrão (configurável até 1 GB)

export function is3dModelFileName(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase()
  return lower.endsWith('.ifc') || lower.endsWith('.glb') || lower.endsWith('.gltf')
}

const SUPPORTED_DWG_HEADERS = new Set([
  'AC1012', // R13
  'AC1014', // R14
  'AC1015', // R2000
  'AC1018', // R2004
  'AC1021', // R2007
  'AC1024', // R2010
  'AC1027', // R2013
  'AC1032' // R2018+
])
const ANY_DWG_HEADER_RE = /^(?:AC10\d{2}|AC1\.[245]|AC2\.1|MC0\.0)/
const ASCII_DXF_GROUP_CODE_RE = /^-?\d+$/

export type FileValidationResult =
  | { valid: true; format: SupportedFormat }
  | { valid: false; reason: string; category?: CadErrorCategory }

export type ContentValidationResult =
  | { valid: true }
  | { valid: false; reason: string; category: CadErrorCategory }

export function detectCadFileFormat(fileName: string): SupportedFormat | null {
  const normalizedName = fileName.trim().toLowerCase()
  if (normalizedName.endsWith('.dwg')) {
    return 'dwg'
  }
  if (normalizedName.endsWith('.dxf')) {
    return 'dxf'
  }
  if (normalizedName.endsWith('.pdf')) {
    return 'pdf'
  }
  return null
}

export function validateDwgBinaryHeader(bytes: Uint8Array, fileName: string): ContentValidationResult {
  if (bytes.byteLength < 6) {
    return {
      valid: false,
      category: 'CORRUPT_FILE',
      reason: `O arquivo "${fileName}" é muito pequeno ou está corrompido para ser um DWG válido.`
    }
  }

  let header = ''
  for (let i = 0; i < 6; i += 1) {
    header += String.fromCharCode(bytes[i])
  }

  if (!ANY_DWG_HEADER_RE.test(header)) {
    return {
      valid: false,
      category: 'CORRUPT_FILE',
      reason: `O arquivo "${fileName}" não possui uma assinatura binária DWG válida.`
    }
  }

  if (!SUPPORTED_DWG_HEADERS.has(header)) {
    return {
      valid: false,
      category: 'UNSUPPORTED_VERSION',
      reason: `Versão DWG "${header}" em "${fileName}" não suportada pelo visualizador.`
    }
  }

  return { valid: true }
}

export function validateDxfContent(bytes: Uint8Array, fileName: string): ContentValidationResult {
  if (bytes.byteLength < 6) {
    return {
      valid: false,
      category: 'CORRUPT_FILE',
      reason: `O arquivo "${fileName}" é muito pequeno ou está corrompido para ser um DXF válido.`
    }
  }

  if (acdbIsBinaryDxf(bytes)) {
    return { valid: true }
  }

  const probeLength = Math.min(bytes.byteLength, 2048)
  const probeSlice = bytes.subarray(0, probeLength)
  for (let i = 0; i < probeSlice.length; i += 1) {
    if (probeSlice[i] === 0) {
      return {
        valid: false,
        category: 'CORRUPT_FILE',
        reason: `O arquivo "${fileName}" não possui uma estrutura DXF válida.`
      }
    }
  }

  const sampleText = new TextDecoder('utf-8', { fatal: false })
    .decode(probeSlice)
    .replace(/^\uFEFF/, '')
  const lines = sampleText
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (lines.length < 2 || !ASCII_DXF_GROUP_CODE_RE.test(lines[0])) {
    return {
      valid: false,
      category: 'CORRUPT_FILE',
      reason: `O arquivo "${fileName}" não possui uma estrutura DXF válida.`
    }
  }

  return { valid: true }
}

export function validateCadFileContent(
  bytes: Uint8Array,
  fileName: string,
  format: SupportedFormat
): ContentValidationResult {
  return format === 'dwg'
    ? validateDwgBinaryHeader(bytes, fileName)
    : validateDxfContent(bytes, fileName)
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function validateCadFile(file: File): FileValidationResult {
  const format = detectCadFileFormat(file.name)
  if (!format) {
    return {
      valid: false,
      category: 'CORRUPT_FILE',
      reason: `Arquivo "${file.name}" inválido. Apenas arquivos .dwg, .dxf e .pdf são suportados.`
    }
  }

  if (file.size <= 0) {
    return {
      valid: false,
      category: 'CORRUPT_FILE',
      reason: `O arquivo "${file.name}" está vazio (0 bytes) e não pode ser aberto.`
    }
  }

  const maxAllowedBytes = getEffectiveMaxFileSizeBytes()
  if (file.size > maxAllowedBytes) {
    return {
      valid: false,
      reason: `O arquivo "${file.name}" (${formatMegabytes(file.size)}) excede o limite configurado de ${formatMaxFileLimitLabel()}. Ajuste o teto em ⚙ Desempenho (até 1 GB).`
    }
  }

  return { valid: true, format }
}
