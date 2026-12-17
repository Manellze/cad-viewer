import type {
  MeasurementScaleState,
  MeasurementScaleStore,
  MeasurementUnit
} from '../cad/measurementScale'
import type { SnapMatch } from '../cad/snapEngine'
import type { ViewerEngine } from '../cad/viewerEngine'
import type { WorldCoordinates } from '../state/appState'
import { createScaleCalibration } from './scaleCalibration'
import type { SnapOverlayController } from './snapOverlay'

export type MeasurePhase = 'idle' | 'picking-p2' | 'measured'
export type { CalibrationPhase } from './scaleCalibration'

export interface MeasureResult {
  p1: WorldCoordinates
  p2: WorldCoordinates
  distance: number
  deltaX: number
  deltaY: number
  scaledDistance: number
  scaledDeltaX: number
  scaledDeltaY: number
  unit: MeasurementUnit
  scaleFactor: number
}

export interface MeasureToolOptions {
  viewportElement: HTMLElement
  canvasContainer: HTMLElement
  engine: ViewerEngine
  snapOverlay?: SnapOverlayController
  scaleStore?: MeasurementScaleStore
  onRequestExit: () => void
  onStatusChange?: (message: string) => void
}

export interface MeasureToolController {
  setActive: (active: boolean) => void
  isActive: () => boolean
  isCalibrating: () => boolean
  cancelCalibration: () => void
  resetScale: () => void
  getScale: () => Readonly<MeasurementScaleState>
  clear: () => void
  getMeasurement: () => MeasureResult | null
  dispose: () => void
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const CLICK_TRAVEL_THRESHOLD_PX = 5

function isMeasurementUnit(value: string): value is MeasurementUnit {
  return value === 'unit' || value === 'mm' || value === 'cm' || value === 'm'
}

/**
 * Interactive two-point WCS distance measurement tool with precision OSNAP
 * (Endpoint > Center > Midpoint), real-world unit conversion (`unit`, `mm`, `cm`, `m`),
 * and delegated two-point reference scale calibration (`scaleCalibration.ts`) without
 * altering CAD geometry.
 */
export function createMeasureTool(options: MeasureToolOptions): MeasureToolController {
  const { viewportElement, canvasContainer, engine, snapOverlay } = options
  const scaleStore = options.scaleStore ?? engine.getMeasurementScaleStore()

  const overlay = document.createElement('div')
  overlay.className = 'measure-overlay measure-overlay--hidden'
  overlay.dataset.role = 'measure-overlay'
  overlay.setAttribute('aria-hidden', 'true')

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'measure-overlay__svg')

  const legX = document.createElementNS(SVG_NS, 'line')
  legX.setAttribute('class', 'measure-overlay__leg')

  const legY = document.createElementNS(SVG_NS, 'line')
  legY.setAttribute('class', 'measure-overlay__leg')

  const mainLine = document.createElementNS(SVG_NS, 'line')
  mainLine.setAttribute('class', 'measure-overlay__line')

  const point1Dot = document.createElementNS(SVG_NS, 'circle')
  point1Dot.setAttribute('class', 'measure-overlay__point')
  point1Dot.setAttribute('r', '4.5')

  const point2Dot = document.createElementNS(SVG_NS, 'circle')
  point2Dot.setAttribute('class', 'measure-overlay__point measure-overlay__point--end')
  point2Dot.setAttribute('r', '4.5')

  svg.append(legX, legY, mainLine, point1Dot, point2Dot)

  const labelEl = document.createElement('div')
  labelEl.className = 'measure-label measure-label--hidden'
  labelEl.dataset.role = 'measure-label'
  labelEl.innerHTML = `
    <span class="measure-label__dist" data-role="measure-label-dist"></span>
    <span class="measure-label__deltas" data-role="measure-label-deltas"></span>
  `

  overlay.append(svg, labelEl)

