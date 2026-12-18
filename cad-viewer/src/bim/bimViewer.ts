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

export type BimViewPreset = 'perspective' | 'top' | 'front' | 'side' | 'fit'
export type ClipAxis = 'x' | 'y' | 'z'
export type BimNavigationMode = 'orbit' | 'walk'
export type BimEyeHeightPreset = 1.7 | 1.15 | 0.85

export interface BimWalkCameraSnapshot {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  eyeHeightM: BimEyeHeightPreset
}

export interface BimWalkStatus {
  mode: BimNavigationMode
  elevationM: number
  eyeHeightM: BimEyeHeightPreset
  noclip: boolean
  laserActive: boolean
  laserDistanceM: number | null
  laserHitExpressID: number | null
  xrayActive: boolean
}

export function encodeBimCameraSnapshot(snap: BimWalkCameraSnapshot): string {
  const f = (n: number) => (Number.isFinite(n) ? n.toFixed(3) : '0')
  return `BIM3D:${f(snap.x)},${f(snap.y)},${f(snap.z)},${f(snap.yaw)},${f(snap.pitch)},${snap.eyeHeightM.toFixed(2)}`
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
  return {
    x: parts[0],
    y: parts[1],
    z: parts[2],
    yaw: parts[3],
    pitch: Math.max(-1.42, Math.min(1.42, parts[4])),
    eyeHeightM
  }
}

export interface ClipPlaneState {
  enabled: boolean
  axis: ClipAxis
  positionRatio: number // 0..1 ao longo da bounding box no eixo
  inverted: boolean
}

export interface BimViewerOptions {
  container: HTMLElement
  onElementSelected?: (expressID: number | null) => void
  onWalkStatusChange?: (status: BimWalkStatus) => void
}

export interface LoadedGltfSummary {
  meshCount: number
  elements: Array<{ expressID: number; name: string }>
}

export interface BimViewerController {
  loadMeshes: (
    meshes: IfcMeshGeometryData[],
    classByExpressId?: ReadonlyMap<number, string>
  ) => Promise<void>
  loadGltfFile: (file: File) => Promise<LoadedGltfSummary>
  setViewPreset: (preset: BimViewPreset) => void
  setNavigationMode: (mode: BimNavigationMode) => void
  getNavigationMode: () => BimNavigationMode
  setEyeHeight: (preset: BimEyeHeightPreset) => void
  setLaserMeasure: (enabled: boolean) => void
  setXrayMode: (enabled: boolean) => void
  getWalkCameraSnapshot: () => BimWalkCameraSnapshot
  applyWalkCameraSnapshot: (snapshot: BimWalkCameraSnapshot) => void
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
  baseMaterial: ThreeTypes.MeshStandardMaterial
  highlightMaterial: ThreeTypes.MeshStandardMaterial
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
  material: ThreeTypes.MeshStandardMaterial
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
  const { container, onElementSelected, onWalkStatusChange } = options

  const HUMAN_EYE_HEIGHT_M = 1.7
  const ORBIT_FOV = 45
  const WALK_FOV = 65
  const WALL_COLLISION_DIST_M = 0.45

  let THREE: ThreeModule | null = null
  let renderer: ThreeTypes.WebGLRenderer | null = null
  let scene: ThreeTypes.Scene | null = null
  let camera: ThreeTypes.PerspectiveCamera | null = null
  let modelGroup: ThreeTypes.Group | null = null
  let batchedGroup: ThreeTypes.Group | null = null
  let gridHelper: ThreeTypes.GridHelper | null = null
  let clipPlane: ThreeTypes.Plane | null = null
  let clipPlaneHelper: ThreeTypes.Mesh | null = null
  let raycaster: ThreeTypes.Raycaster | null = null

  let meshEntries: MeshEntry[] = []
  let batchedEntries: BatchedMeshEntry[] = []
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
  let canvasTheme: 'dark' | 'light' = 'dark'
  let highPerformanceMode = false
  let wheelIdleTimer: number | null = null

  // Estado do modo Passeio Virtual (1ª Pessoa — alturas 1,70 / 1,15 / 0,85 m)
  let navMode: BimNavigationMode = 'orbit'
  let noclip = false
  let targetEyeHeightM: BimEyeHeightPreset = 1.7
  let currentEyeHeightM = HUMAN_EYE_HEIGHT_M
  let laserActive = false
  let lastLaserDistanceM: number | null = null
  let lastLaserHitExpressID: number | null = null
  let xrayActive = false
  let walkPos = { x: 0, y: HUMAN_EYE_HEIGHT_M, z: 4 }
  let walkYaw = 0 // rad (0 = olhando para -Z)
  let walkPitch = 0 // rad
  const pressedKeys = new Set<string>()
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
  let lastReportedElevation = Number.NaN
  let lastReportedLaserDist: number | null = null
  let lastReportedLaserId: number | null = null

