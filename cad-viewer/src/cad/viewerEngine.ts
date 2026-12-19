import {
  AcCmColor,
  AcDbArc,
  AcDbCircle,
  AcGeBox2d,
  AcGePoint2d,
  type AcDbObjectId,
  type AcDbOpenDatabaseErrorCode,
  type AcDbProgressdEventArgs
} from '@mlightcad/data-model'
import {
  AcApDocManager,
  AcApOpenViewMode,
  AcApSettingManager,
  AcEdOpenMode,
  AcEdViewMode,
  acedApplyUiTheme,
  eventBus,
  type AcApDocument,
  type AcApLayerInfo,
  type AcApLayerStore,
  type AcApLayerStoreChangedEventArgs,
  type AcApWebworkerFiles,
  type AcEdMouseEventArgs,
  type AcTrView2d
} from '@mlightcad/cad-simple-viewer'
import type {
  ActiveTool,
  NavigationMode,
  SupportedFormat,
  UiTheme,
  WorldCoordinates
} from '../state/appState'
import type { BusyProgressUpdate, BusyStage } from '../ui/busyOverlay'
import { CadViewerError, classifyCadError, createCadError } from './cadError'
import { inspectSelectedIds, type SelectionSnapshot } from './entityInspector'
import { validateCadFile, validateCadFileContent } from './fileValidation'
import type { MeasureMode } from './measurementMath'
import {
  createMeasurementScale,
  type CalibrationResult,
  type MeasurementScaleListener,
  type MeasurementScaleState,
  type MeasurementScaleStore,
  type MeasurementUnit
} from './measurementScale'
import {
  buildQuantitySurvey,
  type QuantitySurveyOptions,
  type QuantitySurveyResult
} from './quantitySurvey'
import { logDevPerfMetrics } from '../utils/perfMetrics'
import {
  getPerformanceSettings,
  shouldUseHighPerformanceMode
} from '../state/performanceSettings'
import { registerCadConverters, registerDxfConverter } from './registerConverters'
import {
  DEFAULT_SNAP_TOLERANCE_PX,
  SnapEngine,
  type ResolvedWorldPoint,
  type SnapMatch,
  type SnapResult
} from './snapEngine'
import { getCadWorkerUrls } from './workerUrls'

export type CadLoadStage = BusyStage
export type CadLoadProgress = BusyProgressUpdate

export interface OpenCadOptions {
  onProgress?: (progress: CadLoadProgress) => void
}

export type OpenDwgOptions = OpenCadOptions

export type LoadProgressListener = (progress: CadLoadProgress) => void

export interface OpenedDrawingResult {
  fileName: string
  sizeBytes: number
  format: SupportedFormat
  layerCount: number
}

export interface RadialEntityPick {
  kind: 'circle' | 'arc'
  center: WorldCoordinates
  radius: number
  rimPoint: WorldCoordinates
  sweepRad?: number
  objectId: AcDbObjectId
  layerName: string
}

export interface LayerSnapshot {
  name: string
  hexColor: string
  cssColor: string
  isOn: boolean
  isFrozen: boolean
  isLocked: boolean
  isCurrent: boolean
}

export interface LayersStateSnapshot {
  layers: LayerSnapshot[]
  currentLayerName: string
}

export type LayersChangeListener = (snapshot: LayersStateSnapshot) => void

export type SelectionChangeListener = (snapshot: SelectionSnapshot) => void

export type ViewChangeListener = () => void

export type CoordinatesListener = (coords: WorldCoordinates | null) => void

export type SnapChangeListener = (result: SnapResult | null) => void

export type ViewerErrorListener = (error: CadViewerError) => void

export type ContextRestoredListener = () => void

interface FailedOpenEventPayload {
  fileName?: string
  errorCode?: AcDbOpenDatabaseErrorCode
  errorMessage?: string
}

interface StoredValidDrawing {
  fileName: string
  content: ArrayBuffer
  format: SupportedFormat
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function byteToHex(value: number): string {
  return clampByte(value).toString(16).padStart(2, '0')
}

/**
 * Converts a CSS color string (`#rgb`, `#rrggbb`, `rgb(r, g, b)`, `rgba(...)`)
 * into a 7-char lowercase hex color required by `<input type="color">`.
 */
export function normalizeCssColorToHex(cssColor: string | undefined | null): string {
  if (!cssColor) {
    return '#ffffff'
  }
  const trimmed = cssColor.trim()
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1]
    const g = trimmed[2]
    const b = trimmed[3]
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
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
  return '#ffffff'
}

function mapLayerStoreSnapshot(
  layers: readonly AcApLayerInfo[],
  currentLayerName: string
): LayersStateSnapshot {
  const normalizedCurrent = currentLayerName.trim().toLowerCase()
  return {
    currentLayerName,
    layers: layers.map((layer) => {
      const hexColor = normalizeCssColorToHex(layer.cssColor)
      return {
        name: layer.name,
        hexColor,
        cssColor: layer.cssColor || hexColor,
        isOn: layer.isOn,
        isFrozen: layer.isFrozen,
        isLocked: layer.isLocked,
        isCurrent:
          normalizedCurrent.length > 0 &&
          layer.name.trim().toLowerCase() === normalizedCurrent
      }
    })
  }
}

function toOwnedArrayBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (data instanceof Uint8Array) {
    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    return copy.buffer
  }
  return data.slice(0)
}

function toAcEdViewMode(mode: NavigationMode): AcEdViewMode {
  return mode === 'pan' ? AcEdViewMode.PAN : AcEdViewMode.SELECTION
}

const DEFAULT_ZOOM_TO_FIT_MARGIN = 1.12
const MIN_ABSOLUTE_EXTENT_SPAN = 1e-3
const MIN_RELATIVE_EXTENT_EPSILON = 1e-6
const MIN_SAFE_CAMERA_SCALE = 1e-12
const MAX_SAFE_CAMERA_SCALE = 1e12

function buildSafeFitBox(rawBox: AcGeBox2d, margin: number): AcGeBox2d | null {
  if (rawBox.isEmpty()) {
    return null
  }

  const minX = rawBox.min.x
  const minY = rawBox.min.y
  const maxX = rawBox.max.x
  const maxY = rawBox.max.y

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY) ||
    maxX < minX ||
    maxY < minY
  ) {
    return null
  }

  const width = maxX - minX
  const height = maxY - minY
  const centerX = minX + width * 0.5
  const centerY = minY + height * 0.5

  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(centerX) ||
    !Number.isFinite(centerY) ||
    !Number.isFinite(width * margin) ||
    !Number.isFinite(height * margin)
  ) {
    return null
  }

  const coordMagnitude = Math.max(Math.abs(centerX), Math.abs(centerY))
  const minSafeSpan = Math.max(
    MIN_ABSOLUTE_EXTENT_SPAN,
    coordMagnitude * MIN_RELATIVE_EXTENT_EPSILON
  )

  if (width < minSafeSpan && height < minSafeSpan) {
    const halfSpan = minSafeSpan * 0.5
    return new AcGeBox2d(
      new AcGePoint2d(centerX - halfSpan, centerY - halfSpan),
      new AcGePoint2d(centerX + halfSpan, centerY + halfSpan)
    )
  }

  return new AcGeBox2d(new AcGePoint2d(minX, minY), new AcGePoint2d(maxX, maxY))
}

const RENDER_IDLE_TIMEOUT_MS = 10_000
const SVG_PLUGIN_NAME = 'SvgPlugin'
const SVG_EXPORT_COMMAND = 'csvg'
const CANVAS_BG_DARK = 0x000000
const CANVAS_BG_LIGHT = 0xffffff

function buildExportFileName(fileName: string | undefined, extension: 'svg' | 'png'): string {
  const trimmed = (fileName ?? '').trim()
  const withoutPath = trimmed.split(/[\\/]/).pop() ?? ''
  const withoutExt = withoutPath.replace(/\.[^.]+$/, '')
  const sanitized = withoutExt.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim()
  const baseName = sanitized.length > 0 ? sanitized : 'desenho'
  return `${baseName}.${extension}`
}

function triggerBrowserDownload(href: string, downloadName: string): void {
  const link = document.createElement('a')
  link.href = href
  link.download = downloadName
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

function yieldAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve())
  })
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })
}

function isTouchCadDevice(): boolean {
  return (
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(max-width: 1023px)').matches
  )
}

interface DisposableSceneMaterial {
  dispose?: () => void
  map?: { dispose?: () => void }
  alphaMap?: { dispose?: () => void }
  normalMap?: { dispose?: () => void }
}

interface InternalSceneNode {
  visible: boolean
  name?: string
  userData?: Record<string, unknown>
  geometry?: {
    boundingSphere?: { radius: number } | null
    computeBoundingSphere?: () => void
    dispose?: () => void
  }
  material?: DisposableSceneMaterial | DisposableSceneMaterial[]
  traverse?: (cb: (node: InternalSceneNode) => void) => void
}