  const banner = document.createElement('div')
  banner.className = 'measure-banner measure-banner--hidden'
  banner.dataset.role = 'measure-banner'
  banner.setAttribute('role', 'region')
  banner.setAttribute('aria-label', 'Ferramenta de medição e escala')
  banner.innerHTML = `
    <div class="measure-banner__row">
      <span class="measure-banner__badge" data-role="measure-mode-badge">Medir</span>
      <span class="measure-banner__text" data-role="measure-banner-text">
        Clique no ponto inicial (P1) no desenho
      </span>
      <div class="measure-banner__actions">
        <button
          type="button"
          class="measure-banner__btn"
          data-action="measure-clear"
          disabled
          title="Limpar medição atual"
        >
          Limpar
        </button>
        <button
          type="button"
          class="measure-banner__btn measure-banner__btn--exit"
          data-action="measure-exit"
          title="Sair do modo de medição (Esc)"
        >
          Sair
        </button>
      </div>
    </div>

    <div class="measure-banner__row measure-banner__row--scale">
      <label class="measure-scale__field">
        <span class="measure-scale__label">Unidade</span>
        <select
          class="measure-scale__select"
          data-action="measure-unit"
          aria-label="Unidade de exibição da medição"
        >
          <option value="unit">unit</option>
          <option value="mm">mm</option>
          <option value="cm">cm</option>
          <option value="m">m</option>
        </select>
      </label>
      <span
        class="measure-scale__badge"
        data-role="measure-scale-badge"
        title="Escala ativa aplicada somente à exibição das medições"
      >
        Escala: 1.0000x (unit)
      </span>
      <div class="measure-banner__actions">
        <button
          type="button"
          class="measure-banner__btn measure-banner__btn--calibrate"
          data-action="measure-calibrate"
          aria-pressed="false"
          title="Calibrar escala clicando em dois pontos (A e B) de distância real conhecida"
        >
          Calibrar escala
        </button>
        <button
          type="button"
          class="measure-banner__btn"
          data-action="measure-scale-reset"
          disabled
          title="Resetar escala para 1:1 (unit)"
        >
          Reset 1:1
        </button>
      </div>
    </div>
  `

  viewportElement.append(overlay, banner)

  const labelDistEl = labelEl.querySelector<HTMLSpanElement>('[data-role="measure-label-dist"]')!
  const labelDeltasEl = labelEl.querySelector<HTMLSpanElement>('[data-role="measure-label-deltas"]')!
  const modeBadgeEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-mode-badge"]')!
  const bannerTextEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-banner-text"]')!
  const clearButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-clear"]')!
  const exitButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-exit"]')!
  const unitSelect = banner.querySelector<HTMLSelectElement>('[data-action="measure-unit"]')!
  const scaleBadgeEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-scale-badge"]')!
  const calibrateButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-calibrate"]')!
  const resetScaleButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-scale-reset"]')!

  let active = false
  let phase: MeasurePhase = 'idle'
  let p1: WorldCoordinates | null = null
  let p2: WorldCoordinates | null = null
  let previewP2: WorldCoordinates | null = null
  let activeSnap: SnapMatch | null = null
  let rafId: number | null = null

  let pointerStartX: number | null = null
  let pointerStartY: number | null = null

  const scheduleRender = (): void => {
    if (rafId !== null) {
      return
    }
    rafId = window.requestAnimationFrame(renderOverlay)
  }

  const calibration = createScaleCalibration({
    formHost: banner,
    svgLayer: svg,
    engine,
    scaleStore,
    onStateChange: () => {
      if (calibration.getPhase() === 'input') {
        activeSnap = null
      }
      scheduleRender()
    },
    onStatusChange: options.onStatusChange
  })

  const computeMeasureResult = (a: WorldCoordinates, b: WorldCoordinates): MeasureResult => {
    const deltaX = b.x - a.x
    const deltaY = b.y - a.y
    const distance = Math.hypot(deltaX, deltaY)
    const scale = scaleStore.getState()
    return {
      p1: a,
      p2: b,
      distance,
      deltaX,
      deltaY,
      scaledDistance: scaleStore.toRealUnits(distance),
      scaledDeltaX: scaleStore.toRealUnits(deltaX),
      scaledDeltaY: scaleStore.toRealUnits(deltaY),
      unit: scale.unit,
      scaleFactor: scale.scaleFactor
    }
  }

  const syncSnapOverlay = (): void => {
    if (!active || !activeSnap || calibration.getPhase() === 'input') {
      snapOverlay?.clear()
      return
    }
    snapOverlay?.setSnap(activeSnap)
  }

