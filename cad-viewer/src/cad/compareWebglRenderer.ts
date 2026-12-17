/**
 * compareWebglRenderer.ts — Renderizador unificado de comparação CAD em 1 único
 * canvas WebGL (Sobreposição Limpa sobre a Planta Base), com:
 *  - Hierarquia visual clara:
 *      • Base Inalterada (=): cinza neutro discreto rgba(148, 163, 184, 0.28)
 *      • Modificados (~): âmbar #f59e0b
 *      • Removidos da Rev A (-): vermelho #ef4444 com traço tracejado em espaço de tela
 *      • Adicionados na Rev B (+): verde vibrante #22c55e com traço reforçado
 *  - Destaque e foco suave (animação de câmera) ao clicar em uma camada na tabela lateral
 *  - Toggles instantâneos sem reprocessar o arquivo
 *  - Limpeza explícita de recursos GPU e WEBGL_lose_context no dispose()
 *  - Listeners webglcontextlost (event.preventDefault()) e webglcontextrestored
 *  - Fallback automático para Canvas 2D caso WebGL esteja indisponível
 */

import type { CadBounds, CadCompareResult, CadDiffEntity } from './revisionCompare.ts'

export interface CompareVisibilityState {
  showAdded: boolean
  showRemoved: boolean
  showModified: boolean
  showUnchanged: boolean
}

export interface CompareWebglRendererOptions {
  container: HTMLElement
  result: CadCompareResult
  initialVisibility: CompareVisibilityState
  onContextLost?: () => void
  onContextRestored?: () => void
}

export interface CompareWebglRendererController {
  setVisibility: (next: CompareVisibilityState) => void
  focusLayer: (layerName: string) => void
  clearLayerFocus: () => void
  getFocusedLayer: () => string | null
  zoomIn: () => void
  zoomOut: () => void
  zoomToFit: (animate?: boolean) => void
  reloadCanvas: () => void
  dispose: () => void
}

interface VertexRange {
  start: number
  count: number
}

interface CategoryGeometry {
  // Intercalado: [x, y, distAlongSegment] => 3 floats por vértice
  data: Float32Array
  vertexCount: number
  layerRanges: Map<string, VertexRange>
}

const VERT_SRC = `
  attribute vec2 a_pos;
  attribute float a_dist;
  uniform vec2 u_center;
  uniform vec2 u_scale;
  uniform vec2 u_offsetNdc;
  varying float v_dist;
  void main() {
    vec2 p = (a_pos - u_center) * u_scale + u_offsetNdc;
    gl_Position = vec4(p.x, p.y, 0.0, 1.0);
    v_dist = a_dist;
  }
`

const FRAG_SRC = `
  precision mediump float;
  uniform vec4 u_color;
  uniform float u_dashWorldLen;
  varying float v_dist;
  void main() {
    if (u_dashWorldLen > 0.0) {
      float cycle = u_dashWorldLen * 1.65;
      if (mod(v_dist, cycle) > u_dashWorldLen) {
        discard;
      }
    }
    gl_FragColor = u_color;
  }
`

function pushSegment(out: number[], x1: number, y1: number, x2: number, y2: number, distOffset = 0): number {
  const len = Math.hypot(x2 - x1, y2 - y1)
  out.push(x1, y1, distOffset, x2, y2, distOffset + len)
  return distOffset + len
}

