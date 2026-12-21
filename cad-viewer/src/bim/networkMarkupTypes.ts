/**
 * networkMarkupTypes.ts — Modelo de dados, catálogo de equipamentos de Rede/TI,
 * numeração sequencial por tipo e exportação/importação CSV & JSON para o
 * modo de Marcações 3D no Visualizador BIM (Three.js).
 */

export type BimNetworkEquipmentType =
  | 'wifi_ap'
  | 'rj45'
  | 'rack_switch'
  | 'cftv'
  | 'tomada'

export interface BimNetworkEquipmentMeta {
  type: BimNetworkEquipmentType
  name: string
  shortName: string
  prefix: string
  colorHex: string
  supportsCoverage: boolean
  defaultRadiusM: number
}

export interface BimNetworkMarkupItem {
  id: string
  type: BimNetworkEquipmentType
  label: string
  x: number
  y: number
  z: number
  notes: string
  showCoverage: boolean
  coverageRadiusM: number
}

export interface BimNetworkMarkupProjectFile {
  schema: 'ac-bim-network-markups/v1'
  exportedAt: string
  modelId: string | null
  modelFileName: string
  modelBaseY?: number
  items: BimNetworkMarkupItem[]
}

export const NETWORK_EQUIPMENT_CATALOG: ReadonlyArray<BimNetworkEquipmentMeta> = [
  {
    type: 'wifi_ap',
    name: 'WI-FI / AP',
    shortName: 'WI-FI / AP',
    prefix: 'AP',
    colorHex: '#7c3aed',
    supportsCoverage: true,
    defaultRadiusM: 8
  },
  {
    type: 'rj45',
    name: 'PONTO DE REDE (RJ45)',
    shortName: 'RJ45',
    prefix: 'RJ45',
    colorHex: '#2563eb',
    supportsCoverage: false,
    defaultRadiusM: 0
  },
  {
    type: 'rack_switch',
    name: 'RACK / SWITCH',
    shortName: 'RACK / SWITCH',
    prefix: 'RACK',
    colorHex: '#f59e0b',
    supportsCoverage: false,
    defaultRadiusM: 0
  },
  {
    type: 'cftv',
    name: 'CÂMERA CFTV',
    shortName: 'CÂMERA CFTV',
    prefix: 'CFTV',
    colorHex: '#0ea5e9',
    supportsCoverage: false,
    defaultRadiusM: 0
  },
  {
    type: 'tomada',
    name: 'TOMADA',
    shortName: 'TOMADA',
    prefix: 'TOMADA',
    colorHex: '#16a34a',
    supportsCoverage: false,
    defaultRadiusM: 0
  }
]

const CATALOG_MAP = new Map<BimNetworkEquipmentType, BimNetworkEquipmentMeta>(
  NETWORK_EQUIPMENT_CATALOG.map((item) => [item.type, item])
)

export function getNetworkEquipmentMeta(
  type: BimNetworkEquipmentType
): BimNetworkEquipmentMeta {
  return CATALOG_MAP.get(type) ?? NETWORK_EQUIPMENT_CATALOG[0]
}

export function isNetworkEquipmentType(value: unknown): value is BimNetworkEquipmentType {
  return (
    value === 'wifi_ap' ||
    value === 'rj45' ||
    value === 'rack_switch' ||
    value === 'cftv' ||
    value === 'tomada'
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Calcula o próximo rótulo sequencial (`AP 1`, `AP 2`, `RJ45 1`...)
 * considerando o maior número já presente para aquele tipo.
 */
export function buildNextNetworkLabel(
  type: BimNetworkEquipmentType,
  existing: readonly BimNetworkMarkupItem[]
): string {
  const meta = getNetworkEquipmentMeta(type)
  const prefixRe = new RegExp(`^${escapeRegExp(meta.prefix)}(?:\\s+(\\d+)(?:\\b|$)|$)`, 'i')
  let maxNum = 0
  for (const item of existing) {
    if (item.type !== type) continue
    const match = item.label.trim().match(prefixRe)
    if (match?.[1]) {
      const n = Number.parseInt(match[1], 10)
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n
      }
    } else {
      maxNum = Math.max(maxNum, 1)
    }
  }
  return `${meta.prefix} ${maxNum + 1}`
}

export function createNetworkMarkupId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `net-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function sanitizeExportFileSlug(fileName: string): string {
  const withoutExt = (fileName || 'modelo-bim').replace(/\.[^.]+$/, '')
  const slug = withoutExt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'modelo-bim'
}

function escapeCsvCell(value: string): string {
  const clean = value.replace(/\r?\n/g, ' ').trim()
  if (clean.includes(';') || clean.includes('"')) {
    return `"${clean.replace(/"/g, '""')}"`
  }
  return clean
}