  const syncScaleControls = (): void => {
    const scaleState = scaleStore.getState()
    unitSelect.value = scaleState.unit
    scaleBadgeEl.textContent = scaleStore.formatScaleBadge()
    scaleBadgeEl.classList.toggle('measure-scale__badge--calibrated', !scaleStore.isDefault())
    resetScaleButton.disabled = scaleStore.isDefault()

    const isCal = calibration.isActive()
    calibrateButton.setAttribute('aria-pressed', String(isCal))
    calibrateButton.classList.toggle('measure-banner__btn--active', isCal)
    calibrateButton.textContent = isCal ? 'Calibrando...' : 'Calibrar escala'
    modeBadgeEl.textContent = isCal ? 'Calibrar' : 'Medir'
    modeBadgeEl.classList.toggle('measure-banner__badge--calibrating', isCal)

    calibration.syncForm(active)
  }

  const hideMeasurementGeometry = (): void => {
    mainLine.style.display = 'none'
    legX.style.display = 'none'
    legY.style.display = 'none'
    point1Dot.style.display = 'none'
    point2Dot.style.display = 'none'
    labelEl.classList.add('measure-label--hidden')
  }

  const updateBanner = (): void => {
    banner.classList.toggle('measure-banner--hidden', !active)
    clearButton.disabled = p1 === null || calibration.isActive()
    syncScaleControls()

    if (!active) {
      return
    }

    const snapSuffix =
      activeSnap && calibration.getPhase() !== 'input' ? ` · Snap: ${activeSnap.label}` : ''

    const calPrompt = calibration.getBannerPrompt(snapSuffix)
    if (calPrompt !== null) {
      bannerTextEl.textContent = calPrompt
      return
    }

    if (phase === 'idle') {
      bannerTextEl.textContent = `Clique no ponto inicial (P1) no desenho${snapSuffix}`
      return
    }

    if (phase === 'picking-p2') {
      if (p1 && previewP2) {
        const res = computeMeasureResult(p1, previewP2)
        bannerTextEl.textContent = `P2: Dist ${scaleStore.formatDistance(res.distance)} · ΔX ${scaleStore.formatDistance(res.deltaX)} · ΔY ${scaleStore.formatDistance(res.deltaY)}${snapSuffix}`
      } else {
        bannerTextEl.textContent = `Clique no ponto final (P2) · Esc cancela${snapSuffix}`
      }
      return
    }

    if (p1 && p2) {
      const res = computeMeasureResult(p1, p2)
      bannerTextEl.textContent = `Dist: ${scaleStore.formatDistance(res.distance)} | ΔX: ${scaleStore.formatDistance(res.deltaX)} | ΔY: ${scaleStore.formatDistance(res.deltaY)}${snapSuffix}`
    }
  }

