import {
  AcDb2dPolyline,
  AcDb3dPolyline,
  AcDbArc,
  AcDbBlockReference,
  AcDbCircle,
  AcDbCurve,
  AcDbEllipse,
  AcDbEntity,
  AcDbHatch,
  AcDbLine,
  AcDbMText,
  AcDbPoint,
  AcDbPolyline,
  AcDbSpline,
  AcDbText,
  type AcCmColor,
  type AcDbDatabase,
  type AcDbObjectId,
  type AcGeBox3d,
  type AcGePoint2dLike,
  type AcGePoint3dLike
} from '@mlightcad/data-model'

export interface PropertyEntry {
  label: string
  value: string
  mono?: boolean
  multiline?: boolean
  swatchHex?: string
}

export interface PropertySection {
  title: string
  entries: PropertyEntry[]
}

export interface SingleSelectionSnapshot {
  kind: 'single'
  entityId: string
  typeName: string
  dxfTypeName: string
  sections: PropertySection[]
}

export interface MultipleSelectionSnapshot {
  kind: 'multiple'
  totalCount: number
  typeBreakdown: Array<{ typeName: string; count: number }>
  sharedLayer: string | null
}

export interface EmptySelectionSnapshot {
  kind: 'empty'
}

export type SelectionSnapshot =
  | EmptySelectionSnapshot
  | SingleSelectionSnapshot
  | MultipleSelectionSnapshot

const EMPTY_VALUE = '—'

const FRIENDLY_TYPE_LABELS: Record<string, string> = {
  LINE: 'Linha',
  CIRCLE: 'Círculo',
  ARC: 'Arco',
  LWPOLYLINE: 'Polilinha',
  POLYLINE: 'Polilinha',
  TEXT: 'Texto',
  MTEXT: 'Texto Múltiplo',
  INSERT: 'Bloco',
  HATCH: 'Hachura',
  ELLIPSE: 'Elipse',
  SPLINE: 'Spline',
  POINT: 'Ponto',
  DIMENSION: 'Cota',
  LEADER: 'Chamada',
  MULTILEADER: 'Chamada Múltipla',
  SOLID: 'Sólido 2D',
  VIEWPORT: 'Viewport',
  IMAGE: 'Imagem',
  XLINE: 'Linha Infinita',
  RAY: 'Semirreta'
}

function safeRead<T>(getter: () => T, fallback: T): T {
  try {
    const value = getter()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

function formatNumber(value: number | undefined | null, decimals = 3): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return EMPTY_VALUE
  }
  const normalized = Math.abs(value) < 0.00005 ? 0 : value
  return normalized.toFixed(decimals)
}

function formatDegrees(radians: number | undefined | null): string {
  if (typeof radians !== 'number' || !Number.isFinite(radians)) {
    return EMPTY_VALUE
  }
  const deg = ((radians * 180) / Math.PI) % 360
  const normalized = Math.abs(deg) < 0.005 ? 0 : deg
  return `${normalized.toFixed(2)}°`
}

function formatPoint3d(point: Partial<AcGePoint3dLike> | undefined | null): string {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return EMPTY_VALUE
  }
  const x = formatNumber(point.x)
  const y = formatNumber(point.y)
  const z = typeof point.z === 'number' && Number.isFinite(point.z) ? formatNumber(point.z) : '0.000'
  return `${x}, ${y}, ${z}`
}

function formatPoint2d(point: Partial<AcGePoint2dLike> | undefined | null): string {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return EMPTY_VALUE
  }
  return `${formatNumber(point.x)}, ${formatNumber(point.y)}`
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function byteToHex(value: number): string {
  return clampByte(value).toString(16).padStart(2, '0')
}