export function buildNetworkMarkupsCsv(
  items: readonly BimNetworkMarkupItem[],
  modelBaseY = 0
): string {
  const header = [
    'ID',
    'Tipo',
    'Rótulo',
    'X',
    'Y',
    'Z',
    'Altura (m)',
    'Raio Wi-Fi (m)',
    'Observação'
  ].join(';')

  const rows = items.map((item) => {
    const meta = getNetworkEquipmentMeta(item.type)
    const heightM = item.y - modelBaseY
    const radiusCell =
      meta.supportsCoverage && item.coverageRadiusM > 0
        ? item.coverageRadiusM.toFixed(1).replace('.', ',')
        : ''
    return [
      escapeCsvCell(item.id),
      escapeCsvCell(meta.name),
      escapeCsvCell(item.label),
      item.x.toFixed(2).replace('.', ','),
      item.y.toFixed(2).replace('.', ','),
      item.z.toFixed(2).replace('.', ','),
      heightM.toFixed(2).replace('.', ','),
      escapeCsvCell(radiusCell),
      escapeCsvCell(item.notes)
    ].join(';')
  })

  return `\uFEFF${[header, ...rows].join('\r\n')}`
}

export function serializeNetworkMarkupsJson(
  items: readonly BimNetworkMarkupItem[],
  modelFileName: string,
  modelId: string | null = null,
  modelBaseY = 0
): string {
  const payload: BimNetworkMarkupProjectFile = {
    schema: 'ac-bim-network-markups/v1',
    exportedAt: new Date().toISOString(),
    modelId,
    modelFileName,
    modelBaseY: Math.round(modelBaseY * 1000) / 1000,
    items: items.map((item) => ({
      id: item.id,
      type: item.type,
      label: item.label,
      x: Math.round(item.x * 1000) / 1000,
      y: Math.round(item.y * 1000) / 1000,
      z: Math.round(item.z * 1000) / 1000,
      notes: item.notes,
      showCoverage: item.showCoverage,
      coverageRadiusM: item.coverageRadiusM
    }))
  }
  return JSON.stringify(payload, null, 2)
}

export function parseNetworkMarkupsJson(rawText: string): BimNetworkMarkupItem[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('Arquivo JSON inválido ou malformado.')
  }

  const rawItems = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' &&
        parsed !== null &&
        Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : null

  if (!rawItems) {
    throw new Error('Estrutura JSON não reconhecida (esperado campo "items").')
  }

  const normalized: BimNetworkMarkupItem[] = []
  for (const entry of rawItems) {
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    if (!isNetworkEquipmentType(rec.type)) continue
    const x = Number(rec.x)
    const y = Number(rec.y)
    const z = Number(rec.z)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
    const meta = getNetworkEquipmentMeta(rec.type)
    const label =
      typeof rec.label === 'string' && rec.label.trim()
        ? rec.label.trim().slice(0, 80)
        : buildNextNetworkLabel(rec.type, normalized)
    const notes = typeof rec.notes === 'string' ? rec.notes.trim().slice(0, 500) : ''
    const rawRadius = Number(rec.coverageRadiusM)
    const coverageRadiusM = meta.supportsCoverage
      ? Number.isFinite(rawRadius) && rawRadius >= 1 && rawRadius <= 50
        ? Math.round(rawRadius * 10) / 10
        : meta.defaultRadiusM
      : 0
    const showCoverage = meta.supportsCoverage
      ? typeof rec.showCoverage === 'boolean'
        ? rec.showCoverage
        : false
      : false

    normalized.push({
      id:
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : createNetworkMarkupId(),
      type: rec.type,
      label,
      x,
      y,
      z,
      notes,
      showCoverage,
      coverageRadiusM
    })
  }

  return normalized
}