function disposeInternalThreeScene(scene: unknown): void {
  const root = scene as InternalSceneNode | null | undefined
  if (!root || typeof root.traverse !== 'function') return
  const seenGeos = new Set<object>()
  const seenMats = new Set<object>()
  try {
    root.traverse((node) => {
      if (node.geometry && typeof node.geometry.dispose === 'function' && !seenGeos.has(node.geometry)) {
        seenGeos.add(node.geometry)
        node.geometry.dispose()
      }
      if (node.material) {
        const mats = Array.isArray(node.material) ? node.material : [node.material]
        for (const mat of mats) {
          if (!mat || seenMats.has(mat)) continue
          seenMats.add(mat)
          mat.map?.dispose?.()
          mat.alphaMap?.dispose?.()
          mat.normalMap?.dispose?.()
          mat.dispose?.()
        }
      }
    })
  } catch {
    // Ignora erro caso a cena interna já tenha sido destruída pelo MLightCAD
  }
}

function mapNativeProgress(
  event: AcDbProgressdEventArgs,
  previousPct: number
): CadLoadProgress {
  const rawPct = Number.isFinite(event.percentage) ? Math.max(0, Math.min(100, event.percentage)) : 0
  const subStage = event.subStage

  if (subStage === 'END' && event.subStageStatus === 'END') {
    return {
      stage: 'render',
      message: 'Renderizando desenho...',
      percentage: Math.max(previousPct, 92),
      subStage
    }
  }

  // Scale conversion 0..100% into the 12..90% overall bar band so reading and rendering have clear visual room.
  const scaledPct = Math.max(previousPct, Math.min(90, Math.round(12 + rawPct * 0.78)))

  if (subStage === 'PARSE' || subStage === 'START') {
    return {
      stage: 'parse-convert',
      message: 'Lendo e convertendo arquivo CAD...',
      percentage: scaledPct,
      subStage
    }
  }

  if (subStage === 'ENTITY') {
    return {
      stage: 'parse-convert',
      message: 'Convertendo entidades do desenho...',
      percentage: scaledPct,
      subStage
    }
  }

  if (
    subStage === 'LTYPE' ||
    subStage === 'STYLE' ||
    subStage === 'DIMSTYLE' ||
    subStage === 'LAYER' ||
    subStage === 'VPORT' ||
    subStage === 'BLOCK_RECORD' ||
    subStage === 'HEADER' ||
    subStage === 'BLOCK' ||
    subStage === 'OBJECT'
  ) {
    return {
      stage: 'parse-convert',
      message: 'Processando tabelas, camadas e blocos...',
      percentage: scaledPct,
      subStage
    }
  }

  return {
    stage: 'parse-convert',
    message: 'Lendo e convertendo arquivo CAD...',
    percentage: scaledPct,
    subStage
  }
}

function countDatabaseLayers(manager: AcApDocManager): number {
  try {
    const layerTable = manager.curDocument.database.tables.layerTable
    const iterator = layerTable.newIterator()
    let count = 0
    for (const _record of iterator) {
      count += 1
    }
    return count
  } catch {
    return 0
  }
}

/**
 * Encapsulates on-demand initialization of AcApDocManager, native navigation mode binding
 * (left-drag pan / cursor-focused wheel zoom / touch gestures), real-time WCS coordinate
 * forwarding, and .dwg file opening.
 */
export class ViewerEngine {
  private readonly container: HTMLElement
  private manager: AcApDocManager | null = null
  private initPromise: Promise<AcApDocManager> | null = null
  private navigationMode: NavigationMode = 'pan'
  private activeTool: ActiveTool = 'none'
  private measureMode: MeasureMode = 'distance'
  private theme: UiTheme = 'dark'
  private hasOpenDocument = false
  private lastValidDrawing: StoredValidDrawing | null = null
  private readonly snapEngine = new SnapEngine()
  private readonly measurementScale: MeasurementScaleStore = createMeasurementScale()
  private readonly coordinateListeners = new Set<CoordinatesListener>()
  private readonly snapListeners = new Set<SnapChangeListener>()
  private readonly progressListeners = new Set<LoadProgressListener>()
  private readonly layersListeners = new Set<LayersChangeListener>()
  private readonly selectionListeners = new Set<SelectionChangeListener>()
  private readonly viewChangeListeners = new Set<ViewChangeListener>()
  private readonly errorListeners = new Set<ViewerErrorListener>()
  private readonly contextRestoredListeners = new Set<ContextRestoredListener>()
  private selectionNotifyQueued = false
  private detachViewBindings: (() => void) | null = null
  private detachLayerStoreBindings: (() => void) | null = null
  private currentFileSizeBytes = 0
  private pixelRatioRestoreTimer: number | null = null
  private lodUpdateTimer: number | null = null

  constructor(container: HTMLElement) {
    this.container = container
    this.container.dataset.viewMode = this.navigationMode
    this.container.dataset.activeTool = this.activeTool
  }

  isInitialized(): boolean {
    return this.manager !== null
  }

  getContainer(): HTMLElement {
    return this.container
  }

  getDocManager(): AcApDocManager | null {
    return this.manager
  }

  getActiveDocument(): AcApDocument | null {
    return this.manager ? this.manager.curDocument : null
  }

  getActiveView(): AcTrView2d | null {
    return this.manager ? this.manager.curView : null
  }

  getLayerStore(): AcApLayerStore | null {
    if (!this.hasOpenDocument || !this.manager) {
      return null
    }
    return this.manager.curDocument.layerStore
  }

  getLayersSnapshot(): LayersStateSnapshot {
    const store = this.getLayerStore()
    if (!store) {
      return { layers: [], currentLayerName: '' }
    }
    return mapLayerStoreSnapshot(store.getLayers(), store.getCurrentLayerName())
  }

  onLayersChange(listener: LayersChangeListener): () => void {
    this.layersListeners.add(listener)
    return () => {
      this.layersListeners.delete(listener)
    }
  }

  getSelectionSnapshot(): SelectionSnapshot {
    if (!this.hasOpenDocument || !this.manager) {
      return { kind: 'empty' }
    }
    const view = this.manager.curView
    const db = this.manager.curDocument.database
    const ids = view?.selectionSet?.ids ?? []
    return inspectSelectedIds(db, ids)
  }

  onSelectionChange(listener: SelectionChangeListener): () => void {
    this.selectionListeners.add(listener)
    return () => {
      this.selectionListeners.delete(listener)
    }
  }

  clearSelection(): void {
    const view = this.manager?.curView
    if (view && view.selectionSet.count > 0) {
      view.selectionSet.clear()
    }
    this.emitSelection({ kind: 'empty' })
  }

  /**
   * Highlights and selects the given entity object IDs on the active WebGL canvas
   * without altering CAD geometry, updating the Properties panel automatically.
   */
  selectObjectIds(ids: readonly AcDbObjectId[]): number {
    if (!this.hasOpenDocument || !this.manager) {
      return 0
    }
    const view = this.manager.curView
    if (!view) {
      return 0
    }
    try {
      view.selectionSet.clear()
      let added = 0
      for (const id of ids) {
        if (id) {
          view.selectionSet.add(id)
          added += 1
        }
      }
      this.emitSelection(this.getSelectionSnapshot())
      return added
    } catch {
      return 0
    }
  }

  getQuantitySurvey(options?: QuantitySurveyOptions): QuantitySurveyResult {
    const onlyVisibleLayers = options?.onlyVisibleLayers ?? true
    if (!this.hasOpenDocument || !this.manager) {
      return {
        totalEntities: 0,
        totalBlocks: 0,
        onlyVisibleLayers,
        blocks: [],
        entities: []
      }
    }
    const db = this.manager.curDocument?.database
    if (!db) {
      return {
        totalEntities: 0,
        totalBlocks: 0,
        onlyVisibleLayers,
        blocks: [],
        entities: []
      }
    }
    return buildQuantitySurvey(db, this.getLayerStore(), { onlyVisibleLayers })
  }