  // Estado de interação do mouse (orbit / pan / walk-look / click)
  let dragMode: 'none' | 'orbit' | 'pan' | 'walk-look' = 'none'
  let downX = 0
  let downY = 0
  let lastX = 0
  let lastY = 0
  let movedDistance = 0

  function emitWalkStatus(force = false): void {
    const elevationM = Math.round((walkPos.y - bboxMin.y) * 100) / 100
    const elevChanged = Number.isNaN(lastReportedElevation) || Math.abs(elevationM - lastReportedElevation) >= 0.01
    const laserChanged =
      lastLaserDistanceM !== lastReportedLaserDist ||
      lastLaserHitExpressID !== lastReportedLaserId
    if (!force && !elevChanged && !laserChanged) return
    lastReportedElevation = elevationM
    lastReportedLaserDist = lastLaserDistanceM
    lastReportedLaserId = lastLaserHitExpressID
    onWalkStatusChange?.({
      mode: navMode,
      elevationM,
      eyeHeightM: targetEyeHeightM,
      noclip,
      laserActive,
      laserDistanceM: laserActive ? lastLaserDistanceM : null,
      laserHitExpressID: laserActive ? lastLaserHitExpressID : null,
      xrayActive
    })
  }

  function updateLaserMeasurement(): void {
    if (!laserActive || navMode !== 'walk' || !THREE || !raycaster || !camera || meshEntries.length === 0) {
      lastLaserDistanceM = null
      lastLaserHitExpressID = null
      return
    }
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    if (visibleMeshes.length === 0) {
      lastLaserDistanceM = null
      lastLaserHitExpressID = null
      return
    }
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
      lastLaserDistanceM = Math.round(hit.distance * 100) / 100
      lastLaserHitExpressID = entry?.expressID ?? null
      return
    }

    lastLaserDistanceM = null
    lastLaserHitExpressID = null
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

  function setLaserMeasure(enabled: boolean): void {
    laserActive = enabled
    if (enabled && navMode === 'walk') {
      updateLaserMeasurement()
    } else {
      lastLaserDistanceM = null
      lastLaserHitExpressID = null
    }
    emitWalkStatus(true)
  }

  function setXrayMode(enabled: boolean): void {
    if (xrayActive === enabled) {
      emitWalkStatus(true)
      return
    }
    xrayActive = enabled
    applyXrayMaterials()
    if (laserActive && navMode === 'walk') {
      updateLaserMeasurement()
    }
    emitWalkStatus(true)
  }

  function getWalkCameraSnapshot(): BimWalkCameraSnapshot {
    if (navMode === 'walk') {
      return {
        x: Math.round(walkPos.x * 1000) / 1000,
        y: Math.round(walkPos.y * 1000) / 1000,
        z: Math.round(walkPos.z * 1000) / 1000,
        yaw: Math.round(walkYaw * 1000) / 1000,
        pitch: Math.round(walkPitch * 1000) / 1000,
        eyeHeightM: targetEyeHeightM
      }
    }
    const pos = camera ? camera.position : { x: walkPos.x, y: walkPos.y, z: walkPos.z }
    const dx = target.x - pos.x
    const dy = target.y - pos.y
    const dz = target.z - pos.z
    const horiz = Math.hypot(dx, dz) || 1
    const derivedYaw = Math.atan2(-dx, -dz)
    const derivedPitch = Math.max(-1.42, Math.min(1.42, Math.atan2(dy, horiz)))
    return {
      x: Math.round(pos.x * 1000) / 1000,
      y: Math.round(pos.y * 1000) / 1000,
      z: Math.round(pos.z * 1000) / 1000,
      yaw: Math.round(derivedYaw * 1000) / 1000,
      pitch: Math.round(derivedPitch * 1000) / 1000,
      eyeHeightM: targetEyeHeightM
    }
  }