  function renderOverlay(): void {
    rafId = null

    syncSnapOverlay()

    if (!active) {
      hideMeasurementGeometry()
      calibration.renderGeometry(false)
      overlay.classList.add('measure-overlay--hidden')
      overlay.setAttribute('aria-hidden', 'true')
      updateBanner()
      return
    }

    const hasCalVisible = calibration.renderGeometry(true)
    const targetP2 = phase === 'measured' ? p2 : previewP2

    if (!p1) {
      hideMeasurementGeometry()
      overlay.classList.toggle('measure-overlay--hidden', !hasCalVisible)
      overlay.setAttribute('aria-hidden', String(!hasCalVisible))
      updateBanner()
      return
    }

    const s1 = engine.worldToContainer(p1)
    const s2 = targetP2 ? engine.worldToContainer(targetP2) : null

    if (!s1) {
      hideMeasurementGeometry()
      overlay.classList.toggle('measure-overlay--hidden', !hasCalVisible)
      overlay.setAttribute('aria-hidden', String(!hasCalVisible))
      updateBanner()
      return
    }

    overlay.classList.remove('measure-overlay--hidden')
    overlay.setAttribute('aria-hidden', 'false')

    point1Dot.style.display = ''
    point1Dot.setAttribute('cx', s1.x.toFixed(2))
    point1Dot.setAttribute('cy', s1.y.toFixed(2))

    if (!targetP2 || !s2) {
      mainLine.style.display = 'none'
      legX.style.display = 'none'
      legY.style.display = 'none'
      point2Dot.style.display = 'none'
      labelEl.classList.add('measure-label--hidden')
      updateBanner()
      return
    }

    const isPreview = phase === 'picking-p2'
    mainLine.style.display = ''
    mainLine.classList.toggle('measure-overlay__line--preview', isPreview)
    mainLine.setAttribute('x1', s1.x.toFixed(2))
    mainLine.setAttribute('y1', s1.y.toFixed(2))
    mainLine.setAttribute('x2', s2.x.toFixed(2))
    mainLine.setAttribute('y2', s2.y.toFixed(2))

    legX.style.display = ''
    legX.setAttribute('x1', s1.x.toFixed(2))
    legX.setAttribute('y1', s1.y.toFixed(2))
    legX.setAttribute('x2', s2.x.toFixed(2))
    legX.setAttribute('y2', s1.y.toFixed(2))

    legY.style.display = ''
    legY.setAttribute('x1', s2.x.toFixed(2))
    legY.setAttribute('y1', s1.y.toFixed(2))
    legY.setAttribute('x2', s2.x.toFixed(2))
    legY.setAttribute('y2', s2.y.toFixed(2))

    point2Dot.style.display = ''
    point2Dot.setAttribute('cx', s2.x.toFixed(2))
    point2Dot.setAttribute('cy', s2.y.toFixed(2))

    const res = computeMeasureResult(p1, targetP2)
    labelDistEl.textContent = scaleStore.formatDistance(res.distance)
    labelDeltasEl.textContent = `ΔX ${scaleStore.formatDistance(res.deltaX)} · ΔY ${scaleStore.formatDistance(res.deltaY)}`

    const midX = (s1.x + s2.x) * 0.5
    const midY = (s1.y + s2.y) * 0.5
    labelEl.classList.remove('measure-label--hidden')
    labelEl.classList.toggle('measure-label--preview', isPreview)
    labelEl.style.left = `${midX.toFixed(1)}px`
    labelEl.style.top = `${midY.toFixed(1)}px`

    updateBanner()
  }

  const clear = (): void => {
    phase = 'idle'
    p1 = null
    p2 = null
    previewP2 = null
    calibration.clear()
    activeSnap = null
    pointerStartX = null
    pointerStartY = null
    scheduleRender()
  }

  const setActive = (nextActive: boolean): void => {
    if (active === nextActive) {
      return
    }
    active = nextActive
    clear()
    if (active) {
      options.onStatusChange?.(
        `Modo de medição ativo (Snap automático · ${scaleStore.formatScaleBadge()}): clique em P1 e P2.`
      )
    }
    scheduleRender()
  }

  const handlePointerDown = (event: PointerEvent): void => {
    if (!active || calibration.getPhase() === 'input' || event.button !== 0 || !event.isPrimary) {
      pointerStartX = null
      pointerStartY = null
      return
    }
    pointerStartX = event.clientX
    pointerStartY = event.clientY
  }

  const handlePointerMove = (event: PointerEvent): void => {
    if (!active || calibration.getPhase() === 'input') {
      return
    }
    const resolved = engine.resolveWorldPoint(event.clientX, event.clientY)
    if (!resolved) {
      if (activeSnap !== null) {
        activeSnap = null
        scheduleRender()
      }
      return
    }

    activeSnap = resolved.snap
    const consumedByCal = calibration.handlePointerMove(resolved.point)
    if (!consumedByCal && phase === 'picking-p2') {
      previewP2 = resolved.point
    }
    scheduleRender()
  }

  const handlePointerLeave = (): void => {
    if (!active || activeSnap === null) {
      return
    }
    activeSnap = null
    scheduleRender()
  }