// Fonte vetorial CAD simplex compacta (coordenadas normalizadas 0..4 em X, 0..6 em Y)
// para renderizar TEXT/MTEXT reais no mesmo canvas WebGL sem nunca desenhar asteriscos.
const CAD_GLYPH_STROKES: Record<string, ReadonlyArray<readonly [number, number, number, number]>> = {
  A: [[0,0,2,6],[2,6,4,0],[0.7,2,3.3,2]],
  B: [[0,0,0,6],[0,6,3,6],[3,6,4,5],[4,5,4,4],[4,4,3,3],[0,3,3,3],[3,3,4,2],[4,2,4,1],[4,1,3,0],[3,0,0,0]],
  C: [[4,5,3,6],[3,6,1,6],[1,6,0,5],[0,5,0,1],[0,1,1,0],[1,0,3,0],[3,0,4,1]],
  D: [[0,0,0,6],[0,6,2.5,6],[2.5,6,4,4.5],[4,4.5,4,1.5],[4,1.5,2.5,0],[2.5,0,0,0]],
  E: [[4,6,0,6],[0,6,0,0],[0,0,4,0],[0,3,3,3]],
  F: [[4,6,0,6],[0,6,0,0],[0,3,3,3]],
  G: [[4,5,3,6],[3,6,1,6],[1,6,0,5],[0,5,0,1],[0,1,1,0],[1,0,3,0],[3,0,4,1],[4,1,4,3],[4,3,2,3]],
  H: [[0,0,0,6],[4,0,4,6],[0,3,4,3]],
  I: [[1,6,3,6],[2,6,2,0],[1,0,3,0]],
  J: [[1,6,4,6],[3,6,3,1],[3,1,2,0],[2,0,1,0],[1,0,0,1]],
  K: [[0,0,0,6],[4,6,0,3],[0,3,4,0]],
  L: [[0,6,0,0],[0,0,4,0]],
  M: [[0,0,0,6],[0,6,2,3],[2,3,4,6],[4,6,4,0]],
  N: [[0,0,0,6],[0,6,4,0],[4,0,4,6]],
  O: [[1,6,3,6],[3,6,4,5],[4,5,4,1],[4,1,3,0],[3,0,1,0],[1,0,0,1],[0,1,0,5],[0,5,1,6]],
  P: [[0,0,0,6],[0,6,3,6],[3,6,4,5],[4,5,4,4],[4,4,3,3],[3,3,0,3]],
  Q: [[1,6,3,6],[3,6,4,5],[4,5,4,1],[4,1,3,0],[3,0,1,0],[1,0,0,1],[0,1,0,5],[0,5,1,6],[2.5,1.5,4,0]],
  R: [[0,0,0,6],[0,6,3,6],[3,6,4,5],[4,5,4,4],[4,4,3,3],[3,3,0,3],[2,3,4,0]],
  S: [[4,5,3,6],[3,6,1,6],[1,6,0,5],[0,5,0,4],[0,4,1,3],[1,3,3,3],[3,3,4,2],[4,2,4,1],[4,1,3,0],[3,0,1,0],[1,0,0,1]],
  T: [[0,6,4,6],[2,6,2,0]],
  U: [[0,6,0,1],[0,1,1,0],[1,0,3,0],[3,0,4,1],[4,1,4,6]],
  V: [[0,6,2,0],[2,0,4,6]],
  W: [[0,6,0,0],[0,0,2,3],[2,3,4,0],[4,0,4,6]],
  X: [[0,6,4,0],[0,0,4,6]],
  Y: [[0,6,2,3],[4,6,2,3],[2,3,2,0]],
  Z: [[0,6,4,6],[4,6,0,0],[0,0,4,0]],
  '0': [[1,6,3,6],[3,6,4,5],[4,5,4,1],[4,1,3,0],[3,0,1,0],[1,0,0,1],[0,1,0,5],[0,5,1,6],[0.5,1,3.5,5]],
  '1': [[1,5,2,6],[2,6,2,0],[1,0,3,0]],
  '2': [[0,5,1,6],[1,6,3,6],[3,6,4,5],[4,5,4,4],[4,4,0,0],[0,0,4,0]],
  '3': [[0,5,1,6],[1,6,3,6],[3,6,4,5],[4,5,4,4],[4,4,3,3],[3,3,1.5,3],[3,3,4,2],[4,2,4,1],[4,1,3,0],[3,0,1,0],[1,0,0,1]],
  '4': [[3,0,3,6],[3,6,0,2],[0,2,4,2]],
  '5': [[4,6,0,6],[0,6,0,3.5],[0,3.5,3,3.5],[3,3.5,4,2.5],[4,2.5,4,1],[4,1,3,0],[3,0,1,0],[1,0,0,1]],
  '6': [[3.5,5.5,2.5,6],[2.5,6,1,6],[1,6,0,5],[0,5,0,1],[0,1,1,0],[1,0,3,0],[3,0,4,1],[4,1,4,2.5],[4,2.5,3,3.5],[3,3.5,0,3.5]],
  '7': [[0,6,4,6],[4,6,1.5,0]],
  '8': [[1,6,3,6],[3,6,4,5],[4,5,4,4],[4,4,3,3],[3,3,1,3],[1,3,0,4],[0,4,0,5],[0,5,1,6],[1,3,0,2],[0,2,0,1],[0,1,1,0],[1,0,3,0],[3,0,4,1],[4,1,4,2],[4,2,3,3]],
  '9': [[4,2.5,1,2.5],[1,2.5,0,3.5],[0,3.5,0,5],[0,5,1,6],[1,6,3,6],[3,6,4,5],[4,5,4,1],[4,1,3,0],[3,0,1,0]],
  '-': [[0.5,3,3.5,3]],
  '+': [[0.5,3,3.5,3],[2,1.5,2,4.5]],
  '.': [[1.8,0,2.2,0],[2.2,0,2.2,0.4],[2.2,0.4,1.8,0.4],[1.8,0.4,1.8,0]],
  ',': [[2,0.5,1.5,-0.5]],
  ':': [[2,4.2,2,3.8],[2,1.4,2,1.0]],
  '/': [[0.5,0,3.5,6]],
  '(': [[3,6,1.5,4.5],[1.5,4.5,1.5,1.5],[1.5,1.5,3,0]],
  ')': [[1,6,2.5,4.5],[2.5,4.5,2.5,1.5],[2.5,1.5,1,0]],
  '=': [[0.5,4,3.5,4],[0.5,2,3.5,2]],
  '°': [[1.5,5.5,2.5,5.5],[2.5,5.5,2.5,4.5],[2.5,4.5,1.5,4.5],[1.5,4.5,1.5,5.5]],
  'Ø': [[1,5,3,5],[3,5,4,4],[4,4,4,2],[4,2,3,1],[3,1,1,1],[1,1,0,2],[0,2,0,4],[0,4,1,5],[0.3,0.5,3.7,5.5]]
}

