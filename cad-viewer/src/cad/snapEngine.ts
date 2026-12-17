import {
  AcDb2dPolyline,
  AcDb3dPolyline,
  AcDbArc,
  AcDbBlockReference,
  AcDbCircle,
  AcDbEllipse,
  AcDbLine,
  AcDbPoint,
  AcDbPolyline,
  type AcDbDatabase,
  type AcDbEntity,
  type AcGePoint2dLike
} from '@mlightcad/data-model'
import type { AcApLayerStore } from '@mlightcad/cad-simple-viewer'
import type { WorldCoordinates } from '../state/appState'

export type SnapKind = 'endpoint' | 'center' | 'midpoint'

export type SnapLabel = 'Endpoint' | 'Center' | 'Midpoint'

export interface ScreenPoint {
  x: number
  y: number
}

export interface SnapPoint3dLike {
  x: number
  y: number
  z?: number
}

export interface SnapMatch {
  kind: SnapKind
  label: SnapLabel
  point: WorldCoordinates
  distancePx: number
  distanceWcs: number
  entityType: string
  layerName: string
}

export interface SnapResult {
  snapped: boolean
  point: SnapPoint3dLike
  type?: SnapKind
  snap: SnapMatch | null
}

export type ResolvedWorldPoint = SnapResult

export interface SnapQueryParams {
  database: AcDbDatabase
  layerStore: AcApLayerStore | null
  clientX: number
  clientY: number
  tolerancePx?: number
  clientToWorld: (clientX: number, clientY: number) => WorldCoordinates | null
  worldToContainer: (point: WorldCoordinates) => ScreenPoint | null
}

export const DEFAULT_SNAP_TOLERANCE_PX = 12

/**
 * Priority order: endpoint (0) > center (1) > midpoint (2).
 */
const SNAP_PRIORITY: Record<SnapKind, number> = {
  endpoint: 0,
  center: 1,
  midpoint: 2
}

const SNAP_LABELS: Record<SnapKind, SnapLabel> = {
  endpoint: 'Endpoint',
  center: 'Center',
  midpoint: 'Midpoint'
}

interface IndexedSnapCandidate {
  kind: SnapKind
  point: WorldCoordinates
  entityType: string
  layerName: string
}

interface RawSnapPoint {
  kind: SnapKind
  point: WorldCoordinates
}

