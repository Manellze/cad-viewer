import {
  AcDbArc,
  AcDbBlockReference,
  AcDbCircle,
  AcDbEllipse,
  AcDbEntity,
  AcDbHatch,
  AcDbLine,
  AcDbMText,
  AcDbPoint,
  AcDbPolyline,
  AcDbSpline,
  AcDbText,
  type AcDbDatabase,
  type AcDbObjectId
} from '@mlightcad/data-model'
import type { AcApLayerStore } from '@mlightcad/cad-simple-viewer'

export interface QuantitySurveyOptions {
  onlyVisibleLayers?: boolean
}

export interface QuantityLayerBreakdown {
  layerName: string
  count: number
  objectIds: AcDbObjectId[]
}

export interface QuantityGroup {
  key: string
  category: 'block' | 'entity'
  name: string
  rawType: string
  count: number
  objectIds: AcDbObjectId[]
  byLayer: QuantityLayerBreakdown[]
}

export interface QuantitySurveyResult {
  totalEntities: number
  totalBlocks: number
  onlyVisibleLayers: boolean
  blocks: QuantityGroup[]
  entities: QuantityGroup[]
}

function safeRead<T>(getter: () => T, fallback: T): T {
  try {
    const value = getter()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

function buildHiddenLayerSet(
  database: AcDbDatabase,
  layerStore: AcApLayerStore | null
): Set<string> {
  const hidden = new Set<string>()
  if (layerStore) {
    for (const layer of layerStore.getLayers()) {
      if (!layer.isOn || layer.isFrozen) {
        hidden.add(layer.name.toLowerCase())
      }
    }
    return hidden
  }

  try {
    const iter = database.tables.layerTable.newIterator()
    for (const record of iter) {
      const name = safeRead(() => record.name, '')
      const isOff = safeRead(() => record.isOff, false)
      const isFrozen = safeRead(() => record.isFrozen, false)
      if (name && (isOff || isFrozen)) {
        hidden.add(name.toLowerCase())
      }
    }
  } catch {
    // Ignore layer table read errors.
  }

  return hidden
}

function resolveEntityTypeLabel(entity: AcDbEntity): { name: string; rawType: string } {
  if (entity instanceof AcDbLine) return { name: 'Linha', rawType: 'AcDbLine' }
  if (entity instanceof AcDbPolyline) return { name: 'Polilinha', rawType: 'AcDbPolyline' }
  if (entity instanceof AcDbArc) return { name: 'Arco', rawType: 'AcDbArc' }
  if (entity instanceof AcDbCircle) return { name: 'Círculo', rawType: 'AcDbCircle' }
  if (entity instanceof AcDbEllipse) return { name: 'Elipse', rawType: 'AcDbEllipse' }
  if (entity instanceof AcDbSpline) return { name: 'Spline', rawType: 'AcDbSpline' }
  if (entity instanceof AcDbBlockReference) return { name: 'Bloco', rawType: 'AcDbBlockReference' }
  if (entity instanceof AcDbMText) return { name: 'Texto Múltiplo', rawType: 'AcDbMText' }
  if (entity instanceof AcDbText) return { name: 'Texto', rawType: 'AcDbText' }
  if (entity instanceof AcDbHatch) return { name: 'Hachura', rawType: 'AcDbHatch' }
  if (entity instanceof AcDbPoint) return { name: 'Ponto', rawType: 'AcDbPoint' }

  const fallbackType = safeRead(() => entity.type, 'Entidade').trim() || 'Entidade'
  const rawType = fallbackType.startsWith('AcDb') ? fallbackType : `AcDb${fallbackType}`
  return { name: fallbackType, rawType }
}

interface MutableGroup {
  key: string
  category: 'block' | 'entity'
  name: string
  rawType: string
  objectIds: AcDbObjectId[]
  layerMap: Map<string, AcDbObjectId[]>
}

function finalizeGroups(map: Map<string, MutableGroup>): QuantityGroup[] {
  const groups: QuantityGroup[] = []
  for (const entry of map.values()) {
    const byLayer: QuantityLayerBreakdown[] = Array.from(entry.layerMap.entries())
      .map(([layerName, ids]) => ({
        layerName,
        count: ids.length,
        objectIds: ids
      }))
      .sort((a, b) => b.count - a.count || a.layerName.localeCompare(b.layerName, 'pt-BR'))

    groups.push({
      key: entry.key,
      category: entry.category,
      name: entry.name,
      rawType: entry.rawType,
      count: entry.objectIds.length,
      objectIds: entry.objectIds,
      byLayer
    })
  }

  return groups.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'))
}

/**
 * Traverses the active CAD database model space, grouping block insertions
 * (`AcDbBlockReference` by block name) and entity types (`AcDbLine`, `AcDbCircle`, etc.)
 * with per-layer breakdowns and object IDs for direct canvas selection.
 */
export function buildQuantitySurvey(
  database: AcDbDatabase,
  layerStore: AcApLayerStore | null,
  options: QuantitySurveyOptions = {}
): QuantitySurveyResult {
  const onlyVisibleLayers = options.onlyVisibleLayers ?? true
  const hiddenLayers = onlyVisibleLayers ? buildHiddenLayerSet(database, layerStore) : new Set<string>()

  const blockGroups = new Map<string, MutableGroup>()
  const entityGroups = new Map<string, MutableGroup>()

  let totalEntities = 0
  let totalBlocks = 0

  try {
    const modelSpace = database.tables.blockTable.modelSpace
    const iter = modelSpace.newIterator()
    for (const entity of iter) {
      const layerName = safeRead(() => entity.layer, '0') || '0'
      if (onlyVisibleLayers) {
        if (safeRead(() => entity.visibility, true) === false) {
          continue
        }
        if (hiddenLayers.has(layerName.toLowerCase())) {
          continue
        }
      }

      const objectId = safeRead(() => entity.objectId, '')
      if (!objectId) {
        continue
      }

      totalEntities += 1

      // Group by entity type
      const typeInfo = resolveEntityTypeLabel(entity)
      const entityKey = `entity:${typeInfo.rawType}`
      let entityGroup = entityGroups.get(entityKey)
      if (!entityGroup) {
        entityGroup = {
          key: entityKey,
          category: 'entity',
          name: typeInfo.name,
          rawType: typeInfo.rawType,
          objectIds: [],
          layerMap: new Map()
        }
        entityGroups.set(entityKey, entityGroup)
      }
      entityGroup.objectIds.push(objectId)
      const entityLayerIds = entityGroup.layerMap.get(layerName) ?? []
      entityLayerIds.push(objectId)
      entityGroup.layerMap.set(layerName, entityLayerIds)

      // Group block insertions by block name (handling empty or anonymous *U... blocks cleanly)
      if (entity instanceof AcDbBlockReference) {
        totalBlocks += 1
        const rawBlockName = safeRead(() => entity.blockName, '').trim()
        const displayBlockName = !rawBlockName
          ? '(Bloco sem nome)'
          : rawBlockName.startsWith('*')
            ? `Anônimo (${rawBlockName})`
            : rawBlockName
        const blockKey = `block:${(rawBlockName || '__unnamed__').toLowerCase()}`
        let blockGroup = blockGroups.get(blockKey)
        if (!blockGroup) {
          blockGroup = {
            key: blockKey,
            category: 'block',
            name: displayBlockName,
            rawType: 'AcDbBlockReference',
            objectIds: [],
            layerMap: new Map()
          }
          blockGroups.set(blockKey, blockGroup)
        }
        blockGroup.objectIds.push(objectId)
        const blockLayerIds = blockGroup.layerMap.get(layerName) ?? []
        blockLayerIds.push(objectId)
        blockGroup.layerMap.set(layerName, blockLayerIds)
      }
    }
  } catch {
    // Return partial/empty survey safely on transient database errors.
  }

  return {
    totalEntities,
    totalBlocks,
    onlyVisibleLayers,
    blocks: finalizeGroups(blockGroups),
    entities: finalizeGroups(entityGroups)
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

export function exportQuantitySurveyToCsv(
  survey: QuantitySurveyResult,
  filterQuery = ''
): string {
  const normalizedQuery = filterQuery.trim().toLowerCase()
  const rows: string[] = ['Categoria,Nome,Tipo,Camada,Quantidade']

  const appendGroups = (groups: readonly QuantityGroup[]): void => {
    for (const group of groups) {
      const groupMatches =
        !normalizedQuery ||
        group.name.toLowerCase().includes(normalizedQuery) ||
        group.rawType.toLowerCase().includes(normalizedQuery)

      for (const layer of group.byLayer) {
        const layerMatches =
          groupMatches || layer.layerName.toLowerCase().includes(normalizedQuery)
        if (!layerMatches) {
          continue
        }
        const categoryLabel = group.category === 'block' ? 'Bloco' : 'Entidade'
        rows.push(
          [
            escapeCsvCell(categoryLabel),
            escapeCsvCell(group.name),
            escapeCsvCell(group.rawType),
            escapeCsvCell(layer.layerName),
            String(layer.count)
          ].join(',')
        )
      }
    }
  }

  appendGroups(survey.blocks)
  appendGroups(survey.entities)
  return rows.join('\n')
}