function pushTextSegments(
  out: number[],
  x: number,
  y: number,
  height: number,
  rotationDeg: number,
  rawText: string
): void {
  const normalized = rawText
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .slice(0, 48)
  const scale = Math.max(height, 1e-3) / 6
  const rad = (rotationDeg * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  let cursorX = 0

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch !== ' ') {
      const strokes = CAD_GLYPH_STROKES[ch]
      if (strokes) {
        for (const [x1, y1, x2, y2] of strokes) {
          const lx1 = (cursorX + x1) * scale
          const ly1 = y1 * scale
          const lx2 = (cursorX + x2) * scale
          const ly2 = y2 * scale
          pushSegment(
            out,
            x + lx1 * cos - ly1 * sin,
            y + lx1 * sin + ly1 * cos,
            x + lx2 * cos - ly2 * sin,
            y + lx2 * sin + ly2 * cos,
            0
          )
        }
      }
    }
    cursorX += 5.2
  }
}

function pushEntitySegments(entity: CadDiffEntity, out: number[]): void {
  const prim = entity.primitive
  if (prim.kind === 'line') {
    pushSegment(out, prim.x1, prim.y1, prim.x2, prim.y2, 0)
    return
  }

  if (prim.kind === 'circle') {
    const segs = 36
    let acc = 0
    for (let i = 0; i < segs; i += 1) {
      const a0 = (i / segs) * Math.PI * 2
      const a1 = ((i + 1) / segs) * Math.PI * 2
      acc = pushSegment(
        out,
        prim.cx + prim.r * Math.cos(a0),
        prim.cy + prim.r * Math.sin(a0),
        prim.cx + prim.r * Math.cos(a1),
        prim.cy + prim.r * Math.sin(a1),
        acc
      )
    }
    return
  }

  if (prim.kind === 'arc') {
    let sweep = prim.endAngleDeg - prim.startAngleDeg
    while (sweep <= 0) sweep += 360
    const segs = Math.max(8, Math.ceil((sweep / 360) * 36))
    const startRad = (prim.startAngleDeg * Math.PI) / 180
    const sweepRad = (sweep * Math.PI) / 180
    let acc = 0
    for (let i = 0; i < segs; i += 1) {
      const a0 = startRad + (i / segs) * sweepRad
      const a1 = startRad + ((i + 1) / segs) * sweepRad
      acc = pushSegment(
        out,
        prim.cx + prim.r * Math.cos(a0),
        prim.cy + prim.r * Math.sin(a0),
        prim.cx + prim.r * Math.cos(a1),
        prim.cy + prim.r * Math.sin(a1),
        acc
      )
    }
    return
  }

  if (prim.kind === 'polyline') {
    const pts = prim.points
    let acc = 0
    for (let i = 0; i < pts.length - 1; i += 1) {
      acc = pushSegment(out, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, acc)
    }
    if (prim.closed && pts.length >= 3) {
      pushSegment(out, pts[pts.length - 1].x, pts[pts.length - 1].y, pts[0].x, pts[0].y, acc)
    }
    return
  }

  if (prim.kind === 'text') {
    pushTextSegments(out, prim.x, prim.y, prim.height, prim.rotationDeg, prim.text)
  }
}