  const handlePointerUp = (event: PointerEvent): void => {
    if (
      !active ||
      calibration.getPhase() === 'input' ||
      pointerStartX === null ||
      pointerStartY === null ||
      event.button !== 0
    ) {
      pointerStartX = null
      pointerStartY = null
      return
    }

    const travel = Math.hypot(event.clientX - pointerStartX, event.clientY - pointerStartY)
    pointerStartX = null
    pointerStartY = null

    // Drag gesture (> 5px) is pan, not point selection.
    if (travel > CLICK_TRAVEL_THRESHOLD_PX) {
      return
    }

    const resolved = engine.resolveWorldPoint(event.clientX, event.clientY)
    if (!resolved) {
      return
    }

    activeSnap = resolved.snap
    const snappedPoint = resolved.point
    const snapLabel = resolved.snap ? resolved.snap.label : null

    if (calibration.handleClick(snappedPoint, snapLabel)) {
      return
    }

    const snapTag = snapLabel ? ` [${snapLabel}]` : ''
    if (phase === 'idle' || phase === 'measured') {
      p1 = snappedPoint
      p2 = null
      previewP2 = snappedPoint
      phase = 'picking-p2'
      options.onStatusChange?.(`Ponto inicial (P1) definido${snapTag}. Clique no ponto final (P2).`)
      scheduleRender()
      return
    }

    p2 = snappedPoint
    previewP2 = null
    phase = 'measured'
    const res = computeMeasureResult(p1!, p2)
    options.onStatusChange?.(
      `Distância medida: ${scaleStore.formatDistance(res.distance)} (ΔX: ${scaleStore.formatDistance(res.deltaX)}, ΔY: ${scaleStore.formatDistance(res.deltaY)})${snapTag}.`
    )
    scheduleRender()
  }

  const handleClearClick = (): void => {
    phase = 'idle'
    p1 = null
    p2 = null
    previewP2 = null
    options.onStatusChange?.('Medição limpa. Clique no ponto inicial (P1).')
    scheduleRender()
  }

  const handleExitClick = (): void => {
    options.onRequestExit()
  }

  const handleUnitChange = (): void => {
    const selected = unitSelect.value
    if (!isMeasurementUnit(selected)) {
      return
    }
    scaleStore.setUnit(selected)
    options.onStatusChange?.(`Unidade de medição alterada para ${scaleStore.formatScaleBadge()}.`)
  }

  const handleCalibrateClick = (): void => {
    if (!active) {
      return
    }
    calibration.start()
  }

  const handleResetScaleClick = (): void => {
    calibration.resetScale()
    options.onStatusChange?.('Escala de medição resetada para 1:1 (unit).')
  }

  const unsubscribeScale = scaleStore.subscribe(() => {
    scheduleRender()
  })

  const unsubscribeViewChanged = engine.onViewChanged(() => {
    if (active && (p1 || calibration.isActive() || activeSnap)) {
      scheduleRender()
    }
  })

  canvasContainer.addEventListener('pointerdown', handlePointerDown)
  canvasContainer.addEventListener('pointermove', handlePointerMove)
  canvasContainer.addEventListener('pointerup', handlePointerUp)
  canvasContainer.addEventListener('pointerleave', handlePointerLeave)
  clearButton.addEventListener('click', handleClearClick)
  exitButton.addEventListener('click', handleExitClick)
  unitSelect.addEventListener('change', handleUnitChange)
  calibrateButton.addEventListener('click', handleCalibrateClick)
  resetScaleButton.addEventListener('click', handleResetScaleClick)

  const getMeasurement = (): MeasureResult | null => {
    if (phase !== 'measured' || !p1 || !p2) {
      return null
    }
    return computeMeasureResult(p1, p2)
  }

  const dispose = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    unsubscribeScale()
    unsubscribeViewChanged()
    canvasContainer.removeEventListener('pointerdown', handlePointerDown)
    canvasContainer.removeEventListener('pointermove', handlePointerMove)
    canvasContainer.removeEventListener('pointerup', handlePointerUp)
    canvasContainer.removeEventListener('pointerleave', handlePointerLeave)
    clearButton.removeEventListener('click', handleClearClick)
    exitButton.removeEventListener('click', handleExitClick)
    unitSelect.removeEventListener('change', handleUnitChange)
    calibrateButton.removeEventListener('click', handleCalibrateClick)
    resetScaleButton.removeEventListener('click', handleResetScaleClick)
    calibration.dispose()
    overlay.remove()
    banner.remove()
    snapOverlay?.clear()
  }

  return {
    setActive,
    isActive: () => active,
    isCalibrating: () => calibration.isActive(),
    cancelCalibration: () => calibration.cancel(),
    resetScale: () => calibration.resetScale(),
    getScale: () => scaleStore.getState(),
    clear,
    getMeasurement,
    dispose
  }
}