  /**
   * Detects a visible `AcDbCircle` or `AcDbArc` at the given client screen position
   * for one-click Radial measurement (radius, diameter, circumference / arc length).
   */
  pickRadialEntityAtClient(
    clientX: number,
    clientY: number,
    tolerancePx = 16
  ): RadialEntityPick | null {
    if (!this.hasOpenDocument || !this.manager) {
      return null
    }
    const db = this.manager.curDocument?.database
    const view = this.manager.curView
    if (!db || !view) {
      return null
    }
    const worldCursor = this.clientToWorld(clientX, clientY)
    const containerCursor = worldCursor ? this.worldToContainer(worldCursor) : null
    if (!worldCursor || !containerCursor) {
      return null
    }

    const extractFromEntity = (entity: unknown): RadialEntityPick | null => {
      if (entity instanceof AcDbArc) {
        const c = entity.center
        const r = entity.radius
        if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(r) || r <= 0) {
          return null
        }
        let sweep = entity.endAngle - entity.startAngle
        if (sweep <= 0) {
          sweep += Math.PI * 2
        }
        const midAngle = entity.startAngle + sweep * 0.5
        return {
          kind: 'arc',
          center: { x: c.x, y: c.y },
          radius: r,
          rimPoint: {
            x: c.x + r * Math.cos(midAngle),
            y: c.y + r * Math.sin(midAngle)
          },
          sweepRad: sweep,
          objectId: entity.objectId,
          layerName: entity.layer || '0'
        }
      }
      if (entity instanceof AcDbCircle) {
        const c = entity.center
        const r = entity.radius
        if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(r) || r <= 0) {
          return null
        }
        const angle = Math.atan2(worldCursor.y - c.y, worldCursor.x - c.x)
        const dirAngle = Number.isFinite(angle) ? angle : 0
        return {
          kind: 'circle',
          center: { x: c.x, y: c.y },
          radius: r,
          rimPoint: {
            x: c.x + r * Math.cos(dirAngle),
            y: c.y + r * Math.sin(dirAngle)
          },
          objectId: entity.objectId,
          layerName: entity.layer || '0'
        }
      }
      return null
    }

    // 1. Try native hit-test pick first
    try {
      const hits = view.pick(new AcGePoint2d(worldCursor.x, worldCursor.y))
      const modelSpace = db.tables.blockTable.modelSpace
      for (const hit of hits) {
        const ent = modelSpace.getIdAt(hit.id)
        const parsed = extractFromEntity(ent)
        if (parsed) {
          return parsed
        }
      }
    } catch {
      // Fallback to geometric proximity scan below.
    }

    // 2. Fallback: find nearest visible Circle/Arc rim or center within tolerancePx
    const hiddenLayers = new Set<string>()
    const layerStore = this.getLayerStore()
    if (layerStore) {
      for (const layer of layerStore.getLayers()) {
        if (!layer.isOn || layer.isFrozen) {
          hiddenLayers.add(layer.name.toLowerCase())
        }
      }
    }

    let bestPick: RadialEntityPick | null = null
    let bestDistPx = tolerancePx

    try {
      const iter = db.tables.blockTable.modelSpace.newIterator()
      for (const entity of iter) {
        if (!(entity instanceof AcDbCircle) && !(entity instanceof AcDbArc)) {
          continue
        }
        if (entity.visibility === false) {
          continue
        }
        const layerName = entity.layer || '0'
        if (hiddenLayers.has(layerName.toLowerCase())) {
          continue
        }
        const parsed = extractFromEntity(entity)
        if (!parsed) {
          continue
        }
        const centerScreen = this.worldToContainer(parsed.center)
        const edgeSampleScreen = this.worldToContainer({
          x: parsed.center.x + parsed.radius,
          y: parsed.center.y
        })
        if (!centerScreen || !edgeSampleScreen) {
          continue
        }
        const radiusPx = Math.hypot(
          edgeSampleScreen.x - centerScreen.x,
          edgeSampleScreen.y - centerScreen.y
        )
        const distToCenterPx = Math.hypot(
          containerCursor.x - centerScreen.x,
          containerCursor.y - centerScreen.y
        )
        const distToRimPx = Math.abs(distToCenterPx - radiusPx)
        const minDistPx = Math.min(distToCenterPx, distToRimPx)
        if (minDistPx <= bestDistPx) {
          bestDistPx = minDistPx
          bestPick = parsed
        }
      }
    } catch {
      // Ignore transient iteration errors.
    }

    return bestPick
  }

  private emitSelection(snapshot: SelectionSnapshot): void {
    for (const listener of this.selectionListeners) {
      listener(snapshot)
    }
  }

  private scheduleSelectionSync(): void {
    if (this.selectionNotifyQueued) {
      return
    }
    this.selectionNotifyQueued = true
    queueMicrotask(() => {
      this.selectionNotifyQueued = false
      this.emitSelection(this.getSelectionSnapshot())
    })
  }

  setLayerVisibility(layerName: string, isOn: boolean): boolean {
    const store = this.getLayerStore()
    if (!store || !layerName) {
      return false
    }

    const updated = store.setLayerOn(layerName, isOn)
    if (!updated && !isOn) {
      // Allow turning off even when it is the last/only active layer (without breaking CLAYER).
      return store.getLayerService().setLayerOn(layerName, false, {
        switchCurrentLayer: false
      })
    }
    return updated
  }

  setLayerColor(layerName: string, hexColor: string): boolean {
    const store = this.getLayerStore()
    if (!store || !layerName) {
      return false
    }

    const normalizedHex = normalizeCssColorToHex(hexColor)
    const nextColor = new AcCmColor()
    nextColor.setRGBFromCss(normalizedHex)
    return store.setLayerColor(layerName, nextColor)
  }

  showAllLayers(): boolean {
    const store = this.getLayerStore()
    if (!store) {
      return false
    }
    return store.setAllLayersOn()
  }

  hideOtherLayers(keepLayerName?: string): boolean {
    const store = this.getLayerStore()
    if (!store) {
      return false
    }
    if (keepLayerName) {
      return store.isolateSingleLayer(keepLayerName)
    }
    return store.setAllLayersOffExceptCurrent()
  }

  private emitLayers(snapshot: LayersStateSnapshot): void {
    for (const listener of this.layersListeners) {
      listener(snapshot)
    }
  }

  private bindActiveDocumentLayerStore(): void {
    this.detachLayerStoreBindings?.()
    this.detachLayerStoreBindings = null

    const store = this.getLayerStore()
    if (!store) {
      this.emitLayers({ layers: [], currentLayerName: '' })
      return
    }

    const handleChanged = (args: AcApLayerStoreChangedEventArgs): void => {
      this.snapEngine.invalidate()
      this.emitLayers(mapLayerStoreSnapshot(args.layers, args.currentLayerName))
    }

    store.events.changed.addEventListener(handleChanged)
    this.detachLayerStoreBindings = () => {
      store.events.changed.removeEventListener(handleChanged)
    }

    this.snapEngine.invalidate()
    this.emitLayers(mapLayerStoreSnapshot(store.getLayers(), store.getCurrentLayerName()))
  }

  getNavigationMode(): NavigationMode {
    return this.navigationMode
  }

  setNavigationMode(mode: NavigationMode): void {
    this.navigationMode = mode
    this.container.dataset.viewMode = mode
    this.applyNavigationModeToActiveView()
  }

  getActiveTool(): ActiveTool {
    return this.activeTool
  }

  setActiveTool(tool: ActiveTool): void {
    this.activeTool = tool
    this.container.dataset.activeTool = tool
    if (tool === 'measure') {
      this.container.dataset.measureMode = this.measureMode
    } else {
      delete this.container.dataset.measureMode
    }
    this.applyNavigationModeToActiveView()
  }

  getMeasureMode(): MeasureMode {
    return this.measureMode
  }

  setMeasureMode(mode: MeasureMode): void {
    this.measureMode = mode
    if (this.activeTool === 'measure') {
      this.container.dataset.measureMode = mode
    }
  }

  getMeasurementScaleStore(): MeasurementScaleStore {
    return this.measurementScale
  }

  getMeasurementScale(): Readonly<MeasurementScaleState> {
    return this.measurementScale.getState()
  }

  setMeasurementUnit(unit: MeasurementUnit): void {
    this.measurementScale.setUnit(unit)
  }

  calibrateMeasurementScale(
    rawDrawingDistance: number,
    knownRealDistance: number,
    targetUnit: MeasurementUnit
  ): CalibrationResult {
    return this.measurementScale.calibrateFromDistance(
      rawDrawingDistance,
      knownRealDistance,
      targetUnit
    )
  }

  resetMeasurementScale(): void {
    this.measurementScale.reset()
  }

  onMeasurementScaleChange(listener: MeasurementScaleListener): () => void {
    return this.measurementScale.subscribe(listener)
  }

  getTheme(): UiTheme {
    return this.theme
  }

  /**
   * Synchronizes MLightCAD's UI theme (`acedApplyUiTheme`) and WebGL canvas background
   * (`view.backgroundColor`), letting MLightCAD automatically invert ACI-7 foreground
   * entities for optimal contrast in both dark and light modes.
   */
  setTheme(theme: UiTheme): void {
    this.theme = theme
    this.container.dataset.theme = theme
    acedApplyUiTheme(theme, this.container)
    this.applyThemeToActiveView()
  }

  private applyThemeToActiveView(): void {
    const view = this.manager?.curView
    if (!view) {
      return
    }
    try {
      const targetBg = this.theme === 'light' ? CANVAS_BG_LIGHT : CANVAS_BG_DARK
      if (view.backgroundColor !== targetBg) {
        view.backgroundColor = targetBg
      }
      view.isDirty = true
    } catch {
      // Ignore transient states before layout view initializes.
    }
  }

  clientToWorld(clientX: number, clientY: number): WorldCoordinates | null {
    if (!this.hasOpenDocument || !this.manager) {
      return null
    }
    const view = this.manager.curView
    if (!view) {
      return null
    }
    try {
      const canvasPt = view.viewportToCanvas({ x: clientX, y: clientY })
      const worldPt = view.screenToWorld(canvasPt)
      if (!Number.isFinite(worldPt.x) || !Number.isFinite(worldPt.y)) {
        return null
      }
      return { x: worldPt.x, y: worldPt.y }
    } catch {
      return null
    }
  }

  private snapEnabled = true

  setSnapEnabled(enabled: boolean): void {
    this.snapEnabled = enabled
    if (!enabled) {
      this.emitSnap(null)
    }
  }

  isSnapEnabled(): boolean {
    return this.snapEnabled
  }

  /**
   * Resolves the highest-priority snap candidate (`endpoint > center > midpoint`)
   * among visible layers within `tolerancePx` (in screen pixels) of the given client position.
   */
  findSnapPoint(
    clientX: number,
    clientY: number,
    tolerancePx: number = DEFAULT_SNAP_TOLERANCE_PX
  ): SnapMatch | null {
    if (!this.snapEnabled || !this.hasOpenDocument || !this.manager) {
      return null
    }
    const db = this.manager.curDocument?.database
    if (!db) {
      return null
    }

    return this.snapEngine.findSnap({
      database: db,
      layerStore: this.getLayerStore(),
      clientX,
      clientY,
      tolerancePx,
      clientToWorld: (x, y) => this.clientToWorld(x, y),
      worldToContainer: (pt) => this.worldToContainer(pt)
    })
  }

  /**
   * Resolves a screen position to either the exact snapped WCS point (when a candidate
   * is within `tolerancePx`) or the exact cursor WCS point as fallback.
   */
  resolveWorldPoint(
    clientX: number,
    clientY: number,
    tolerancePx: number = DEFAULT_SNAP_TOLERANCE_PX
  ): ResolvedWorldPoint | null {
    if (!this.hasOpenDocument || !this.manager) {
      return null
    }
    if (!this.snapEnabled) {
      const fallback = this.clientToWorld(clientX, clientY)
      return fallback
        ? { snapped: false, point: { x: fallback.x, y: fallback.y }, snap: null }
        : null
    }
    const db = this.manager.curDocument?.database
    if (!db) {
      const fallback = this.clientToWorld(clientX, clientY)
      return fallback
        ? { snapped: false, point: { x: fallback.x, y: fallback.y }, snap: null }
        : null
    }

    return this.snapEngine.resolvePoint({
      database: db,
      layerStore: this.getLayerStore(),
      clientX,
      clientY,
      tolerancePx,
      clientToWorld: (x, y) => this.clientToWorld(x, y),
      worldToContainer: (pt) => this.worldToContainer(pt)
    })
  }

  worldToContainer(point: WorldCoordinates): { x: number; y: number } | null {
    if (!this.hasOpenDocument || !this.manager) {
      return null
    }
    const view = this.manager.curView
    if (!view) {
      return null
    }
    try {
      const canvasPt = view.worldToScreen(point)
      const containerPt = view.canvasToContainer(canvasPt)
      if (!Number.isFinite(containerPt.x) || !Number.isFinite(containerPt.y)) {
        return null
      }
      return { x: containerPt.x, y: containerPt.y }
    } catch {
      return null
    }
  }

  onViewChanged(listener: ViewChangeListener): () => void {
    this.viewChangeListeners.add(listener)
    return () => {
      this.viewChangeListeners.delete(listener)
    }
  }

  private emitViewChanged(): void {
    for (const listener of this.viewChangeListeners) {
      listener()
    }
  }

  /**
   * Frames the entire active drawing inside the visible canvas using MLightCAD's native
   * camera/viewport framing, without modifying any drawing entities.
   * Returns `true` when framing was applied, or `false` when safely ignored (no document,
   * invalid viewport dimensions, or empty/non-finite extents).
   */
  zoomToFit(margin: number = DEFAULT_ZOOM_TO_FIT_MARGIN): boolean {
    if (!this.hasOpenDocument || !this.manager) {
      return false
    }

    const view = this.manager.curView
    if (
      !view ||
      !Number.isFinite(view.width) ||
      !Number.isFinite(view.height) ||
      view.width <= 0 ||
      view.height <= 0
    ) {
      return false
    }

    const safeMargin = Number.isFinite(margin) && margin >= 1 ? margin : DEFAULT_ZOOM_TO_FIT_MARGIN
    const rawExtents = view.getDrawingExtents()

    if (!rawExtents) {
      if (view.isProcessingEntities) {
        view.zoomToFitDrawing()
        return true
      }
      return false
    }

    const safeBox = buildSafeFitBox(rawExtents, safeMargin)
    if (!safeBox) {
      return false
    }

    const fitWidth = Math.max(safeBox.max.x - safeBox.min.x, MIN_ABSOLUTE_EXTENT_SPAN) * safeMargin
    const fitHeight = Math.max(safeBox.max.y - safeBox.min.y, MIN_ABSOLUTE_EXTENT_SPAN) * safeMargin
    const estimatedScale = Math.min(view.width / fitWidth, view.height / fitHeight)
    if (
      !Number.isFinite(estimatedScale) ||
      estimatedScale < MIN_SAFE_CAMERA_SCALE ||
      estimatedScale > MAX_SAFE_CAMERA_SCALE
    ) {
      return false
    }

    view.zoomTo(safeBox, safeMargin)
    return true
  }

  /**
   * Zooms the active viewport around its current center (`factor > 1` zooms in, `< 1` zooms out).
   */
  zoomBy(factor: number): boolean {
    if (!this.hasOpenDocument || !this.manager || !Number.isFinite(factor) || factor <= 0) {
      return false
    }
    const view = this.manager.curView
    if (!view || view.width <= 0 || view.height <= 0) {
      return false
    }
    try {
      const p0 = view.screenToWorld({ x: 0, y: 0 })
      const p1 = view.screenToWorld({ x: view.width, y: view.height })
      if (
        !Number.isFinite(p0.x) ||
        !Number.isFinite(p0.y) ||
        !Number.isFinite(p1.x) ||
        !Number.isFinite(p1.y)
      ) {
        return false
      }
      const cx = (p0.x + p1.x) * 0.5
      const cy = (p0.y + p1.y) * 0.5
      const halfW = (Math.abs(p1.x - p0.x) * 0.5) / factor
      const halfH = (Math.abs(p1.y - p0.y) * 0.5) / factor
      const nextBox = buildSafeFitBox(
        new AcGeBox2d(
          new AcGePoint2d(cx - halfW, cy - halfH),
          new AcGePoint2d(cx + halfW, cy + halfH)
        ),
        1
      )
      if (!nextBox) return false
      view.zoomTo(nextBox, 1)
      this.emitViewChanged()
      return true
    } catch {
      return false
    }
  }

  zoomIn(): boolean {
    return this.zoomBy(1.25)
  }

  zoomOut(): boolean {
    return this.zoomBy(0.8)
  }

  /**
   * Zooms the active viewport to a specific WCS rectangle (used by Zoom Janela / W).
   */
  zoomToWorldBox(p1: WorldCoordinates, p2: WorldCoordinates): boolean {
    if (!this.hasOpenDocument || !this.manager) {
      return false
    }
    const view = this.manager.curView
    if (!view) return false
    const minX = Math.min(p1.x, p2.x)
    const minY = Math.min(p1.y, p2.y)
    const maxX = Math.max(p1.x, p2.x)
    const maxY = Math.max(p1.y, p2.y)
    const box = buildSafeFitBox(
      new AcGeBox2d(new AcGePoint2d(minX, minY), new AcGePoint2d(maxX, maxY)),
      1.04
    )
    if (!box) return false
    view.zoomTo(box, 1.04)
    this.emitViewChanged()
    return true
  }

  /**
   * Centers and zooms the camera around a specific WCS coordinate (e.g. an annotation pin).
   */
  focusWorldPoint(x: number, y: number): boolean {
    if (!this.hasOpenDocument || !this.manager) {
      return false
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return false
    }
    const view = this.manager.curView
    if (!view) {
      return false
    }

    const rawExtents = view.getDrawingExtents()
    let halfSpan = 25
    if (rawExtents) {
      const spanX = Math.abs(rawExtents.max.x - rawExtents.min.x)
      const spanY = Math.abs(rawExtents.max.y - rawExtents.min.y)
      const diag = Math.hypot(spanX, spanY)
      if (Number.isFinite(diag) && diag > 0) {
        halfSpan = Math.max(2, Math.min(diag * 0.16, 250))
      }
    }

    const focusBox = buildSafeFitBox(
      new AcGeBox2d(
        new AcGePoint2d(x - halfSpan, y - halfSpan),
        new AcGePoint2d(x + halfSpan, y + halfSpan)
      ),
      1.1
    )
    if (!focusBox) {
      return false
    }
    view.zoomTo(focusBox, 1.1)
    this.emitViewChanged()
    return true
  }

  /**
   * Exports the active drawing to vector SVG using the lazily registered
   * `@mlightcad/cad-svg-plugin` (`csvg` command).
   * The plugin bundle is fetched on demand on the first SVG export.
   */
  async exportSvg(preferredFileName?: string): Promise<string> {
    if (!this.hasOpenDocument || !this.manager) {
      throw new Error('Nenhum desenho ativo para exportar em SVG.')
    }

    const view = this.manager.curView
    if (view && view.isProcessingEntities) {
      await view.waitUntilIdle(RENDER_IDLE_TIMEOUT_MS)
    }

    await this.manager.executeCommandString(SVG_EXPORT_COMMAND)

    const sourceName =
      preferredFileName ||
      this.manager.curDocument.fileName ||
      this.manager.curDocument.docTitle
    return buildExportFileName(sourceName, 'svg')
  }

  /**
   * Captures a crisp PNG snapshot of the current WebGL viewport by forcing an
   * immediate synchronous render pass right before `canvas.toDataURL('image/png')`
   * so the drawing buffer is populated on the same frame.
   */
  async exportPng(preferredFileName?: string): Promise<string> {
    if (!this.hasOpenDocument || !this.manager) {
      throw new Error('Nenhum desenho ativo para exportar em PNG.')
    }

    const view = this.manager.curView
    const canvas = view?.canvas
    if (!view || !canvas || canvas.width <= 0 || canvas.height <= 0) {
      throw new Error('O viewport WebGL não está pronto para exportação em PNG.')
    }

    if (view.isProcessingEntities) {
      await view.waitUntilIdle(RENDER_IDLE_TIMEOUT_MS)
    }

    const layoutView = view.activeLayoutView
    const scene = view.cadScene
    if (layoutView && scene) {
      const needsSecondPass = layoutView.render(scene)
      if (needsSecondPass) {
        layoutView.render(scene)
      }
    } else {
      view.renderer.internalRenderer.render(view.internalScene, view.internalCamera)
    }

    const dataUrl = canvas.toDataURL('image/png')
    if (!dataUrl || !dataUrl.startsWith('data:image/png') || dataUrl.length <= 'data:image/png;base64,'.length) {
      throw new Error('Não foi possível capturar a imagem PNG do canvas WebGL.')
    }

    const sourceName =
      preferredFileName ||
      this.manager.curDocument.fileName ||
      this.manager.curDocument.docTitle
    const downloadName = buildExportFileName(sourceName, 'png')
    triggerBrowserDownload(dataUrl, downloadName)
    return downloadName
  }

  onCoordinatesChange(listener: CoordinatesListener): () => void {
    this.coordinateListeners.add(listener)
    return () => {
      this.coordinateListeners.delete(listener)
    }
  }

  onSnapChange(listener: SnapChangeListener): () => void {
    this.snapListeners.add(listener)
    return () => {
      this.snapListeners.delete(listener)
    }
  }

  private emitSnap(result: SnapResult | null): void {
    for (const listener of this.snapListeners) {
      listener(result)
    }
  }

  onProgress(listener: LoadProgressListener): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  onError(listener: ViewerErrorListener): () => void {
    this.errorListeners.add(listener)
    return () => {
      this.errorListeners.delete(listener)
    }
  }

  onContextRestored(listener: ContextRestoredListener): () => void {
    this.contextRestoredListeners.add(listener)
    return () => {
      this.contextRestoredListeners.delete(listener)
    }
  }

  private emitError(error: CadViewerError): void {
    for (const listener of this.errorListeners) {
      listener(error)
    }
  }

  private emitContextRestored(): void {
    for (const listener of this.contextRestoredListeners) {
      listener()
    }
  }

  private emitCoordinates(coords: WorldCoordinates | null): void {
    for (const listener of this.coordinateListeners) {
      listener(coords)
    }
  }

  private emitProgress(
    progress: CadLoadProgress,
    callListener?: (progress: CadLoadProgress) => void
  ): void {
    callListener?.(progress)
    for (const listener of this.progressListeners) {
      listener(progress)
    }
  }

  private applyNavigationModeToActiveView(): void {
    const view = this.manager?.curView
    if (!view) {
      return
    }

    try {
      if (this.activeTool === 'measure') {
        // Keep left-drag pan + wheel zoom available while suspending entity click/box selection.
        view.entitySelectionEnabled = false
        view.mode = AcEdViewMode.PAN
      } else {
        view.entitySelectionEnabled = true
        view.mode = toAcEdViewMode(this.navigationMode)
      }
      view.canvas.style.touchAction = 'none'
    } catch {
      // Layout view may not be bound yet during intermediate transitions.
    }
  }

  private bindViewInteractions(manager: AcApDocManager): void {
    this.detachViewBindings?.()

    const view = manager.curView
    const canvas = view.canvas
    canvas.style.touchAction = 'none'

    const handleMouseMove = (args: AcEdMouseEventArgs): void => {
      if (!this.hasOpenDocument) {
        return
      }
      if (isPointerDragging) {
        if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
          this.emitCoordinates({ x: args.x, y: args.y })
        }
        return
      }
      if (lastPointerClient !== null) {
        const resolved = this.resolveWorldPoint(lastPointerClient.x, lastPointerClient.y)
        if (resolved) {
          this.emitSnap(resolved)
          this.emitCoordinates({ x: resolved.point.x, y: resolved.point.y })
          return
        }
      }
      this.emitSnap(null)
      if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
        this.emitCoordinates({ x: args.x, y: args.y })
      } else {
        this.emitCoordinates(null)
      }
    }

    const applyAdaptivePixelRatio = (isInteracting: boolean): void => {
      try {
        const internalRenderer = view.renderer?.internalRenderer
        if (!internalRenderer || typeof internalRenderer.setPixelRatio !== 'function') return
        if (isTouchCadDevice()) {
          internalRenderer.setPixelRatio(1)
          return
        }
        const highPerf = shouldUseHighPerformanceMode(this.currentFileSizeBytes)
        if (isInteracting) {
          internalRenderer.setPixelRatio(1)
        } else if (highPerf) {
          internalRenderer.setPixelRatio(1)
        } else {
          internalRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
        }
      } catch {
        // Ignora caso o renderer interno não esteja pronto
      }
    }

    const schedulePixelRatioRestore = (): void => {
      if (this.pixelRatioRestoreTimer !== null) {
        window.clearTimeout(this.pixelRatioRestoreTimer)
      }
      this.pixelRatioRestoreTimer = window.setTimeout(() => {
        this.pixelRatioRestoreTimer = null
        applyAdaptivePixelRatio(false)
        try {
          view.isDirty = true
        } catch {
          // ignore
        }
      }, 150)
    }

    const applyLargeFileLodCulling = (): void => {
      const perf = getPerformanceSettings()
      const shouldCull =
        this.hasOpenDocument &&
        perf.simplifyLargeFiles &&
        (shouldUseHighPerformanceMode(this.currentFileSizeBytes) ||
          this.currentFileSizeBytes > 50 * 1024 * 1024)
      const rootScene = view.internalScene as unknown as InternalSceneNode | undefined
      if (!rootScene || typeof rootScene.traverse !== 'function') return

      let worldUnitsPerPixel = 0
      try {
        const w0 = view.screenToWorld({ x: 0, y: 0 })
        const w1 = view.screenToWorld({ x: 100, y: 0 })
        worldUnitsPerPixel = Math.hypot(w1.x - w0.x, w1.y - w0.y) / 100
      } catch {
        return
      }
      if (!Number.isFinite(worldUnitsPerPixel) || worldUnitsPerPixel <= 0) return

      const minWorldRadius = worldUnitsPerPixel * 1.8
      let changed = false
      rootScene.traverse((node) => {
        if (!node.geometry) return
        const ud = (node.userData ??= {})
        const wasHiddenByLod = ud.__acLodHidden === true
        if (!shouldCull) {
          if (wasHiddenByLod) {
            node.visible = true
            ud.__acLodHidden = false
            changed = true
          }
          return
        }
        if (!node.geometry.boundingSphere && typeof node.geometry.computeBoundingSphere === 'function') {
          node.geometry.computeBoundingSphere()
        }
        const radius = node.geometry.boundingSphere?.radius ?? 0
        const isHatch = typeof node.name === 'string' && /hatch/i.test(node.name)
        const threshold = isHatch ? minWorldRadius * 2.5 : minWorldRadius
        if (radius > 0 && radius < threshold) {
          if (node.visible) {
            node.visible = false
            ud.__acLodHidden = true
            changed = true
          }
        } else if (wasHiddenByLod) {
          node.visible = true
          ud.__acLodHidden = false
          changed = true
        }
      })
      if (changed) {
        view.isDirty = true
      }
    }

    const scheduleLodCulling = (): void => {
      if (this.lodUpdateTimer !== null) {
        window.clearTimeout(this.lodUpdateTimer)
      }
      this.lodUpdateTimer = window.setTimeout(() => {
        this.lodUpdateTimer = null
        applyLargeFileLodCulling()
      }, 120)
    }

    // Aplica pixelRatio = 1 imediatamente em tablets/celulares
    applyAdaptivePixelRatio(false)

    const handleCanvasWheelPerf = (): void => {
      if (!this.hasOpenDocument) return
      applyAdaptivePixelRatio(true)
      schedulePixelRatioRestore()
      scheduleLodCulling()
    }

    const handleViewChanged = (): void => {
      this.emitViewChanged()
      if (this.hasOpenDocument) {
        scheduleLodCulling()
      }
      if (!this.hasOpenDocument || !view.hasCursorPos) {
        return
      }
      if (!isPointerDragging && lastPointerClient !== null) {
        const resolved = this.resolveWorldPoint(lastPointerClient.x, lastPointerClient.y)
        if (resolved) {
          this.emitSnap(resolved)
          this.emitCoordinates({ x: resolved.point.x, y: resolved.point.y })
          return
        }
      }
      try {
        const wcs = view.screenToWorld(view.curMousePos)
        if (Number.isFinite(wcs.x) && Number.isFinite(wcs.y)) {
          this.emitCoordinates({ x: wcs.x, y: wcs.y })
        }
      } catch {
        // Ignore transient camera states during layout switching.
      }
    }

    const handleViewResize = (): void => {
      this.emitViewChanged()
    }

    const handlePointerLeave = (): void => {
      lastPointerClient = null
      isPointerDragging = false
      this.emitSnap(null)
      this.emitCoordinates(null)
    }

    let lastPointerClient: { x: number; y: number } | null = null
    let isPointerDragging = false

    const handleCanvasPointerMove = (event: PointerEvent): void => {
      if (!this.hasOpenDocument) {
        return
      }
      lastPointerClient = { x: event.clientX, y: event.clientY }
      if (event.buttons !== 0) {
        if (!isPointerDragging) {
          isPointerDragging = true
          this.emitSnap(null)
        }
        applyAdaptivePixelRatio(true)
        schedulePixelRatioRestore()
        return
      }
      isPointerDragging = false
      const resolved = this.resolveWorldPoint(event.clientX, event.clientY)
      if (resolved) {
        this.emitSnap(resolved)
        this.emitCoordinates({ x: resolved.point.x, y: resolved.point.y })
      } else {
        this.emitSnap(null)
      }
    }

    const handleCanvasPointerDownGlobal = (): void => {
      isPointerDragging = false
    }

    const handleCanvasPointerUpGlobal = (event: PointerEvent): void => {
      isPointerDragging = false
      schedulePixelRatioRestore()
      if (this.hasOpenDocument) {
        lastPointerClient = { x: event.clientX, y: event.clientY }
      }
    }

    const handleDocumentActivated = (): void => {
      this.applyNavigationModeToActiveView()
      this.applyThemeToActiveView()
      if (this.hasOpenDocument) {
        this.bindActiveDocumentLayerStore()
        this.scheduleSelectionSync()
      }
    }

    const handleSelectionChanged = (): void => {
      if (!this.hasOpenDocument) {
        return
      }
      this.scheduleSelectionSync()
    }

    // In PAN mode, left-drag pans via OrbitControls; a clean click (< 5px travel) picks
    // entities via native `view.pick()` so users can inspect properties without mode friction.
    const CLICK_DRAG_THRESHOLD_PX = 5
    let panClickStartX: number | null = null
    let panClickStartY: number | null = null

    const handlePanPointerDown = (event: PointerEvent): void => {
      if (
        !this.hasOpenDocument ||
        this.activeTool !== 'none' ||
        this.navigationMode !== 'pan' ||
        event.button !== 0 ||
        !event.isPrimary ||
        view.editor.isActive
      ) {
        panClickStartX = null
        panClickStartY = null
        return
      }
      panClickStartX = event.clientX
      panClickStartY = event.clientY
    }

    const handlePanPointerUp = (event: PointerEvent): void => {
      if (
        panClickStartX === null ||
        panClickStartY === null ||
        !this.hasOpenDocument ||
        this.activeTool !== 'none' ||
        this.navigationMode !== 'pan' ||
        event.button !== 0 ||
        view.editor.isActive
      ) {
        panClickStartX = null
        panClickStartY = null
        return
      }

      const travel = Math.hypot(event.clientX - panClickStartX, event.clientY - panClickStartY)
      panClickStartX = null
      panClickStartY = null

      if (travel > CLICK_DRAG_THRESHOLD_PX) {
        return
      }

      try {
        const canvasPt = view.viewportToCanvas({ x: event.clientX, y: event.clientY })
        const worldPt = view.screenToWorld(canvasPt)
        const hits = view.pick(worldPt, undefined, true)
        const topHitId = hits[0]?.id

        if (!topHitId) {
          if (view.selectionSet.count > 0) {
            view.selectionSet.clear()
          }
          return
        }

        if (event.shiftKey) {
          if (view.selectionSet.has(topHitId)) {
            view.selectionSet.delete(topHitId)
          } else {
            view.selectionSet.add(topHitId)
          }
        } else {
          view.selectionSet.clear()
          view.selectionSet.add(topHitId)
        }
      } catch {
        // Ignore transient pick errors during camera transitions.
      }
    }

    let isCadContextLost = false
    let isCadPageHidden = document.hidden
    let contextLostGraceTimer: number | null = null

    const clearContextLostGraceTimer = (): void => {
      if (contextLostGraceTimer !== null) {
        window.clearTimeout(contextLostGraceTimer)
        contextLostGraceTimer = null
      }
    }

    const requestCadRender = (): void => {
      if (isCadContextLost || isCadPageHidden || this.isReleasingContext) {
        return
      }
      try {
        view.isDirty = true
        const internalRenderer = view.renderer?.internalRenderer
        if (internalRenderer && view.internalScene && view.internalCamera) {
          internalRenderer.render(view.internalScene, view.internalCamera)
        }
      } catch {
        // Ignora erro transitório se a cena ainda não estiver montada
      }
    }

    const handleWebglContextLost = (event: Event): void => {
      event.preventDefault()
      isCadContextLost = true
      clearContextLostGraceTimer()
      if (this.pixelRatioRestoreTimer !== null) {
        window.clearTimeout(this.pixelRatioRestoreTimer)
        this.pixelRatioRestoreTimer = null
      }
      if (this.lodUpdateTimer !== null) {
        window.clearTimeout(this.lodUpdateTimer)
        this.lodUpdateTimer = null
      }
      // Ignora avisos enquanto a aba está suspensa/oculta (ex.: tela bloqueada no tablet)
      if (this.isReleasingContext || document.hidden || this.container.offsetParent === null) {
        return
      }
      clearContextLostGraceTimer()
      // Só exibe erro se o contexto não for restaurado pelo navegador após 4s com a aba visível
      contextLostGraceTimer = window.setTimeout(() => {
        contextLostGraceTimer = null
        if (isCadContextLost && !document.hidden && !this.isReleasingContext) {
          this.emitError(
            createCadError(
              'WEBGL_CONTEXT_LOST',
              {},
              new Error('Contexto WebGL perdido e não restaurado automaticamente.')
            )
          )
        }
      }, 4000)
    }

    const handleWebglContextRestored = (): void => {
      isCadContextLost = false
      clearContextLostGraceTimer()
      if (this.isReleasingContext || this.isReloadingCanvas) {
        return
      }
      // Apenas redesenha a cena já existente em memória, sem abrir o loader nem reprocessar o arquivo
      applyAdaptivePixelRatio(false)
      requestCadRender()
    }

    const handleVisibilityChange = (): void => {
      isCadPageHidden = document.hidden
      if (isCadPageHidden) {
        clearContextLostGraceTimer()
      if (this.pixelRatioRestoreTimer !== null) {
          window.clearTimeout(this.pixelRatioRestoreTimer)
          this.pixelRatioRestoreTimer = null
        }
        if (this.lodUpdateTimer !== null) {
          window.clearTimeout(this.lodUpdateTimer)
          this.lodUpdateTimer = null
        }
        return
      }
      // Ao voltar do segundo plano, apenas retoma a renderização sem recarregar o arquivo
      if (!isCadContextLost && this.hasOpenDocument) {
        applyAdaptivePixelRatio(false)
        requestCadRender()
      }
    }

    view.events.mouseMove.addEventListener(handleMouseMove)
    view.events.viewChanged.addEventListener(handleViewChanged)
    view.events.viewResize.addEventListener(handleViewResize)
    view.selectionSet.events.selectionAdded.addEventListener(handleSelectionChanged)
    view.selectionSet.events.selectionRemoved.addEventListener(handleSelectionChanged)
    manager.events.documentActivated.addEventListener(handleDocumentActivated)
    canvas.addEventListener('mouseleave', handlePointerLeave)
    canvas.addEventListener('pointercancel', handlePointerLeave)
    canvas.addEventListener('pointermove', handleCanvasPointerMove)
    canvas.addEventListener('pointerdown', handleCanvasPointerDownGlobal)
    canvas.addEventListener('pointerup', handleCanvasPointerUpGlobal)
    canvas.addEventListener('pointerdown', handlePanPointerDown)
    canvas.addEventListener('pointerup', handlePanPointerUp)
    canvas.addEventListener('wheel', handleCanvasWheelPerf, { passive: true })
    canvas.addEventListener('webglcontextlost', handleWebglContextLost, false)
    canvas.addEventListener('webglcontextrestored', handleWebglContextRestored, false)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    this.container.addEventListener('pointerleave', handlePointerLeave)

    this.detachViewBindings = () => {
      clearContextLostGraceTimer()
      if (this.pixelRatioRestoreTimer !== null) {
        window.clearTimeout(this.pixelRatioRestoreTimer)
        this.pixelRatioRestoreTimer = null
      }
      if (this.lodUpdateTimer !== null) {
        window.clearTimeout(this.lodUpdateTimer)
        this.lodUpdateTimer = null
      }
      view.events.mouseMove.removeEventListener(handleMouseMove)
      view.events.viewChanged.removeEventListener(handleViewChanged)
      view.events.viewResize.removeEventListener(handleViewResize)
      view.selectionSet.events.selectionAdded.removeEventListener(handleSelectionChanged)
      view.selectionSet.events.selectionRemoved.removeEventListener(handleSelectionChanged)
      manager.events.documentActivated.removeEventListener(handleDocumentActivated)
      canvas.removeEventListener('mouseleave', handlePointerLeave)
      canvas.removeEventListener('pointercancel', handlePointerLeave)
      canvas.removeEventListener('pointermove', handleCanvasPointerMove)
      canvas.removeEventListener('pointerdown', handleCanvasPointerDownGlobal)
      canvas.removeEventListener('pointerup', handleCanvasPointerUpGlobal)
      canvas.removeEventListener('pointerdown', handlePanPointerDown)
      canvas.removeEventListener('pointerup', handlePanPointerUp)
      canvas.removeEventListener('wheel', handleCanvasWheelPerf)
      canvas.removeEventListener('webglcontextlost', handleWebglContextLost)
      canvas.removeEventListener('webglcontextrestored', handleWebglContextRestored)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      this.container.removeEventListener('pointerleave', handlePointerLeave)
    }
  }

  async ensureInitialized(): Promise<AcApDocManager> {
    if (this.manager) {
      return this.manager
    }
    if (this.initPromise) {
      return this.initPromise
    }

    this.initPromise = this.initializeManager()
    try {
      this.manager = await this.initPromise
      return this.manager
    } catch (error) {
      this.initPromise = null
      throw error
    }
  }

  private async initializeManager(): Promise<AcApDocManager> {
    const workerUrls = getCadWorkerUrls()
    const webworkerFileUrls: AcApWebworkerFiles = {
      dwgParser: workerUrls.dwgParser,
      mtextRender: workerUrls.mtextRender
    }

    // Strict order: register DWG and native DXF converters BEFORE instantiating AcApDocManager.
    registerCadConverters(workerUrls.dwgParser)

    // Hide built-in command line / coordinate chrome so it never overlaps our custom WCS HUD.
    AcApSettingManager.instance.set('isShowCommandLine', false, { persist: false })
    AcApSettingManager.instance.set('isShowCoordinate', false, { persist: false })

    // Garante estritamente 1 única instância WebGL ativa: destrói qualquer instância/canvas anterior antes de criar uma nova
    const existingInstance = AcApDocManager.tryGetInstance()
    if (existingInstance) {
      this.loseCanvasesInContainer()
      await existingInstance.destroy().catch(() => {})
      this.container.innerHTML = ''
    } else if (this.container.querySelector('canvas')) {
      this.loseCanvasesInContainer()
      this.container.innerHTML = ''
    }

    const manager = AcApDocManager.createInstance({
      container: this.container,
      autoResize: true,
      webworkerFileUrls,
      checkWorkersOnInit: true,
      simpleUi: false,
      builtinOpenFileDialog: false
    })

    if (!manager) {
      throw createCadError(
        'UNKNOWN_ERROR',
        {},
        new Error('Não foi possível inicializar a instância do AcApDocManager.')
      )
    }

    let workersReady = false
    try {
      workersReady = await manager.areWorkersReady()
    } catch (error) {
      throw classifyCadError(error, {
        openErrorCode: 'worker_error',
        openErrorMessage: `Falha ao verificar Web Workers (${workerUrls.dwgParser}, ${workerUrls.mtextRender}).`
      })
    }

    if (!workersReady) {
      throw createCadError(
        'WORKER_UNAVAILABLE',
        {
          openErrorCode: 'worker_error',
          openErrorMessage: `Os Web Workers do MLightCAD não responderam (${workerUrls.dwgParser}, ${workerUrls.mtextRender}).`
        },
        new Error(
          `Os Web Workers do MLightCAD não responderam (${workerUrls.dwgParser}, ${workerUrls.mtextRender}). Verifique se o build/servidor está servindo assets/.`
        )
      )
    }

    this.registerLazySvgPlugin(manager)
    this.bindViewInteractions(manager)
    this.applyNavigationModeToActiveView()
    acedApplyUiTheme(this.theme, this.container)
    this.applyThemeToActiveView()
    this.container.dataset.cadEngine = 'ready'
    return manager
  }

  private registerLazySvgPlugin(manager: AcApDocManager): void {
    const pluginManager = manager.pluginManager
    if (
      pluginManager.isPluginLoaded(SVG_PLUGIN_NAME) ||
      pluginManager.isLazyPluginTrigger(SVG_EXPORT_COMMAND)
    ) {
      return
    }

    pluginManager.registerLazyPlugin({
      name: SVG_PLUGIN_NAME,
      triggers: [SVG_EXPORT_COMMAND],
      loader: async () => {
        const { createSvgPlugin } = await import('@mlightcad/cad-svg-plugin')
        return createSvgPlugin()
      }
    })
  }

  async openDwgFile(
    file: File,
    options: OpenCadOptions = {}
  ): Promise<OpenedDrawingResult> {
    return this.openCadFile(file, options)
  }

  private async restorePreviousDrawing(manager: AcApDocManager): Promise<void> {
    const previous = this.lastValidDrawing
    if (!previous) {
      return
    }
    try {
      const restored = await manager.openDocument(
        previous.fileName,
        toOwnedArrayBuffer(previous.content),
        {
          mode: AcEdOpenMode.Read,
          openViewMode: AcApOpenViewMode.Extents
        }
      )
      if (restored) {
        const view = manager.curView
        if (view && view.isProcessingEntities) {
          await view.waitUntilIdle(RENDER_IDLE_TIMEOUT_MS)
        }
        this.hasOpenDocument = true
        this.applyNavigationModeToActiveView()
        this.applyThemeToActiveView()
        this.bindActiveDocumentLayerStore()
      }
    } catch (restoreError) {
      console.error('[AC CAD Viewer] Falha ao restaurar desenho anterior:', restoreError)
    }
  }

  async openCadFile(
    file: File,
    options: OpenCadOptions = {}
  ): Promise<OpenedDrawingResult> {
    const validation = validateCadFile(file)
    if (!validation.valid) {
      throw createCadError(
        validation.category ?? 'CORRUPT_FILE',
        { fileName: file.name, openErrorMessage: validation.reason },
        new Error(validation.reason)
      )
    }

    const format = validation.format
    const formatLabel = format.toUpperCase()
    const onProgress = options.onProgress
    const needsInit = this.manager === null

    if (format === 'dxf') {
      registerDxfConverter()
    }

    if (needsInit) {
      this.emitProgress(
        {
          stage: 'init-wasm',
          message:
            format === 'dxf'
              ? 'Inicializando visualizador CAD e parser DXF nativo...'
              : 'Carregando motor WASM e Web Workers...',
          percentage: null
        },
        onProgress
      )
      // Yield one frame so the busy overlay paints before heavy WebGL/worker setup starts.
      await yieldAnimationFrame()
    }

    const totalStart = performance.now()
    const manager = await this.ensureInitialized()

    this.emitProgress(
      {
        stage: 'read-file',
        message: `Lendo arquivo ${formatLabel}...`,
        percentage: 8
      },
      onProgress
    )

    let rawBuffer: ArrayBuffer
    try {
      rawBuffer = await file.arrayBuffer()
    } catch (readError) {
      throw classifyCadError(readError, { fileName: file.name, format })
    }

    const bytes = new Uint8Array(rawBuffer)
    if (bytes.byteLength === 0) {
      throw createCadError(
        'CORRUPT_FILE',
        { fileName: file.name, format, openErrorMessage: 'Arquivo vazio (0 bytes).' },
        new Error(`O arquivo "${file.name}" está vazio (0 bytes) e não pode ser aberto.`)
      )
    }

    const contentValidation = validateCadFileContent(bytes, file.name, format)
    if (!contentValidation.valid) {
      throw createCadError(
        contentValidation.category,
        { fileName: file.name, format, openErrorMessage: contentValidation.reason },
        new Error(contentValidation.reason)
      )
    }

    this.currentFileSizeBytes = file.size
    // Yield periódico para a UI pintar a barra de progresso antes do parsing/conversão pesada
    await yieldToUi()

    // Uma única cópia para o worker (que pode transferir/desanexar o buffer);
    // rawBuffer fica como único backup reutilizado em lastValidDrawing após sucesso.
    const contentForWorker = rawBuffer.slice(0)
    const stagedDrawing: StoredValidDrawing = {
      fileName: file.name,
      content: rawBuffer,
      format
    }
    this.lastAttemptedDrawing = stagedDrawing
    let peakPercentage = 12
    let openErrorCode: AcDbOpenDatabaseErrorCode | undefined
    let openErrorMessage: string | undefined

    const handleNativeProgress = (event: AcDbProgressdEventArgs): void => {
      const mapped = mapNativeProgress(event, peakPercentage)
      if (mapped.percentage !== null) {
        peakPercentage = Math.max(peakPercentage, mapped.percentage)
      }
      this.emitProgress(mapped, onProgress)
    }

    const handleOpenFailed = (payload: FailedOpenEventPayload): void => {
      if (payload.errorCode) {
        openErrorCode = payload.errorCode
      }
      if (payload.errorMessage) {
        openErrorMessage = payload.errorMessage
      }
    }

    this.emitProgress(
      {
        stage: 'parse-convert',
        message: `Lendo e convertendo arquivo ${formatLabel}...`,
        percentage: peakPercentage
      },
      onProgress
    )

    const hadValidDocumentBefore = this.hasOpenDocument && this.lastValidDrawing !== null

    eventBus.on('open-file-progress', handleNativeProgress)
    eventBus.on('failed-to-open-file', handleOpenFailed)
    try {
      if (manager.curView && manager.curView.selectionSet.count > 0) {
        manager.curView.selectionSet.clear()
      }

      const parseStart = performance.now()
      const opened = await manager.openDocument(file.name, contentForWorker, {
        mode: AcEdOpenMode.Read,
        openViewMode: AcApOpenViewMode.Extents
      })
      const parseMs = performance.now() - parseStart

      if (!opened) {
        const dbOpenError = manager.curDocument?.database?.lastOpenError
        const resolvedCode = openErrorCode ?? dbOpenError?.code
        const resolvedMessage = openErrorMessage ?? dbOpenError?.message
        throw classifyCadError(
          dbOpenError ?? new Error(resolvedMessage || `Não foi possível abrir o arquivo "${file.name}".`),
          {
            fileName: file.name,
            format,
            openErrorCode: resolvedCode,
            openErrorMessage: resolvedMessage
          }
        )
      }

      this.emitProgress(
        {
          stage: 'render',
          message: 'Renderizando desenho...',
          percentage: Math.max(peakPercentage, 95)
        },
        onProgress
      )

      const renderStart = performance.now()
      const view = manager.curView
      if (view && view.isProcessingEntities) {
        await view.waitUntilIdle(RENDER_IDLE_TIMEOUT_MS)
      }

      this.hasOpenDocument = true
      this.snapEngine.invalidate()
      this.measurementScale.reset()
      this.lastValidDrawing = stagedDrawing
      this.lastAttemptedDrawing = null
      this.applyNavigationModeToActiveView()
      this.applyThemeToActiveView()
      this.bindActiveDocumentLayerStore()
      if (view && view.selectionSet.count > 0) {
        view.selectionSet.clear()
      }
      this.emitSelection({ kind: 'empty' })
      this.emitSnap(null)
      this.emitCoordinates(null)

      await yieldAnimationFrame()
      const renderMs = performance.now() - renderStart
      logDevPerfMetrics('CAD openCadFile', {
        file: file.name,
        format,
        sizeKb: Math.round(file.size / 1024),
        parseMs,
        renderMs,
        totalMs: performance.now() - totalStart
      })
      this.emitProgress(
        {
          stage: 'complete',
          message: 'Desenho pronto.',
          percentage: 100
        },
        onProgress
      )

      const layerSnapshot = this.getLayersSnapshot()
      return {
        fileName: file.name,
        sizeBytes: file.size,
        format,
        layerCount:
          layerSnapshot.layers.length > 0
            ? layerSnapshot.layers.length
            : countDatabaseLayers(manager)
      }
    } catch (error) {
      const classified = classifyCadError(error, {
        fileName: file.name,
        format,
        openErrorCode,
        openErrorMessage
      })

      if (hadValidDocumentBefore) {
        await this.restorePreviousDrawing(manager)
      }

      throw classified
    } finally {
      eventBus.off('open-file-progress', handleNativeProgress)
      eventBus.off('failed-to-open-file', handleOpenFailed)
    }
  }

  private isReleasingContext = false
  private isReloadingCanvas = false
  private lastAttemptedDrawing: StoredValidDrawing | null = null

  private loseCanvasesInContainer(): void {
    const canvases = this.container.querySelectorAll('canvas')
    canvases.forEach((c) => {
      try {
        const gl = c.getContext('webgl2') ?? c.getContext('webgl')
        gl?.getExtension('WEBGL_lose_context')?.loseContext()
      } catch {
        // Ignora caso o contexto já esteja perdido
      }
    })
  }

  /**
   * Libera explicitamente o contexto WebGL do @mlightcad (ex.: antes de montar
   * o comparador ou BIM na mesma aba), preservando listeners e a referência do
   * desenho atual para re-hidratação futura sem acúmulo de contextos WebGL.
   */
  async releaseWebglContext(): Promise<void> {
    const strayInstance = AcApDocManager.tryGetInstance()
    if (!this.manager && !this.initPromise && !strayInstance && !this.container.querySelector('canvas')) {
      return
    }
    this.isReleasingContext = true
    try {
      this.detachLayerStoreBindings?.()
      this.detachLayerStoreBindings = null
      this.detachViewBindings?.()
      this.detachViewBindings = null

      const instance = this.manager ?? strayInstance
      if (instance?.curView) {
        disposeInternalThreeScene(instance.curView.internalScene)
      }
      this.manager = null
      this.initPromise = null
      delete this.container.dataset.cadEngine

      this.loseCanvasesInContainer()
      if (instance) {
        await instance.destroy().catch(() => {})
      }
      this.container.innerHTML = ''
    } finally {
      this.isReleasingContext = false
    }
  }

  /**
   * Reinicializa o contexto WebGL do visualizador e reaplica automaticamente o
   * desenho atual guardado em memória (ação do botão "Recarregar Canvas" ou webglcontextrestored).
   */
  async reloadCanvas(): Promise<OpenedDrawingResult | null> {
    if (this.isReloadingCanvas) {
      return null
    }
    this.isReloadingCanvas = true
    try {
      const target = this.lastValidDrawing ?? this.lastAttemptedDrawing
      await this.releaseWebglContext()
      const manager = await this.ensureInitialized()
      if (target) {
        const file = new File([target.content.slice(0)], target.fileName)
        const opened = await this.openCadFile(file)
        this.emitContextRestored()
        return opened
      }
      this.applyThemeToActiveView()
      if (manager.curView) {
        manager.curView.isDirty = true
      }
      this.emitContextRestored()
      return null
    } finally {
      this.isReloadingCanvas = false
    }
  }

  async dispose(): Promise<void> {
    this.lastAttemptedDrawing = null
    this.loseCanvasesInContainer()
    this.detachLayerStoreBindings?.()
    this.detachLayerStoreBindings = null
    this.detachViewBindings?.()
    this.detachViewBindings = null
    this.hasOpenDocument = false
    this.lastValidDrawing = null
    this.snapEngine.invalidate()
    this.measurementScale.reset()
    this.emitSnap(null)
    this.emitCoordinates(null)
    this.emitLayers({ layers: [], currentLayerName: '' })
    this.emitSelection({ kind: 'empty' })
    this.coordinateListeners.clear()
    this.snapListeners.clear()
    this.progressListeners.clear()
    this.layersListeners.clear()
    this.selectionListeners.clear()
    this.viewChangeListeners.clear()
    this.errorListeners.clear()
    this.contextRestoredListeners.clear()

    const instance = this.manager
    if (instance?.curView) {
      disposeInternalThreeScene(instance.curView.internalScene)
    }
    this.manager = null
    this.initPromise = null
    delete this.container.dataset.cadEngine
    delete this.container.dataset.viewMode
    delete this.container.dataset.activeTool
    delete this.container.dataset.measureMode

    if (instance) {
      await instance.destroy()
    }
  }
}