  function applyWalkCameraSnapshot(snapshot: BimWalkCameraSnapshot): void {
    navMode = 'walk'
    pressedKeys.clear()
    teleportAnim = null
    heightAnim = null
    stopWalkLoop()
    targetEyeHeightM = snapshot.eyeHeightM
    currentEyeHeightM = snapshot.eyeHeightM
    walkPos = { x: snapshot.x, y: snapshot.y, z: snapshot.z }
    walkYaw = snapshot.yaw
    walkPitch = Math.max(-1.42, Math.min(1.42, snapshot.pitch))
    if (camera) {
      camera.fov = WALK_FOV
    }
    updateWalkCamera()
    emitWalkStatus(true)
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
    if (laserActive) {
      updateLaserMeasurement()
    }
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
    if (disposed || navMode !== 'walk') return
    if (walkLoopRafId !== null) return
    walkLoopLastTime = performance.now()
    const tick = (now: number): void => {
      walkLoopRafId = null
      if (disposed || navMode !== 'walk') return
      const dt = Math.min(0.05, Math.max(0.001, (now - walkLoopLastTime) / 1000))
      walkLoopLastTime = now

      let changed = false

      if (heightAnim) {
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
      } else if (pressedKeys.size > 0) {
        const isFast = pressedKeys.has('ShiftLeft') || pressedKeys.has('ShiftRight')
        const moveSpeed = isFast ? 7.5 : 3.2
        const vertSpeed = isFast ? 4.8 : 2.4

        let forwardInput = 0
        let rightInput = 0
        let vertInput = 0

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
          const len = Math.hypot(forwardInput, rightInput) || 1
          const stepX = ((fwdX * forwardInput + rgtX * rightInput) / len) * moveSpeed * dt
          const stepZ = ((fwdZ * forwardInput + rgtZ * rightInput) / len) * moveSpeed * dt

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
        updateWalkCamera()
      }

      if (teleportAnim !== null || heightAnim !== null || pressedKeys.size > 0) {
        walkLoopRafId = window.requestAnimationFrame(tick)
      }
    }
    walkLoopRafId = window.requestAnimationFrame(tick)
  }