function buildCategoryGeometry(entities: readonly CadDiffEntity[]): CategoryGeometry {
  const byLayer = new Map<string, CadDiffEntity[]>()
  for (const ent of entities) {
    const list = byLayer.get(ent.layer)
    if (list) list.push(ent)
    else byLayer.set(ent.layer, [ent])
  }

  const coords: number[] = []
  const layerRanges = new Map<string, VertexRange>()
  for (const [layer, list] of byLayer.entries()) {
    const startVert = coords.length / 3
    for (const ent of list) {
      pushEntitySegments(ent, coords)
    }
    const endVert = coords.length / 3
    if (endVert > startVert) {
      layerRanges.set(layer, { start: startVert, count: endVert - startVert })
    }
  }

  return {
    data: new Float32Array(coords),
    vertexCount: coords.length / 3,
    layerRanges
  }
}

function computeRobustBounds(result: CadCompareResult): CadBounds {
  const xs: number[] = []
  const ys: number[] = []
  const push = (x: number, y: number): void => {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      xs.push(x)
      ys.push(y)
    }
  }
  for (const ent of result.allEntities) {
    const p = ent.primitive
    if (p.kind === 'line') {
      push(p.x1, p.y1)
      push(p.x2, p.y2)
    } else if (p.kind === 'circle' || p.kind === 'arc') {
      push(p.cx - p.r, p.cy - p.r)
      push(p.cx + p.r, p.cy + p.r)
    } else if (p.kind === 'polyline') {
      for (const pt of p.points) push(pt.x, pt.y)
    } else if (p.kind === 'text') {
      push(p.x, p.y)
    }
  }
  if (xs.length < 2) return result.bounds

  xs.sort((a, b) => a - b)
  ys.sort((a, b) => a - b)
  const fullW = xs[xs.length - 1] - xs[0]
  const fullH = ys[ys.length - 1] - ys[0]

  // Se outliers distorcerem o enquadramento em > 5x, usa percentil 2%..98% para focar o desenho principal
  if (xs.length >= 20) {
    const lo = Math.floor(xs.length * 0.02)
    const hi = Math.min(xs.length - 1, Math.ceil(xs.length * 0.98))
    const trimW = xs[hi] - xs[lo]
    const trimH = ys[hi] - ys[lo]
    if (trimW > 1e-3 && trimH > 1e-3 && (fullW > trimW * 5 || fullH > trimH * 5)) {
      return { minX: xs[lo], minY: ys[lo], maxX: xs[hi], maxY: ys[hi] }
    }
  }
  return { minX: xs[0], minY: ys[0], maxX: xs[xs.length - 1], maxY: ys[ys.length - 1] }
}

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