function cssToHex(cssColor: string | undefined | null): string | undefined {
  if (!cssColor) {
    return undefined
  }
  const trimmed = cssColor.trim()
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase()
  }
  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i)
  if (rgbMatch) {
    const r = Number(rgbMatch[1])
    const g = Number(rgbMatch[2])
    const b = Number(rgbMatch[3])
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`
    }
  }
  return undefined
}

function resolveFriendlyTypeName(entity: AcDbEntity): { typeName: string; dxfTypeName: string } {
  const dxfRaw = safeRead(() => entity.dxfTypeName, '').trim().toUpperCase()
  const rawType = safeRead(() => entity.type, '').trim()

  if (dxfRaw && FRIENDLY_TYPE_LABELS[dxfRaw]) {
    return {
      typeName: FRIENDLY_TYPE_LABELS[dxfRaw],
      dxfTypeName: dxfRaw
    }
  }

  if (rawType) {
    return {
      typeName: rawType,
      dxfTypeName: dxfRaw || rawType.toUpperCase()
    }
  }

  return {
    typeName: dxfRaw || 'Entidade',
    dxfTypeName: dxfRaw || 'ENTITY'
  }
}

function formatEntityColor(entity: AcDbEntity): { label: string; swatchHex?: string } {
  const ownColor = safeRead<AcCmColor | undefined>(() => entity.color, undefined)
  const resolved = safeRead<AcCmColor | undefined>(() => entity.resolvedColor, undefined)

  const swatchHex = cssToHex(
    safeRead(() => resolved?.cssColor, undefined) ?? safeRead(() => ownColor?.cssColor, undefined)
  )

  if (safeRead(() => ownColor?.isByLayer, false)) {
    return {
      label: swatchHex ? `ByLayer (${swatchHex.toUpperCase()})` : 'ByLayer',
      swatchHex
    }
  }

  if (safeRead(() => ownColor?.isByBlock, false)) {
    return {
      label: swatchHex ? `ByBlock (${swatchHex.toUpperCase()})` : 'ByBlock',
      swatchHex
    }
  }

  const aci = safeRead(() => ownColor?.colorIndex, undefined)
  if (typeof aci === 'number' && Number.isFinite(aci) && aci >= 1 && aci <= 255) {
    return {
      label: swatchHex ? `ACI ${aci} (${swatchHex.toUpperCase()})` : `ACI ${aci}`,
      swatchHex
    }
  }

  if (swatchHex) {
    return {
      label: swatchHex.toUpperCase(),
      swatchHex
    }
  }

  const fallbackStr = safeRead(() => ownColor?.toString() ?? '', '').trim()
  return {
    label: fallbackStr || EMPTY_VALUE
  }
}

function cleanMTextContents(raw: string): string {
  if (!raw) {
    return EMPTY_VALUE
  }
  const cleaned = raw
    .replace(/\\P/gi, '\n')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .trim()
  return cleaned.length > 0 ? cleaned : raw.trim() || EMPTY_VALUE
}

function computeCurveLength(curve: AcDbCurve): number | undefined {
  return safeRead(() => {
    const endParam = curve.endParam
    if (!Number.isFinite(endParam)) {
      return undefined
    }
    const dist = curve.getDistAtParam(endParam)
    return typeof dist === 'number' && Number.isFinite(dist) && dist >= 0 ? dist : undefined
  }, undefined)
}

function safeExtents(entity: AcDbEntity): AcGeBox3d | null {
  return safeRead(() => {
    const box = entity.geometricExtents
    if (!box || box.isEmpty()) {
      return null
    }
    if (
      !Number.isFinite(box.min.x) ||
      !Number.isFinite(box.min.y) ||
      !Number.isFinite(box.max.x) ||
      !Number.isFinite(box.max.y)
    ) {
      return null
    }
    return box
  }, null)
}

function buildGeometrySections(entity: AcDbEntity): {
  coordinates: PropertyEntry[]
  metrics: PropertyEntry[]
} {
  const coordinates: PropertyEntry[] = []
  const metrics: PropertyEntry[] = []

  if (entity instanceof AcDbLine) {
    const start = safeRead(() => entity.startPoint, undefined)
    const end = safeRead(() => entity.endPoint, undefined)
    coordinates.push(
      { label: 'Início', value: formatPoint3d(start), mono: true },
      { label: 'Fim', value: formatPoint3d(end), mono: true }
    )

    let length = computeCurveLength(entity)
    if (length === undefined && start && end) {
      const dx = end.x - start.x
      const dy = end.y - start.y
      const dz = (end.z ?? 0) - (start.z ?? 0)
      const dist = Math.hypot(dx, dy, dz)
      if (Number.isFinite(dist)) {
        length = dist
      }
    }

    const dx = start && end ? end.x - start.x : undefined
    const dy = start && end ? end.y - start.y : undefined
    const angleRad =
      typeof dx === 'number' && typeof dy === 'number' && Number.isFinite(dx) && Number.isFinite(dy)
        ? Math.atan2(dy, dx)
        : undefined

    metrics.push(
      { label: 'Comprimento', value: formatNumber(length), mono: true },
      { label: 'ΔX', value: formatNumber(dx), mono: true },
      { label: 'ΔY', value: formatNumber(dy), mono: true },
      { label: 'Ângulo', value: formatDegrees(angleRad), mono: true }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbArc) {
    const center = safeRead(() => entity.center, undefined)
    const start = safeRead(() => entity.startPoint, undefined)
    const end = safeRead(() => entity.endPoint, undefined)
    const radius = safeRead(() => entity.radius, undefined)
    const startAngle = safeRead(() => entity.startAngle, undefined)
    const endAngle = safeRead(() => entity.endAngle, undefined)

    let arcLength = computeCurveLength(entity)
    if (
      arcLength === undefined &&
      typeof radius === 'number' &&
      typeof startAngle === 'number' &&
      typeof endAngle === 'number'
    ) {
      let sweep = endAngle - startAngle
      if (sweep < 0) sweep += Math.PI * 2
      arcLength = radius * sweep
    }

    coordinates.push(
      { label: 'Centro', value: formatPoint3d(center), mono: true },
      { label: 'Início', value: formatPoint3d(start), mono: true },
      { label: 'Fim', value: formatPoint3d(end), mono: true }
    )
    metrics.push(
      { label: 'Raio', value: formatNumber(radius), mono: true },
      {
        label: 'Diâmetro',
        value: typeof radius === 'number' ? formatNumber(radius * 2) : EMPTY_VALUE,
        mono: true
      },
      { label: 'Comprimento', value: formatNumber(arcLength), mono: true },
      { label: 'Ângulo inicial', value: formatDegrees(startAngle), mono: true },
      { label: 'Ângulo final', value: formatDegrees(endAngle), mono: true }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbCircle) {
    const center = safeRead(() => entity.center, undefined)
    const radius = safeRead(() => entity.radius, undefined)
    const area = safeRead(
      () => entity.area,
      typeof radius === 'number' ? Math.PI * radius * radius : undefined
    )
    const perimeter = typeof radius === 'number' ? 2 * Math.PI * radius : undefined

    coordinates.push({ label: 'Centro', value: formatPoint3d(center), mono: true })
    metrics.push(
      { label: 'Raio', value: formatNumber(radius), mono: true },
      {
        label: 'Diâmetro',
        value: typeof radius === 'number' ? formatNumber(radius * 2) : EMPTY_VALUE,
        mono: true
      },
      { label: 'Perímetro', value: formatNumber(perimeter), mono: true },
      { label: 'Área', value: formatNumber(area), mono: true }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbEllipse) {
    const center = safeRead(() => entity.center, undefined)
    const major = safeRead(() => entity.majorAxisRadius, undefined)
    const minor = safeRead(() => entity.minorAxisRadius, undefined)
    const closed = safeRead(() => entity.closed, false)
    const area = closed ? safeRead(() => entity.area, undefined) : undefined

    coordinates.push({ label: 'Centro', value: formatPoint3d(center), mono: true })
    metrics.push(
      { label: 'Raio maior', value: formatNumber(major), mono: true },
      { label: 'Raio menor', value: formatNumber(minor), mono: true },
      { label: 'Fechada', value: closed ? 'Sim' : 'Não' },
      { label: 'Área', value: formatNumber(area), mono: true }
    )
    return { coordinates, metrics }
  }

  if (
    entity instanceof AcDbPolyline ||
    entity instanceof AcDb2dPolyline ||
    entity instanceof AcDb3dPolyline
  ) {
    const vertexCount = safeRead(() => entity.numberOfVertices, undefined)
    const closed = safeRead(() => entity.closed, false)
    const length = computeCurveLength(entity)
    const area = closed ? safeRead(() => entity.area, undefined) : undefined

    if (entity instanceof AcDbPolyline && typeof vertexCount === 'number' && vertexCount > 0) {
      const firstVertex = safeRead(() => entity.getPoint2dAt(0), undefined)
      coordinates.push({ label: '1º Vértice', value: formatPoint2d(firstVertex), mono: true })
    }

    const extents = safeExtents(entity)
    if (extents) {
      coordinates.push(
        { label: 'Extensão Mín.', value: formatPoint3d(extents.min), mono: true },
        { label: 'Extensão Máx.', value: formatPoint3d(extents.max), mono: true }
      )
    }

    metrics.push(
      {
        label: 'Vértices',
        value: typeof vertexCount === 'number' ? String(vertexCount) : EMPTY_VALUE,
        mono: true
      },
      { label: 'Fechada', value: closed ? 'Sim' : 'Não' },
      {
        label: closed ? 'Perímetro' : 'Comprimento',
        value: formatNumber(length),
        mono: true
      },
      { label: 'Área', value: formatNumber(area), mono: true }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbMText) {
    const location = safeRead(() => entity.location, undefined)
    const rawContents = safeRead(() => entity.contents, '')
    const height = safeRead(() => entity.height, undefined)
    const width = safeRead(() => entity.width, undefined)
    const rotation = safeRead(() => entity.rotation, undefined)
    const styleName = safeRead(() => entity.styleName, '').trim()

    coordinates.push({ label: 'Posição', value: formatPoint3d(location), mono: true })
    metrics.push(
      { label: 'Texto', value: cleanMTextContents(rawContents), multiline: true },
      { label: 'Altura', value: formatNumber(height), mono: true },
      { label: 'Largura', value: formatNumber(width), mono: true },
      { label: 'Rotação', value: formatDegrees(rotation), mono: true },
      { label: 'Estilo', value: styleName || EMPTY_VALUE }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbText) {
    const position = safeRead(() => entity.position, undefined)
    const textString = safeRead(() => entity.textString, '').trim()
    const height = safeRead(() => entity.height, undefined)
    const rotation = safeRead(() => entity.rotation, undefined)
    const styleName = safeRead(() => entity.styleName, '').trim()

    coordinates.push({ label: 'Posição', value: formatPoint3d(position), mono: true })
    metrics.push(
      { label: 'Texto', value: textString || EMPTY_VALUE, multiline: true },
      { label: 'Altura', value: formatNumber(height), mono: true },
      { label: 'Rotação', value: formatDegrees(rotation), mono: true },
      { label: 'Estilo', value: styleName || EMPTY_VALUE }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbBlockReference) {
    const position = safeRead(() => entity.position, undefined)
    const blockName = safeRead(() => entity.blockName, '').trim()
    const rotation = safeRead(() => entity.rotation, undefined)
    const scale = safeRead(() => entity.scaleFactors, undefined)

    coordinates.push({ label: 'Inserção', value: formatPoint3d(position), mono: true })
    metrics.push(
      { label: 'Bloco', value: blockName || EMPTY_VALUE },
      { label: 'Escala (X, Y, Z)', value: formatPoint3d(scale), mono: true },
      { label: 'Rotação', value: formatDegrees(rotation), mono: true }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbHatch) {
    const patternName = safeRead(() => entity.patternName, '').trim()
    const area = safeRead(() => entity.area, undefined)
    const loopsCount = safeRead(() => entity.loops.length, undefined)
    const extents = safeExtents(entity)

    if (extents) {
      coordinates.push(
        { label: 'Extensão Mín.', value: formatPoint3d(extents.min), mono: true },
        { label: 'Extensão Máx.', value: formatPoint3d(extents.max), mono: true }
      )
    }

    metrics.push(
      { label: 'Padrão', value: patternName || EMPTY_VALUE },
      { label: 'Área', value: formatNumber(area), mono: true },
      {
        label: 'Contornos',
        value: typeof loopsCount === 'number' ? String(loopsCount) : EMPTY_VALUE,
        mono: true
      }
    )
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbPoint) {
    const position = safeRead(() => entity.position, undefined)
    coordinates.push({ label: 'Posição', value: formatPoint3d(position), mono: true })
    return { coordinates, metrics }
  }

  if (entity instanceof AcDbSpline) {
    const closed = safeRead(() => entity.closed, false)
    const length = computeCurveLength(entity)
    const area = closed ? safeRead(() => entity.area, undefined) : undefined
    const extents = safeExtents(entity)

    if (extents) {
      coordinates.push(
        { label: 'Extensão Mín.', value: formatPoint3d(extents.min), mono: true },
        { label: 'Extensão Máx.', value: formatPoint3d(extents.max), mono: true }
      )
    }
    metrics.push(
      { label: 'Fechada', value: closed ? 'Sim' : 'Não' },
      { label: 'Comprimento', value: formatNumber(length), mono: true },
      { label: 'Área', value: formatNumber(area), mono: true }
    )
    return { coordinates, metrics }
  }

  // Generic defensive fallback for any other CAD entity (dimensions, solids, tables, proxies, etc.)
  const extents = safeExtents(entity)
  if (extents) {
    const width = extents.max.x - extents.min.x
    const height = extents.max.y - extents.min.y
    coordinates.push(
      { label: 'Extensão Mín.', value: formatPoint3d(extents.min), mono: true },
      { label: 'Extensão Máx.', value: formatPoint3d(extents.max), mono: true }
    )
    metrics.push(
      { label: 'Largura (ext.)', value: formatNumber(width), mono: true },
      { label: 'Altura (ext.)', value: formatNumber(height), mono: true }
    )
  }

  return { coordinates, metrics }
}

function resolveEntityById(db: AcDbDatabase, id: AcDbObjectId): AcDbEntity | null {
  try {
    const opened = db.openEntityForRead(id)
    if (opened instanceof AcDbEntity) {
      return opened
    }
    const obj = db.getObjectById(id)
    if (obj instanceof AcDbEntity) {
      return obj
    }
    return null
  } catch {
    return null
  }
}

export function inspectEntity(entity: AcDbEntity, fallbackId = ''): SingleSelectionSnapshot {
  const { typeName, dxfTypeName } = resolveFriendlyTypeName(entity)
  const layer = safeRead(() => entity.layer, '').trim() || EMPTY_VALUE
  const color = formatEntityColor(entity)
  const objectId = safeRead(() => entity.objectId, '').trim() || fallbackId || EMPTY_VALUE
  const lineType = safeRead(() => entity.lineType, '').trim() || EMPTY_VALUE

  const identificationEntries: PropertyEntry[] = [
    {
      label: 'Tipo',
      value: typeName.toUpperCase() === dxfTypeName ? typeName : `${typeName} (${dxfTypeName})`
    },
    { label: 'Camada', value: layer },
    { label: 'Cor', value: color.label, swatchHex: color.swatchHex },
    { label: 'Handle / ID', value: objectId, mono: true },
    { label: 'Tipo de linha', value: lineType }
  ]

  const { coordinates, metrics } = buildGeometrySections(entity)
  const sections: PropertySection[] = [{ title: 'Identificação', entries: identificationEntries }]

  if (coordinates.length > 0) {
    sections.push({ title: 'Coordenadas', entries: coordinates })
  }

  if (metrics.length > 0) {
    sections.push({ title: 'Geometria', entries: metrics })
  } else {
    sections.push({
      title: 'Geometria',
      entries: [{ label: 'Métricas', value: EMPTY_VALUE }]
    })
  }

  return {
    kind: 'single',
    entityId: objectId,
    typeName,
    dxfTypeName,
    sections
  }
}

export function inspectSelectedIds(
  db: AcDbDatabase | null | undefined,
  ids: readonly AcDbObjectId[]
): SelectionSnapshot {
  if (!db || ids.length === 0) {
    return { kind: 'empty' }
  }

  if (ids.length === 1) {
    const id = ids[0]
    const entity = resolveEntityById(db, id)
    if (!entity) {
      return {
        kind: 'single',
        entityId: id || EMPTY_VALUE,
        typeName: 'Entidade',
        dxfTypeName: 'ENTITY',
        sections: [
          {
            title: 'Identificação',
            entries: [
              { label: 'Tipo', value: EMPTY_VALUE },
              { label: 'Camada', value: EMPTY_VALUE },
              { label: 'Cor', value: EMPTY_VALUE },
              { label: 'Handle / ID', value: id || EMPTY_VALUE, mono: true }
            ]
          }
        ]
      }
    }
    return inspectEntity(entity, id)
  }

  const counts = new Map<string, number>()
  let sharedLayer: string | null | undefined = undefined

  for (const id of ids) {
    const entity = resolveEntityById(db, id)
    const label = entity ? resolveFriendlyTypeName(entity).typeName : 'Desconhecido'
    counts.set(label, (counts.get(label) ?? 0) + 1)

    if (entity) {
      const layerName = safeRead(() => entity.layer, '').trim()
      if (sharedLayer === undefined) {
        sharedLayer = layerName || null
      } else if (sharedLayer !== layerName) {
        sharedLayer = null
      }
    }
  }

  const typeBreakdown = Array.from(counts.entries())
    .map(([typeName, count]) => ({ typeName, count }))
    .sort((a, b) => b.count - a.count || a.typeName.localeCompare(b.typeName))

  return {
    kind: 'multiple',
    totalCount: ids.length,
    typeBreakdown,
    sharedLayer: sharedLayer ?? null
  }
}