  function setNavigationMode(mode: BimNavigationMode): void {
    if (navMode === mode) return
    navMode = mode
    pressedKeys.clear()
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
      entry.mesh.visible = projectedPx >= 1.5
    }
  }

  function renderOnce(): void {
    if (disposed || !renderer || !scene || !camera) return
    if (rafId !== null) return
    rafId = window.requestAnimationFrame(() => {
      rafId = null
      if (!disposed && renderer && scene && camera) {
        applyMicroscopicDetailCulling()
        renderer.render(scene, camera)
      }
    })
  }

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
      entry.highlightMaterial.clippingPlanes = planes
      entry.highlightMaterial.needsUpdate = true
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

    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(width, height)
    renderer.localClippingEnabled = false
    renderer.domElement.className = 'bim-webgl-canvas'
    container.replaceChildren(renderer.domElement)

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
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    canvas.addEventListener('dblclick', handleDoubleClick)
    canvas.addEventListener('contextmenu', handleContextMenu)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleWindowBlur)

    resizeObserver = new ResizeObserver(() => {
      if (!renderer || !camera || !scene) return
      const w = Math.max(100, container.clientWidth)
      const h = Math.max(100, container.clientHeight)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h)
      applyMicroscopicDetailCulling()
      renderer.render(scene, camera)
    })
    resizeObserver.observe(container)

    updateCameraPosition()
  }

  function handleContextMenu(e: MouseEvent): void {
    e.preventDefault()
  }

  function applyRendererPixelRatio(isInteracting: boolean): void {
    if (!renderer) return
    const dpr = window.devicePixelRatio || 1
    if (isInteracting) {
      renderer.setPixelRatio(highPerformanceMode ? 0.85 : 1)
    } else if (highPerformanceMode) {
      renderer.setPixelRatio(1)
    } else {
      renderer.setPixelRatio(Math.min(dpr, 2))
    }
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
    if (navMode !== 'walk' || isTypingTarget(e.target)) return
    if (e.ctrlKey || e.altKey || e.metaKey) return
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
    if (e.code === 'KeyM' && !e.repeat) {
      e.preventDefault()
      setLaserMeasure(!laserActive)
      return
    }
    if (e.code === 'KeyX' && !e.repeat) {
      e.preventDefault()
      setXrayMode(!xrayActive)
      return
    }
    if (WALK_CONTROL_KEYS.has(e.code)) {
      if (e.code.startsWith('Arrow') || e.code === 'PageUp' || e.code === 'PageDown') {
        e.preventDefault()
      }
      teleportAnim = null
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
  }

  function handleDoubleClick(e: MouseEvent): void {
    if (navMode !== 'walk' || !renderer || !camera || !raycaster || !THREE || meshEntries.length === 0) {
      return
    }
    const rect = renderer.domElement.getBoundingClientRect()
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    )
    raycaster.setFromCamera(ndc, camera)
    const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
    const hits = raycaster.intersectObjects(visibleMeshes, false)
    if (hits.length === 0) return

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
        return
      }
    }
  }

  function handlePointerDown(e: PointerEvent): void {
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
      if (wheelIdleTimer !== null) {
        window.clearTimeout(wheelIdleTimer)
        wheelIdleTimer = null
      }
      applyRendererPixelRatio(true)
    }
  }

  function handlePointerMove(e: PointerEvent): void {
    if (dragMode === 'none') return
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

  function handlePointerUp(e: PointerEvent): void {
    if (dragMode === 'none') return
    const wasOrbitClick = (dragMode === 'orbit' || dragMode === 'walk-look') && movedDistance < 5
    dragMode = 'none'
    schedulePixelRatioRestore()

    if (wasOrbitClick && renderer && camera && raycaster && THREE && meshEntries.length > 0) {
      const rect = renderer.domElement.getBoundingClientRect()
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      )
      raycaster.setFromCamera(ndc, camera)
      const visibleMeshes = meshEntries.filter((m) => m.mesh.visible).map((m) => m.mesh)
      const hits = raycaster.intersectObjects(visibleMeshes, false)
      if (hits.length > 0) {
        const hitMesh = hits[0].object
        const found = meshEntries.find((m) => m.mesh === hitMesh)
        if (found) {
          highlightElements([found.expressID], false)
          onElementSelected?.(found.expressID)
          return
        }
      }
      clearHighlight()
      onElementSelected?.(null)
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

  function clearScene(): void {
    if (modelGroup) {
      for (const entry of meshEntries) {
        entry.mesh.geometry.dispose()
        disposeMaterialWithTextures(entry.baseMaterial)
        disposeMaterialWithTextures(entry.highlightMaterial)
        modelGroup.remove(entry.mesh)
      }
    }
    if (batchedGroup) {
      for (const batch of batchedEntries) {
        batch.mesh.geometry.dispose()
        disposeMaterialWithTextures(batch.material)
        batchedGroup.remove(batch.mesh)
      }
      batchedGroup.visible = false
    }
    if (modelGroup) {
      modelGroup.visible = true
    }
    meshEntries = []
    batchedEntries = []
    isHighlightActive = false
    xrayActive = false
    laserActive = false
    lastLaserDistanceM = null
    lastLaserHitExpressID = null
    heightAnim = null
    teleportAnim = null
    emitWalkStatus(true)
    renderOnce()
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
    classByExpressId?: ReadonlyMap<number, string>
  ): Promise<void> {
    await ensureInitialized()
    if (!THREE || !modelGroup) return

    clearScene()

    const box = new THREE.Box3()

    // 1) Agrupa sub-geometrias por (expressID + cor) para reduzir draw calls mantendo seleção individual
    const byElementColor = new Map<string, IfcMeshGeometryData[]>()
    // 2) Agrupa todas as geometrias estáticas por cor para batching de 1 draw call por cor quando sem seleção
    const byColor = new Map<string, IfcMeshGeometryData[]>()

    for (const item of meshes) {
      const cKey = colorKeyOf(item.color)
      const elemKey = `${item.expressID}::${cKey}`
      const elemList = byElementColor.get(elemKey)
      if (elemList) elemList.push(item)
      else byElementColor.set(elemKey, [item])

      const colorList = byColor.get(cKey)
      if (colorList) colorList.push(item)
      else byColor.set(cKey, [item])
    }

    for (const groupParts of byElementColor.values()) {
      const first = groupParts[0]
      const geometry = mergeIfcGeometryParts(THREE, groupParts)
      const [r, g, b, a] = first.color
      const baseMaterial = new THREE.MeshStandardMaterial({
        color: new THREE.Color(r, g, b),
        roughness: 0.62,
        metalness: 0.08,
        transparent: a < 0.99,
        opacity: a,
        side: THREE.DoubleSide
      })

      const highlightMaterial = new THREE.MeshStandardMaterial({
        color: new THREE.Color('#38bdf8'),
        emissive: new THREE.Color('#0284c7'),
        emissiveIntensity: 0.35,
        roughness: 0.35,
        metalness: 0.15,
        side: THREE.DoubleSide
      })

      const mesh = new THREE.Mesh(geometry, baseMaterial)
      modelGroup.add(mesh)
      const sphere = geometry.boundingSphere
      const origTransparent = a < 0.99
      meshEntries.push({
        expressID: first.expressID,
        ifcClass: classByExpressId?.get(first.expressID) ?? '',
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
    }

    // Constrói camada mesclada por cor quando há muitos elementos (> 24) para reduzir draw calls na GPU
    if (batchedGroup && meshEntries.length > 24) {
      for (const colorParts of byColor.values()) {
        const first = colorParts[0]
        const mergedGeo = mergeIfcGeometryParts(THREE, colorParts)
        const [r, g, b, a] = first.color
        const batchMat = new THREE.MeshStandardMaterial({
          color: new THREE.Color(r, g, b),
          roughness: 0.62,
          metalness: 0.08,
          transparent: a < 0.99,
          opacity: a,
          side: THREE.DoubleSide
        })
        const batchMesh = new THREE.Mesh(mergedGeo, batchMat)
        batchedGroup.add(batchMesh)
        batchedEntries.push({ mesh: batchMesh, material: batchMat })
      }
      batchedGroup.visible = true
      modelGroup.visible = false
    } else if (batchedGroup) {
      batchedGroup.visible = false
      modelGroup.visible = true
    }

    if (!box.isEmpty()) {
      bboxMin = { x: box.min.x, y: box.min.y, z: box.min.z }
      bboxMax = { x: box.max.x, y: box.max.y, z: box.max.z }
      if (gridHelper) {
        gridHelper.position.y = bboxMin.y - 0.02
      }
    }

    modelGroup.updateMatrixWorld(true)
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
      loader.parse(
        rawData,
        '',
        (parsed) => resolve(parsed as unknown as { scene: ThreeTypes.Group }),
        (err) => reject(err instanceof Error ? err : new Error(String(err)))
      )
    })

    clearScene()

    const box = new THREE.Box3()
    const elements: Array<{ expressID: number; name: string }> = []
    let nextId = 1

    gltf.scene.updateMatrixWorld(true)
    gltf.scene.traverse((obj) => {
      if (!(obj instanceof THREE!.Mesh)) return
      const geom = obj.geometry.clone()
      geom.applyMatrix4(obj.matrixWorld)
      geom.computeBoundingBox()
      geom.computeBoundingSphere()

      const srcMat = Array.isArray(obj.material) ? obj.material[0] : obj.material
      const baseColor =
        srcMat && 'color' in srcMat && srcMat.color instanceof THREE!.Color
          ? srcMat.color.clone()
          : new THREE!.Color('#cbd5e1')

      const baseMaterial = new THREE!.MeshStandardMaterial({
        color: baseColor,
        roughness: 0.58,
        metalness: 0.12,
        side: THREE!.DoubleSide
      })
      const highlightMaterial = new THREE!.MeshStandardMaterial({
        color: new THREE!.Color('#38bdf8'),
        emissive: new THREE!.Color('#0284c7'),
        emissiveIntensity: 0.35,
        roughness: 0.35,
        metalness: 0.15,
        side: THREE!.DoubleSide
      })

      const mesh = new THREE!.Mesh(geom, baseMaterial)
      const expressID = nextId
      nextId += 1
      modelGroup!.add(mesh)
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
    })

    if (!box.isEmpty()) {
      bboxMin = { x: box.min.x, y: box.min.y, z: box.min.z }
      bboxMax = { x: box.max.x, y: box.max.y, z: box.max.z }
      if (gridHelper) {
        gridHelper.position.y = bboxMin.y - 0.02
      }
    }

    modelGroup.updateMatrixWorld(true)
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
    setLaserMeasure,
    setXrayMode,
    getWalkCameraSnapshot,
    applyWalkCameraSnapshot,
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
      }
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleWindowBlur)
      clearScene()
      if (gridHelper) {
        gridHelper.geometry.dispose()
        if (Array.isArray(gridHelper.material)) {
          gridHelper.material.forEach((m) => disposeMaterialWithTextures(m))
        } else {
          disposeMaterialWithTextures(gridHelper.material)
        }
        gridHelper = null
      }
      if (clipPlaneHelper) {
        clipPlaneHelper.geometry.dispose()
        if (Array.isArray(clipPlaneHelper.material)) {
          clipPlaneHelper.material.forEach((m) => disposeMaterialWithTextures(m))
        } else {
          disposeMaterialWithTextures(clipPlaneHelper.material)
        }
        clipPlaneHelper = null
      }
      renderer?.dispose()
      container.replaceChildren()
    }
  }
}