export function createCompareWebglRenderer(
  options: CompareWebglRendererOptions
): CompareWebglRendererController {
  const { container, result } = options

  const fitBounds = computeRobustBounds(result)
  const boundsW = Math.max(fitBounds.maxX - fitBounds.minX, 1e-3)
  const boundsH = Math.max(fitBounds.maxY - fitBounds.minY, 1e-3)

  const unchangedGeom = buildCategoryGeometry(result.unchanged)
  const modifiedGeom = buildCategoryGeometry(result.modified)
  const removedGeom = buildCategoryGeometry(result.removed)
  const addedGeom = buildCategoryGeometry(result.added)

  let visibility: CompareVisibilityState = { ...options.initialVisibility }
  let focusedLayer: string | null = null

  // Câmera em coordenadas de mundo (WCS)
  let camCenterX = (fitBounds.minX + fitBounds.maxX) / 2
  let camCenterY = (fitBounds.minY + fitBounds.maxY) / 2
  let zoomFactor = 1
  let cameraAnimRaf: number | null = null

  let canvas: HTMLCanvasElement | null = null
  let gl: WebGLRenderingContext | null = null
  let ctx2d: CanvasRenderingContext2D | null = null
  let program: WebGLProgram | null = null
  let posLoc = -1
  let distLoc = -1
  let centerLoc: WebGLUniformLocation | null = null
  let scaleLoc: WebGLUniformLocation | null = null
  let offsetNdcLoc: WebGLUniformLocation | null = null
  let colorLoc: WebGLUniformLocation | null = null
  let dashWorldLenLoc: WebGLUniformLocation | null = null

  let bufUnchanged: WebGLBuffer | null = null
  let bufModified: WebGLBuffer | null = null
  let bufRemoved: WebGLBuffer | null = null
  let bufAdded: WebGLBuffer | null = null

  let contextLost = false
  let disposed = false
  let isDragging = false
  let lastClientX = 0
  let lastClientY = 0
  let resizeObserver: ResizeObserver | null = null

  const getFitScale = (): number => {
    const w = Math.max(canvas?.clientWidth ?? container.clientWidth ?? 800, 1)
    const h = Math.max(canvas?.clientHeight ?? container.clientHeight ?? 500, 1)
    const pad = 1.12
    return Math.max((boundsW * pad) / w, (boundsH * pad) / h)
  }

  const getWorldUnitsPerPixel = (): number => {
    return getFitScale() / Math.max(zoomFactor, 0.05)
  }

  const stopCameraAnimation = (): void => {
    if (cameraAnimRaf !== null) {
      window.cancelAnimationFrame(cameraAnimRaf)
      cameraAnimRaf = null
    }
  }

  const animateCameraTo = (targetX: number, targetY: number, targetZoom: number): void => {
    stopCameraAnimation()
    const startX = camCenterX
    const startY = camCenterY
    const startZoom = zoomFactor
    const durationMs = 280
    const startTime = performance.now()

    const step = (now: number): void => {
      if (disposed) {
        cameraAnimRaf = null
        return
      }
      const t = Math.min(1, (now - startTime) / durationMs)
      const ease = 1 - Math.pow(1 - t, 3)
      camCenterX = startX + (targetX - startX) * ease
      camCenterY = startY + (targetY - startY) * ease
      zoomFactor = startZoom + (targetZoom - startZoom) * ease
      render()
      if (t < 1) {
        cameraAnimRaf = window.requestAnimationFrame(step)
      } else {
        cameraAnimRaf = null
      }
    }
    cameraAnimRaf = window.requestAnimationFrame(step)
  }

  const render2dFallback = (): void => {
    if (!ctx2d || !canvas) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(canvas.clientWidth, 1)
    const h = Math.max(canvas.clientHeight, 1)
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }

    ctx2d.save()
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx2d.fillStyle = '#0b1220'
    ctx2d.fillRect(0, 0, w, h)

    const upp = getWorldUnitsPerPixel()
    const drawBatch = (
      geom: CategoryGeometry,
      stroke: string,
      lineWidth: number,
      dashed: boolean,
      range?: VertexRange
    ): void => {
      const startVert = range ? range.start : 0
      const countVert = range ? range.count : geom.vertexCount
      if (countVert < 2) return
      ctx2d!.strokeStyle = stroke
      ctx2d!.lineWidth = lineWidth
      ctx2d!.setLineDash(dashed ? [7, 4] : [])
      ctx2d!.beginPath()
      const startIdx = startVert * 3
      const endIdx = (startVert + countVert) * 3
      for (let i = startIdx; i + 5 < endIdx; i += 6) {
        const x1 = w / 2 + (geom.data[i] - camCenterX) / upp
        const y1 = h / 2 - (geom.data[i + 1] - camCenterY) / upp
        const x2 = w / 2 + (geom.data[i + 3] - camCenterX) / upp
        const y2 = h / 2 - (geom.data[i + 4] - camCenterY) / upp
        ctx2d!.moveTo(x1, y1)
        ctx2d!.lineTo(x2, y2)
      }
      ctx2d!.stroke()
    }

    const dim = focusedLayer !== null
    if (visibility.showUnchanged) {
      drawBatch(unchangedGeom, dim ? 'rgba(148,163,184,0.14)' : 'rgba(148,163,184,0.32)', 1, false)
    }
    if (visibility.showModified) {
      drawBatch(modifiedGeom, dim ? 'rgba(245,158,11,0.25)' : '#f59e0b', 1.5, false)
    }
    if (visibility.showRemoved) {
      drawBatch(removedGeom, dim ? 'rgba(239,68,68,0.25)' : '#ef4444', 1.6, true)
    }
    if (visibility.showAdded) {
      drawBatch(addedGeom, dim ? 'rgba(34,197,94,0.25)' : '#22c55e', 2.0, false)
    }

    if (focusedLayer !== null) {
      const uRange = unchangedGeom.layerRanges.get(focusedLayer)
      const mRange = modifiedGeom.layerRanges.get(focusedLayer)
      const rRange = removedGeom.layerRanges.get(focusedLayer)
      const aRange = addedGeom.layerRanges.get(focusedLayer)
      if (visibility.showUnchanged && uRange) drawBatch(unchangedGeom, 'rgba(203,213,225,0.65)', 1.4, false, uRange)
      if (visibility.showModified && mRange) drawBatch(modifiedGeom, '#f59e0b', 2.2, false, mRange)
      if (visibility.showRemoved && rRange) drawBatch(removedGeom, '#ef4444', 2.2, true, rRange)
      if (visibility.showAdded && aRange) drawBatch(addedGeom, '#22c55e', 2.5, false, aRange)
    }

    ctx2d.restore()
  }

  const render = (): void => {
    if (disposed || !canvas || contextLost) return
    if (!gl || !program) {
      render2dFallback()
      return
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cssW = Math.max(canvas.clientWidth, 1)
    const cssH = Math.max(canvas.clientHeight, 1)
    const targetW = Math.round(cssW * dpr)
    const targetH = Math.round(cssH * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }

    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0.043, 0.071, 0.125, 1.0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    gl.useProgram(program)
    const upp = getWorldUnitsPerPixel()
    const scaleX = 2 / (cssW * upp)
    const scaleY = 2 / (cssH * upp)
    const pxNdcX = 2 / cssW
    const pxNdcY = 2 / cssH
    const dashWorldLen = 9.0 * upp

    gl.uniform2f(centerLoc, camCenterX, camCenterY)
    gl.uniform2f(scaleLoc, scaleX, scaleY)
    gl.enableVertexAttribArray(posLoc)
    if (distLoc >= 0) {
      gl.enableVertexAttribArray(distLoc)
    }

    const stride = 3 * Float32Array.BYTES_PER_ELEMENT

    const drawRange = (
      buf: WebGLBuffer | null,
      start: number,
      count: number,
      rgba: [number, number, number, number],
      optionsDraw: { dashed?: boolean; reinforced?: boolean } = {}
    ): void => {
      if (!gl || !buf || count < 2) return
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, stride, 0)
      if (distLoc >= 0) {
        gl.vertexAttribPointer(distLoc, 1, gl.FLOAT, false, stride, 2 * Float32Array.BYTES_PER_ELEMENT)
      }
      gl.uniform1f(dashWorldLenLoc, optionsDraw.dashed ? dashWorldLen : 0.0)
      gl.uniform4f(colorLoc, rgba[0], rgba[1], rgba[2], rgba[3])
      gl.uniform2f(offsetNdcLoc, 0.0, 0.0)
      gl.drawArrays(gl.LINES, start, count)

      if (optionsDraw.reinforced) {
        // Reforço sutil de espessura independente do limite gl.lineWidth(1) no Windows ANGLE
        gl.uniform4f(colorLoc, rgba[0], rgba[1], rgba[2], rgba[3] * 0.72)
        gl.uniform2f(offsetNdcLoc, pxNdcX * 0.65, 0.0)
        gl.drawArrays(gl.LINES, start, count)
        gl.uniform2f(offsetNdcLoc, 0.0, pxNdcY * 0.65)
        gl.drawArrays(gl.LINES, start, count)
        gl.uniform2f(offsetNdcLoc, 0.0, 0.0)
      }
    }

    const isFocused = focusedLayer !== null
    const dimMul = isFocused ? 0.25 : 1.0

    // 1. Planta Base Inalterada (=): cinza claro discreto rgba(148, 163, 184, 0.32)
    if (visibility.showUnchanged) {
      drawRange(bufUnchanged, 0, unchangedGeom.vertexCount, [0.58, 0.64, 0.72, 0.32 * (isFocused ? 0.45 : 1.0)])
    }
    // 2. Modificados (~): âmbar #f59e0b
    if (visibility.showModified) {
      drawRange(bufModified, 0, modifiedGeom.vertexCount, [0.961, 0.62, 0.043, 0.96 * dimMul], {
        reinforced: !isFocused
      })
    }
    // 3. Removidos da Rev A (-): vermelho #ef4444 com traço tracejado
    if (visibility.showRemoved) {
      drawRange(bufRemoved, 0, removedGeom.vertexCount, [0.937, 0.267, 0.267, 0.96 * dimMul], {
        dashed: true,
        reinforced: !isFocused
      })
    }
    // 4. Adicionados na Rev B (+): verde vibrante #22c55e com espessura reforçada
    if (visibility.showAdded) {
      drawRange(bufAdded, 0, addedGeom.vertexCount, [0.133, 0.773, 0.369, 1.0 * dimMul], {
        reinforced: !isFocused
      })
    }

    // 5. Camada em foco (se selecionada na tabela lateral): destaque máximo por cima da planta
    if (focusedLayer !== null) {
      const uRange = unchangedGeom.layerRanges.get(focusedLayer)
      const mRange = modifiedGeom.layerRanges.get(focusedLayer)
      const rRange = removedGeom.layerRanges.get(focusedLayer)
      const aRange = addedGeom.layerRanges.get(focusedLayer)

      if (visibility.showUnchanged && uRange) {
        drawRange(bufUnchanged, uRange.start, uRange.count, [0.796, 0.835, 0.882, 0.72])
      }
      if (visibility.showModified && mRange) {
        drawRange(bufModified, mRange.start, mRange.count, [0.961, 0.62, 0.043, 1.0], { reinforced: true })
      }
      if (visibility.showRemoved && rRange) {
        drawRange(bufRemoved, rRange.start, rRange.count, [0.937, 0.267, 0.267, 1.0], {
          dashed: true,
          reinforced: true
        })
      }
      if (visibility.showAdded && aRange) {
        drawRange(bufAdded, aRange.start, aRange.count, [0.133, 0.773, 0.369, 1.0], { reinforced: true })
      }
    }
  }

  const initGlResources = (): boolean => {
    if (!gl) return false
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC)
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC)
    if (!vs || !fs) return false

    const prog = gl.createProgram()
    if (!prog) return false
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    gl.deleteShader(vs)
    gl.deleteShader(fs)

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog)
      return false
    }

    program = prog
    posLoc = gl.getAttribLocation(prog, 'a_pos')
    distLoc = gl.getAttribLocation(prog, 'a_dist')
    centerLoc = gl.getUniformLocation(prog, 'u_center')
    scaleLoc = gl.getUniformLocation(prog, 'u_scale')
    offsetNdcLoc = gl.getUniformLocation(prog, 'u_offsetNdc')
    colorLoc = gl.getUniformLocation(prog, 'u_color')
    dashWorldLenLoc = gl.getUniformLocation(prog, 'u_dashWorldLen')

    const upload = (data: Float32Array): WebGLBuffer | null => {
      const b = gl!.createBuffer()
      if (!b) return null
      gl!.bindBuffer(gl!.ARRAY_BUFFER, b)
      gl!.bufferData(gl!.ARRAY_BUFFER, data, gl!.STATIC_DRAW)
      return b
    }

    bufUnchanged = upload(unchangedGeom.data)
    bufModified = upload(modifiedGeom.data)
    bufRemoved = upload(removedGeom.data)
    bufAdded = upload(addedGeom.data)

    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    return true
  }

  const handleContextLost = (event: Event): void => {
    event.preventDefault()
    contextLost = true
    options.onContextLost?.()
  }

  const handleContextRestored = (): void => {
    contextLost = false
    if (gl && initGlResources()) {
      render()
    }
    options.onContextRestored?.()
  }

  const handleWheel = (e: WheelEvent): void => {
    e.preventDefault()
    if (!canvas) return
    stopCameraAnimation()
    const rect = canvas.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    const uppBefore = getWorldUnitsPerPixel()
    const worldX = camCenterX + (mx - rect.width / 2) * uppBefore
    const worldY = camCenterY - (my - rect.height / 2) * uppBefore

    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18
    zoomFactor = Math.min(120, Math.max(0.1, zoomFactor * factor))

    const uppAfter = getWorldUnitsPerPixel()
    camCenterX = worldX - (mx - rect.width / 2) * uppAfter
    camCenterY = worldY + (my - rect.height / 2) * uppAfter
    render()
  }

  const handlePointerDown = (e: PointerEvent): void => {
    if (!canvas) return
    stopCameraAnimation()
    isDragging = true
    lastClientX = e.clientX
    lastClientY = e.clientY
    canvas.setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: PointerEvent): void => {
    if (!isDragging) return
    const dx = e.clientX - lastClientX
    const dy = e.clientY - lastClientY
    lastClientX = e.clientX
    lastClientY = e.clientY
    const upp = getWorldUnitsPerPixel()
    camCenterX -= dx * upp
    camCenterY += dy * upp
    render()
  }

  const handlePointerUp = (): void => {
    isDragging = false
  }

  const teardownCanvas = (releaseContext: boolean): void => {
    stopCameraAnimation()
    resizeObserver?.disconnect()
    resizeObserver = null

    if (gl) {
      if (bufUnchanged) gl.deleteBuffer(bufUnchanged)
      if (bufModified) gl.deleteBuffer(bufModified)
      if (bufRemoved) gl.deleteBuffer(bufRemoved)
      if (bufAdded) gl.deleteBuffer(bufAdded)
      if (program) gl.deleteProgram(program)
      if (releaseContext) {
        gl.getExtension('WEBGL_lose_context')?.loseContext()
      }
    }
    bufUnchanged = null
    bufModified = null
    bufRemoved = null
    bufAdded = null
    program = null
    gl = null
    ctx2d = null

    if (canvas) {
      canvas.removeEventListener('webglcontextlost', handleContextLost)
      canvas.removeEventListener('webglcontextrestored', handleContextRestored)
      canvas.removeEventListener('wheel', handleWheel)
      canvas.removeEventListener('pointerdown', handlePointerDown)
      canvas.removeEventListener('pointermove', handlePointerMove)
      canvas.removeEventListener('pointerup', handlePointerUp)
      canvas.removeEventListener('pointercancel', handlePointerUp)
      canvas.remove()
      canvas = null
    }
  }

  const mountCanvas = (): void => {
    teardownCanvas(true)
    container.innerHTML = ''
    contextLost = false

    canvas = document.createElement('canvas')
    canvas.className = 'compare-cad-webgl-canvas'
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    canvas.style.display = 'block'
    canvas.style.cursor = 'grab'
    container.appendChild(canvas)

    canvas.addEventListener('webglcontextlost', handleContextLost, false)
    canvas.addEventListener('webglcontextrestored', handleContextRestored, false)
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    canvas.addEventListener('pointerdown', handlePointerDown)
    canvas.addEventListener('pointermove', handlePointerMove)
    canvas.addEventListener('pointerup', handlePointerUp)
    canvas.addEventListener('pointercancel', handlePointerUp)

    gl = canvas.getContext('webgl', {
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true
    })

    if (gl && initGlResources()) {
      ctx2d = null
    } else {
      gl = null
      ctx2d = canvas.getContext('2d')
    }

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        render()
      })
      resizeObserver.observe(container)
    }

    render()
  }

  const fitToBounds = (targetBounds: CadBounds, animate: boolean): void => {
    const w = Math.max(canvas?.clientWidth ?? container.clientWidth ?? 800, 1)
    const h = Math.max(canvas?.clientHeight ?? container.clientHeight ?? 500, 1)
    const targetX = (targetBounds.minX + targetBounds.maxX) / 2
    const targetY = (targetBounds.minY + targetBounds.maxY) / 2
    const spanW = Math.max(targetBounds.maxX - targetBounds.minX, boundsW * 0.04, 1e-3)
    const spanH = Math.max(targetBounds.maxY - targetBounds.minY, boundsH * 0.04, 1e-3)
    const pad = 1.35
    const desiredUpp = Math.max((spanW * pad) / w, (spanH * pad) / h)
    const targetZoom = Math.min(80, Math.max(0.25, getFitScale() / Math.max(desiredUpp, 1e-9)))

    if (animate) {
      animateCameraTo(targetX, targetY, targetZoom)
    } else {
      stopCameraAnimation()
      camCenterX = targetX
      camCenterY = targetY
      zoomFactor = targetZoom
      render()
    }
  }

  mountCanvas()

  return {
    setVisibility(next: CompareVisibilityState): void {
      visibility = { ...next }
      render()
    },
    focusLayer(layerName: string): void {
      focusedLayer = layerName
      const stat = result.layerStats.find((l) => l.layer === layerName)
      const targetBounds = stat?.changeBounds ?? stat?.layerBounds ?? fitBounds
      fitToBounds(targetBounds, true)
    },
    clearLayerFocus(): void {
      focusedLayer = null
      animateCameraTo(
        (fitBounds.minX + fitBounds.maxX) / 2,
        (fitBounds.minY + fitBounds.maxY) / 2,
        1
      )
    },
    getFocusedLayer(): string | null {
      return focusedLayer
    },
    zoomIn(): void {
      stopCameraAnimation()
      zoomFactor = Math.min(120, zoomFactor * 1.25)
      render()
    },
    zoomOut(): void {
      stopCameraAnimation()
      zoomFactor = Math.max(0.1, zoomFactor / 1.25)
      render()
    },
    zoomToFit(animate = false): void {
      const targetX = (fitBounds.minX + fitBounds.maxX) / 2
      const targetY = (fitBounds.minY + fitBounds.maxY) / 2
      if (animate) {
        animateCameraTo(targetX, targetY, 1)
      } else {
        stopCameraAnimation()
        camCenterX = targetX
        camCenterY = targetY
        zoomFactor = 1
        render()
      }
    },
    reloadCanvas(): void {
      if (disposed) return
      mountCanvas()
      options.onContextRestored?.()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      teardownCanvas(true)
    }
  }
}