function safeRead<T>(getter: () => T, fallback: T): T {
  try {
    const value = getter()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

function isFinitePoint(pt: Partial<AcGePoint2dLike> | undefined | null): pt is AcGePoint2dLike {
  return (
    pt !== null &&
    pt !== undefined &&
    typeof pt.x === 'number' &&
    typeof pt.y === 'number' &&
    Number.isFinite(pt.x) &&
    Number.isFinite(pt.y)
  )
}

function buildLayerVisibilitySnapshot(
  database: AcDbDatabase,
  layerStore: AcApLayerStore | null
): { map: Map<string, boolean>; signature: string } {
  const map = new Map<string, boolean>()

  if (layerStore) {
    try {
      const parts: string[] = []
      for (const layer of layerStore.getLayers()) {
        const key = layer.name.trim().toLowerCase()
        if (key) {
          const visible = layer.isOn && !layer.isFrozen
          map.set(key, visible)
          parts.push(`${key}:${visible ? '1' : '0'}`)
        }
      }
      parts.sort()
      return { map, signature: parts.join('|') }
    } catch {
      // Fall back to direct layer table inspection below.
    }
  }

  try {
    const parts: string[] = []
    const layerTable = database.tables.layerTable
    for (const record of layerTable.newIterator()) {
      const key = safeRead(() => record.name, '').trim().toLowerCase()
      if (!key) {
        continue
      }
      const isOff = safeRead(() => record.isOff, false)
      const isFrozen = safeRead(() => record.isFrozen, false)
      const visible = !isOff && !isFrozen
      map.set(key, visible)
      parts.push(`${key}:${visible ? '1' : '0'}`)
    }
    parts.sort()
    return { map, signature: parts.join('|') }
  } catch {
    return { map, signature: '' }
  }
}

function addBulgedSegmentSnaps(
  a: WorldCoordinates,
  b: WorldCoordinates,
  bulge: number,
  out: RawSnapPoint[]
): void {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const chord = Math.hypot(dx, dy)
  if (!Number.isFinite(chord) || chord <= 1e-9) {
    return
  }

  const chordMidX = (a.x + b.x) * 0.5
  const chordMidY = (a.y + b.y) * 0.5

  if (!Number.isFinite(bulge) || Math.abs(bulge) <= 1e-6) {
    out.push({
      kind: 'midpoint',
      point: { x: chordMidX, y: chordMidY }
    })
    return
  }

  const nx = dy / chord
  const ny = -dx / chord
  const sagitta = chord * 0.5 * bulge

  out.push({
    kind: 'midpoint',
    point: {
      x: chordMidX + nx * sagitta,
      y: chordMidY + ny * sagitta
    }
  })

  const cotHalfAngle = (1 - bulge * bulge) / (2 * bulge)
  const centerOffset = chord * 0.5 * cotHalfAngle
  if (Number.isFinite(centerOffset)) {
    out.push({
      kind: 'center',
      point: {
        x: chordMidX - nx * centerOffset,
        y: chordMidY - ny * centerOffset
      }
    })
  }
}

function collectPolylineSnaps(
  vertices: WorldCoordinates[],
  bulges: number[],
  closed: boolean,
  out: RawSnapPoint[]
): void {
  const count = vertices.length
  if (count === 0) {
    return
  }

  for (let i = 0; i < count; i += 1) {
    out.push({ kind: 'endpoint', point: vertices[i] })
  }

  const segmentCount = closed ? count : count - 1
  for (let i = 0; i < segmentCount; i += 1) {
    const a = vertices[i]
    const b = vertices[(i + 1) % count]
    const bulge = bulges[i] ?? 0
    addBulgedSegmentSnaps(a, b, bulge, out)
  }
}

function extractEntitySnapPoints(entity: AcDbEntity, out: RawSnapPoint[]): void {
  if (entity instanceof AcDbLine) {
    const start = safeRead(() => entity.startPoint, undefined)
    const end = safeRead(() => entity.endPoint, undefined)
    if (isFinitePoint(start)) {
      out.push({ kind: 'endpoint', point: { x: start.x, y: start.y } })
    }
    if (isFinitePoint(end)) {
      out.push({ kind: 'endpoint', point: { x: end.x, y: end.y } })
    }
    if (isFinitePoint(start) && isFinitePoint(end)) {
      out.push({
        kind: 'midpoint',
        point: {
          x: (start.x + end.x) * 0.5,
          y: (start.y + end.y) * 0.5
        }
      })
    }
    return
  }

  if (entity instanceof AcDbArc) {
    const center = safeRead(() => entity.center, undefined)
    const radius = safeRead(() => entity.radius, undefined)
    const startAngle = safeRead(() => entity.startAngle, undefined)
    const endAngle = safeRead(() => entity.endAngle, undefined)
    const startPt = safeRead(() => entity.startPoint, undefined)
    const endPt = safeRead(() => entity.endPoint, undefined)

    if (isFinitePoint(center)) {
      out.push({ kind: 'center', point: { x: center.x, y: center.y } })
    }

    if (isFinitePoint(startPt)) {
      out.push({ kind: 'endpoint', point: { x: startPt.x, y: startPt.y } })
    } else if (
      isFinitePoint(center) &&
      typeof radius === 'number' &&
      Number.isFinite(radius) &&
      typeof startAngle === 'number' &&
      Number.isFinite(startAngle)
    ) {
      out.push({
        kind: 'endpoint',
        point: {
          x: center.x + radius * Math.cos(startAngle),
          y: center.y + radius * Math.sin(startAngle)
        }
      })
    }

    if (isFinitePoint(endPt)) {
      out.push({ kind: 'endpoint', point: { x: endPt.x, y: endPt.y } })
    } else if (
      isFinitePoint(center) &&
      typeof radius === 'number' &&
      Number.isFinite(radius) &&
      typeof endAngle === 'number' &&
      Number.isFinite(endAngle)
    ) {
      out.push({
        kind: 'endpoint',
        point: {
          x: center.x + radius * Math.cos(endAngle),
          y: center.y + radius * Math.sin(endAngle)
        }
      })
    }

    if (
      isFinitePoint(center) &&
      typeof radius === 'number' &&
      Number.isFinite(radius) &&
      radius > 0 &&
      typeof startAngle === 'number' &&
      Number.isFinite(startAngle) &&
      typeof endAngle === 'number' &&
      Number.isFinite(endAngle)
    ) {
      let sweep = endAngle - startAngle
      while (sweep <= 0) {
        sweep += Math.PI * 2
      }
      const midAngle = startAngle + sweep * 0.5
      out.push({
        kind: 'midpoint',
        point: {
          x: center.x + radius * Math.cos(midAngle),
          y: center.y + radius * Math.sin(midAngle)
        }
      })
    }
    return
  }

  if (entity instanceof AcDbCircle) {
    const center = safeRead(() => entity.center, undefined)
    if (isFinitePoint(center)) {
      out.push({ kind: 'center', point: { x: center.x, y: center.y } })
    }
    return
  }

  if (entity instanceof AcDbEllipse) {
    const center = safeRead(() => entity.center, undefined)
    if (isFinitePoint(center)) {
      out.push({ kind: 'center', point: { x: center.x, y: center.y } })
    }
    const closed = safeRead(() => entity.closed, true)
    if (!closed) {
      const startAngle = safeRead(() => entity.startAngle, undefined)
      const endAngle = safeRead(() => entity.endAngle, undefined)
      if (typeof startAngle === 'number' && Number.isFinite(startAngle)) {
        const startPt = safeRead(() => entity.getPointAtParam(startAngle), undefined)
        if (isFinitePoint(startPt)) {
          out.push({ kind: 'endpoint', point: { x: startPt.x, y: startPt.y } })
        }
      }
      if (typeof endAngle === 'number' && Number.isFinite(endAngle)) {
        const endPt = safeRead(() => entity.getPointAtParam(endAngle), undefined)
        if (isFinitePoint(endPt)) {
          out.push({ kind: 'endpoint', point: { x: endPt.x, y: endPt.y } })
        }
      }
    }
    return
  }

  if (entity instanceof AcDbPolyline) {
    const count = safeRead(() => entity.numberOfVertices, 0)
    const closed = safeRead(() => entity.closed, false)
    const vertices: WorldCoordinates[] = []
    const bulges: number[] = []
    for (let i = 0; i < count; i += 1) {
      const pt = safeRead(() => entity.getPoint2dAt(i), undefined)
      if (isFinitePoint(pt)) {
        vertices.push({ x: pt.x, y: pt.y })
        bulges.push(safeRead(() => entity.getBulgeAt(i), 0))
      }
    }
    collectPolylineSnaps(vertices, bulges, closed, out)
    return
  }

  if (entity instanceof AcDb2dPolyline) {
    const count = safeRead(() => entity.numberOfVertices, 0)
    const closed = safeRead(() => entity.closed, false)
    const vertices: WorldCoordinates[] = []
    const bulges: number[] = []
    for (let i = 0; i < count; i += 1) {
      const pt = safeRead(() => entity.getPointAt(i), undefined)
      if (isFinitePoint(pt)) {
        vertices.push({ x: pt.x, y: pt.y })
        bulges.push(safeRead(() => entity.getBulgeAt(i), 0))
      }
    }
    collectPolylineSnaps(vertices, bulges, closed, out)
    return
  }

  if (entity instanceof AcDb3dPolyline) {
    const count = safeRead(() => entity.numberOfVertices, 0)
    const closed = safeRead(() => entity.closed, false)
    const vertices: WorldCoordinates[] = []
    for (let i = 0; i < count; i += 1) {
      const pt = safeRead(() => entity.getPointAt(i), undefined)
      if (isFinitePoint(pt)) {
        vertices.push({ x: pt.x, y: pt.y })
      }
    }
    collectPolylineSnaps(vertices, [], closed, out)
    return
  }

  if (entity instanceof AcDbPoint) {
    const pos = safeRead(() => entity.position, undefined)
    if (isFinitePoint(pos)) {
      out.push({ kind: 'endpoint', point: { x: pos.x, y: pos.y } })
    }
    return
  }

  if (entity instanceof AcDbBlockReference) {
    const pos = safeRead(() => entity.position, undefined)
    if (isFinitePoint(pos)) {
      out.push({ kind: 'endpoint', point: { x: pos.x, y: pos.y } })
    }
  }
}

function extractVisibleCandidates(
  database: AcDbDatabase,
  layerVisibility: Map<string, boolean>
): IndexedSnapCandidate[] {
  const candidates: IndexedSnapCandidate[] = []
  const scratchPoints: RawSnapPoint[] = []

  try {
    const modelSpace = database.tables.blockTable.modelSpace
    const iterator = modelSpace.newIterator()

    for (const entity of iterator) {
      if (safeRead(() => entity.visibility, true) === false) {
        continue
      }

      const layerName = safeRead(() => entity.layer, '0').trim() || '0'
      const normalizedLayer = layerName.toLowerCase()
      if (layerVisibility.has(normalizedLayer) && !layerVisibility.get(normalizedLayer)) {
        continue
      }

      scratchPoints.length = 0
      extractEntitySnapPoints(entity, scratchPoints)
      if (scratchPoints.length === 0) {
        continue
      }

      const entityType = safeRead(() => entity.type, 'Entity')
      for (let i = 0; i < scratchPoints.length; i += 1) {
        const pt = scratchPoints[i]
        candidates.push({
          kind: pt.kind,
          point: pt.point,
          entityType,
          layerName
        })
      }
    }
  } catch {
    return candidates
  }

  return candidates
}

/**
 * Computes a coarse WCS pre-filter radius from screen-space pixel tolerance so
 * off-screen candidates can be rejected before projecting into screen coordinates.
 */
function computeCoarseWcsRadius(
  clientX: number,
  clientY: number,
  cursorWcs: WorldCoordinates,
  tolerancePx: number,
  clientToWorld: (clientX: number, clientY: number) => WorldCoordinates | null
): number | null {
  const rightWcs = clientToWorld(clientX + tolerancePx, clientY)
  const downWcs = clientToWorld(clientX, clientY + tolerancePx)
  const rx = rightWcs ? Math.hypot(rightWcs.x - cursorWcs.x, rightWcs.y - cursorWcs.y) : 0
  const ry = downWcs ? Math.hypot(downWcs.x - cursorWcs.x, downWcs.y - cursorWcs.y) : 0
  const radius = Math.max(rx, ry) * 1.5
  return Number.isFinite(radius) && radius > 0 ? radius : null
}

/**
 * Stateful precision snap engine tied to the active document lifecycle.
 * Caches visible-layer snap candidates and evaluates distances in screen space (px)
 * so snap sensitivity remains uniform across all zoom levels.
 */
export class SnapEngine {
  private cachedDatabase: AcDbDatabase | null = null
  private cachedLayerSignature = ''
  private cachedCandidates: IndexedSnapCandidate[] = []

  invalidate(): void {
    this.cachedDatabase = null
    this.cachedLayerSignature = ''
    this.cachedCandidates = []
  }

  private getVisibleCandidates(
    database: AcDbDatabase,
    layerStore: AcApLayerStore | null
  ): readonly IndexedSnapCandidate[] {
    const { map, signature } = buildLayerVisibilitySnapshot(database, layerStore)
    if (this.cachedDatabase === database && this.cachedLayerSignature === signature) {
      return this.cachedCandidates
    }

    this.cachedDatabase = database
    this.cachedLayerSignature = signature
    this.cachedCandidates = extractVisibleCandidates(database, map)
    return this.cachedCandidates
  }

  findSnap(params: SnapQueryParams): SnapMatch | null {
    const {
      database,
      layerStore,
      clientX,
      clientY,
      tolerancePx = DEFAULT_SNAP_TOLERANCE_PX,
      clientToWorld,
      worldToContainer
    } = params

    const safeTolerancePx =
      Number.isFinite(tolerancePx) && tolerancePx > 0
        ? tolerancePx
        : DEFAULT_SNAP_TOLERANCE_PX

    const cursorWcs = clientToWorld(clientX, clientY)
    if (!cursorWcs) {
      return null
    }

    const cursorScreen = worldToContainer(cursorWcs)
    if (!cursorScreen) {
      return null
    }

    const coarseWcsRadius = computeCoarseWcsRadius(
      clientX,
      clientY,
      cursorWcs,
      safeTolerancePx,
      clientToWorld
    )
    const candidates = this.getVisibleCandidates(database, layerStore)

    let best: SnapMatch | null = null

    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]
      const dxWcs = candidate.point.x - cursorWcs.x
      const dyWcs = candidate.point.y - cursorWcs.y

      if (
        coarseWcsRadius !== null &&
        (Math.abs(dxWcs) > coarseWcsRadius || Math.abs(dyWcs) > coarseWcsRadius)
      ) {
        continue
      }

      const candScreen = worldToContainer(candidate.point)
      if (!candScreen) {
        continue
      }

      const distancePx = Math.hypot(
        candScreen.x - cursorScreen.x,
        candScreen.y - cursorScreen.y
      )
      if (!Number.isFinite(distancePx) || distancePx > safeTolerancePx) {
        continue
      }

      const distanceWcs = Math.hypot(dxWcs, dyWcs)

      if (!best) {
        best = {
          kind: candidate.kind,
          label: SNAP_LABELS[candidate.kind],
          point: candidate.point,
          distancePx,
          distanceWcs,
          entityType: candidate.entityType,
          layerName: candidate.layerName
        }
        continue
      }

      const candPriority = SNAP_PRIORITY[candidate.kind]
      const bestPriority = SNAP_PRIORITY[best.kind]

      if (
        candPriority < bestPriority ||
        (candPriority === bestPriority && distancePx < best.distancePx)
      ) {
        best = {
          kind: candidate.kind,
          label: SNAP_LABELS[candidate.kind],
          point: candidate.point,
          distancePx,
          distanceWcs,
          entityType: candidate.entityType,
          layerName: candidate.layerName
        }
      }
    }

    return best
  }

  /**
   * Resolves a screen coordinate to `{ snapped, point, type?, snap }`:
   * exact snapped WCS point within `tolerancePx` or exact cursor WCS point as fallback.
   */
  resolvePoint(params: SnapQueryParams): SnapResult | null {
    const cursorWcs = params.clientToWorld(params.clientX, params.clientY)
    if (!cursorWcs) {
      return null
    }
    const snap = this.findSnap(params)
    if (snap) {
      return {
        snapped: true,
        point: { x: snap.point.x, y: snap.point.y, z: 0 },
        type: snap.kind,
        snap
      }
    }
    return {
      snapped: false,
      point: { x: cursorWcs.x, y: cursorWcs.y },
      snap: null
    }
  }
}

export function findBestSnapPoint(params: SnapQueryParams): SnapMatch | null {
  return new SnapEngine().findSnap(params)
}
