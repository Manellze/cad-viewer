/**
 * bimViewer.ts — Visualizador 3D BIM/IFC com Three.js carregado sob demanda.
 *
 * Recursos:
 *  - Orbitar, pan e zoom com o mouse (sem dependências externas extras)
 *  - Vistas: Perspectiva, Planta/Topo, Frontal, Lateral e Enquadramento total
 *  - Plano de corte interativo por eixo (X / Y / Z), posição (0–100%), ligar/desligar e inverter direção
 *  - Destaque e isolamento de elementos por expressID (integração com quantitativo IFC)
 *  - Seleção de elemento 3D via Raycaster
 */

import type * as ThreeTypes from 'three'
import type { IfcMeshGeometryData } from './ifcParser'
import {
  getNetworkEquipmentMeta,
  type BimNetworkMarkupItem
} from './networkMarkupTypes'

export type BimViewPreset = 'perspective' | 'top' | 'front' | 'side' | 'fit'
export type ClipAxis = 'x' | 'y' | 'z'
export type BimNavigationMode = 'orbit' | 'walk'
export type BimEyeHeightPreset = 1.7 | 1.15 | 0.85
export type BimMeasureMode = 'off' | 'distance' | 'area'

export interface BimMeasurePoint {
  x: number
  y: number
  z: number
}

export interface BimMeasureState {
  mode: BimMeasureMode
  points: BimMeasurePoint[]
  segmentLengthsM: number[]
  totalDistanceM: number
  liveSegmentM: number | null
  areaClosed: boolean
  areaM2: number | null
  perimeterM: number | null
}

export interface BimWalkCameraSnapshot {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  eyeHeightM: BimEyeHeightPreset
  hitX?: number | null
  hitY?: number | null
  hitZ?: number | null
}

export interface BimCameraPersistState {
  navMode: BimNavigationMode
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  eyeHeightM: BimEyeHeightPreset
  targetX: number
  targetY: number
  targetZ: number
  radius: number
  theta: number
  phi: number
}

export interface BimAnnotationPin {
  id: string
  number: number
  x: number
  y: number
  z: number
  status: 'open' | 'in_progress' | 'resolved'
}

export interface BimWalkStatus {
  mode: BimNavigationMode
  elevationM: number
  eyeHeightM: BimEyeHeightPreset
  noclip: boolean
  xrayActive: boolean
}

export function encodeBimCameraSnapshot(snap: BimWalkCameraSnapshot): string {
  const f = (n: number) => (Number.isFinite(n) ? n.toFixed(3) : '0')
  const base = `BIM3D:${f(snap.x)},${f(snap.y)},${f(snap.z)},${f(snap.yaw)},${f(snap.pitch)},${snap.eyeHeightM.toFixed(2)}`
  if (
    typeof snap.hitX === 'number' &&
    typeof snap.hitY === 'number' &&
    typeof snap.hitZ === 'number' &&
    Number.isFinite(snap.hitX) &&
    Number.isFinite(snap.hitY) &&
    Number.isFinite(snap.hitZ)
  ) {
    return `${base},${f(snap.hitX)},${f(snap.hitY)},${f(snap.hitZ)}`
  }
  return base
}

export function parseBimCameraSnapshot(
  layerName: string | null | undefined
): BimWalkCameraSnapshot | null {
  if (!layerName || !layerName.startsWith('BIM3D:')) return null
  const parts = layerName.slice(6).split(',').map((s) => Number.parseFloat(s.trim()))
  if (parts.length < 5 || parts.slice(0, 5).some((n) => !Number.isFinite(n))) {
    return null
  }
  const rawEye = parts[5]
  const eyeHeightM: BimEyeHeightPreset =
    rawEye !== undefined && Math.abs(rawEye - 0.85) < 0.08
      ? 0.85
      : rawEye !== undefined && Math.abs(rawEye - 1.15) < 0.08
        ? 1.15
        : 1.7
  const hasHit =
    parts.length >= 9 &&
    Number.isFinite(parts[6]) &&
    Number.isFinite(parts[7]) &&
    Number.isFinite(parts[8])
  return {
    x: parts[0],
    y: parts[1],
    z: parts[2],
    yaw: parts[3],
    pitch: Math.max(-1.42, Math.min(1.42, parts[4])),
    eyeHeightM,
    hitX: hasHit ? parts[6] : null,
    hitY: hasHit ? parts[7] : null,
    hitZ: hasHit ? parts[8] : null
  }
}

export function resolvePinPointFromSnapshot(
  snap: BimWalkCameraSnapshot
): { x: number; y: number; z: number } {
  if (
    typeof snap.hitX === 'number' &&
    typeof snap.hitY === 'number' &&
    typeof snap.hitZ === 'number' &&
    Number.isFinite(snap.hitX) &&
    Number.isFinite(snap.hitY) &&
    Number.isFinite(snap.hitZ)
  ) {
    return { x: snap.hitX, y: snap.hitY, z: snap.hitZ }
  }
  const dist = 2.0
  const cosPitch = Math.cos(snap.pitch)
  return {
    x: Math.round((snap.x - Math.sin(snap.yaw) * cosPitch * dist) * 1000) / 1000,
    y: Math.round((snap.y + Math.sin(snap.pitch) * dist) * 1000) / 1000,
    z: Math.round((snap.z - Math.cos(snap.yaw) * cosPitch * dist) * 1000) / 1000
  }
}

export interface ClipPlaneState {
  enabled: boolean
  axis: ClipAxis
  positionRatio: number // 0..1 ao longo da bounding box no eixo
  inverted: boolean
}

export interface BimElementEstimatedMetrics {
  areaM2: number
  volumeM3: number
  lengthM: number
  dimsM: [number, number, number]
  orientation: 'vertical' | 'horizontal'
}

export interface BimViewerOptions {
  container: HTMLElement
  onElementSelected?: (
    expressID: number | null,
    estimated?: BimElementEstimatedMetrics | null
  ) => void
  onWalkStatusChange?: (status: BimWalkStatus) => void
  onMeasureChange?: (state: BimMeasureState) => void
  onPinClicked?: (pinId: string, screenPos: { clientX: number; clientY: number }) => void
  onAnnotateHereShortcut?: () => void
  onSuspendSaveState?: (cameraState: BimCameraPersistState) => void
  onNetworkMarkupPlaced?: (point: { x: number; y: number; z: number }) => void
  onNetworkMarkupSelected?: (id: string | null) => void
  onNetworkPlacementModeChange?: (active: boolean) => void
}

export interface LoadedGltfSummary {
  meshCount: number
  elements: Array<{ expressID: number; name: string }>
}

export interface BimViewerController {
  loadMeshes: (
    meshes: IfcMeshGeometryData[],
    classByExpressId?: ReadonlyMap<number, string>,
    onProgress?: (ratio: number) => void
  ) => Promise<void>
  loadGltfFile: (file: File) => Promise<LoadedGltfSummary>
  setViewPreset: (preset: BimViewPreset) => void
  setNavigationMode: (mode: BimNavigationMode) => void
  getNavigationMode: () => BimNavigationMode
  setEyeHeight: (preset: BimEyeHeightPreset) => void
  setXrayMode: (enabled: boolean) => void
  setTouchWalkInput: (input: { forward?: number; right?: number; vertical?: number }) => void
  setTouchTeleportArmed: (armed: boolean) => void
  setMeasureMode: (mode: BimMeasureMode) => void
  getMeasureMode: () => BimMeasureMode
  undoMeasurePoint: () => void
  closeMeasureArea: () => boolean
  clearMeasurement: () => void
  setNetworkPlacementMode: (active: boolean) => void
  getNetworkPlacementMode: () => boolean
  setNetworkMarkups: (items: readonly BimNetworkMarkupItem[], selectedId: string | null) => void
  focusNetworkMarkup: (item: BimNetworkMarkupItem) => void
  capturePngDataUrl: () => string | null
  getModelBaseY: () => number
  getWalkCameraSnapshot: () => BimWalkCameraSnapshot
  applyWalkCameraSnapshot: (snapshot: BimWalkCameraSnapshot, animate?: boolean) => void
  getFullCameraState: () => BimCameraPersistState
  restoreFullCameraState: (state: BimCameraPersistState) => void
  requestRender: () => void
  setAnnotationPins: (pins: BimAnnotationPin[]) => void
  setNoclip: (enabled: boolean) => void
  setClipState: (state: ClipPlaneState) => void
  setCanvasTheme: (theme: 'dark' | 'light') => void
  setPerformanceMode: (highPerformance: boolean) => void
  highlightElements: (expressIds: number[], isolate: boolean) => void
  clearHighlight: () => void
  clearScene: () => void
  dispose: () => void
}

type ThreeModule = typeof import('three')

let threePromise: Promise<ThreeModule> | null = null

async function loadThreeLazy(): Promise<ThreeModule> {
  if (!threePromise) {
    threePromise = import('three')
  }
  return threePromise
}

interface MeshEntry {
  expressID: number
  ifcClass: string
  mesh: ThreeTypes.Mesh
  baseMaterial: ThreeTypes.MeshLambertMaterial
  highlightMaterial: ThreeTypes.MeshLambertMaterial
  origOpacity: number
  origTransparent: boolean
  origDepthWrite: boolean
  boundingRadius: number
  boundingCenter: [number, number, number]
}

const XRAY_MEP_KEYWORDS = [
  'PIPE',
  'DUCT',
  'FLOW',
  'CABLE',
  'VALVE',
  'PUMP',
  'FITTING',
  'SANITARY',
  'CONDUIT',
  'DISTRIBUTION',
  'TERMINAL',
  'SPRINKLER'
]

const XRAY_STRUCTURAL_KEYWORDS = [
  'WALL',
  'SLAB',
  'COLUMN',
  'BEAM',
  'ROOF',
  'CURTAINWALL',
  'PLATE',
  'COVERING',
  'STAIR',
  'FOOTING',
  'BUILDINGELEMENTPROXY'
]

function isMepClass(ifcClass: string): boolean {
  const upper = ifcClass.toUpperCase()
  return XRAY_MEP_KEYWORDS.some((kw) => upper.includes(kw))
}

function isStructuralOrWallClass(ifcClass: string): boolean {
  const upper = ifcClass.toUpperCase()
  return XRAY_STRUCTURAL_KEYWORDS.some((kw) => upper.includes(kw))
}

interface BatchedMeshEntry {
  mesh: ThreeTypes.Mesh
  material: ThreeTypes.MeshLambertMaterial
}

function disposeMaterialWithTextures(material: ThreeTypes.Material): void {
  const matRecord = material as unknown as Record<string, unknown>
  const textureKeys = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'alphaMap']
  for (const key of textureKeys) {
    const tex = matRecord[key]
    if (tex && typeof (tex as { dispose?: unknown }).dispose === 'function') {
      ;(tex as { dispose: () => void }).dispose()
    }
  }
  material.dispose()
}

function disposeObject3DTree(rootObj: ThreeTypes.Object3D): void {
  const seenGeos = new Set<ThreeTypes.BufferGeometry>()
  const seenMats = new Set<ThreeTypes.Material>()
  rootObj.traverse((node) => {
    const rec = node as unknown as {
      geometry?: ThreeTypes.BufferGeometry
      material?: ThreeTypes.Material | ThreeTypes.Material[]
    }
    if (rec.geometry && !seenGeos.has(rec.geometry)) {
      seenGeos.add(rec.geometry)
      rec.geometry.dispose()
    }
    if (rec.material) {
      const mats = Array.isArray(rec.material) ? rec.material : [rec.material]
      for (const m of mats) {
        if (!seenMats.has(m)) {
          seenMats.add(m)
          disposeMaterialWithTextures(m)
        }
      }
    }
  })
}

function colorKeyOf(color: [number, number, number, number]): string {
  return `${Math.round(color[0] * 255)},${Math.round(color[1] * 255)},${Math.round(color[2] * 255)},${Math.round(color[3] * 100)}`
}

