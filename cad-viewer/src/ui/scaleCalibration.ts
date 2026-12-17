import type {
  MeasurementScaleStore,
  MeasurementUnit
} from '../cad/measurementScale'
import type { ViewerEngine } from '../cad/viewerEngine'
import type { WorldCoordinates } from '../state/appState'

export type CalibrationPhase = 'off' | 'picking-a' | 'picking-b' | 'input'

export interface ScaleCalibrationOptions {
  formHost: HTMLElement
  svgLayer: SVGSVGElement
  engine: ViewerEngine
  scaleStore: MeasurementScaleStore
  onStateChange?: () => void
  onStatusChange?: (message: string) => void
}

export interface ScaleCalibrationController {
  start: () => void
  cancel: () => void
  clear: () => void
  resetScale: () => void
  isActive: () => boolean
  getPhase: () => CalibrationPhase
  handlePointerMove: (resolvedPoint: WorldCoordinates) => boolean
  handleClick: (resolvedPoint: WorldCoordinates, snapLabel: string | null) => boolean
  renderGeometry: (toolActive: boolean) => boolean
  syncForm: (toolActive: boolean) => void
  getBannerPrompt: (snapSuffix: string) => string | null
  dispose: () => void
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const MIN_CALIBRATION_RAW_DIST = 1e-9

function formatRawMetric(value: number): string {
  if (!Number.isFinite(value)) {
    return '0.000'
  }
  const normalized = Math.abs(value) < 0.0005 ? 0 : value
  return normalized.toFixed(3)
}

function isMeasurementUnit(value: string): value is MeasurementUnit {
  return value === 'unit' || value === 'mm' || value === 'cm' || value === 'm'
}

/**
 * Interactive 2-point scale calibration controller (`A → B → real distance popover`).
 * Uses M-1 snap-resolved WCS points without mutating the CAD database, supports `Esc`
 * cancellation at any phase, validates non-zero distances, and supports 1:1 reset.
 */
export function createScaleCalibration(
  options: ScaleCalibrationOptions
): ScaleCalibrationController {
  const { formHost, svgLayer, engine, scaleStore } = options

  const calGroup = document.createElementNS(SVG_NS, 'g')
  calGroup.setAttribute('data-role', 'calibration-geometry')

  const calLine = document.createElementNS(SVG_NS, 'line')
  calLine.setAttribute('class', 'measure-overlay__cal-line')
  calLine.style.display = 'none'

  const calPointADot = document.createElementNS(SVG_NS, 'circle')
  calPointADot.setAttribute('class', 'measure-overlay__cal-point')
  calPointADot.setAttribute('r', '5')
  calPointADot.style.display = 'none'

  const calPointBDot = document.createElementNS(SVG_NS, 'circle')
  calPointBDot.setAttribute('class', 'measure-overlay__cal-point')
  calPointBDot.setAttribute('r', '5')
  calPointBDot.style.display = 'none'

  calGroup.append(calLine, calPointADot, calPointBDot)
  svgLayer.append(calGroup)

  const form = document.createElement('form')
  form.className = 'measure-calibrate-form measure-calibrate-form--hidden'
  form.dataset.role = 'calibrate-form'
  form.hidden = true
  form.noValidate = true
  form.innerHTML = `
    <div class="measure-calibrate-form__row">
      <span class="measure-calibrate-form__ref" data-role="calibrate-raw-dist">Ref. A → B: —</span>
      <label class="measure-calibrate-form__field">
        <span>Distância real</span>
        <input
          type="number"
          step="any"
          min="0"
          class="measure-calibrate-form__input"
          data-role="calibrate-distance-input"
          placeholder="Ex.: 3.5"
          aria-label="Distância real conhecida entre A e B"
        />
      </label>
      <select
        class="measure-scale__select"
        data-role="calibrate-unit-select"
        aria-label="Unidade da distância real"
      >
        <option value="m" selected>m</option>
        <option value="cm">cm</option>
        <option value="mm">mm</option>
        <option value="unit">unit</option>
      </select>
      <button type="submit" class="measure-banner__btn measure-banner__btn--apply" data-action="calibrate-apply">
        Aplicar
      </button>
      <button type="button" class="measure-banner__btn" data-action="calibrate-cancel">
        Cancelar
      </button>
    </div>
    <p class="measure-calibrate-form__error" data-role="calibrate-error" hidden></p>
  `
  formHost.append(form)

  const rawDistEl = form.querySelector<HTMLSpanElement>('[data-role="calibrate-raw-dist"]')!
  const distanceInput = form.querySelector<HTMLInputElement>('[data-role="calibrate-distance-input"]')!
  const unitSelect = form.querySelector<HTMLSelectElement>('[data-role="calibrate-unit-select"]')!
  const cancelButton = form.querySelector<HTMLButtonElement>('[data-action="calibrate-cancel"]')!
  const errorEl = form.querySelector<HTMLParagraphElement>('[data-role="calibrate-error"]')!

  let phase: CalibrationPhase = 'off'
  let pointA: WorldCoordinates | null = null
  let pointB: WorldCoordinates | null = null
  let previewB: WorldCoordinates | null = null

  const clear = (): void => {
    phase = 'off'
    pointA = null
    pointB = null
    previewB = null
    distanceInput.value = ''
    errorEl.hidden = true
    errorEl.textContent = ''
  }

  const cancel = (): void => {
    if (phase === 'off') {
      return
    }
    clear()
    options.onStatusChange?.('Calibração de escala cancelada.')
    options.onStateChange?.()
  }

  const start = (): void => {
    if (phase !== 'off') {
      cancel()
      return
    }
    clear()
    phase = 'picking-a'
    const currentUnit = scaleStore.getState().unit
    unitSelect.value = currentUnit === 'unit' ? 'm' : currentUnit
    options.onStatusChange?.('Calibração de escala: clique no ponto A de referência.')
    options.onStateChange?.()
  }

  const resetScale = (): void => {
    scaleStore.reset()
    clear()
    options.onStateChange?.()
  }

  const handlePointerMove = (resolvedPoint: WorldCoordinates): boolean => {
    if (phase === 'off' || phase === 'input') {
      return false
    }
    if (phase === 'picking-b') {
      previewB = resolvedPoint
      return true
    }
    return true
  }

  const handleClick = (
    resolvedPoint: WorldCoordinates,
    snapLabel: string | null
  ): boolean => {
    if (phase === 'off' || phase === 'input') {
      return false
    }

    const snapTag = snapLabel ? ` [${snapLabel}]` : ''

    if (phase === 'picking-a') {
      pointA = resolvedPoint
      pointB = null
      previewB = resolvedPoint
      phase = 'picking-b'
      options.onStatusChange?.(`Ponto A definido${snapTag}. Clique no ponto B de referência.`)
      options.onStateChange?.()
      return true
    }

    if (phase === 'picking-b' && pointA) {
      const rawDist = Math.hypot(resolvedPoint.x - pointA.x, resolvedPoint.y - pointA.y)
      if (!Number.isFinite(rawDist) || rawDist <= MIN_CALIBRATION_RAW_DIST) {
        options.onStatusChange?.('Os pontos A e B coincidem. Escolha um ponto B diferente de A.')
        return true
      }

      pointB = resolvedPoint
      previewB = null
      phase = 'input'
      errorEl.hidden = true
      errorEl.textContent = ''
      options.onStatusChange?.(
        `Pontos A e B definidos (${formatRawMetric(rawDist)} u)${snapTag}. Informe a distância real.`
      )
      options.onStateChange?.()
      window.requestAnimationFrame(() => {
        distanceInput.focus()
        distanceInput.select()
      })
      return true
    }

    return false
  }

  const renderGeometry = (toolActive: boolean): boolean => {
    if (!toolActive || phase === 'off' || !pointA) {
      calLine.style.display = 'none'
      calPointADot.style.display = 'none'
      calPointBDot.style.display = 'none'
      return false
    }

    const sA = engine.worldToContainer(pointA)
    if (!sA) {
      calLine.style.display = 'none'
      calPointADot.style.display = 'none'
      calPointBDot.style.display = 'none'
      return false
    }

    calPointADot.style.display = ''
    calPointADot.setAttribute('cx', sA.x.toFixed(2))
    calPointADot.setAttribute('cy', sA.y.toFixed(2))

    const targetB = phase === 'input' ? pointB : previewB
    const sB = targetB ? engine.worldToContainer(targetB) : null
    if (!sB) {
      calLine.style.display = 'none'
      calPointBDot.style.display = 'none'
      return true
    }

    calLine.style.display = ''
    calLine.setAttribute('x1', sA.x.toFixed(2))
    calLine.setAttribute('y1', sA.y.toFixed(2))
    calLine.setAttribute('x2', sB.x.toFixed(2))
    calLine.setAttribute('y2', sB.y.toFixed(2))

    calPointBDot.style.display = ''
    calPointBDot.setAttribute('cx', sB.x.toFixed(2))
    calPointBDot.setAttribute('cy', sB.y.toFixed(2))
    return true
  }

  const syncForm = (toolActive: boolean): void => {
    const showForm = toolActive && phase === 'input'
    form.hidden = !showForm
    form.classList.toggle('measure-calibrate-form--hidden', !showForm)
    if (showForm && pointA && pointB) {
      const rawDist = Math.hypot(pointB.x - pointA.x, pointB.y - pointA.y)
      rawDistEl.textContent = `Ref. A → B: ${formatRawMetric(rawDist)} u`
    }
  }

  const getBannerPrompt = (snapSuffix: string): string | null => {
    if (phase === 'picking-a') {
      return `Calibração: clique no ponto A de referência${snapSuffix}`
    }
    if (phase === 'picking-b') {
      if (pointA && previewB) {
        const rawDist = Math.hypot(previewB.x - pointA.x, previewB.y - pointA.y)
        return `Calibração: clique no ponto B (Ref. ${formatRawMetric(rawDist)} u)${snapSuffix}`
      }
      return `Calibração: clique no ponto B de referência${snapSuffix}`
    }
    if (phase === 'input') {
      return 'Informe a distância real conhecida entre A e B'
    }
    return null
  }

  const handleSubmit = (event: SubmitEvent): void => {
    event.preventDefault()
    if (!pointA || !pointB) {
      cancel()
      return
    }

    const rawDist = Math.hypot(pointB.x - pointA.x, pointB.y - pointA.y)
    const parsedReal = Number(distanceInput.value.replace(',', '.'))
    const targetUnit: MeasurementUnit = isMeasurementUnit(unitSelect.value)
      ? unitSelect.value
      : 'm'

    const result = scaleStore.calibrateFromDistance(rawDist, parsedReal, targetUnit)
    if (!result.ok) {
      errorEl.hidden = false
      errorEl.textContent = result.reason
      distanceInput.focus()
      return
    }

    clear()
    options.onStatusChange?.(`Escala calibrada: ${scaleStore.formatScaleBadge()}.`)
    options.onStateChange?.()
  }

  form.addEventListener('submit', handleSubmit)
  cancelButton.addEventListener('click', cancel)

  const dispose = (): void => {
    form.removeEventListener('submit', handleSubmit)
    cancelButton.removeEventListener('click', cancel)
    form.remove()
    calGroup.remove()
  }

  return {
    start,
    cancel,
    clear,
    resetScale,
    isActive: () => phase !== 'off',
    getPhase: () => phase,
    handlePointerMove,
    handleClick,
    renderGeometry,
    syncForm,
    getBannerPrompt,
    dispose
  }
}