function mergeIfcGeometryParts(
  THREE: ThreeModule,
  parts: IfcMeshGeometryData[]
): ThreeTypes.BufferGeometry {
  let totalVertFloats = 0
  let totalIndices = 0
  for (const p of parts) {
    totalVertFloats += p.positions.length
    totalIndices += p.indices.length
  }

  const mergedPositions = new Float32Array(totalVertFloats)
  const mergedNormals = new Float32Array(totalVertFloats)
  const mergedIndices = new Uint32Array(totalIndices)

  const matrix = new THREE.Matrix4()
  const normalMatrix = new THREE.Matrix3()
  const vec = new THREE.Vector3()

  let vertOffset = 0
  let idxOffset = 0

  for (const p of parts) {
    const hasMatrix = p.flatTransformation.length === 16
    if (hasMatrix) {
      matrix.fromArray(p.flatTransformation)
      normalMatrix.getNormalMatrix(matrix)
    }

    const vCount = Math.floor(p.positions.length / 3)
    const baseVertex = vertOffset / 3

    for (let i = 0; i < vCount; i += 1) {
      const i3 = i * 3
      vec.set(p.positions[i3], p.positions[i3 + 1], p.positions[i3 + 2])
      if (hasMatrix) vec.applyMatrix4(matrix)
      mergedPositions[vertOffset + i3] = vec.x
      mergedPositions[vertOffset + i3 + 1] = vec.y
      mergedPositions[vertOffset + i3 + 2] = vec.z

      vec.set(p.normals[i3], p.normals[i3 + 1], p.normals[i3 + 2])
      if (hasMatrix) vec.applyMatrix3(normalMatrix).normalize()
      mergedNormals[vertOffset + i3] = vec.x
      mergedNormals[vertOffset + i3 + 1] = vec.y
      mergedNormals[vertOffset + i3 + 2] = vec.z
    }

    for (let j = 0; j < p.indices.length; j += 1) {
      mergedIndices[idxOffset + j] = p.indices[j] + baseVertex
    }

    vertOffset += p.positions.length
    idxOffset += p.indices.length
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(mergedPositions, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(mergedNormals, 3))
  geometry.setIndex(new THREE.BufferAttribute(mergedIndices, 1))
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

export function createBimViewer(options: BimViewerOptions): BimViewerController {
  const {
    container,
    onElementSelected,
    onWalkStatusChange,
    onMeasureChange,
    onPinClicked,
    onAnnotateHereShortcut,
    onSuspendSaveState,
    onNetworkMarkupPlaced,
    onNetworkMarkupSelected,
    onNetworkPlacementModeChange
  } = options

  const HUMAN_EYE_HEIGHT_M = 1.7
  const ORBIT_FOV = 45
  const WALK_FOV = 65
  const WALL_COLLISION_DIST_M = 0.45
  const isTouchDevice =
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(max-width: 1023px)').matches

  const yieldToUiFrame = (): Promise<void> =>
    new Promise((resolve) => {
      window.setTimeout(resolve, 0)
    })

  let THREE: ThreeModule | null = null
  let renderer: ThreeTypes.WebGLRenderer | null = null
  let scene: ThreeTypes.Scene | null = null
  let camera: ThreeTypes.PerspectiveCamera | null = null
  let modelGroup: ThreeTypes.Group | null = null
  let batchedGroup: ThreeTypes.Group | null = null
  let pinsGroup: ThreeTypes.Group | null = null
  let networkMarkupsGroup: ThreeTypes.Group | null = null
  let measureGroup: ThreeTypes.Group | null = null
  let measureStaticGroup: ThreeTypes.Group | null = null
  let measurePreviewGroup: ThreeTypes.Group | null = null
  let gridHelper: ThreeTypes.GridHelper | null = null
  let clipPlane: ThreeTypes.Plane | null = null
  let clipPlaneHelper: ThreeTypes.Mesh | null = null
  let raycaster: ThreeTypes.Raycaster | null = null

  let meshEntries: MeshEntry[] = []
  let batchedEntries: BatchedMeshEntry[] = []
  let sharedHighlightMaterial: ThreeTypes.MeshLambertMaterial | null = null
  const sharedColorMaterials = new Map<string, ThreeTypes.MeshLambertMaterial>()
  let pendingDiagLog: { source: string; totalTriangles: number } | null = null
  let pinDisposables: Array<{
    texture: ThreeTypes.CanvasTexture
    spriteMat: ThreeTypes.SpriteMaterial
    dotGeo: ThreeTypes.SphereGeometry
    dotMat: ThreeTypes.MeshBasicMaterial
  }> = []
  let pendingPins: BimAnnotationPin[] = []
  let networkMarkups: BimNetworkMarkupItem[] = []
  let selectedNetworkMarkupId: string | null = null
  let networkPlacementActive = false
  let networkMarkupDisposables: Array<() => void> = []
  let networkMarkerVisuals: Array<{
    id: string
    coreMesh: ThreeTypes.Mesh
    ringMesh: ThreeTypes.Mesh
    isSelected: boolean
  }> = []
  let networkHitMeshes: ThreeTypes.Mesh[] = []
  let networkLabelsOverlayEl: HTMLDivElement | null = null
  let networkLabels: Array<{
    id: string
    label: string
    colorHex: string
    isSelected: boolean
    x: number
    y: number
    z: number
    el: HTMLButtonElement
  }> = []
  let isHighlightActive = false
  let bboxMin = { x: -5, y: 0, z: -5 }
  let bboxMax = { x: 5, y: 5, z: 5 }
  let target = { x: 0, y: 2, z: 0 }
  let radius = 14
  let theta = Math.PI / 4
  let phi = Math.PI / 3

  let clipState: ClipPlaneState = {
    enabled: false,
    axis: 'y',
    positionRatio: 0.65,
    inverted: false
  }

  let rafId: number | null = null
  let walkLoopRafId: number | null = null
  let walkLoopLastTime = 0
  let resizeObserver: ResizeObserver | null = null
  let disposed = false
  let isPageHidden = document.hidden
  let isWebglContextLost = false
  let canvasTheme: 'dark' | 'light' = 'dark'
  let highPerformanceMode = false
  let wheelIdleTimer: number | null = null

  // Estado do modo Passeio Virtual (1ª Pessoa — alturas 1,70 / 1,15 / 0,85 m)
  let navMode: BimNavigationMode = 'orbit'
  let noclip = false
  let targetEyeHeightM: BimEyeHeightPreset = 1.7
  let currentEyeHeightM = HUMAN_EYE_HEIGHT_M
  let xrayActive = false
  let walkPos = { x: 0, y: HUMAN_EYE_HEIGHT_M, z: 4 }
  let walkYaw = 0 // rad (0 = olhando para -Z)
  let walkPitch = 0 // rad
  const pressedKeys = new Set<string>()
  const touchWalkInput = { forward: 0, right: 0, vertical: 0 }
  let touchTeleportArmed = false
  const activeTouchPointers = new Map<number, { x: number; y: number }>()
  let lastPinchDist = 0
  let lastPinchMidX = 0
  let lastPinchMidY = 0
  let wasPinching = false
  let lastTouchTapTime = 0
  let lastTouchTapX = 0
  let lastTouchTapY = 0

  // Estado da Medição 3D (estilo DWG: Distância 2 pts & Área multipontos)
  let measureMode: BimMeasureMode = 'off'
  let measurePoints: BimMeasurePoint[] = []
  let measureAreaClosed = false
  let measureHoverPoint: BimMeasurePoint | null = null
  let measureHoverSnapClose = false
  let measurePointMeshes: ThreeTypes.Mesh[] = []
  let measurePreviewDot: ThreeTypes.Mesh | null = null
  let measurePreviewLine: ThreeTypes.Line | null = null
  let measurePreviewCloseLine: ThreeTypes.Line | null = null
  let measureLabelsOverlayEl: HTMLDivElement | null = null
  let measureStaticLabels: Array<{
    x: number
    y: number
    z: number
    variant: 'segment' | 'area'
    el: HTMLDivElement
  }> = []
  let measureLiveLabelEl: HTMLDivElement | null = null
  let measureLiveAnchor: BimMeasurePoint | null = null
  let measureStaticDisposables: Array<() => void> = []
  let measurePreviewDisposables: Array<() => void> = []
  let lastEmittedLiveSegmentM: number | null = null
  let teleportAnim: {
    startX: number
    startY: number
    startZ: number
    endX: number
    endY: number
    endZ: number
    startTime: number
    durationMs: number
  } | null = null
  let heightAnim: {
    startEye: number
    endEye: number
    startY: number
    endY: number
    startTime: number
    durationMs: number
  } | null = null
  let cameraFlyAnim: {
    startX: number
    startY: number
    startZ: number
    startYaw: number
    startPitch: number
    startEye: number
    endX: number
    endY: number
    endZ: number
    endYaw: number
    endPitch: number
    endEye: BimEyeHeightPreset
    startTime: number
    durationMs: number
  } | null = null
  let lastReportedElevation = Number.NaN

  // Estado de interação do mouse (orbit / pan / walk-look / click)
  let dragMode: 'none' | 'orbit' | 'pan' | 'walk-look' = 'none'
  let activeDragPointerId: number | null = null
  let downX = 0
  let downY = 0
  let lastX = 0
  let lastY = 0
  let movedDistance = 0

  function emitWalkStatus(force = false): void {
    const elevationM = Math.round((walkPos.y - bboxMin.y) * 100) / 100
    const elevChanged = Number.isNaN(lastReportedElevation) || Math.abs(elevationM - lastReportedElevation) >= 0.01
    if (!force && !elevChanged) return
    lastReportedElevation = elevationM
    onWalkStatusChange?.({
      mode: navMode,
      elevationM,
      eyeHeightM: targetEyeHeightM,
      noclip,
      xrayActive
    })
  }

  function computeCenterHit(): {
    distanceM: number
    expressID: number | null
    point: { x: number; y: number; z: number }
  } | null {
    if (!THREE || !raycaster || !camera || meshEntries.length === 0) return null
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    if (visibleMeshes.length === 0) return null
    camera.updateMatrixWorld(true)
    raycaster.setFromCamera(new THREE.Vector2(0, 0), camera)
    raycaster.near = 0.05
    raycaster.far = 300
    const hits = raycaster.intersectObjects(visibleMeshes, false)
    raycaster.near = 0
    raycaster.far = Infinity

    for (const hit of hits) {
      if (clipState.enabled && clipPlane && clipPlane.distanceToPoint(hit.point) < -0.002) {
        continue
      }
      const entry = meshEntries.find((m) => m.mesh === hit.object)
      return {
        distanceM: Math.round(hit.distance * 100) / 100,
        expressID: entry?.expressID ?? null,
        point: {
          x: Math.round(hit.point.x * 1000) / 1000,
          y: Math.round(hit.point.y * 1000) / 1000,
          z: Math.round(hit.point.z * 1000) / 1000
        }
      }
    }
    return null
  }

  // ── Medição 3D Multipontos (Estilo DWG: Distância & Área) ───────────────────

  function dist3d(a: BimMeasurePoint, b: BimMeasurePoint): number {
    return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
  }

  function formatMeasureNum(val: number, decimals = 2): string {
    return val.toFixed(decimals).replace('.', ',')
  }

  interface ProjectedPolygonData {
    areaM2: number
    perimeterM: number
    centroid: BimMeasurePoint
    normal: { x: number; y: number; z: number }
    points2d: Array<{ x: number; y: number }>
  }

  function computePlanarPolygon(pts: readonly BimMeasurePoint[], includeClosingEdge: boolean): ProjectedPolygonData | null {
    const n = pts.length
    if (n < 3) return null

    // Centróide
    let cx = 0
    let cy = 0
    let cz = 0
    for (const p of pts) {
      cx += p.x
      cy += p.y
      cz += p.z
    }
    cx /= n
    cy /= n
    cz /= n

    // Normal do plano via método de Newell (estável para polígonos 3D em qualquer inclinação)
    let nx = 0
    let ny = 0
    let nz = 0
    for (let i = 0; i < n; i += 1) {
      const curr = pts[i]
      const next = pts[(i + 1) % n]
      nx += (curr.y - next.y) * (curr.z + next.z)
      ny += (curr.z - next.z) * (curr.x + next.x)
      nz += (curr.x - next.x) * (curr.y + next.y)
    }

    let nLen = Math.hypot(nx, ny, nz)
    if (nLen < 1e-8) {
      // Fallback via produto vetorial dos primeiros vértices não-colineares
      const p0 = pts[0]
      for (let i = 1; i < n - 1 && nLen < 1e-8; i += 1) {
        const ax = pts[i].x - p0.x
        const ay = pts[i].y - p0.y
        const az = pts[i].z - p0.z
        const bx = pts[i + 1].x - p0.x
        const by = pts[i + 1].y - p0.y
        const bz = pts[i + 1].z - p0.z
        nx = ay * bz - az * by
        ny = az * bx - ax * bz
        nz = ax * by - ay * bx
        nLen = Math.hypot(nx, ny, nz)
      }
    }
    if (nLen < 1e-8) {
      nx = 0
      ny = 1
      nz = 0
      nLen = 1
    } else {
      nx /= nLen
      ny /= nLen
      nz /= nLen
    }

    // Base ortonormal (u, v) sobre o plano perpendicular a N
    const hx = Math.abs(ny) < 0.9 ? 0 : 1
    const hy = Math.abs(ny) < 0.9 ? 1 : 0
    const hz = 0
    // u = normalize(h × N)
    let ux = hy * nz - hz * ny
    let uy = hz * nx - hx * nz
    let uz = hx * ny - hy * nx
    const uLen = Math.hypot(ux, uy, uz) || 1
    ux /= uLen
    uy /= uLen
    uz /= uLen
    // v = N × u
    const vx = ny * uz - nz * uy
    const vy = nz * ux - nx * uz
    const vz = nx * uy - ny * ux

    const points2d = pts.map((p) => {
      const dx = p.x - cx
      const dy = p.y - cy
      const dz = p.z - cz
      return {
        x: dx * ux + dy * uy + dz * uz,
        y: dx * vx + dy * vy + dz * vz
      }
    })

    // Fórmula de Shoelace para área projetada no plano
    let twiceArea = 0
    for (let i = 0; i < n; i += 1) {
      const a = points2d[i]
      const b = points2d[(i + 1) % n]
      twiceArea += a.x * b.y - b.x * a.y
    }
    const areaM2 = Math.round((Math.abs(twiceArea) * 0.5) * 100) / 100

    let perimeter = 0
    for (let i = 0; i < n - 1; i += 1) {
      perimeter += dist3d(pts[i], pts[i + 1])
    }
    if (includeClosingEdge) {
      perimeter += dist3d(pts[n - 1], pts[0])
    }

    return {
      areaM2,
      perimeterM: Math.round(perimeter * 100) / 100,
      centroid: { x: cx, y: cy, z: cz },
      normal: { x: nx, y: ny, z: nz },
      points2d
    }
  }

  function computeMeasureStateSnapshot(): BimMeasureState {
    const segmentLengthsM: number[] = []
    let totalDistance = 0
    for (let i = 0; i < measurePoints.length - 1; i += 1) {
      const d = dist3d(measurePoints[i], measurePoints[i + 1])
      segmentLengthsM.push(Math.round(d * 100) / 100)
      totalDistance += d
    }

    let areaM2: number | null = null
    let perimeterM: number | null = null
    if (measureMode === 'area' && measurePoints.length >= 3) {
      const poly = computePlanarPolygon(measurePoints, true)
      if (poly) {
        areaM2 = poly.areaM2
        perimeterM = poly.perimeterM
      }
      if (measureAreaClosed) {
        const closingDist = dist3d(measurePoints[measurePoints.length - 1], measurePoints[0])
        segmentLengthsM.push(Math.round(closingDist * 100) / 100)
        totalDistance += closingDist
      }
    }

    const distanceCompleted = measureMode === 'distance' && measurePoints.length >= 2
    let liveSegmentM: number | null = null
    if (
      measureMode !== 'off' &&
      !measureAreaClosed &&
      !distanceCompleted &&
      measurePoints.length > 0 &&
      measureHoverPoint
    ) {
      const lastPt = measurePoints[measurePoints.length - 1]
      liveSegmentM = Math.round(dist3d(lastPt, measureHoverPoint) * 100) / 100
    }

    return {
      mode: measureMode,
      points: measurePoints.map((p) => ({ ...p })),
      segmentLengthsM,
      totalDistanceM: Math.round(totalDistance * 100) / 100,
      liveSegmentM,
      areaClosed: measureAreaClosed,
      areaM2,
      perimeterM
    }
  }

  function emitMeasureState(): void {
    const snap = computeMeasureStateSnapshot()
    lastEmittedLiveSegmentM = snap.liveSegmentM
    onMeasureChange?.(snap)
  }

  function isDistanceMeasurementComplete(): boolean {
    return measureMode === 'distance' && measurePoints.length >= 2
  }

  function clearMeasureStaticLabels(): void {
    for (const lbl of measureStaticLabels) {
      lbl.el.remove()
    }
    measureStaticLabels = []
  }

  function addProjectedMeasureLabel(
    x: number,
    y: number,
    z: number,
    text: string,
    subText: string | undefined,
    variant: 'segment' | 'area'
  ): void {
    if (!measureLabelsOverlayEl) return
    const el = document.createElement('div')
    el.className = `bim-measure-tag bim-measure-tag--${variant}`
    const mainSpan = document.createElement('span')
    mainSpan.className = 'bim-measure-tag__main'
    mainSpan.textContent = text
    el.appendChild(mainSpan)
    if (subText) {
      const subSpan = document.createElement('span')
      subSpan.className = 'bim-measure-tag__sub'
      subSpan.textContent = subText
      el.appendChild(subSpan)
    }
    el.hidden = true
    measureLabelsOverlayEl.appendChild(el)
    measureStaticLabels.push({ x, y, z, variant, el })
  }

  function ensureMeasureLiveLabel(): HTMLDivElement | null {
    if (!measureLabelsOverlayEl) return null
    if (!measureLiveLabelEl) {
      measureLiveLabelEl = document.createElement('div')
      measureLiveLabelEl.className = 'bim-measure-tag bim-measure-tag--live'
      measureLiveLabelEl.hidden = true
      measureLabelsOverlayEl.appendChild(measureLiveLabelEl)
    }
    return measureLiveLabelEl
  }

  function updateMeasureScreenOverlays(): void {
    if (!THREE || !camera) return
    const viewportW = Math.max(1, container.clientWidth)
    const viewportH = Math.max(1, container.clientHeight)
    const tanHalfFov = Math.tan(((camera.fov * Math.PI) / 180) * 0.5)

    // 1) Mantém marcadores de snap com tamanho compacto constante em tela (~7px a ~10px de diâmetro)
    const scaleSphereForPx = (mesh: ThreeTypes.Mesh, pxRadius: number): void => {
      const dist = camera!.position.distanceTo(mesh.position)
      const worldPerPx = (2 * dist * tanHalfFov) / viewportH
      const r = Math.max(0.0012, worldPerPx * pxRadius)
      mesh.scale.setScalar(r)
    }

    for (let i = 0; i < measurePointMeshes.length; i += 1) {
      const isCloseTarget =
        i === 0 && measureMode === 'area' && measurePoints.length >= 3 && !measureAreaClosed
      scaleSphereForPx(measurePointMeshes[i], isCloseTarget ? 4.8 : 3.8)
    }

    if (measurePreviewDot && measurePreviewDot.visible) {
      scaleSphereForPx(measurePreviewDot, measureHoverSnapClose ? 4.8 : 3.4)
    }

    // 2) Projeta etiquetas HTML discretas (pointer-events: none) para coordenadas de tela
    if (measureStaticLabels.length === 0 && !measureLiveLabelEl) return
    const proj = new THREE.Vector3()
    const positionTag = (el: HTMLDivElement, x: number, y: number, z: number, offsetY: string): void => {
      proj.set(x, y, z).project(camera!)
      if (proj.z < -1 || proj.z > 1) {
        el.hidden = true
        return
      }
      const sx = (proj.x * 0.5 + 0.5) * viewportW
      const sy = (-proj.y * 0.5 + 0.5) * viewportH
      if (sx < -120 || sx > viewportW + 120 || sy < -60 || sy > viewportH + 60) {
        el.hidden = true
        return
      }
      el.hidden = false
      el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, ${offsetY})`
    }

    for (const lbl of measureStaticLabels) {
      positionTag(lbl.el, lbl.x, lbl.y, lbl.z, lbl.variant === 'area' ? '-50%' : '-128%')
    }

    if (measureLiveLabelEl) {
      if (measureLiveAnchor && measurePreviewLine?.visible) {
        positionTag(measureLiveLabelEl, measureLiveAnchor.x, measureLiveAnchor.y, measureLiveAnchor.z, '-135%')
      } else {
        measureLiveLabelEl.hidden = true
      }
    }
  }

  function clearMeasureStaticVisuals(): void {
    if (measureStaticGroup) {
      while (measureStaticGroup.children.length > 0) {
        measureStaticGroup.remove(measureStaticGroup.children[0])
      }
    }
    measurePointMeshes = []
    clearMeasureStaticLabels()
    for (const fn of measureStaticDisposables) {
      fn()
    }
    measureStaticDisposables = []
  }

  function clearMeasurePreviewVisuals(): void {
    if (measurePreviewGroup) {
      while (measurePreviewGroup.children.length > 0) {
        measurePreviewGroup.remove(measurePreviewGroup.children[0])
      }
    }
    for (const fn of measurePreviewDisposables) {
      fn()
    }
    measurePreviewDisposables = []
    measurePreviewDot = null
    measurePreviewLine = null
    measurePreviewCloseLine = null
    measureLiveAnchor = null
    if (measureLiveLabelEl) {
      measureLiveLabelEl.hidden = true
    }
  }

  function ensureMeasurePreviewObjects(): void {
    if (!THREE || !measurePreviewGroup) return
    if (measurePreviewDot && measurePreviewLine && measurePreviewCloseLine) return

    // Esfera unitária escalada dinamicamente em tela (~7px) em updateMeasureScreenOverlays()
    const dotGeo = new THREE.SphereGeometry(1, 14, 14)
    const dotMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      depthTest: false,
      transparent: true,
      opacity: 0.95
    })
    measurePreviewDot = new THREE.Mesh(dotGeo, dotMat)
    measurePreviewDot.visible = false
    measurePreviewDot.renderOrder = 32
    measurePreviewGroup.add(measurePreviewDot)

    const lineGeo = new THREE.BufferGeometry()
    lineGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3))
    const lineMat = new THREE.LineBasicMaterial({
      color: 0xfde047,
      transparent: true,
      opacity: 0.8,
      depthTest: false
    })
    measurePreviewLine = new THREE.Line(lineGeo, lineMat)
    measurePreviewLine.visible = false
    measurePreviewLine.frustumCulled = false
    measurePreviewLine.renderOrder = 30
    measurePreviewGroup.add(measurePreviewLine)

    const closeGeo = new THREE.BufferGeometry()
    closeGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3))
    const closeMat = new THREE.LineBasicMaterial({
      color: 0x4ade80,
      transparent: true,
      opacity: 0.55,
      depthTest: false
    })
    measurePreviewCloseLine = new THREE.Line(closeGeo, closeMat)
    measurePreviewCloseLine.visible = false
    measurePreviewCloseLine.frustumCulled = false
    measurePreviewCloseLine.renderOrder = 29
    measurePreviewGroup.add(measurePreviewCloseLine)

    measurePreviewDisposables.push(() => {
      dotGeo.dispose()
      dotMat.dispose()
      lineGeo.dispose()
      lineMat.dispose()
      closeGeo.dispose()
      closeMat.dispose()
    })
  }

  function updateMeasurePreviewVisuals(): void {
    if (measureMode === 'off' || !measureHoverPoint) {
      if (measurePreviewDot) measurePreviewDot.visible = false
      if (measurePreviewLine) measurePreviewLine.visible = false
      if (measurePreviewCloseLine) measurePreviewCloseLine.visible = false
      measureLiveAnchor = null
      if (measureLiveLabelEl) measureLiveLabelEl.hidden = true
      renderOnce()
      return
    }
    ensureMeasurePreviewObjects()
    if (!measurePreviewDot || !measurePreviewLine || !measurePreviewCloseLine) return

    const hoverMat = measurePreviewDot.material as ThreeTypes.MeshBasicMaterial
    hoverMat.color.setHex(measureHoverSnapClose ? 0x4ade80 : 0x38bdf8)
    measurePreviewDot.position.set(measureHoverPoint.x, measureHoverPoint.y, measureHoverPoint.z)
    measurePreviewDot.visible = true

    const canStretchRubberband =
      !measureAreaClosed && !isDistanceMeasurementComplete() && measurePoints.length > 0

    if (canStretchRubberband) {
      const last = measurePoints[measurePoints.length - 1]
      const posAttr = measurePreviewLine.geometry.getAttribute('position') as ThreeTypes.BufferAttribute
      posAttr.setXYZ(0, last.x, last.y, last.z)
      posAttr.setXYZ(1, measureHoverPoint.x, measureHoverPoint.y, measureHoverPoint.z)
      posAttr.needsUpdate = true
      measurePreviewLine.visible = true

      const liveDist = dist3d(last, measureHoverPoint)
      const liveEl = ensureMeasureLiveLabel()
      if (liveEl && liveDist >= 0.005) {
        liveEl.textContent = `${formatMeasureNum(liveDist)} m`
        measureLiveAnchor = {
          x: (last.x + measureHoverPoint.x) * 0.5,
          y: (last.y + measureHoverPoint.y) * 0.5,
          z: (last.z + measureHoverPoint.z) * 0.5
        }
      } else {
        measureLiveAnchor = null
        if (liveEl) liveEl.hidden = true
      }
    } else {
      measurePreviewLine.visible = false
      measureLiveAnchor = null
      if (measureLiveLabelEl) measureLiveLabelEl.hidden = true
    }

    if (measureMode === 'area' && !measureAreaClosed && measurePoints.length >= 2 && !measureHoverSnapClose) {
      const first = measurePoints[0]
      const closeAttr = measurePreviewCloseLine.geometry.getAttribute('position') as ThreeTypes.BufferAttribute
      closeAttr.setXYZ(0, measureHoverPoint.x, measureHoverPoint.y, measureHoverPoint.z)
      closeAttr.setXYZ(1, first.x, first.y, first.z)
      closeAttr.needsUpdate = true
      measurePreviewCloseLine.visible = true
    } else {
      measurePreviewCloseLine.visible = false
    }

    renderOnce()
  }

  function rebuildMeasureStaticVisuals(): void {
    clearMeasureStaticVisuals()
    const threeMod = THREE
    if (!threeMod || !measureStaticGroup || measurePoints.length === 0) {
      renderOnce()
      return
    }

    // Esfera unitária escalada dinamicamente em tela (~8px) em updateMeasureScreenOverlays()
    const sphereGeo = new threeMod.SphereGeometry(1, 14, 14)
    const sphereMat = new threeMod.MeshBasicMaterial({
      color: 0xfacc15,
      depthTest: false
    })
    const firstSphereMat = new threeMod.MeshBasicMaterial({
      color: measureMode === 'area' && measurePoints.length >= 3 && !measureAreaClosed ? 0x4ade80 : 0xfacc15,
      depthTest: false
    })
    measureStaticDisposables.push(() => {
      sphereGeo.dispose()
      sphereMat.dispose()
      firstSphereMat.dispose()
    })

    // 1) Marcadores discretos nos pontos clicados (escala proporcional à distância da câmera)
    for (let i = 0; i < measurePoints.length; i += 1) {
      const pt = measurePoints[i]
      const mesh = new threeMod.Mesh(sphereGeo, i === 0 ? firstSphereMat : sphereMat)
      mesh.position.set(pt.x, pt.y, pt.z)
      mesh.renderOrder = 31
      measureStaticGroup.add(mesh)
      measurePointMeshes.push(mesh)
    }

    // 2) Segmentos confirmados em amarelo técnico (#facc15)
    if (measurePoints.length >= 2) {
      const linePts = measurePoints.map((p) => new threeMod.Vector3(p.x, p.y, p.z))
      if (measureMode === 'area' && measureAreaClosed && measurePoints.length >= 3) {
        linePts.push(new threeMod.Vector3(measurePoints[0].x, measurePoints[0].y, measurePoints[0].z))
      }
      const lineGeo = new threeMod.BufferGeometry().setFromPoints(linePts)
      const lineMat = new threeMod.LineBasicMaterial({
        color: 0xfacc15,
        depthTest: false
      })
      const line = new threeMod.Line(lineGeo, lineMat)
      line.renderOrder = 30
      measureStaticGroup.add(line)
      measureStaticDisposables.push(() => {
        lineGeo.dispose()
        lineMat.dispose()
      })

      // Etiquetas HTML projetadas de distância em cada trecho confirmado
      const segCount =
        measureMode === 'area' && measureAreaClosed && measurePoints.length >= 3
          ? measurePoints.length
          : measurePoints.length - 1
      for (let i = 0; i < segCount; i += 1) {
        const a = measurePoints[i]
        const b = measurePoints[(i + 1) % measurePoints.length]
        const segDist = dist3d(a, b)
        if (segDist < 0.005) continue
        addProjectedMeasureLabel(
          (a.x + b.x) * 0.5,
          (a.y + b.y) * 0.5,
          (a.z + b.z) * 0.5,
          `${formatMeasureNum(segDist)} m`,
          undefined,
          'segment'
        )
      }
    }

    // 3) Polígono de Área (preenchimento semitransparente + contorno de fechamento + etiqueta central)
    if (measureMode === 'area' && measurePoints.length >= 3) {
      const poly = computePlanarPolygon(measurePoints, true)
      if (poly) {
        if (!measureAreaClosed) {
          const dashPts = [
            new threeMod.Vector3(
              measurePoints[measurePoints.length - 1].x,
              measurePoints[measurePoints.length - 1].y,
              measurePoints[measurePoints.length - 1].z
            ),
            new threeMod.Vector3(measurePoints[0].x, measurePoints[0].y, measurePoints[0].z)
          ]
          const closeGeo = new threeMod.BufferGeometry().setFromPoints(dashPts)
          const closeMat = new threeMod.LineBasicMaterial({
            color: 0xfacc15,
            transparent: true,
            opacity: 0.45,
            depthTest: false
          })
          const closeLine = new threeMod.Line(closeGeo, closeMat)
          closeLine.renderOrder = 29
          measureStaticGroup.add(closeLine)
          measureStaticDisposables.push(() => {
            closeGeo.dispose()
            closeMat.dispose()
          })
        }

        // Triangulação Earcut sobre a projeção 2D no plano dos pontos (suporta polígonos côncavos)
        const contour2d = poly.points2d.map((p) => new threeMod.Vector2(p.x, p.y))
        const faces = threeMod.ShapeUtils.triangulateShape(contour2d, [])
        if (faces.length > 0) {
          const fillPositions = new Float32Array(measurePoints.length * 3)
          for (let i = 0; i < measurePoints.length; i += 1) {
            fillPositions[i * 3] = measurePoints[i].x
            fillPositions[i * 3 + 1] = measurePoints[i].y
            fillPositions[i * 3 + 2] = measurePoints[i].z
          }
          const fillIndices: number[] = []
          for (const tri of faces) {
            fillIndices.push(tri[0], tri[1], tri[2])
          }
          const fillGeo = new threeMod.BufferGeometry()
          fillGeo.setAttribute('position', new threeMod.BufferAttribute(fillPositions, 3))
          fillGeo.setIndex(fillIndices)
          const fillMat = new threeMod.MeshBasicMaterial({
            color: 0xfacc15,
            transparent: true,
            opacity: measureAreaClosed ? 0.24 : 0.14,
            side: threeMod.DoubleSide,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2
          })
          const fillMesh = new threeMod.Mesh(fillGeo, fillMat)
          fillMesh.renderOrder = 28
          measureStaticGroup.add(fillMesh)
          measureStaticDisposables.push(() => {
            fillGeo.dispose()
            fillMat.dispose()
          })
        }

        // Etiqueta HTML compacta no centróide com Área (m²) e Perímetro (m)
        addProjectedMeasureLabel(
          poly.centroid.x,
          poly.centroid.y,
          poly.centroid.z,
          `${formatMeasureNum(poly.areaM2)} m²`,
          `Perím. ${formatMeasureNum(poly.perimeterM)} m`,
          'area'
        )
      }
    }

    measureStaticGroup.updateMatrixWorld(true)
    renderOnce()
  }

  function clearMeasurement(): void {
    measurePoints = []
    measureAreaClosed = false
    measureHoverPoint = null
    measureHoverSnapClose = false
    clearMeasureStaticVisuals()
    clearMeasurePreviewVisuals()
    emitMeasureState()
    renderOnce()
  }

  function setMeasureMode(nextMode: BimMeasureMode): void {
    if (measureMode === nextMode) return
    if (nextMode !== 'off' && networkPlacementActive) {
      networkPlacementActive = false
      container.classList.remove('is-placing-network-3d')
      onNetworkPlacementModeChange?.(false)
    }
    measureMode = nextMode
    measurePoints = []
    measureAreaClosed = false
    measureHoverPoint = null
    measureHoverSnapClose = false
    container.classList.toggle('is-measuring-3d', nextMode !== 'off')
    clearMeasureStaticVisuals()
    clearMeasurePreviewVisuals()
    emitMeasureState()
    renderOnce()
  }

  // ── Marcações 3D de Infraestrutura de Rede / TI (THREE.Group dedicado + dispose real) ──

  function ensureNetworkLabelsOverlay(): HTMLDivElement {
    if (!networkLabelsOverlayEl) {
      networkLabelsOverlayEl = document.createElement('div')
      networkLabelsOverlayEl.className = 'bim-net-labels-overlay'
      container.appendChild(networkLabelsOverlayEl)
    }
    return networkLabelsOverlayEl
  }

  function clearNetworkLabels(): void {
    for (const item of networkLabels) {
      item.el.remove()
    }
    networkLabels = []
  }

  function clearNetworkMarkupVisuals(): void {
    if (networkMarkupsGroup) {
      disposeObject3DTree(networkMarkupsGroup)
      while (networkMarkupsGroup.children.length > 0) {
        networkMarkupsGroup.remove(networkMarkupsGroup.children[0])
      }
    }
    for (const fn of networkMarkupDisposables) {
      fn()
    }
    networkMarkupDisposables = []
    networkMarkerVisuals = []
    networkHitMeshes = []
    clearNetworkLabels()
  }

  function updateNetworkMarkupScreenOverlays(): void {
    if (!camera || !THREE) return
    if (networkMarkerVisuals.length === 0 && networkLabels.length === 0) return

    const viewportW = Math.max(1, container.clientWidth)
    const viewportH = Math.max(1, container.clientHeight)
    const tanHalfFov = Math.tan(((camera.fov * Math.PI) / 180) * 0.5)

    for (const entry of networkMarkerVisuals) {
      const dist = camera.position.distanceTo(entry.coreMesh.position)
      const worldPerPx = (2 * dist * tanHalfFov) / viewportH
      const corePx = entry.isSelected ? 7.2 : 5.6
      const ringPx = entry.isSelected ? 10.0 : 7.6
      entry.coreMesh.scale.setScalar(Math.max(0.002, worldPerPx * corePx))
      entry.ringMesh.scale.setScalar(Math.max(0.0028, worldPerPx * ringPx))
    }

    if (networkLabels.length === 0) return
    const proj = new THREE.Vector3()
    for (const lbl of networkLabels) {
      proj.set(lbl.x, lbl.y, lbl.z).project(camera)
      if (proj.z < -1 || proj.z > 1) {
        lbl.el.hidden = true
        continue
      }
      const sx = (proj.x * 0.5 + 0.5) * viewportW
      const sy = (-proj.y * 0.5 + 0.5) * viewportH
      if (sx < -120 || sx > viewportW + 120 || sy < -60 || sy > viewportH + 60) {
        lbl.el.hidden = true
        continue
      }
      lbl.el.hidden = false
      lbl.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -142%)`
    }
  }

  function rebuildNetworkMarkups(): void {
    clearNetworkMarkupVisuals()
    const threeMod = THREE
    if (!threeMod || !networkMarkupsGroup || networkMarkups.length === 0) {
      requestRender()
      return
    }

    const overlay = ensureNetworkLabelsOverlay()
    const unitSphereGeo = new threeMod.SphereGeometry(1, 10, 8)
    const whiteRingMat = new threeMod.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      depthTest: false
    })
    const selectedRingMat = new threeMod.MeshBasicMaterial({
      color: 0xfacc15,
      transparent: true,
      opacity: 0.98,
      depthTest: false
    })
    networkMarkupDisposables.push(() => {
      unitSphereGeo.dispose()
      whiteRingMat.dispose()
      selectedRingMat.dispose()
    })

    for (const item of networkMarkups) {
      const meta = getNetworkEquipmentMeta(item.type)
      const isSelected = item.id === selectedNetworkMarkupId
      const colorVal = new threeMod.Color(meta.colorHex)

      const ringMesh = new threeMod.Mesh(unitSphereGeo, isSelected ? selectedRingMat : whiteRingMat)
      ringMesh.position.set(item.x, item.y, item.z)
      ringMesh.renderOrder = 34
      ringMesh.userData.networkMarkupId = item.id
      networkMarkupsGroup.add(ringMesh)

      const coreMat = new threeMod.MeshBasicMaterial({
        color: colorVal,
        depthTest: false
      })
      const coreMesh = new threeMod.Mesh(unitSphereGeo, coreMat)
      coreMesh.position.set(item.x, item.y, item.z)
      coreMesh.renderOrder = 35
      coreMesh.userData.networkMarkupId = item.id
      networkMarkupsGroup.add(coreMesh)
      networkMarkupDisposables.push(() => coreMat.dispose())

      networkMarkerVisuals.push({ id: item.id, coreMesh, ringMesh, isSelected })
      networkHitMeshes.push(coreMesh, ringMesh)

      // Anel 2D ultra-leve em linha (24 segmentos) no plano horizontal para alcance Wi-Fi / AP — zero malha translúcida / zero overdraw
      if (meta.supportsCoverage && item.showCoverage && item.coverageRadiusM > 0) {
        const ringSegs = 24
        const ringPts: ThreeTypes.Vector3[] = []
        for (let s = 0; s < ringSegs; s += 1) {
          const ang = (s / ringSegs) * Math.PI * 2
          ringPts.push(
            new threeMod.Vector3(
              item.x + Math.cos(ang) * item.coverageRadiusM,
              item.y + 0.025,
              item.z + Math.sin(ang) * item.coverageRadiusM
            )
          )
        }
        const rangeGeo = new threeMod.BufferGeometry().setFromPoints(ringPts)
        const rangeMat = new threeMod.LineBasicMaterial({
          color: colorVal,
          transparent: true,
          opacity: isSelected ? 0.9 : 0.65,
          depthWrite: false
        })
        const rangeLoop = new threeMod.LineLoop(rangeGeo, rangeMat)
        rangeLoop.renderOrder = 23
        networkMarkupsGroup.add(rangeLoop)

        networkMarkupDisposables.push(() => {
          rangeGeo.dispose()
          rangeMat.dispose()
        })
      }

      // Etiqueta HTML compacta projetada em tela (clicável para selecionar/editar)
      const tagBtn = document.createElement('button')
      tagBtn.type = 'button'
      tagBtn.className = `bim-net-tag${isSelected ? ' is-selected' : ''}`
      tagBtn.style.setProperty('--net-color', meta.colorHex)
      tagBtn.dataset.netMarkupId = item.id
      const dotSpan = document.createElement('span')
      dotSpan.className = 'bim-net-tag__dot'
      const textSpan = document.createElement('span')
      textSpan.className = 'bim-net-tag__text'
      textSpan.textContent =
        meta.supportsCoverage && item.showCoverage && item.coverageRadiusM > 0
          ? `${item.label} · ${item.coverageRadiusM.toFixed(0)}m`
          : item.label
      tagBtn.append(dotSpan, textSpan)
      tagBtn.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation()
      })
      tagBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        onNetworkMarkupSelected?.(item.id)
      })
      overlay.appendChild(tagBtn)
      networkLabels.push({
        id: item.id,
        label: textSpan.textContent,
        colorHex: meta.colorHex,
        isSelected,
        x: item.x,
        y: item.y,
        z: item.z,
        el: tagBtn
      })
    }

    networkMarkupsGroup.updateMatrixWorld(true)
    updateNetworkMarkupScreenOverlays()
    requestRender()
  }

  function setNetworkPlacementMode(active: boolean): void {
    if (networkPlacementActive === active) return
    if (active && measureMode !== 'off') {
      setMeasureMode('off')
    }
    networkPlacementActive = active
    container.classList.toggle('is-placing-network-3d', active)
    onNetworkPlacementModeChange?.(active)
  }

  function setNetworkMarkups(
    items: readonly BimNetworkMarkupItem[],
    selectedId: string | null
  ): void {
    networkMarkups = items.map((item) => ({ ...item }))
    selectedNetworkMarkupId = selectedId
    rebuildNetworkMarkups()
  }

  function focusNetworkMarkup(item: BimNetworkMarkupItem): void {
    if (!camera) return
    if (navMode === 'walk') {
      const dx = item.x - walkPos.x
      const dz = item.z - walkPos.z
      const horiz = Math.hypot(dx, dz)
      const desiredYaw = Math.atan2(-dx, -dz)
      const desiredPitch = Math.max(-1.2, Math.min(1.2, Math.atan2(item.y - walkPos.y, Math.max(0.5, horiz))))
      const targetDist = Math.min(horiz, 3.2)
      const destX = horiz > 3.5 ? item.x - (dx / horiz) * targetDist : walkPos.x
      const destZ = horiz > 3.5 ? item.z - (dz / horiz) * targetDist : walkPos.z
      applyWalkCameraSnapshot(
        {
          x: destX,
          y: walkPos.y,
          z: destZ,
          yaw: desiredYaw,
          pitch: desiredPitch,
          eyeHeightM: targetEyeHeightM
        },
        true
      )
      return
    }
    target = { x: item.x, y: item.y, z: item.z }
    radius = Math.max(3.5, Math.min(radius, 9))
    updateCameraPosition()
  }

  function drawRoundedRectPath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ): void {
    const radius = Math.min(r, w / 2, h / 2)
    ctx.beginPath()
    ctx.moveTo(x + radius, y)
    ctx.arcTo(x + w, y, x + w, y + h, radius)
    ctx.arcTo(x + w, y + h, x, y + h, radius)
    ctx.arcTo(x, y + h, x, y, radius)
    ctx.arcTo(x, y, x + w, y, radius)
    ctx.closePath()
  }

  function capturePngDataUrl(): string | null {
    if (!renderer || !scene || !camera || !THREE || isWebglContextLost) return null
    // Render síncrono imediato para garantir o frame mais recente no canvas WebGL
    applyMicroscopicDetailCulling()
    updateMeasureScreenOverlays()
    updateNetworkMarkupScreenOverlays()
    renderer.render(scene, camera)

    const srcCanvas = renderer.domElement
    const outW = Math.max(1, srcCanvas.width)
    const outH = Math.max(1, srcCanvas.height)
    const outCanvas = document.createElement('canvas')
    outCanvas.width = outW
    outCanvas.height = outH
    const ctx = outCanvas.getContext('2d')
    if (!ctx) return null

    ctx.drawImage(srcCanvas, 0, 0, outW, outH)

    const scaleX = outW / Math.max(1, container.clientWidth)
    const scaleY = outH / Math.max(1, container.clientHeight)
    const dprScale = Math.max(1, (scaleX + scaleY) * 0.5)
    const proj = new THREE.Vector3()

    // Sobrepõe rótulos de medição 3D visíveis (HTML overlay)
    if (measureStaticLabels.length > 0) {
      const mFontSize = Math.round(11 * dprScale)
      ctx.font = `700 ${mFontSize}px "JetBrains Mono", monospace`
      ctx.textBaseline = 'middle'
      for (const lbl of measureStaticLabels) {
        if (lbl.el.hidden) continue
        proj.set(lbl.x, lbl.y, lbl.z).project(camera)
        if (proj.z < -1 || proj.z > 1) continue
        const sx = (proj.x * 0.5 + 0.5) * outW
        const sy = (-proj.y * 0.5 + 0.5) * outH
        if (sx < 0 || sx > outW || sy < 0 || sy > outH) continue

        const text = (lbl.el.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        const padX = 7 * dprScale
        const textW = ctx.measureText(text).width
        const pillW = padX * 2 + textW
        const pillH = Math.round(20 * dprScale)
        const px = sx - pillW / 2
        const py = sy - pillH / 2

        ctx.save()
        ctx.fillStyle = 'rgba(6, 16, 34, 0.9)'
        ctx.strokeStyle = '#facc15'
        ctx.lineWidth = Math.max(1.2, 1.4 * dprScale)
        drawRoundedRectPath(ctx, px, py, pillW, pillH, 4 * dprScale)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = '#fef08a'
        ctx.fillText(text, px + padX, py + pillH / 2 + 0.5 * dprScale)
        ctx.restore()
      }
    }

    // Sobrepõe os pinos e etiquetas dos equipamentos Rede / TI na captura PNG
    if (networkLabels.length > 0) {
      const fontSize = Math.round(11.5 * dprScale)
      ctx.font = `700 ${fontSize}px "JetBrains Mono", monospace`
      ctx.textBaseline = 'middle'

      for (const lbl of networkLabels) {
        proj.set(lbl.x, lbl.y, lbl.z).project(camera)
        if (proj.z < -1 || proj.z > 1) continue
        const sx = (proj.x * 0.5 + 0.5) * outW
        const sy = (-proj.y * 0.5 + 0.5) * outH
        if (sx < 0 || sx > outW || sy < 0 || sy > outH) continue

        // Pino nítido sobre o ponto 3D
        const pinR = 4.6 * dprScale
        ctx.save()
        ctx.fillStyle = lbl.colorHex
        ctx.strokeStyle = lbl.isSelected ? '#facc15' : '#ffffff'
        ctx.lineWidth = Math.max(1.5, 1.8 * dprScale)
        ctx.beginPath()
        ctx.arc(sx, sy, pinR, 0, Math.PI * 2)
        ctx.fill()
        ctx.stroke()

        const padX = 8 * dprScale
        const dotR = 3.6 * dprScale
        const gap = 5 * dprScale
        const textW = ctx.measureText(lbl.label).width
        const pillW = padX * 2 + dotR * 2 + gap + textW
        const pillH = Math.round(22 * dprScale)
        const px = Math.min(Math.max(4, sx - pillW / 2), outW - pillW - 4)
        const py = Math.max(4, sy - pillH - 10 * dprScale)

        ctx.fillStyle = 'rgba(6, 16, 34, 0.92)'
        ctx.strokeStyle = lbl.isSelected ? '#facc15' : lbl.colorHex
        ctx.lineWidth = Math.max(1.2, (lbl.isSelected ? 2 : 1.4) * dprScale)
        drawRoundedRectPath(ctx, px, py, pillW, pillH, 5 * dprScale)
        ctx.fill()
        ctx.stroke()

        ctx.fillStyle = lbl.colorHex
        ctx.beginPath()
        ctx.arc(px + padX + dotR, py + pillH / 2, dotR, 0, Math.PI * 2)
        ctx.fill()

        ctx.fillStyle = '#f8fafc'
        ctx.fillText(lbl.label, px + padX + dotR * 2 + gap, py + pillH / 2 + 0.5 * dprScale)
        ctx.restore()
      }
    }

    return outCanvas.toDataURL('image/png')
  }

  function undoMeasurePoint(): void {
    if (measurePoints.length === 0) return
    if (measureAreaClosed) {
      measureAreaClosed = false
    } else {
      measurePoints = measurePoints.slice(0, -1)
    }
    rebuildMeasureStaticVisuals()
    updateMeasurePreviewVisuals()
    emitMeasureState()
  }

  function closeMeasureArea(): boolean {
    if (measureMode !== 'area' || measureAreaClosed || measurePoints.length < 3) return false
    measureAreaClosed = true
    measureHoverPoint = null
    measureHoverSnapClose = false
    rebuildMeasureStaticVisuals()
    updateMeasurePreviewVisuals()
    emitMeasureState()
    return true
  }

  function raycastModelSurface(clientX: number, clientY: number): BimMeasurePoint | null {
    if (!THREE || !renderer || !camera || !raycaster || meshEntries.length === 0) return null
    const rect = renderer.domElement.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    )
    raycaster.setFromCamera(ndc, camera)
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    if (visibleMeshes.length === 0) return null
    const hits = raycaster.intersectObjects(visibleMeshes, false)
    for (const hit of hits) {
      if (clipState.enabled && clipPlane && clipPlane.distanceToPoint(hit.point) < -0.002) {
        continue
      }
      return {
        x: Math.round(hit.point.x * 1000) / 1000,
        y: Math.round(hit.point.y * 1000) / 1000,
        z: Math.round(hit.point.z * 1000) / 1000
      }
    }
    return null
  }

  function isPointerNearFirstMeasurePoint(clientX: number, clientY: number): boolean {
    if (!THREE || !renderer || !camera || measurePoints.length < 3) return false
    const rect = renderer.domElement.getBoundingClientRect()
    const p0 = new THREE.Vector3(measurePoints[0].x, measurePoints[0].y, measurePoints[0].z)
    p0.project(camera)
    if (p0.z > 1) return false
    const sx = rect.left + (p0.x * 0.5 + 0.5) * rect.width
    const sy = rect.top + (-p0.y * 0.5 + 0.5) * rect.height
    return Math.hypot(clientX - sx, clientY - sy) <= 18
  }

  function createPinBadgeTexture(
    threeMod: ThreeModule,
    num: number,
    status: 'open' | 'in_progress' | 'resolved'
  ): ThreeTypes.CanvasTexture {
    const size = 96
    const c = document.createElement('canvas')
    c.width = size
    c.height = size
    const ctx = c.getContext('2d')!
    const isResolved = status === 'resolved'
    const bg = isResolved ? '#4ade80' : '#facc15'
    const fg = '#06101e'

    // Halo discreto
    ctx.beginPath()
    ctx.arc(size / 2, size / 2, 42, 0, Math.PI * 2)
    ctx.fillStyle = isResolved ? 'rgba(74, 222, 128, 0.28)' : 'rgba(250, 204, 21, 0.28)'
    ctx.fill()

    // Círculo principal
    ctx.beginPath()
    ctx.arc(size / 2, size / 2, 34, 0, Math.PI * 2)
    ctx.fillStyle = bg
    ctx.fill()
    ctx.lineWidth = 5
    ctx.strokeStyle = '#06101e'
    ctx.stroke()

    // Número (#1, #2...)
    ctx.fillStyle = fg
    ctx.font = '800 30px "JetBrains Mono", Consolas, monospace'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(`#${num}`, size / 2, size / 2 + 1)

    const tex = new threeMod.CanvasTexture(c)
    tex.needsUpdate = true
    return tex
  }

  function clearPins(): void {
    if (pinsGroup) {
      while (pinsGroup.children.length > 0) {
        pinsGroup.remove(pinsGroup.children[0])
      }
    }
    for (const res of pinDisposables) {
      res.texture.dispose()
      res.spriteMat.dispose()
      res.dotGeo.dispose()
      res.dotMat.dispose()
    }
    pinDisposables = []
  }

  function rebuildPins(): void {
    clearPins()
    if (!THREE || !pinsGroup || pendingPins.length === 0) {
      renderOnce()
      return
    }

    for (const pin of pendingPins) {
      const isResolved = pin.status === 'resolved'
      const colorHex = isResolved ? 0x4ade80 : 0xfacc15

      const dotGeo = new THREE.SphereGeometry(0.06, 12, 12)
      const dotMat = new THREE.MeshBasicMaterial({
        color: colorHex,
        depthTest: false
      })
      const dot = new THREE.Mesh(dotGeo, dotMat)
      dot.position.set(pin.x, pin.y, pin.z)
      dot.renderOrder = 24
      dot.userData.pinId = pin.id
      pinsGroup.add(dot)

      const texture = createPinBadgeTexture(THREE, pin.number, pin.status)
      const spriteMat = new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        depthTest: false,
        depthWrite: false
      })
      const sprite = new THREE.Sprite(spriteMat)
      sprite.position.set(pin.x, pin.y + 0.26, pin.z)
      sprite.scale.set(0.36, 0.36, 1)
      sprite.renderOrder = 25
      sprite.userData.pinId = pin.id
      pinsGroup.add(sprite)

      pinDisposables.push({ texture, spriteMat, dotGeo, dotMat })
    }

    pinsGroup.updateMatrixWorld(true)
    renderOnce()
  }

  function setAnnotationPins(pins: BimAnnotationPin[]): void {
    pendingPins = pins.map((p) => ({ ...p }))
    rebuildPins()
  }

  function applyXrayMaterials(): void {
    if (meshEntries.length === 0) return

    if (xrayActive) {
      if (batchedGroup) batchedGroup.visible = false
      if (modelGroup) modelGroup.visible = true

      const hasMep = meshEntries.some((e) => isMepClass(e.ifcClass))
      const hasStructural = meshEntries.some((e) => isStructuralOrWallClass(e.ifcClass))
      const selectiveWalls = hasMep && hasStructural

      for (const entry of meshEntries) {
        const makeTranslucent = selectiveWalls
          ? isStructuralOrWallClass(entry.ifcClass)
          : !isMepClass(entry.ifcClass)
        if (makeTranslucent) {
          entry.baseMaterial.transparent = true
          entry.baseMaterial.opacity = 0.25
          entry.baseMaterial.depthWrite = false
        } else {
          entry.baseMaterial.transparent = entry.origTransparent
          entry.baseMaterial.opacity = entry.origOpacity
          entry.baseMaterial.depthWrite = entry.origDepthWrite
        }
        entry.baseMaterial.needsUpdate = true
      }
    } else {
      for (const entry of meshEntries) {
        entry.baseMaterial.transparent = entry.origTransparent
        entry.baseMaterial.opacity = entry.origOpacity
        entry.baseMaterial.depthWrite = entry.origDepthWrite
        entry.baseMaterial.needsUpdate = true
      }
      if (!isHighlightActive && batchedGroup && batchedEntries.length > 0 && modelGroup) {
        batchedGroup.visible = true
        modelGroup.visible = false
      }
    }

    renderOnce()
  }

  function setEyeHeight(preset: BimEyeHeightPreset): void {
    const prevTarget = targetEyeHeightM
    targetEyeHeightM = preset
    if (navMode !== 'walk') {
      currentEyeHeightM = preset
      emitWalkStatus(true)
      return
    }
    const deltaY = preset - currentEyeHeightM
    if (Math.abs(deltaY) < 0.005 && prevTarget === preset) {
      emitWalkStatus(true)
      return
    }
    teleportAnim = null
    heightAnim = {
      startEye: currentEyeHeightM,
      endEye: preset,
      startY: walkPos.y,
      endY: Math.max(bboxMin.y + 0.35, walkPos.y + deltaY),
      startTime: performance.now(),
      durationMs: 220
    }
    emitWalkStatus(true)
    ensureWalkLoop()
  }

  function setXrayMode(enabled: boolean): void {
    if (xrayActive === enabled) {
      emitWalkStatus(true)
      return
    }
    xrayActive = enabled
    applyXrayMaterials()
    emitWalkStatus(true)
  }

  function getWalkCameraSnapshot(): BimWalkCameraSnapshot {
    const centerHit = computeCenterHit()
    const basePos =
      navMode === 'walk'
        ? { x: walkPos.x, y: walkPos.y, z: walkPos.z }
        : camera
          ? { x: camera.position.x, y: camera.position.y, z: camera.position.z }
          : { x: walkPos.x, y: walkPos.y, z: walkPos.z }

    let snapYaw = walkYaw
    let snapPitch = walkPitch
    if (navMode !== 'walk') {
      const dx = target.x - basePos.x
      const dy = target.y - basePos.y
      const dz = target.z - basePos.z
      const horiz = Math.hypot(dx, dz) || 1
      snapYaw = Math.atan2(-dx, -dz)
      snapPitch = Math.max(-1.42, Math.min(1.42, Math.atan2(dy, horiz)))
    }

    const fallbackFront = resolvePinPointFromSnapshot({
      x: basePos.x,
      y: basePos.y,
      z: basePos.z,
      yaw: snapYaw,
      pitch: snapPitch,
      eyeHeightM: targetEyeHeightM
    })
    const pinPt = centerHit?.point ?? fallbackFront

    return {
      x: Math.round(basePos.x * 1000) / 1000,
      y: Math.round(basePos.y * 1000) / 1000,
      z: Math.round(basePos.z * 1000) / 1000,
      yaw: Math.round(snapYaw * 1000) / 1000,
      pitch: Math.round(snapPitch * 1000) / 1000,
      eyeHeightM: targetEyeHeightM,
      hitX: pinPt.x,
      hitY: pinPt.y,
      hitZ: pinPt.z
    }
  }

  function normalizeAngleDelta(fromRad: number, toRad: number): number {
    return Math.atan2(Math.sin(toRad - fromRad), Math.cos(toRad - fromRad))
  }

  function getFullCameraState(): BimCameraPersistState {
    const base =
      navMode === 'walk'
        ? { x: walkPos.x, y: walkPos.y, z: walkPos.z }
        : camera
          ? { x: camera.position.x, y: camera.position.y, z: camera.position.z }
          : { x: walkPos.x, y: walkPos.y, z: walkPos.z }
    return {
      navMode,
      x: Math.round(base.x * 1000) / 1000,
      y: Math.round(base.y * 1000) / 1000,
      z: Math.round(base.z * 1000) / 1000,
      yaw: Math.round(walkYaw * 1000) / 1000,
      pitch: Math.round(walkPitch * 1000) / 1000,
      eyeHeightM: targetEyeHeightM,
      targetX: Math.round(target.x * 1000) / 1000,
      targetY: Math.round(target.y * 1000) / 1000,
      targetZ: Math.round(target.z * 1000) / 1000,
      radius: Math.round(radius * 1000) / 1000,
      theta: Math.round(theta * 1000) / 1000,
      phi: Math.round(phi * 1000) / 1000
    }
  }

  function restoreFullCameraState(state: BimCameraPersistState): void {
    target = { x: state.targetX, y: state.targetY, z: state.targetZ }
    radius = Math.max(1.2, Math.min(400, state.radius))
    theta = state.theta
    phi = Math.max(0.08, Math.min(Math.PI - 0.08, state.phi))
    targetEyeHeightM = state.eyeHeightM
    currentEyeHeightM = state.eyeHeightM

    if (state.navMode === 'walk') {
      applyWalkCameraSnapshot(
        {
          x: state.x,
          y: state.y,
          z: state.z,
          yaw: state.yaw,
          pitch: state.pitch,
          eyeHeightM: state.eyeHeightM
        },
        false
      )
    } else {
      navMode = 'orbit'
      if (camera) camera.fov = ORBIT_FOV
      updateCameraPosition()
      emitWalkStatus(true)
    }
  }

  function applyWalkCameraSnapshot(snapshot: BimWalkCameraSnapshot, animate = true): void {
    const wasOrbit = navMode !== 'walk'
    const startSnap = getWalkCameraSnapshot()

    navMode = 'walk'
    pressedKeys.clear()
    teleportAnim = null
    heightAnim = null
    cameraFlyAnim = null
    stopWalkLoop()

    const clampedPitch = Math.max(-1.42, Math.min(1.42, snapshot.pitch))
    targetEyeHeightM = snapshot.eyeHeightM

    if (camera) {
      camera.fov = WALK_FOV
    }

    const dist = Math.hypot(
      snapshot.x - startSnap.x,
      snapshot.y - startSnap.y,
      snapshot.z - startSnap.z
    )
    const angDiff =
      Math.abs(normalizeAngleDelta(startSnap.yaw, snapshot.yaw)) +
      Math.abs(clampedPitch - startSnap.pitch)

    if (!animate || (!wasOrbit && dist < 0.05 && angDiff < 0.02)) {
      currentEyeHeightM = snapshot.eyeHeightM
      walkPos = { x: snapshot.x, y: snapshot.y, z: snapshot.z }
      walkYaw = snapshot.yaw
      walkPitch = clampedPitch
      updateWalkCamera()
      emitWalkStatus(true)
      return
    }

    walkPos = { x: startSnap.x, y: startSnap.y, z: startSnap.z }
    walkYaw = startSnap.yaw
    walkPitch = startSnap.pitch
    currentEyeHeightM = startSnap.eyeHeightM

    cameraFlyAnim = {
      startX: startSnap.x,
      startY: startSnap.y,
      startZ: startSnap.z,
      startYaw: startSnap.yaw,
      startPitch: startSnap.pitch,
      startEye: startSnap.eyeHeightM,
      endX: snapshot.x,
      endY: snapshot.y,
      endZ: snapshot.z,
      endYaw: startSnap.yaw + normalizeAngleDelta(startSnap.yaw, snapshot.yaw),
      endPitch: clampedPitch,
      endEye: snapshot.eyeHeightM,
      startTime: performance.now(),
      durationMs: 420
    }
    updateWalkCamera()
    emitWalkStatus(true)
    ensureWalkLoop()
  }

  function updateWalkCamera(): void {
    if (!camera) return
    camera.position.set(walkPos.x, walkPos.y, walkPos.z)
    const cosPitch = Math.cos(walkPitch)
    const lookX = walkPos.x - Math.sin(walkYaw) * cosPitch
    const lookY = walkPos.y + Math.sin(walkPitch)
    const lookZ = walkPos.z - Math.cos(walkYaw) * cosPitch
    camera.lookAt(lookX, lookY, lookZ)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld(true)
    emitWalkStatus()
    renderOnce()
  }

  function updateCameraPosition(): void {
    if (!camera) return
    if (navMode === 'walk') {
      updateWalkCamera()
      return
    }
    const sinPhi = Math.sin(phi)
    const cx = target.x + radius * sinPhi * Math.sin(theta)
    const cy = target.y + radius * Math.cos(phi)
    const cz = target.z + radius * sinPhi * Math.cos(theta)
    camera.position.set(cx, cy, cz)
    camera.lookAt(target.x, target.y, target.z)
    camera.updateProjectionMatrix()
    renderOnce()
  }

  function sampleFloorYAt(x: number, fromY: number, z: number, maxDist: number): number | null {
    if (!THREE || !raycaster || meshEntries.length === 0) return null
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    if (visibleMeshes.length === 0) return null
    raycaster.set(new THREE.Vector3(x, fromY, z), new THREE.Vector3(0, -1, 0))
    raycaster.near = 0.05
    raycaster.far = maxDist
    const hits = raycaster.intersectObjects(visibleMeshes, false)
    raycaster.near = 0
    raycaster.far = Infinity
    if (hits.length === 0) return null
    return hits[0].point.y
  }

  function isBlockedByWall(dx: number, dz: number): boolean {
    if (noclip || !THREE || !raycaster || meshEntries.length === 0) return false
    const len = Math.hypot(dx, dz)
    if (len < 1e-5) return false
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    if (visibleMeshes.length === 0) return false
    const dir = new THREE.Vector3(dx / len, 0, dz / len)
    const chestDrop = Math.min(0.55, currentEyeHeightM * 0.42)
    const origin = new THREE.Vector3(walkPos.x, walkPos.y - chestDrop, walkPos.z)
    raycaster.set(origin, dir)
    raycaster.near = 0.05
    raycaster.far = Math.max(WALL_COLLISION_DIST_M, len + 0.15)
    const hits = raycaster.intersectObjects(visibleMeshes, false)
    raycaster.near = 0
    raycaster.far = Infinity
    return hits.length > 0
  }

  function stopWalkLoop(): void {
    if (walkLoopRafId !== null) {
      window.cancelAnimationFrame(walkLoopRafId)
      walkLoopRafId = null
    }
    walkLoopLastTime = 0
  }

  function ensureWalkLoop(): void {
    if (disposed || isPageHidden || isWebglContextLost || navMode !== 'walk') return
    if (walkLoopRafId !== null) return
    walkLoopLastTime = performance.now()
    const tick = (now: number): void => {
      walkLoopRafId = null
      if (disposed || navMode !== 'walk') return
      const dt = Math.min(0.05, Math.max(0.001, (now - walkLoopLastTime) / 1000))
      walkLoopLastTime = now

      let changed = false

      if (cameraFlyAnim) {
        const rawF = Math.min(1, (now - cameraFlyAnim.startTime) / cameraFlyAnim.durationMs)
        const easeF = 1 - Math.pow(1 - rawF, 3)
        walkPos.x = cameraFlyAnim.startX + (cameraFlyAnim.endX - cameraFlyAnim.startX) * easeF
        walkPos.y = cameraFlyAnim.startY + (cameraFlyAnim.endY - cameraFlyAnim.startY) * easeF
        walkPos.z = cameraFlyAnim.startZ + (cameraFlyAnim.endZ - cameraFlyAnim.startZ) * easeF
        walkYaw = cameraFlyAnim.startYaw + (cameraFlyAnim.endYaw - cameraFlyAnim.startYaw) * easeF
        walkPitch = cameraFlyAnim.startPitch + (cameraFlyAnim.endPitch - cameraFlyAnim.startPitch) * easeF
        currentEyeHeightM = cameraFlyAnim.startEye + (cameraFlyAnim.endEye - cameraFlyAnim.startEye) * easeF
        changed = true
        if (rawF >= 1) {
          currentEyeHeightM = cameraFlyAnim.endEye
          cameraFlyAnim = null
        }
      } else if (heightAnim) {
        const rawH = Math.min(1, (now - heightAnim.startTime) / heightAnim.durationMs)
        const easeH = 1 - Math.pow(1 - rawH, 3)
        currentEyeHeightM = heightAnim.startEye + (heightAnim.endEye - heightAnim.startEye) * easeH
        walkPos.y = heightAnim.startY + (heightAnim.endY - heightAnim.startY) * easeH
        changed = true
        if (rawH >= 1) {
          currentEyeHeightM = heightAnim.endEye
          heightAnim = null
        }
      }

      if (teleportAnim) {
        const rawT = Math.min(1, (now - teleportAnim.startTime) / teleportAnim.durationMs)
        const ease = 1 - Math.pow(1 - rawT, 3)
        walkPos.x = teleportAnim.startX + (teleportAnim.endX - teleportAnim.startX) * ease
        walkPos.y = teleportAnim.startY + (teleportAnim.endY - teleportAnim.startY) * ease
        walkPos.z = teleportAnim.startZ + (teleportAnim.endZ - teleportAnim.startZ) * ease
        changed = true
        if (rawT >= 1) {
          teleportAnim = null
        }
      } else if (
        pressedKeys.size > 0 ||
        touchWalkInput.forward !== 0 ||
        touchWalkInput.right !== 0 ||
        touchWalkInput.vertical !== 0
      ) {
        const isFast = pressedKeys.has('ShiftLeft') || pressedKeys.has('ShiftRight')
        const moveSpeed = isFast ? 7.5 : 3.2
        const vertSpeed = isFast ? 4.8 : 2.4

        let forwardInput = touchWalkInput.forward
        let rightInput = touchWalkInput.right
        let vertInput = touchWalkInput.vertical

        if (pressedKeys.has('KeyW') || pressedKeys.has('ArrowUp')) forwardInput += 1
        if (pressedKeys.has('KeyS') || pressedKeys.has('ArrowDown')) forwardInput -= 1
        if (pressedKeys.has('KeyD') || pressedKeys.has('ArrowRight')) rightInput += 1
        if (pressedKeys.has('KeyA') || pressedKeys.has('ArrowLeft')) rightInput -= 1
        if (pressedKeys.has('KeyE') || pressedKeys.has('PageUp')) vertInput += 1
        if (pressedKeys.has('KeyQ') || pressedKeys.has('PageDown')) vertInput -= 1

        if (forwardInput !== 0 || rightInput !== 0) {
          const fwdX = -Math.sin(walkYaw)
          const fwdZ = -Math.cos(walkYaw)
          const rgtX = Math.cos(walkYaw)
          const rgtZ = -Math.sin(walkYaw)
          // Preserva magnitude analógica do joystick (0..1) e normaliza apenas diagonais > 1
          const len = Math.hypot(forwardInput, rightInput)
          const normScale = len > 1 ? 1 / len : 1
          const stepX = (fwdX * forwardInput + rgtX * rightInput) * normScale * moveSpeed * dt
          const stepZ = (fwdZ * forwardInput + rgtZ * rightInput) * normScale * moveSpeed * dt

          if (!isBlockedByWall(stepX, stepZ)) {
            walkPos.x += stepX
            walkPos.z += stepZ
            changed = true
          } else {
            // Tenta deslizar separadamente nos eixos X ou Z
            if (!isBlockedByWall(stepX, 0)) {
              walkPos.x += stepX
              changed = true
            }
            if (!isBlockedByWall(0, stepZ)) {
              walkPos.z += stepZ
              changed = true
            }
          }
        }

        if (vertInput !== 0) {
          heightAnim = null
          walkPos.y = Math.max(bboxMin.y + 0.35, walkPos.y + vertInput * vertSpeed * dt)
          changed = true
        } else if (!noclip && !heightAnim && changed) {
          const floorY = sampleFloorYAt(walkPos.x, walkPos.y - 0.15, walkPos.z, 2.6)
          if (floorY !== null) {
            const targetEyeY = floorY + currentEyeHeightM
            walkPos.y += (targetEyeY - walkPos.y) * Math.min(1, dt * 10)
          }
        }
      }

      if (changed) {
        applyRendererPixelRatio(true)
        schedulePixelRatioRestore()
        updateWalkCamera()
      }

      const hasTouchWalk =
        touchWalkInput.forward !== 0 ||
        touchWalkInput.right !== 0 ||
        touchWalkInput.vertical !== 0
      if (
        teleportAnim !== null ||
        heightAnim !== null ||
        cameraFlyAnim !== null ||
        pressedKeys.size > 0 ||
        hasTouchWalk
      ) {
        walkLoopRafId = window.requestAnimationFrame(tick)
      }
    }
    walkLoopRafId = window.requestAnimationFrame(tick)
  }

  function setTouchWalkInput(input: { forward?: number; right?: number; vertical?: number }): void {
    if (typeof input.forward === 'number') touchWalkInput.forward = input.forward
    if (typeof input.right === 'number') touchWalkInput.right = input.right
    if (typeof input.vertical === 'number') touchWalkInput.vertical = input.vertical
    if (
      navMode === 'walk' &&
      (touchWalkInput.forward !== 0 || touchWalkInput.right !== 0 || touchWalkInput.vertical !== 0)
    ) {
      teleportAnim = null
      cameraFlyAnim = null
      ensureWalkLoop()
    }
  }

  function setTouchTeleportArmed(armed: boolean): void {
    touchTeleportArmed = armed
    container.classList.toggle('is-teleport-armed', armed)
  }

  function setNavigationMode(mode: BimNavigationMode): void {
    if (navMode === mode) return
    navMode = mode
    pressedKeys.clear()
    touchWalkInput.forward = 0
    touchWalkInput.right = 0
    touchWalkInput.vertical = 0
    setTouchTeleportArmed(false)
    teleportAnim = null
    stopWalkLoop()

    if (!camera) {
      emitWalkStatus(true)
      return
    }

    if (mode === 'walk') {
      camera.fov = WALK_FOV
      currentEyeHeightM = targetEyeHeightM
      const cx = (bboxMin.x + bboxMax.x) / 2
      const cz = (bboxMin.z + bboxMax.z) / 2
      const span = Math.max(4, bboxMax.x - bboxMin.x, bboxMax.z - bboxMin.z)
      const startZ = cz + Math.min(span * 0.35, 8)
      const probedFloor = sampleFloorYAt(cx, bboxMax.y + 0.5, startZ, Math.max(6, bboxMax.y - bboxMin.y + 2))
      const baseFloorY = probedFloor ?? bboxMin.y
      walkPos = {
        x: cx,
        y: baseFloorY + targetEyeHeightM,
        z: startZ
      }
      walkYaw = 0
      walkPitch = 0
      updateWalkCamera()
      emitWalkStatus(true)
    } else {
      heightAnim = null
      camera.fov = ORBIT_FOV
      updateCameraPosition()
      emitWalkStatus(true)
    }
  }

  function applyMicroscopicDetailCulling(): void {
    if (!camera || !renderer || !modelGroup || !modelGroup.visible || isHighlightActive) return
    const viewportHeight = Math.max(1, container.clientHeight)
    const tanHalfFov = Math.tan(((camera.fov * Math.PI) / 180) * 0.5)
    const camX = camera.position.x
    const camY = camera.position.y
    const camZ = camera.position.z
    // Em arquivos grandes (> 50 MB / Modo Alto Desempenho) ou touch, oculta microdetalhes distantes mais agressivamente
    const minProjectedPx = highPerformanceMode ? 3.5 : isTouchDevice ? 2.4 : 1.5

    for (const entry of meshEntries) {
      if (entry.boundingRadius <= 0) {
        entry.mesh.visible = true
        continue
      }
      const dx = entry.boundingCenter[0] - camX
      const dy = entry.boundingCenter[1] - camY
      const dz = entry.boundingCenter[2] - camZ
      const dist = Math.max(0.01, Math.hypot(dx, dy, dz))
      const projectedPx = (entry.boundingRadius * viewportHeight) / (dist * tanHalfFov)
      entry.mesh.visible = projectedPx >= minProjectedPx
    }
  }

  /**
   * Renderização sob demanda (On-Demand Rendering): agenda 1 único frame por interação.
   * Em repouso absoluto, uso de CPU/GPU cai próximo a zero.
   */
  function requestRender(): void {
    if (disposed || isPageHidden || isWebglContextLost || !renderer || !scene || !camera) return
    if (rafId !== null) return
    rafId = window.requestAnimationFrame(() => {
      rafId = null
      if (!disposed && !isPageHidden && !isWebglContextLost && renderer && scene && camera) {
        applyMicroscopicDetailCulling()
        updateMeasureScreenOverlays()
        updateNetworkMarkupScreenOverlays()
        renderer.render(scene, camera)
        if (pendingDiagLog) {
          const diag = pendingDiagLog
          pendingDiagLog = null
          console.info(
            `[BIM 3D Diagnóstico] Origem: ${diag.source} | Malhas (elementos): ${meshEntries.length} | Batched: ${batchedEntries.length} (${batchedGroup?.visible ? 'ativo' : 'inativo'}) | Triângulos: ${diag.totalTriangles.toLocaleString('pt-BR')} | Draw calls: ${renderer.info.render.calls} | Geometrias GPU: ${renderer.info.memory.geometries} | pixelRatio: ${renderer.getPixelRatio()}`
          )
        }
      }
    })
  }

  const renderOnce = requestRender

  function applyClipPlane(): void {
    if (!THREE || !renderer || !clipPlane) return
    renderer.localClippingEnabled = clipState.enabled

    const sign = clipState.inverted ? 1 : -1
    let minVal = bboxMin.y
    let maxVal = bboxMax.y
    if (clipState.axis === 'x') {
      minVal = bboxMin.x
      maxVal = bboxMax.x
      clipPlane.normal.set(sign, 0, 0)
    } else if (clipState.axis === 'y') {
      minVal = bboxMin.y
      maxVal = bboxMax.y
      clipPlane.normal.set(0, sign, 0)
    } else {
      minVal = bboxMin.z
      maxVal = bboxMax.z
      clipPlane.normal.set(0, 0, sign)
    }

    const pos = minVal + (maxVal - minVal) * clipState.positionRatio
    clipPlane.constant = -sign * pos

    if (clipPlaneHelper) {
      clipPlaneHelper.visible = clipState.enabled
      const cx = (bboxMin.x + bboxMax.x) / 2
      const cy = (bboxMin.y + bboxMax.y) / 2
      const cz = (bboxMin.z + bboxMax.z) / 2
      const span = Math.max(
        2,
        bboxMax.x - bboxMin.x,
        bboxMax.y - bboxMin.y,
        bboxMax.z - bboxMin.z
      ) * 1.2
      clipPlaneHelper.scale.set(span, span, 1)

      if (clipState.axis === 'x') {
        clipPlaneHelper.position.set(pos, cy, cz)
        clipPlaneHelper.rotation.set(0, Math.PI / 2, 0)
      } else if (clipState.axis === 'y') {
        clipPlaneHelper.position.set(cx, pos, cz)
        clipPlaneHelper.rotation.set(-Math.PI / 2, 0, 0)
      } else {
        clipPlaneHelper.position.set(cx, cy, pos)
        clipPlaneHelper.rotation.set(0, 0, 0)
      }
    }

    const planes = clipState.enabled ? [clipPlane] : []
    for (const entry of meshEntries) {
      entry.baseMaterial.clippingPlanes = planes
      entry.baseMaterial.needsUpdate = true
    }
    if (sharedHighlightMaterial) {
      sharedHighlightMaterial.clippingPlanes = planes
      sharedHighlightMaterial.needsUpdate = true
    }
    for (const batch of batchedEntries) {
      batch.material.clippingPlanes = planes
      batch.material.needsUpdate = true
    }

    renderOnce()
  }

  function applyCanvasTheme(): void {
    if (!THREE || !scene) return
    const isLight = canvasTheme === 'light'
    scene.background = new THREE.Color(isLight ? '#f1f5f9' : '#091325')
    if (gridHelper) {
      const gridY = gridHelper.position.y
      scene.remove(gridHelper)
      gridHelper.geometry.dispose()
      if (Array.isArray(gridHelper.material)) {
        gridHelper.material.forEach((m) => m.dispose())
      } else {
        gridHelper.material.dispose()
      }
      gridHelper = isLight
        ? new THREE.GridHelper(40, 40, 0x94a3b8, 0xcbd5e1)
        : new THREE.GridHelper(40, 40, 0x334155, 0x1e293b)
      gridHelper.position.y = gridY
      scene.add(gridHelper)
    }
    container.classList.toggle('is-light-canvas', isLight)
    renderOnce()
  }

  async function ensureInitialized(): Promise<void> {
    if (renderer && scene && camera && THREE) return

    THREE = await loadThreeLazy()
    if (disposed) return

    const width = Math.max(300, container.clientWidth)
    const height = Math.max(260, container.clientHeight)

    scene = new THREE.Scene()
    scene.background = new THREE.Color(canvasTheme === 'light' ? '#f1f5f9' : '#091325')

    camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 2000)

    // Estabilização GPU: antialias desativado, sombras desativadas e pixelRatio fixo em 1
    renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'default',
      preserveDrawingBuffer: false
    })
    renderer.shadowMap.enabled = false
    renderer.setPixelRatio(1)
    renderer.setSize(width, height)
    renderer.localClippingEnabled = false
    renderer.domElement.className = 'bim-webgl-canvas'
    renderer.domElement.addEventListener('webglcontextlost', handleWebglContextLost, false)
    renderer.domElement.addEventListener('webglcontextrestored', handleWebglContextRestored, false)
    measureLabelsOverlayEl = document.createElement('div')
    measureLabelsOverlayEl.className = 'bim-measure-labels-layer'
    measureLabelsOverlayEl.setAttribute('aria-hidden', 'true')
    container.replaceChildren(renderer.domElement, measureLabelsOverlayEl)

    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.05)
    scene.add(hemi)

    const dir1 = new THREE.DirectionalLight(0xffffff, 0.95)
    dir1.position.set(25, 40, 25)
    scene.add(dir1)

    const dir2 = new THREE.DirectionalLight(0x93c5fd, 0.45)
    dir2.position.set(-20, 15, -25)
    scene.add(dir2)

    gridHelper = new THREE.GridHelper(40, 40, 0x334155, 0x1e293b)
    scene.add(gridHelper)

    modelGroup = new THREE.Group()
    scene.add(modelGroup)

    batchedGroup = new THREE.Group()
    batchedGroup.visible = false
    scene.add(batchedGroup)

    pinsGroup = new THREE.Group()
    scene.add(pinsGroup)
    rebuildPins()

    networkMarkupsGroup = new THREE.Group()
    scene.add(networkMarkupsGroup)
    rebuildNetworkMarkups()

    measureGroup = new THREE.Group()
    measureStaticGroup = new THREE.Group()
    measurePreviewGroup = new THREE.Group()
    measureGroup.add(measureStaticGroup)
    measureGroup.add(measurePreviewGroup)
    scene.add(measureGroup)

    clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 10)
    const helperGeom = new THREE.PlaneGeometry(1, 1)
    const helperMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthWrite: false
    })
    clipPlaneHelper = new THREE.Mesh(helperGeom, helperMat)
    clipPlaneHelper.visible = false
    scene.add(clipPlaneHelper)

    raycaster = new THREE.Raycaster()

    const canvas = renderer.domElement
    canvas.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    canvas.addEventListener('dblclick', handleDoubleClick)
    canvas.addEventListener('contextmenu', handleContextMenu)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleWindowBlur)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pagehide', handlePageHide)

    resizeObserver = new ResizeObserver(() => {
      if (!renderer || !camera || !scene) return
      const w = Math.max(100, container.clientWidth)
      const h = Math.max(100, container.clientHeight)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h)
      requestRender()
    })
    resizeObserver.observe(container)

    updateCameraPosition()
  }

  function handleContextMenu(e: MouseEvent): void {
    e.preventDefault()
  }

  function handleWebglContextLost(e: Event): void {
    e.preventDefault()
    isWebglContextLost = true
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    stopWalkLoop()
    console.warn('[BimViewer] webglcontextlost capturado — renderização pausada até restauração.')
  }

  function handleWebglContextRestored(): void {
    isWebglContextLost = false
    if (disposed) return
    applyRendererPixelRatio(false)
    requestRender()
  }

  function handlePageHide(): void {
    if (disposed || meshEntries.length === 0) return
    onSuspendSaveState?.(getFullCameraState())
  }

  function handleVisibilityChange(): void {
    if (disposed) return
    isPageHidden = document.hidden
    if (isPageHidden) {
      // Pausa loops de renderização e salva estado da câmera sem descartar o modelo em memória
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
      stopWalkLoop()
      pressedKeys.clear()
      touchWalkInput.forward = 0
      touchWalkInput.right = 0
      touchWalkInput.vertical = 0
      activeTouchPointers.clear()
      activeDragPointerId = null
      dragMode = 'none'
      if (meshEntries.length > 0) {
        onSuspendSaveState?.(getFullCameraState())
      }
    } else if (!isWebglContextLost) {
      // Ao voltar do segundo plano, apenas redesenha a cena já existente em memória
      requestRender()
    }
  }

  function applyRendererPixelRatio(_isInteracting: boolean): void {
    if (!renderer) return
    // Temporariamente fixo em 1 para estabilizar GPU integrada em notebooks e tablets
    renderer.setPixelRatio(1)
  }

  function schedulePixelRatioRestore(): void {
    if (wheelIdleTimer !== null) {
      window.clearTimeout(wheelIdleTimer)
    }
    wheelIdleTimer = window.setTimeout(() => {
      wheelIdleTimer = null
      applyRendererPixelRatio(false)
      renderOnce()
    }, 150)
  }

  function isTypingTarget(el: EventTarget | null): boolean {
    if (!(el instanceof HTMLElement)) return false
    const tag = el.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
  }

  const WALK_CONTROL_KEYS = new Set([
    'KeyW',
    'KeyA',
    'KeyS',
    'KeyD',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'KeyQ',
    'KeyE',
    'PageUp',
    'PageDown',
    'ShiftLeft',
    'ShiftRight'
  ])

  function handleKeyDown(e: KeyboardEvent): void {
    if (disposed || isTypingTarget(e.target)) return
    if (container.offsetParent === null) return

    // Atalhos da Medição 3D (funcionam em Órbita e em 1ª Pessoa)
    if (measureMode !== 'off') {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        undoMeasurePoint()
        return
      }
      if (!e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.key === 'Backspace') {
          e.preventDefault()
          undoMeasurePoint()
          return
        }
        if (e.key === 'Enter' && measureMode === 'area' && !measureAreaClosed && measurePoints.length >= 3) {
          e.preventDefault()
          closeMeasureArea()
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          setMeasureMode('off')
          return
        }
      }
    }

    if (networkPlacementActive && e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault()
      setNetworkPlacementMode(false)
      return
    }

    if (e.ctrlKey || e.altKey || e.metaKey) return

    if (e.code === 'KeyM' && !e.repeat && meshEntries.length > 0) {
      e.preventDefault()
      setMeasureMode(measureMode === 'off' ? 'distance' : 'off')
      return
    }

    if (navMode !== 'walk') return
    if (e.key === 'Escape') {
      e.preventDefault()
      setNavigationMode('orbit')
      return
    }
    if (e.code === 'KeyC' && !e.repeat) {
      e.preventDefault()
      setEyeHeight(targetEyeHeightM === 0.85 ? 1.7 : 0.85)
      return
    }
    if (e.code === 'Digit1' && !e.repeat) {
      e.preventDefault()
      setEyeHeight(1.7)
      return
    }
    if (e.code === 'Digit2' && !e.repeat) {
      e.preventDefault()
      setEyeHeight(1.15)
      return
    }
    if (e.code === 'Digit3' && !e.repeat) {
      e.preventDefault()
      setEyeHeight(0.85)
      return
    }
    if (e.code === 'KeyX' && !e.repeat) {
      e.preventDefault()
      setXrayMode(!xrayActive)
      return
    }
    if (e.code === 'KeyN' && !e.repeat) {
      e.preventDefault()
      onAnnotateHereShortcut?.()
      return
    }
    if (WALK_CONTROL_KEYS.has(e.code)) {
      if (e.code.startsWith('Arrow') || e.code === 'PageUp' || e.code === 'PageDown') {
        e.preventDefault()
      }
      teleportAnim = null
      cameraFlyAnim = null
      pressedKeys.add(e.code)
      ensureWalkLoop()
    }
  }

  function handleKeyUp(e: KeyboardEvent): void {
    if (pressedKeys.has(e.code)) {
      pressedKeys.delete(e.code)
    }
  }

  function handleWindowBlur(): void {
    pressedKeys.clear()
    touchWalkInput.forward = 0
    touchWalkInput.right = 0
    touchWalkInput.vertical = 0
    activeTouchPointers.clear()
    activeDragPointerId = null
    dragMode = 'none'
    wasPinching = false
  }

  function showTouchMeasureTapPulse(clientX: number, clientY: number): void {
    if (!measureLabelsOverlayEl || !renderer) return
    const rect = renderer.domElement.getBoundingClientRect()
    const pulse = document.createElement('div')
    pulse.className = 'bim-measure-tap-pulse'
    pulse.style.left = `${(clientX - rect.left).toFixed(1)}px`
    pulse.style.top = `${(clientY - rect.top).toFixed(1)}px`
    measureLabelsOverlayEl.appendChild(pulse)
    window.setTimeout(() => pulse.remove(), 340)
  }

  function teleportToFloorAtClientPos(clientX: number, clientY: number): boolean {
    if (navMode !== 'walk' || !renderer || !camera || !raycaster || !THREE || meshEntries.length === 0) {
      return false
    }
    const rect = renderer.domElement.getBoundingClientRect()
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    )
    raycaster.setFromCamera(ndc, camera)
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    const hits = raycaster.intersectObjects(visibleMeshes, false)
    if (hits.length === 0) return false

    const normalMatrix = new THREE.Matrix3()
    for (const hit of hits) {
      if (!hit.face) continue
      normalMatrix.getNormalMatrix(hit.object.matrixWorld)
      const worldNormal = hit.face.normal.clone().applyMatrix3(normalMatrix).normalize()
      if (Math.abs(worldNormal.y) >= 0.45) {
        heightAnim = null
        currentEyeHeightM = targetEyeHeightM
        teleportAnim = {
          startX: walkPos.x,
          startY: walkPos.y,
          startZ: walkPos.z,
          endX: hit.point.x,
          endY: hit.point.y + targetEyeHeightM,
          endZ: hit.point.z,
          startTime: performance.now(),
          durationMs: 320
        }
        ensureWalkLoop()
        return true
      }
    }
    return false
  }

  function handleDoubleClick(e: MouseEvent): void {
    if (measureMode !== 'off') {
      e.preventDefault()
      if (measureMode === 'distance') {
        // Modo Distância usa exatamente 2 cliques (P1 → P2); ignora duplo clique
        return
      }
      // Modo Área: remove ponto duplicado criado pelo segundo clique do duplo-clique e fecha o polígono
      if (measurePoints.length >= 2) {
        const a = measurePoints[measurePoints.length - 1]
        const b = measurePoints[measurePoints.length - 2]
        if (dist3d(a, b) < 0.03) {
          measurePoints = measurePoints.slice(0, -1)
        }
      }
      if (!measureAreaClosed && measurePoints.length >= 3) {
        closeMeasureArea()
      } else {
        rebuildMeasureStaticVisuals()
        emitMeasureState()
      }
      return
    }

    teleportToFloorAtClientPos(e.clientX, e.clientY)
  }

  function handlePointerDown(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (activeTouchPointers.size === 2) {
        const pts = Array.from(activeTouchPointers.values())
        lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
        lastPinchMidX = (pts[0].x + pts[1].x) * 0.5
        lastPinchMidY = (pts[0].y + pts[1].y) * 0.5
        wasPinching = true
        dragMode = 'none'
        activeDragPointerId = null
        applyRendererPixelRatio(true)
        return
      }
    }
    downX = e.clientX
    downY = e.clientY
    lastX = e.clientX
    lastY = e.clientY
    movedDistance = 0
    if (navMode === 'walk') {
      if (e.button === 0 || e.button === 2) {
        dragMode = 'walk-look'
      }
    } else if (e.button === 2 || e.button === 1 || e.shiftKey) {
      dragMode = 'pan'
    } else if (e.button === 0) {
      dragMode = 'orbit'
    }
    if (dragMode !== 'none') {
      activeDragPointerId = e.pointerId
      if (wheelIdleTimer !== null) {
        window.clearTimeout(wheelIdleTimer)
        wheelIdleTimer = null
      }
      applyRendererPixelRatio(true)
    }
  }

  function handlePointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch' && activeTouchPointers.has(e.pointerId)) {
      activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (activeTouchPointers.size === 2) {
        const pts = Array.from(activeTouchPointers.values())
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
        const midX = (pts[0].x + pts[1].x) * 0.5
        const midY = (pts[0].y + pts[1].y) * 0.5
        if (lastPinchDist > 4 && dist > 4) {
          const scaleDelta = lastPinchDist / dist
          if (navMode === 'walk') {
            const step = (dist - lastPinchDist) * 0.03
            const dx = -Math.sin(walkYaw) * step
            const dz = -Math.cos(walkYaw) * step
            if (!isBlockedByWall(dx, dz)) {
              walkPos.x += dx
              walkPos.z += dz
              updateWalkCamera()
            }
          } else {
            radius = Math.max(1.2, Math.min(400, radius * scaleDelta))
            const mdx = midX - lastPinchMidX
            const mdy = midY - lastPinchMidY
            const panSpeed = radius * 0.0018
            const rightX = Math.cos(theta)
            const rightZ = -Math.sin(theta)
            target.x -= mdx * panSpeed * rightX
            target.z -= mdx * panSpeed * rightZ
            target.y += mdy * panSpeed
            updateCameraPosition()
          }
        }
        lastPinchDist = dist
        lastPinchMidX = midX
        lastPinchMidY = midY
        return
      }
    }
    if (dragMode === 'none') {
      // Zero Raycaster durante movimento do mouse (pointermove) — Raycaster roda exclusivamente em cliques
      if (measureHoverPoint !== null) {
        measureHoverPoint = null
        measureHoverSnapClose = false
        updateMeasurePreviewVisuals()
        if (lastEmittedLiveSegmentM !== null) {
          emitMeasureState()
        }
      }
      return
    }
    // Isola o ponteiro ativo do canvas (permite usar joystick esquerdo + olhar direito ao mesmo tempo)
    if (activeDragPointerId !== null && e.pointerId !== activeDragPointerId) {
      return
    }
    const dx = e.clientX - lastX
    const dy = e.clientY - lastY
    lastX = e.clientX
    lastY = e.clientY
    movedDistance += Math.hypot(dx, dy)

    if (dragMode === 'walk-look') {
      walkYaw -= dx * 0.0045
      walkPitch = Math.max(-1.42, Math.min(1.42, walkPitch - dy * 0.0045))
      updateWalkCamera()
    } else if (dragMode === 'orbit') {
      theta -= dx * 0.008
      phi = Math.max(0.08, Math.min(Math.PI - 0.08, phi - dy * 0.008))
      updateCameraPosition()
    } else if (dragMode === 'pan') {
      const panSpeed = radius * 0.0018
      const rightX = Math.cos(theta)
      const rightZ = -Math.sin(theta)
      target.x -= dx * panSpeed * rightX
      target.z -= dx * panSpeed * rightZ
      target.y += dy * panSpeed
      updateCameraPosition()
    }
  }

  function estimateElementMetrics(
    expressID: number,
    hitNormalY?: number | null
  ): BimElementEstimatedMetrics | null {
    if (!THREE) return null
    const matching = meshEntries.filter((m) => m.expressID === expressID)
    if (matching.length === 0) return null

    const combined = new THREE.Box3()
    for (const item of matching) {
      if (!item.mesh.geometry.boundingBox) {
        item.mesh.geometry.computeBoundingBox()
      }
      if (item.mesh.geometry.boundingBox) {
        combined.union(item.mesh.geometry.boundingBox)
      }
    }
    if (combined.isEmpty()) return null

    const dx = Math.max(0, combined.max.x - combined.min.x)
    const dy = Math.max(0, combined.max.y - combined.min.y)
    const dz = Math.max(0, combined.max.z - combined.min.z)
    const ifcUpper = (matching[0].ifcClass || '').toUpperCase()

    const isHorizontalClass =
      ifcUpper.includes('SLAB') ||
      ifcUpper.includes('FLOOR') ||
      ifcUpper.includes('ROOF') ||
      ifcUpper.includes('SPACE') ||
      ifcUpper.includes('COVERING') ||
      ifcUpper.includes('CEILING')
    const isThinHorizontal = dy > 0 && dy < Math.min(dx, dz) * 0.4
    const clickedHorizontalFace =
      typeof hitNormalY === 'number' &&
      Math.abs(hitNormalY) >= 0.65 &&
      dx * dz >= Math.max(dx, dz) * dy * 0.45

    const horizontal = isHorizontalClass || isThinHorizontal || clickedHorizontalFace
    const rawArea = horizontal ? dx * dz : Math.max(dx, dz) * dy
    const rawVolume = dx * dy * dz
    const isColumnLike = ifcUpper.includes('COLUMN') || ifcUpper.includes('PILE')
    const rawLength = horizontal
      ? 2 * (dx + dz) // perímetro para pisos/lajes/ambientes (rodapé)
      : isColumnLike
        ? dy
        : Math.max(dx, dz)

    const areaM2 = Math.round(rawArea * 100) / 100
    const volumeM3 = Math.round(rawVolume * 1000) / 1000
    const lengthM = Math.round(rawLength * 100) / 100

    return {
      areaM2,
      volumeM3,
      lengthM,
      dimsM: [
        Math.round(dx * 100) / 100,
        Math.round(dy * 100) / 100,
        Math.round(dz * 100) / 100
      ],
      orientation: horizontal ? 'horizontal' : 'vertical'
    }
  }

  function handlePointerUp(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      activeTouchPointers.delete(e.pointerId)
      if (wasPinching) {
        if (activeTouchPointers.size === 0) {
          wasPinching = false
          schedulePixelRatioRestore()
        }
        dragMode = 'none'
        activeDragPointerId = null
        return
      }
    }
    if (dragMode === 'none') return
    if (activeDragPointerId !== null && e.pointerId !== activeDragPointerId) return
    const clickTol = e.pointerType === 'touch' ? 12 : 5
    const wasOrbitClick = (dragMode === 'orbit' || dragMode === 'walk-look') && movedDistance < clickTol
    dragMode = 'none'
    activeDragPointerId = null
    schedulePixelRatioRestore()

    if (wasOrbitClick && renderer && camera && raycaster && THREE) {
      // 0) Modo de Medição 3D (DWG: Distância 2 pts / Área multipontos): intercepta clique/toque sobre superfícies
      if (measureMode !== 'off' && e.button === 0) {
        if (e.pointerType === 'touch') {
          showTouchMeasureTapPulse(e.clientX, e.clientY)
        }
        if (measureMode === 'area' && !measureAreaClosed && measurePoints.length >= 3 && isPointerNearFirstMeasurePoint(e.clientX, e.clientY)) {
          closeMeasureArea()
          return
        }
        const hitPt = raycastModelSurface(e.clientX, e.clientY)
        if (hitPt) {
          if (measureMode === 'distance') {
            // Distância: exatamente 2 cliques (P1 → P2); 3º clique inicia nova medição P1 → P2
            if (measurePoints.length >= 2) {
              measurePoints = [hitPt]
            } else {
              measurePoints = [...measurePoints, hitPt]
            }
            measureAreaClosed = false
          } else if (measureAreaClosed) {
            // Área já fechada: próximo clique inicia novo polígono
            measurePoints = [hitPt]
            measureAreaClosed = false
          } else {
            measurePoints = [...measurePoints, hitPt]
          }
          measureHoverPoint = e.pointerType === 'touch' ? null : hitPt
          measureHoverSnapClose = false
          rebuildMeasureStaticVisuals()
          updateMeasurePreviewVisuals()
          emitMeasureState()
        }
        return
      }

      // 0.25) Clique em marcador 3D de Rede / TI existente (seleciona para editar/cobertura/excluir)
      if (e.button === 0 && networkHitMeshes.length > 0) {
        const rectNet = renderer.domElement.getBoundingClientRect()
        const ndcNet = new THREE.Vector2(
          ((e.clientX - rectNet.left) / rectNet.width) * 2 - 1,
          -((e.clientY - rectNet.top) / rectNet.height) * 2 + 1
        )
        raycaster.setFromCamera(ndcNet, camera)
        const netHits = raycaster.intersectObjects(networkHitMeshes, false)
        if (netHits.length > 0) {
          const hitId = netHits[0].object.userData?.networkMarkupId
          if (typeof hitId === 'string' && hitId) {
            onNetworkMarkupSelected?.(hitId)
            return
          }
        }
      }

      // 0.35) Modo de posicionamento de equipamentos Rede / TI por clique na superfície (Órbita ou 1ª Pessoa)
      if (networkPlacementActive && e.button === 0) {
        if (e.pointerType === 'touch') {
          showTouchMeasureTapPulse(e.clientX, e.clientY)
        }
        const hitPt = raycastModelSurface(e.clientX, e.clientY)
        if (hitPt) {
          onNetworkMarkupPlaced?.(hitPt)
        }
        return
      }

      // 0.5) Modo Passeio 1ª Pessoa em toque: teleporte armado (1 toque) ou duplo toque no piso
      if (navMode === 'walk' && e.button === 0) {
        if (touchTeleportArmed) {
          if (teleportToFloorAtClientPos(e.clientX, e.clientY)) {
            setTouchTeleportArmed(false)
            return
          }
        }
        if (e.pointerType === 'touch') {
          const now = performance.now()
          if (
            now - lastTouchTapTime <= 340 &&
            Math.hypot(e.clientX - lastTouchTapX, e.clientY - lastTouchTapY) <= 32
          ) {
            lastTouchTapTime = 0
            if (teleportToFloorAtClientPos(e.clientX, e.clientY)) {
              return
            }
          } else {
            lastTouchTapTime = now
            lastTouchTapX = e.clientX
            lastTouchTapY = e.clientY
          }
        }
      }

      const rect = renderer.domElement.getBoundingClientRect()
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      )
      raycaster.setFromCamera(ndc, camera)

      // 1) Verifica clique em pinos 3D de apontamentos antes dos elementos do modelo
      if (pinsGroup && pinsGroup.children.length > 0) {
        const pinHits = raycaster.intersectObjects(pinsGroup.children, false)
        if (pinHits.length > 0) {
          const pinId = pinHits[0].object.userData?.pinId
          if (typeof pinId === 'string' && pinId) {
            onPinClicked?.(pinId, { clientX: e.clientX, clientY: e.clientY })
            return
          }
        }
      }

      if (meshEntries.length > 0) {
        const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
        const hits = raycaster.intersectObjects(visibleMeshes, false)
        if (hits.length > 0) {
          const firstHit = hits[0]
          const hitMesh = firstHit.object
          const found = meshEntries.find((m) => m.mesh === hitMesh)
          if (found) {
            let hitNormalY: number | null = null
            if (firstHit.face) {
              const nm = new THREE.Matrix3().getNormalMatrix(firstHit.object.matrixWorld)
              hitNormalY = firstHit.face.normal.clone().applyMatrix3(nm).normalize().y
            }
            const estimated = estimateElementMetrics(found.expressID, hitNormalY)
            highlightElements([found.expressID], false)
            onElementSelected?.(found.expressID, estimated)
            return
          }
        }
        clearHighlight()
        onElementSelected?.(null, null)
      }
    }
    void downX
    void downY
  }

  function handleWheel(e: WheelEvent): void {
    e.preventDefault()
    applyRendererPixelRatio(true)
    schedulePixelRatioRestore()
    if (navMode === 'walk') {
      const step = e.deltaY > 0 ? -0.9 : 0.9
      const dx = -Math.sin(walkYaw) * step
      const dz = -Math.cos(walkYaw) * step
      if (!isBlockedByWall(dx, dz)) {
        walkPos.x += dx
        walkPos.z += dz
        updateWalkCamera()
      }
      return
    }
    const factor = e.deltaY > 0 ? 1.12 : 0.89
    radius = Math.max(1.2, Math.min(400, radius * factor))
    updateCameraPosition()
  }

  function getSharedHighlightMaterial(threeMod: ThreeModule): ThreeTypes.MeshLambertMaterial {
    if (!sharedHighlightMaterial) {
      sharedHighlightMaterial = new threeMod.MeshLambertMaterial({
        color: new threeMod.Color('#38bdf8'),
        emissive: new threeMod.Color('#0284c7'),
        emissiveIntensity: 0.35,
        side: threeMod.DoubleSide
      })
    }
    return sharedHighlightMaterial
  }

  function getSharedElementMaterial(
    threeMod: ThreeModule,
    cacheKey: string,
    r: number,
    g: number,
    b: number,
    a: number
  ): ThreeTypes.MeshLambertMaterial {
    const existing = sharedColorMaterials.get(cacheKey)
    if (existing) return existing
    const mat = new threeMod.MeshLambertMaterial({
      color: new threeMod.Color(r, g, b),
      transparent: a < 0.99,
      opacity: a,
      side: threeMod.DoubleSide
    })
    sharedColorMaterials.set(cacheKey, mat)
    return mat
  }

  function clearScene(): void {
    if (modelGroup) {
      disposeObject3DTree(modelGroup)
      while (modelGroup.children.length > 0) {
        modelGroup.remove(modelGroup.children[0])
      }
      modelGroup.visible = true
    }
    if (batchedGroup) {
      disposeObject3DTree(batchedGroup)
      while (batchedGroup.children.length > 0) {
        batchedGroup.remove(batchedGroup.children[0])
      }
      batchedGroup.visible = false
    }
    if (sharedHighlightMaterial) {
      disposeMaterialWithTextures(sharedHighlightMaterial)
      sharedHighlightMaterial = null
    }
    for (const mat of sharedColorMaterials.values()) {
      disposeMaterialWithTextures(mat)
    }
    sharedColorMaterials.clear()
    clearPins()
    pendingPins = []
    networkPlacementActive = false
    container.classList.remove('is-placing-network-3d')
    networkMarkups = []
    selectedNetworkMarkupId = null
    clearNetworkMarkupVisuals()
    onNetworkPlacementModeChange?.(false)
    measureMode = 'off'
    measurePoints = []
    measureAreaClosed = false
    measureHoverPoint = null
    measureHoverSnapClose = false
    container.classList.remove('is-measuring-3d')
    clearMeasureStaticVisuals()
    clearMeasurePreviewVisuals()
    meshEntries = []
    batchedEntries = []
    isHighlightActive = false
    xrayActive = false
    heightAnim = null
    teleportAnim = null
    cameraFlyAnim = null
    emitWalkStatus(true)
    emitMeasureState()
    requestRender()
  }

  function fitModelView(): void {
    const cx = (bboxMin.x + bboxMax.x) / 2
    const cy = (bboxMin.y + bboxMax.y) / 2
    const cz = (bboxMin.z + bboxMax.z) / 2
    const span = Math.max(
      3,
      bboxMax.x - bboxMin.x,
      bboxMax.y - bboxMin.y,
      bboxMax.z - bboxMin.z
    )
    target = { x: cx, y: cy, z: cz }
    radius = span * 1.65
    theta = Math.PI / 4
    phi = Math.PI / 3
    updateCameraPosition()
  }

  function setViewPreset(preset: BimViewPreset): void {
    if (navMode === 'walk') {
      setNavigationMode('orbit')
    }
    const cx = (bboxMin.x + bboxMax.x) / 2
    const cy = (bboxMin.y + bboxMax.y) / 2
    const cz = (bboxMin.z + bboxMax.z) / 2
    const span = Math.max(
      3,
      bboxMax.x - bboxMin.x,
      bboxMax.y - bboxMin.y,
      bboxMax.z - bboxMin.z
    )
    target = { x: cx, y: cy, z: cz }

    if (preset === 'fit' || preset === 'perspective') {
      radius = span * 1.65
      theta = Math.PI / 4
      phi = Math.PI / 3
    } else if (preset === 'top') {
      radius = span * 1.75
      theta = 0
      phi = 0.08
    } else if (preset === 'front') {
      radius = span * 1.65
      theta = 0
      phi = Math.PI / 2
    } else if (preset === 'side') {
      radius = span * 1.65
      theta = Math.PI / 2
      phi = Math.PI / 2
    }
    updateCameraPosition()
  }

  function highlightElements(expressIds: number[], isolate: boolean): void {
    isHighlightActive = true
    if (batchedGroup) batchedGroup.visible = false
    if (modelGroup) modelGroup.visible = true
    const idSet = new Set(expressIds)
    for (const entry of meshEntries) {
      const selected = idSet.has(entry.expressID)
      entry.mesh.visible = isolate ? selected : true
      entry.mesh.material = selected ? entry.highlightMaterial : entry.baseMaterial
    }
    renderOnce()
  }

  function clearHighlight(): void {
    isHighlightActive = false
    for (const entry of meshEntries) {
      entry.mesh.visible = true
      entry.mesh.material = entry.baseMaterial
    }
    if (!xrayActive && batchedGroup && batchedEntries.length > 0 && modelGroup) {
      batchedGroup.visible = true
      modelGroup.visible = false
    }
    renderOnce()
  }

  async function loadMeshes(
    meshes: IfcMeshGeometryData[],
    classByExpressId?: ReadonlyMap<number, string>,
    onProgress?: (ratio: number) => void
  ): Promise<void> {
    await ensureInitialized()
    if (!THREE || !modelGroup) return

    clearScene()

    const box = new THREE.Box3()

    // 1) Agrupa sub-geometrias por (expressID + cor) para reduzir draw calls mantendo seleção individual
    const byElementColor = new Map<string, IfcMeshGeometryData[]>()
    let totalIndicesAll = 0
    for (const item of meshes) {
      totalIndicesAll += item.indices.length
    }
    const totalTriangles = Math.floor(totalIndicesAll / 3)
    // 2) No desktop, sempre constrói camada batched por cor (~15-40 draw calls em vez de milhares);
    //    como modelGroup fica visible = false, Three.js não faz upload das malhas individuais para VRAM!
    const buildBatchedCopy = !isTouchDevice
    const byColor = new Map<string, IfcMeshGeometryData[]>()

    for (const item of meshes) {
      const cKey = colorKeyOf(item.color)
      const elemKey = `${item.expressID}::${cKey}`
      const elemList = byElementColor.get(elemKey)
      if (elemList) elemList.push(item)
      else byElementColor.set(elemKey, [item])

      if (buildBatchedCopy) {
        const colorList = byColor.get(cKey)
        if (colorList) colorList.push(item)
        else byColor.set(cKey, [item])
      }
    }

    const totalGroups = Math.max(1, byElementColor.size)
    let processedGroups = 0
    let lastYieldAt = performance.now()

    const highlightMaterial = getSharedHighlightMaterial(THREE)

    for (const groupParts of byElementColor.values()) {
      if (disposed) return
      const first = groupParts[0]
      const geometry = mergeIfcGeometryParts(THREE, groupParts)
      const [r, g, b, a] = first.color
      const ifcClass = classByExpressId?.get(first.expressID) ?? ''
      const xrayBucket = isMepClass(ifcClass)
        ? 'mep'
        : isStructuralOrWallClass(ifcClass)
          ? 'struct'
          : 'other'
      const matKey = `${colorKeyOf(first.color)}::${xrayBucket}`
      const baseMaterial = getSharedElementMaterial(THREE, matKey, r, g, b, a)

      const mesh = new THREE.Mesh(geometry, baseMaterial)
      modelGroup.add(mesh)
      const sphere = geometry.boundingSphere
      const origTransparent = a < 0.99
      meshEntries.push({
        expressID: first.expressID,
        ifcClass,
        mesh,
        baseMaterial,
        highlightMaterial,
        origOpacity: a,
        origTransparent,
        origDepthWrite: baseMaterial.depthWrite,
        boundingRadius: sphere ? sphere.radius : 0,
        boundingCenter: sphere ? [sphere.center.x, sphere.center.y, sphere.center.z] : [0, 0, 0]
      })

      if (geometry.boundingBox) {
        box.union(geometry.boundingBox)
      }

      processedGroups += 1
      if (processedGroups % 16 === 0 && performance.now() - lastYieldAt >= 14) {
        onProgress?.(Math.min(0.85, (processedGroups / totalGroups) * 0.85))
        await yieldToUiFrame()
        lastYieldAt = performance.now()
      }
    }

    // Constrói camada mesclada por cor apenas no Desktop quando há muitos elementos (> 24) e triângulos dentro do limite
    if (buildBatchedCopy && batchedGroup && meshEntries.length > 24) {
      let bIdx = 0
      const bTotal = Math.max(1, byColor.size)
      for (const colorParts of byColor.values()) {
        if (disposed) return
        const first = colorParts[0]
        const mergedGeo = mergeIfcGeometryParts(THREE, colorParts)
        const [r, g, b, a] = first.color
        const batchMat = new THREE.MeshLambertMaterial({
          color: new THREE.Color(r, g, b),
          transparent: a < 0.99,
          opacity: a,
          side: THREE.DoubleSide
        })
        const batchMesh = new THREE.Mesh(mergedGeo, batchMat)
        batchedGroup.add(batchMesh)
        batchedEntries.push({ mesh: batchMesh, material: batchMat })
        bIdx += 1
        if (bIdx % 6 === 0 && performance.now() - lastYieldAt >= 14) {
          onProgress?.(0.85 + (bIdx / bTotal) * 0.14)
          await yieldToUiFrame()
          lastYieldAt = performance.now()
        }
      }
      batchedGroup.visible = true
      modelGroup.visible = false
    } else if (batchedGroup) {
      batchedGroup.visible = false
      modelGroup.visible = true
    }

    onProgress?.(1)

    if (!box.isEmpty()) {
      bboxMin = { x: box.min.x, y: box.min.y, z: box.min.z }
      bboxMax = { x: box.max.x, y: box.max.y, z: box.max.z }
      if (gridHelper) {
        gridHelper.position.y = bboxMin.y - 0.02
      }
    }

    modelGroup.updateMatrixWorld(true)
    pendingDiagLog = { source: 'IFC', totalTriangles }
    fitModelView()
    applyClipPlane()
    applyCanvasTheme()
  }

  async function loadGltfFile(file: File): Promise<LoadedGltfSummary> {
    await ensureInitialized()
    if (!THREE || !modelGroup) {
      return { meshCount: 0, elements: [] }
    }

    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
    const loader = new GLTFLoader()
    const isGlb = file.name.trim().toLowerCase().endsWith('.glb')
    const rawData: ArrayBuffer | string = isGlb ? await file.arrayBuffer() : await file.text()

    const gltf = await new Promise<{ scene: ThreeTypes.Group }>((resolve, reject) => {
      const tid = window.setTimeout(() => {
        reject(new Error(`Tempo limite (30s) excedido ao interpretar malhas 3D de "${file.name}".`))
      }, 30_000)
      loader.parse(
        rawData,
        '',
        (parsed) => {
          window.clearTimeout(tid)
          resolve(parsed as unknown as { scene: ThreeTypes.Group })
        },
        (err) => {
          window.clearTimeout(tid)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      )
    })

    clearScene()

    const box = new THREE.Box3()
    const elements: Array<{ expressID: number; name: string }> = []
    const highlightMaterial = getSharedHighlightMaterial(THREE)
    const rawMeshes: ThreeTypes.Mesh[] = []

    gltf.scene.updateMatrixWorld(true)
    gltf.scene.traverse((obj) => {
      if (obj instanceof THREE!.Mesh) {
        rawMeshes.push(obj)
      }
    })

    let nextId = 1
    let lastYieldAt = performance.now()
    const gltfByColor = new Map<string, Array<{ geom: ThreeTypes.BufferGeometry; color: ThreeTypes.Color }>>()
    const buildBatchedCopy = !isTouchDevice

    for (let i = 0; i < rawMeshes.length; i += 1) {
      if (disposed) break
      const obj = rawMeshes[i]
      const geom = obj.geometry.clone()
      geom.applyMatrix4(obj.matrixWorld)
      geom.computeBoundingBox()
      geom.computeBoundingSphere()

      const srcMat = Array.isArray(obj.material) ? obj.material[0] : obj.material
      const baseColor =
        srcMat && 'color' in srcMat && srcMat.color instanceof THREE.Color
          ? srcMat.color.clone()
          : new THREE.Color('#cbd5e1')

      const cKey = `${Math.round(baseColor.r * 255)},${Math.round(baseColor.g * 255)},${Math.round(baseColor.b * 255)}`
      const baseMaterial = getSharedElementMaterial(
        THREE,
        `gltf::${cKey}`,
        baseColor.r,
        baseColor.g,
        baseColor.b,
        1
      )

      const mesh = new THREE.Mesh(geom, baseMaterial)
      const expressID = nextId
      nextId += 1
      modelGroup.add(mesh)
      const sphere = geom.boundingSphere
      meshEntries.push({
        expressID,
        ifcClass: obj.name || 'GLTF_MESH',
        mesh,
        baseMaterial,
        highlightMaterial,
        origOpacity: baseMaterial.opacity,
        origTransparent: baseMaterial.transparent,
        origDepthWrite: baseMaterial.depthWrite,
        boundingRadius: sphere ? sphere.radius : 0,
        boundingCenter: sphere ? [sphere.center.x, sphere.center.y, sphere.center.z] : [0, 0, 0]
      })
      elements.push({ expressID, name: obj.name || `Malha 3D #${expressID}` })

      if (geom.boundingBox) {
        box.union(geom.boundingBox)
      }

      if (buildBatchedCopy) {
        const list = gltfByColor.get(cKey)
        if (list) list.push({ geom, color: baseColor })
        else gltfByColor.set(cKey, [{ geom, color: baseColor }])
      }

      if (i % 16 === 15 && performance.now() - lastYieldAt >= 14) {
        await yieldToUiFrame()
        lastYieldAt = performance.now()
      }
    }

    // Descarta recursos temporários da cena GLTF original após clonagem
    disposeObject3DTree(gltf.scene)

    // Batching por cor para GLB/GLTF no desktop quando há muitas malhas (> 24)
    if (buildBatchedCopy && batchedGroup && meshEntries.length > 24) {
      for (const colorItems of gltfByColor.values()) {
        const parts: IfcMeshGeometryData[] = []
        for (const it of colorItems) {
          const posAttr = it.geom.getAttribute('position')
          if (!posAttr) continue
          const normAttr = it.geom.getAttribute('normal')
          const idxAttr = it.geom.getIndex()
          const vCount = posAttr.count
          const positions = new Float32Array(vCount * 3)
          const normals = new Float32Array(vCount * 3)
          for (let v = 0; v < vCount; v += 1) {
            positions[v * 3] = posAttr.getX(v)
            positions[v * 3 + 1] = posAttr.getY(v)
            positions[v * 3 + 2] = posAttr.getZ(v)
            if (normAttr) {
              normals[v * 3] = normAttr.getX(v)
              normals[v * 3 + 1] = normAttr.getY(v)
              normals[v * 3 + 2] = normAttr.getZ(v)
            } else {
              normals[v * 3 + 1] = 1
            }
          }
          const indices = idxAttr
            ? new Uint32Array(idxAttr.array as ArrayLike<number>)
            : Uint32Array.from({ length: vCount }, (_u, idx) => idx)
          parts.push({
            expressID: 0,
            positions,
            normals,
            indices,
            color: [it.color.r, it.color.g, it.color.b, 1],
            flatTransformation: []
          })
        }
        if (parts.length === 0) continue
        const mergedGeo = mergeIfcGeometryParts(THREE, parts)
        const c = colorItems[0].color
        const batchMat = new THREE.MeshLambertMaterial({
          color: c.clone(),
          side: THREE.DoubleSide
        })
        const batchMesh = new THREE.Mesh(mergedGeo, batchMat)
        batchedGroup.add(batchMesh)
        batchedEntries.push({ mesh: batchMesh, material: batchMat })
        if (performance.now() - lastYieldAt >= 14) {
          await yieldToUiFrame()
          lastYieldAt = performance.now()
        }
      }
      if (batchedEntries.length > 0) {
        batchedGroup.visible = true
        modelGroup.visible = false
      }
    }

    if (!box.isEmpty()) {
      bboxMin = { x: box.min.x, y: box.min.y, z: box.min.z }
      bboxMax = { x: box.max.x, y: box.max.y, z: box.max.z }
      if (gridHelper) {
        gridHelper.position.y = bboxMin.y - 0.02
      }
    }

    let gltfTotalTriangles = 0
    for (const entry of meshEntries) {
      const idx = entry.mesh.geometry.getIndex()
      const posAttr = entry.mesh.geometry.getAttribute('position')
      gltfTotalTriangles += idx ? Math.floor(idx.count / 3) : posAttr ? Math.floor(posAttr.count / 3) : 0
    }

    modelGroup.updateMatrixWorld(true)
    pendingDiagLog = { source: file.name, totalTriangles: gltfTotalTriangles }
    fitModelView()
    applyClipPlane()
    applyCanvasTheme()

    return { meshCount: elements.length, elements }
  }

  return {
    loadMeshes,
    loadGltfFile,
    setViewPreset,
    setNavigationMode,
    getNavigationMode: () => navMode,
    setEyeHeight,
    setXrayMode,
    setTouchWalkInput,
    setTouchTeleportArmed,
    setMeasureMode,
    getMeasureMode: () => measureMode,
    undoMeasurePoint,
    closeMeasureArea,
    clearMeasurement,
    setNetworkPlacementMode,
    getNetworkPlacementMode: () => networkPlacementActive,
    setNetworkMarkups,
    focusNetworkMarkup,
    capturePngDataUrl,
    getModelBaseY: () => bboxMin.y,
    getWalkCameraSnapshot,
    applyWalkCameraSnapshot,
    getFullCameraState,
    restoreFullCameraState,
    requestRender,
    setAnnotationPins,
    setNoclip: (enabled: boolean) => {
      noclip = enabled
      emitWalkStatus(true)
    },
    setClipState: (next: ClipPlaneState) => {
      clipState = { ...next }
      applyClipPlane()
    },
    setCanvasTheme: (theme: 'dark' | 'light') => {
      canvasTheme = theme
      container.classList.toggle('is-light-canvas', theme === 'light')
      applyCanvasTheme()
    },
    setPerformanceMode: (highPerformance: boolean) => {
      highPerformanceMode = highPerformance
      applyRendererPixelRatio(false)
      renderOnce()
    },
    highlightElements,
    clearHighlight,
    clearScene,
    dispose: () => {
      disposed = true
      pressedKeys.clear()
      teleportAnim = null
      stopWalkLoop()
      if (wheelIdleTimer !== null) {
        window.clearTimeout(wheelIdleTimer)
        wheelIdleTimer = null
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
      resizeObserver?.disconnect()
      if (renderer) {
        renderer.domElement.removeEventListener('pointerdown', handlePointerDown)
        renderer.domElement.removeEventListener('wheel', handleWheel)
        renderer.domElement.removeEventListener('dblclick', handleDoubleClick)
        renderer.domElement.removeEventListener('contextmenu', handleContextMenu)
        renderer.domElement.removeEventListener('webglcontextlost', handleWebglContextLost)
        renderer.domElement.removeEventListener('webglcontextrestored', handleWebglContextRestored)
      }
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleWindowBlur)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('pagehide', handlePageHide)
      clearScene()
      if (scene) {
        disposeObject3DTree(scene)
      }
      gridHelper = null
      clipPlaneHelper = null
      measureLiveLabelEl?.remove()
      measureLiveLabelEl = null
      measureLabelsOverlayEl?.remove()
      measureLabelsOverlayEl = null
      clearNetworkLabels()
      networkLabelsOverlayEl?.remove()
      networkLabelsOverlayEl = null
      if (renderer) {
        try {
          renderer.getContext()?.getExtension('WEBGL_lose_context')?.loseContext()
        } catch {
          // Ignora caso o contexto WebGL já tenha sido liberado
        }
        renderer.dispose()
      }
      container.replaceChildren()
    }
  }
}
