import {
  euclideanDistance,
  formatAngleValue,
  formatAreaValue,
  formatLinearValue,
  measureAngle,
  measureAreaScaled,
  measureDistanceScaled,
  measurePolylineScaled,
  measureRadialScaled,
  polygonCentroid,
  type MeasureMode
} from '../cad/measurementMath'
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

export interface MeasureHistoryItem {
  id: string
  index: number
  mode: MeasureMode
  points: readonly WorldCoordinates[]
  radialSweepRad?: number
}

export interface MeasurePanelOptions {
  viewportElement: HTMLElement
  canvasContainer: HTMLElement
  engine: ViewerEngine
  snapOverlay?: SnapOverlayController
  scaleStore?: MeasurementScaleStore
  onRequestExit: () => void
  onModeChange?: (mode: MeasureMode) => void
  onStatusChange?: (message: string) => void
}

export interface MeasurePanelController {
  setActive: (active: boolean) => void
  isActive: () => boolean
  getMode: () => MeasureMode
  setMode: (mode: MeasureMode) => void
  hasDraft: () => boolean
  cancelDraft: () => void
  finishDraft: () => boolean
  removeLastDraftPoint: () => boolean
  isOrthoEnabled: () => boolean
  setOrthoEnabled: (enabled: boolean) => void
  toggleOrtho: () => boolean
  syncSnapIndicator: () => void
  isCalibrating: () => boolean
  cancelCalibration: () => void
  resetScale: () => void
  getScale: () => Readonly<MeasurementScaleState>
  getHistory: () => readonly MeasureHistoryItem[]
  removeHistoryItem: (id: string) => void
  clearHistory: () => void
  clear: () => void
  dispose: () => void
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const CLICK_TRAVEL_THRESHOLD_PX = 5
const CLOSE_LOOP_THRESHOLD_PX = 12
const DUPLICATE_POINT_EPSILON = 1e-6

const MODE_LABELS: Record<MeasureMode, string> = {
  distance: 'Distância',
  polyline: 'Polilinha',
  area: 'Área',
  angle: 'Ângulo',
  radial: 'Radial'
}

function isMeasurementUnit(value: string): value is MeasurementUnit {
  return value === 'unit' || value === 'mm' || value === 'cm' || value === 'm'
}

function isMeasureMode(value: string): value is MeasureMode {
  return (
    value === 'distance' ||
    value === 'polyline' ||
    value === 'area' ||
    value === 'angle' ||
    value === 'radial'
  )
}

function pointsAreEqual(a: WorldCoordinates, b: WorldCoordinates): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y) <= DUPLICATE_POINT_EPSILON
}

function createSvgElement<K extends keyof SVGElementTagNameMap>(
  tag: K,
  className?: string
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  if (className) {
    el.setAttribute('class', className)
  }
  return el
}

/**
 * Multi-mode CAD measurement controller (`distance`, `polyline`, `area`) with:
 * - Precision OSNAP from M-1 (`engine.resolveWorldPoint`)
 * - Real-world unit conversion and 2-point calibration from M-2 (`scaleCalibration.ts`)
 * - Live rubber-band & polygon preview synchronized with camera pan/zoom
 * - Session history with per-item removal, clear-all, and live unit/scale updates
 */
export function createMeasurePanel(options: MeasurePanelOptions): MeasurePanelController {
  const { viewportElement, canvasContainer, engine, snapOverlay } = options
  const scaleStore = options.scaleStore ?? engine.getMeasurementScaleStore()

  const overlay = document.createElement('div')
  overlay.className = 'measure-overlay measure-overlay--hidden'
  overlay.dataset.role = 'measure-overlay'
  overlay.setAttribute('aria-hidden', 'true')

  const svg = createSvgElement('svg', 'measure-overlay__svg')
  const historyGroup = createSvgElement('g')
  historyGroup.setAttribute('data-role', 'measure-history-layer')
  const draftGroup = createSvgElement('g')
  draftGroup.setAttribute('data-role', 'measure-draft-layer')
  svg.append(historyGroup, draftGroup)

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
  banner.setAttribute('aria-label', 'Ferramentas de medição, escala e histórico')
  banner.innerHTML = `
    <div class="measure-banner__row">
      <span class="measure-banner__badge" data-role="measure-mode-badge">Medir</span>
      <span class="measure-banner__text" data-role="measure-banner-text">
        Clique no ponto inicial (P1) no desenho
      </span>
      <div class="measure-banner__actions">
        <button
          type="button"
          class="measure-banner__btn measure-banner__btn--finish"
          data-action="measure-finish"
          hidden
          disabled
          title="Finalizar traçado atual (Enter ou duplo clique)"
        >
          Finalizar
        </button>
        <button
          type="button"
          class="measure-banner__btn"
          data-action="measure-clear"
          disabled
          title="Limpar traçado atual"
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

    <div class="measure-banner__row measure-banner__row--modes" data-role="measure-modes" role="group" aria-label="Modo de medição">
      <button type="button" class="measure-mode-btn measure-mode-btn--active" data-measure-mode="distance" aria-pressed="true" title="Medir Distância (D)">
        Distância
      </button>
      <button type="button" class="measure-mode-btn" data-measure-mode="polyline" aria-pressed="false" title="Medir Polilinha">
        Polilinha
      </button>
      <button type="button" class="measure-mode-btn" data-measure-mode="area" aria-pressed="false" title="Medir Área (A)">
        Área
      </button>
      <button type="button" class="measure-mode-btn" data-measure-mode="angle" aria-pressed="false" title="Medir Ângulo">
        Ângulo
      </button>
      <button type="button" class="measure-mode-btn" data-measure-mode="radial" aria-pressed="false" title="Medir Raio / Diâmetro">
        Radial
      </button>
      <button type="button" class="measure-mode-btn measure-mode-btn--active" data-action="measure-toggle-snap" aria-pressed="true" title="Alternar OSNAP / Snap (S)">
        Snap (S)
      </button>
      <button type="button" class="measure-mode-btn" data-action="measure-toggle-ortho" aria-pressed="false" title="Alternar modo Ortho 0°/90° (F8 ou O)">
        Ortho (O)
      </button>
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

    <div class="measure-history" data-role="measure-history" hidden>
      <div class="measure-history__header">
        <span class="measure-history__title" data-role="measure-history-count">Histórico (0)</span>
        <button
          type="button"
          class="measure-banner__btn measure-history__clear"
          data-action="measure-history-clear"
          title="Remover todas as medições da sessão"
        >
          Limpar tudo
        </button>
      </div>
      <ul class="measure-history__list" data-role="measure-history-list"></ul>
    </div>
  `

  viewportElement.append(overlay, banner)

  const labelDistEl = labelEl.querySelector<HTMLSpanElement>('[data-role="measure-label-dist"]')!
  const labelDeltasEl = labelEl.querySelector<HTMLSpanElement>('[data-role="measure-label-deltas"]')!
  const modeBadgeEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-mode-badge"]')!
  const bannerTextEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-banner-text"]')!
  const finishButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-finish"]')!
  const clearButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-clear"]')!
  const exitButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-exit"]')!
  const modeButtons = Array.from(
    banner.querySelectorAll<HTMLButtonElement>('[data-measure-mode]')
  )
  const unitSelect = banner.querySelector<HTMLSelectElement>('[data-action="measure-unit"]')!
  const scaleBadgeEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-scale-badge"]')!
  const calibrateButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-calibrate"]')!
  const resetScaleButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-scale-reset"]')!
  const historySection = banner.querySelector<HTMLDivElement>('[data-role="measure-history"]')!
  const historyCountEl = banner.querySelector<HTMLSpanElement>('[data-role="measure-history-count"]')!
  const historyClearButton = banner.querySelector<HTMLButtonElement>('[data-action="measure-history-clear"]')!
  const historyListEl = banner.querySelector<HTMLUListElement>('[data-role="measure-history-list"]')!

  let active = false
  let mode: MeasureMode = 'distance'
  let draftPoints: WorldCoordinates[] = []
  let previewPoint: WorldCoordinates | null = null
  let history: MeasureHistoryItem[] = []
  let selectedHistoryId: string | null = null
  let nextHistoryNumber = 1
  let activeSnap: SnapMatch | null = null
  let rafId: number | null = null

  let pointerStartX: number | null = null
  let pointerStartY: number | null = null

  const scheduleRender = (): void => {
    if (rafId !== null) {
      return
    }
    rafId = window.requestAnimationFrame(renderAll)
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

  const formatItemSummary = (
    itemMode: MeasureMode,
    points: readonly WorldCoordinates[],
    radialSweepRad?: number
  ): { primary: string; secondary: string } => {
    const scale = scaleStore.getState()
    if (itemMode === 'distance' && points.length >= 2) {
      const m = measureDistanceScaled(points[0], points[1], scale)
      return {
        primary: formatLinearValue(m.distance, m.unit),
        secondary: `ΔX ${formatLinearValue(m.deltaX, m.unit)} · ΔY ${formatLinearValue(m.deltaY, m.unit)}`
      }
    }
    if (itemMode === 'polyline') {
      const m = measurePolylineScaled(points, scale)
      const segLabel = m.segmentCount === 1 ? '1 seg.' : `${m.segmentCount} seg.`
      return {
        primary: formatLinearValue(m.length, m.unit),
        secondary: segLabel
      }
    }
    if (itemMode === 'angle') {
      if (points.length < 3) {
        return {
          primary: 'Ângulo: —',
          secondary: points.length === 1 ? 'Clique no vértice' : 'Clique no ponto P2'
        }
      }
      const a = measureAngle(points[0], points[1], points[2])
      return {
        primary: formatAngleValue(a.angleDeg),
        secondary: a.valid ? `Supl. ${formatAngleValue(a.supplementaryDeg)}` : 'Segmento nulo'
      }
    }
    if (itemMode === 'radial') {
      if (points.length < 2) {
        return {
          primary: 'Radial: —',
          secondary: 'Clique na borda para definir o raio'
        }
      }
      const rawR = euclideanDistance(points[0], points[1])
      const r = measureRadialScaled(rawR, scale, radialSweepRad)
      if (r.kind === 'arc' && r.arcLength !== null) {
        return {
          primary: `R: ${formatLinearValue(r.radius, r.unit)}`,
          secondary: `Ø ${formatLinearValue(r.diameter, r.unit)} · Arco ${formatLinearValue(r.arcLength, r.unit)}`
        }
      }
      return {
        primary: `R: ${formatLinearValue(r.radius, r.unit)}`,
        secondary: `Ø ${formatLinearValue(r.diameter, r.unit)} · C ${formatLinearValue(r.circumference, r.unit)}`
      }
    }
    if (itemMode === 'area' && points.length < 3) {
      const partial = measurePolylineScaled(points, scale)
      return {
        primary: 'Área: —',
        secondary: `Lado: ${formatLinearValue(partial.length, partial.unit)} (mín. 3 vért.)`
      }
    }
    const m = measureAreaScaled(points, scale)
    return {
      primary: formatAreaValue(m.area, m.unit),
      secondary: `Perím. ${formatLinearValue(m.perimeter, m.unit)}`
    }
  }

  const canFinishDraft = (): boolean => {
    if (calibration.isActive()) {
      return false
    }
    if (mode === 'polyline') {
      return draftPoints.length >= 2
    }
    if (mode === 'area') {
      return draftPoints.length >= 3
    }
    return false
  }

  const commitMeasurement = (
    itemMode: MeasureMode,
    points: readonly WorldCoordinates[],
    radialSweepRad?: number
  ): MeasureHistoryItem => {
    const item: MeasureHistoryItem = {
      id: `m-${nextHistoryNumber}`,
      index: nextHistoryNumber,
      mode: itemMode,
      points: points.map((pt) => ({ x: pt.x, y: pt.y })),
      ...(typeof radialSweepRad === 'number' ? { radialSweepRad } : {})
    }
    nextHistoryNumber += 1
    history = [item, ...history]
    selectedHistoryId = item.id
    return item
  }

  const syncSnapOverlay = (): void => {
    if (!active || !activeSnap || calibration.getPhase() === 'input') {
      snapOverlay?.clear()
      return
    }
    snapOverlay?.setSnap(activeSnap)
  }

  const renderHistoryList = (): void => {
    historySection.hidden = history.length === 0
    historyCountEl.textContent = `Histórico (${history.length})`
    if (history.length === 0) {
      historyListEl.replaceChildren()
      return
    }

    const fragment = document.createDocumentFragment()
    for (const item of history) {
      const summary = formatItemSummary(item.mode, item.points, item.radialSweepRad)
      const li = document.createElement('li')
      li.className = `measure-history__item${item.id === selectedHistoryId ? ' measure-history__item--selected' : ''}`
      li.dataset.role = 'measure-history-item'
      li.dataset.itemId = item.id
      li.dataset.itemMode = item.mode

      const selectBtn = document.createElement('button')
      selectBtn.type = 'button'
      selectBtn.className = 'measure-history__select'
      selectBtn.dataset.action = 'measure-history-select'
      selectBtn.dataset.itemId = item.id
      selectBtn.innerHTML = `
        <span class="measure-history__tag measure-history__tag--${item.mode}">#${item.index} ${MODE_LABELS[item.mode]}</span>
        <span class="measure-history__value">${summary.primary}</span>
        <span class="measure-history__meta">${summary.secondary}</span>
      `

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'measure-history__remove'
      removeBtn.dataset.action = 'measure-history-remove'
      removeBtn.dataset.itemId = item.id
      removeBtn.setAttribute('aria-label', `Remover medição #${item.index}`)
      removeBtn.title = `Remover medição #${item.index}`
      removeBtn.textContent = '×'

      li.append(selectBtn, removeBtn)
      fragment.append(li)
    }

    historyListEl.replaceChildren(fragment)
  }

  const syncControls = (): void => {
    const scaleState = scaleStore.getState()
    unitSelect.value = scaleState.unit
    scaleBadgeEl.textContent = scaleStore.formatScaleBadge()
    scaleBadgeEl.classList.toggle('measure-scale__badge--calibrated', !scaleStore.isDefault())
    resetScaleButton.disabled = scaleStore.isDefault()

    const isCal = calibration.isActive()
    calibrateButton.setAttribute('aria-pressed', String(isCal))
    calibrateButton.classList.toggle('measure-banner__btn--active', isCal)
    calibrateButton.textContent = isCal ? 'Calibrando...' : 'Calibrar escala'
    modeBadgeEl.textContent = isCal ? 'Calibrar' : MODE_LABELS[mode]
    modeBadgeEl.classList.toggle('measure-banner__badge--calibrating', isCal)

    for (const btn of modeButtons) {
      const btnMode = btn.dataset.measureMode
      const isSelected = btnMode === mode
      btn.setAttribute('aria-pressed', String(isSelected))
      btn.classList.toggle('measure-mode-btn--active', isSelected)
      btn.disabled = isCal
    }

    const showFinish = !isCal && (mode === 'polyline' || mode === 'area')
    finishButton.hidden = !showFinish
    finishButton.disabled = !canFinishDraft()
    finishButton.textContent = mode === 'area' ? 'Fechar área' : 'Concluir'
    finishButton.title =
      mode === 'area'
        ? 'Fechar área do polígono (Enter, duplo clique ou clique no ponto inicial)'
        : 'Concluir polilinha (Enter ou duplo clique)'
    clearButton.disabled = isCal || draftPoints.length === 0

    calibration.syncForm(active)
    renderHistoryList()
  }

  const updateBannerText = (): void => {
    banner.classList.toggle('measure-banner--hidden', !active)
    syncControls()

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

    if (draftPoints.length > 0) {
      const previewList = previewPoint ? [...draftPoints, previewPoint] : draftPoints
      if (mode === 'distance') {
        if (previewList.length >= 2) {
          const s = formatItemSummary('distance', previewList)
          bannerTextEl.textContent = `P2: ${s.primary} · ${s.secondary}${snapSuffix}`
        } else {
          bannerTextEl.textContent = `Clique no ponto final (P2) · Esc cancela${snapSuffix}`
        }
        return
      }
      if (mode === 'polyline') {
        const s = formatItemSummary('polyline', previewList)
        const hint = draftPoints.length >= 2 ? 'Enter/duplo clique finaliza' : 'próximo vértice'
        bannerTextEl.textContent = `Polilinha: ${s.primary} (${s.secondary}) · ${hint}${snapSuffix}`
        return
      }
      if (mode === 'angle') {
        const s = formatItemSummary('angle', previewList)
        const prompt =
          draftPoints.length === 1
            ? 'Clique no vértice do ângulo'
            : `Ângulo: ${s.primary} · clique em P2`
        bannerTextEl.textContent = `${prompt}${snapSuffix}`
        return
      }
      if (mode === 'radial') {
        const s = formatItemSummary('radial', previewList)
        bannerTextEl.textContent = `Radial: ${s.primary} · ${s.secondary}${snapSuffix}`
        return
      }
      const s = formatItemSummary('area', previewList)
      const hint = draftPoints.length >= 3 ? 'Enter/duplo clique fecha' : 'mín. 3 vértices'
      bannerTextEl.textContent = `Área: ${s.primary} · ${s.secondary} · ${hint}${snapSuffix}`
      return
    }

    const selectedItem =
      history.find((item) => item.id === selectedHistoryId) ?? history[0] ?? null
    if (selectedItem) {
      const s = formatItemSummary(
        selectedItem.mode,
        selectedItem.points,
        selectedItem.radialSweepRad
      )
      bannerTextEl.textContent = `#${selectedItem.index} ${MODE_LABELS[selectedItem.mode]}: ${s.primary} | ${s.secondary}${snapSuffix}`
      return
    }

    if (mode === 'distance') {
      bannerTextEl.textContent = `Clique no ponto inicial (P1) no desenho${snapSuffix}`
    } else if (mode === 'polyline') {
      bannerTextEl.textContent = `Clique nos vértices da polilinha (Enter ou duplo clique conclui)${snapSuffix}`
    } else if (mode === 'angle') {
      bannerTextEl.textContent = `Ângulo: clique em P1, depois no Vértice e em P2${snapSuffix}`
    } else if (mode === 'radial') {
      bannerTextEl.textContent = `Radial: clique sobre ou próximo a um círculo ou arco${snapSuffix}`
    } else {
      bannerTextEl.textContent = `Clique nos vértices do polígono (mín. 3 pontos · Enter fecha)${snapSuffix}`
    }
  }

  const projectPoints = (
    points: readonly WorldCoordinates[]
  ): Array<{ x: number; y: number }> | null => {
    const projected: Array<{ x: number; y: number }> = []
    for (const pt of points) {
      const screen = engine.worldToContainer(pt)
      if (!screen) {
        return null
      }
      projected.push(screen)
    }
    return projected
  }

  const appendGeometryToGroup = (
    targetGroup: SVGGElement,
    itemMode: MeasureMode,
    screenPoints: readonly { x: number; y: number }[],
    isPreview: boolean,
    isSelected: boolean
  ): void => {
    if (screenPoints.length === 0) {
      return
    }

    const modifier = isPreview
      ? 'preview'
      : isSelected
        ? 'selected'
        : 'committed'

    if (itemMode === 'distance' && screenPoints.length >= 2) {
      const s1 = screenPoints[0]
      const s2 = screenPoints[1]

      const legX = createSvgElement('line', `measure-overlay__leg measure-overlay__leg--${modifier}`)
      legX.setAttribute('x1', s1.x.toFixed(2))
      legX.setAttribute('y1', s1.y.toFixed(2))
      legX.setAttribute('x2', s2.x.toFixed(2))
      legX.setAttribute('y2', s1.y.toFixed(2))

      const legY = createSvgElement('line', `measure-overlay__leg measure-overlay__leg--${modifier}`)
      legY.setAttribute('x1', s2.x.toFixed(2))
      legY.setAttribute('y1', s1.y.toFixed(2))
      legY.setAttribute('x2', s2.x.toFixed(2))
      legY.setAttribute('y2', s2.y.toFixed(2))

      const mainLine = createSvgElement(
        'line',
        `measure-overlay__line measure-overlay__line--${modifier}`
      )
      mainLine.setAttribute('x1', s1.x.toFixed(2))
      mainLine.setAttribute('y1', s1.y.toFixed(2))
      mainLine.setAttribute('x2', s2.x.toFixed(2))
      mainLine.setAttribute('y2', s2.y.toFixed(2))

      targetGroup.append(legX, legY, mainLine)
    } else if (itemMode === 'polyline' && screenPoints.length >= 2) {
      const poly = createSvgElement(
        'polyline',
        `measure-overlay__polyline measure-overlay__polyline--${modifier}`
      )
      poly.setAttribute(
        'points',
        screenPoints.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(' ')
      )
      targetGroup.append(poly)
    } else if (itemMode === 'area') {
      if (screenPoints.length >= 3) {
        const polygon = createSvgElement(
          'polygon',
          `measure-overlay__polygon measure-overlay__polygon--${modifier}`
        )
        polygon.setAttribute(
          'points',
          screenPoints.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(' ')
        )
        targetGroup.append(polygon)
      } else if (screenPoints.length === 2) {
        const edge = createSvgElement(
          'line',
          `measure-overlay__line measure-overlay__line--${modifier}`
        )
        edge.setAttribute('x1', screenPoints[0].x.toFixed(2))
        edge.setAttribute('y1', screenPoints[0].y.toFixed(2))
        edge.setAttribute('x2', screenPoints[1].x.toFixed(2))
        edge.setAttribute('y2', screenPoints[1].y.toFixed(2))
        targetGroup.append(edge)
      }
    } else if (itemMode === 'angle') {
      if (screenPoints.length >= 2) {
        const p1s = screenPoints[0]
        const vs = screenPoints[1]
        const ray1 = createSvgElement(
          'line',
          `measure-overlay__angle-leg measure-overlay__angle-leg--${modifier}`
        )
        ray1.setAttribute('x1', vs.x.toFixed(2))
        ray1.setAttribute('y1', vs.y.toFixed(2))
        ray1.setAttribute('x2', p1s.x.toFixed(2))
        ray1.setAttribute('y2', p1s.y.toFixed(2))
        targetGroup.append(ray1)

        if (screenPoints.length >= 3) {
          const p2s = screenPoints[2]
          const ray2 = createSvgElement(
            'line',
            `measure-overlay__angle-leg measure-overlay__angle-leg--${modifier}`
          )
          ray2.setAttribute('x1', vs.x.toFixed(2))
          ray2.setAttribute('y1', vs.y.toFixed(2))
          ray2.setAttribute('x2', p2s.x.toFixed(2))
          ray2.setAttribute('y2', p2s.y.toFixed(2))
          targetGroup.append(ray2)

          const len1 = Math.hypot(p1s.x - vs.x, p1s.y - vs.y)
          const len2 = Math.hypot(p2s.x - vs.x, p2s.y - vs.y)
          const arcR = Math.min(28, Math.min(len1, len2) * 0.45)
          if (arcR >= 6) {
            const a1 = Math.atan2(p1s.y - vs.y, p1s.x - vs.x)
            const a2 = Math.atan2(p2s.y - vs.y, p2s.x - vs.x)
            let delta = a2 - a1
            while (delta > Math.PI) delta -= Math.PI * 2
            while (delta < -Math.PI) delta += Math.PI * 2
            const sweepFlag = delta >= 0 ? 1 : 0
            const sx = vs.x + arcR * Math.cos(a1)
            const sy = vs.y + arcR * Math.sin(a1)
            const ex = vs.x + arcR * Math.cos(a2)
            const ey = vs.y + arcR * Math.sin(a2)
            const arcPath = createSvgElement(
              'path',
              `measure-overlay__angle-arc measure-overlay__angle-arc--${modifier}`
            )
            arcPath.setAttribute(
              'd',
              `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${arcR.toFixed(2)} ${arcR.toFixed(2)} 0 0 ${sweepFlag} ${ex.toFixed(2)} ${ey.toFixed(2)}`
            )
            targetGroup.append(arcPath)
          }
        }
      }
    } else if (itemMode === 'radial' && screenPoints.length >= 2) {
      const centerS = screenPoints[0]
      const rimS = screenPoints[1]
      const radiusPx = Math.hypot(rimS.x - centerS.x, rimS.y - centerS.y)
      if (radiusPx >= 2) {
        const ring = createSvgElement(
          'circle',
          `measure-overlay__radial-circle measure-overlay__radial-circle--${modifier}`
        )
        ring.setAttribute('cx', centerS.x.toFixed(2))
        ring.setAttribute('cy', centerS.y.toFixed(2))
        ring.setAttribute('r', radiusPx.toFixed(2))
        targetGroup.append(ring)
      }
      const radLine = createSvgElement(
        'line',
        `measure-overlay__radial-line measure-overlay__radial-line--${modifier}`
      )
      radLine.setAttribute('x1', centerS.x.toFixed(2))
      radLine.setAttribute('y1', centerS.y.toFixed(2))
      radLine.setAttribute('x2', rimS.x.toFixed(2))
      radLine.setAttribute('y2', rimS.y.toFixed(2))
      targetGroup.append(radLine)
    }

    for (let i = 0; i < screenPoints.length; i += 1) {
      const pt = screenPoints[i]
      const dot = createSvgElement(
        'circle',
        `measure-overlay__point${i === screenPoints.length - 1 ? ' measure-overlay__point--end' : ''} measure-overlay__point--${modifier}`
      )
      dot.setAttribute('cx', pt.x.toFixed(2))
      dot.setAttribute('cy', pt.y.toFixed(2))
      dot.setAttribute('r', isSelected || isPreview ? '4.5' : '3.5')
      targetGroup.append(dot)
    }
  }

  const computeLabelAnchor = (
    itemMode: MeasureMode,
    worldPoints: readonly WorldCoordinates[]
  ): { x: number; y: number } | null => {
    if (worldPoints.length < 2) {
      return null
    }
    if (itemMode === 'area' && worldPoints.length >= 3) {
      const centroid = polygonCentroid(worldPoints)
      return engine.worldToContainer(centroid)
    }
    if (itemMode === 'angle' && worldPoints.length >= 2) {
      return engine.worldToContainer(worldPoints[1])
    }
    const last = worldPoints[worldPoints.length - 1]
    const prev = worldPoints[worldPoints.length - 2]
    const mid: WorldCoordinates = {
      x: (prev.x + last.x) * 0.5,
      y: (prev.y + last.y) * 0.5
    }
    return engine.worldToContainer(mid)
  }

  function renderAll(): void {
    rafId = null

    syncSnapOverlay()
    historyGroup.replaceChildren()
    draftGroup.replaceChildren()

    if (!active) {
      calibration.renderGeometry(false)
      labelEl.classList.add('measure-label--hidden')
      overlay.classList.add('measure-overlay--hidden')
      overlay.setAttribute('aria-hidden', 'true')
      updateBannerText()
      return
    }

    const hasCalVisible = calibration.renderGeometry(true)
    let hasGeometry = hasCalVisible

    // 1. Render committed history items (oldest first so selected renders on top)
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const item = history[i]
      if (item.id === selectedHistoryId) {
        continue
      }
      const projected = projectPoints(item.points)
      if (projected) {
        appendGeometryToGroup(historyGroup, item.mode, projected, false, false)
        hasGeometry = true
      }
    }

    const selectedItem =
      history.find((item) => item.id === selectedHistoryId) ?? null
    if (selectedItem) {
      const projected = projectPoints(selectedItem.points)
      if (projected) {
        appendGeometryToGroup(historyGroup, selectedItem.mode, projected, false, true)
        hasGeometry = true
      }
    }

    // 2. Render active draft / rubber-band preview
    const draftWithPreview =
      draftPoints.length > 0 && previewPoint
        ? [...draftPoints, previewPoint]
        : draftPoints

    if (draftWithPreview.length > 0) {
      const projectedDraft = projectPoints(draftWithPreview)
      if (projectedDraft) {
        appendGeometryToGroup(draftGroup, mode, projectedDraft, true, true)
        hasGeometry = true
      }
    }

    // 3. Position floating primary label for draft or selected committed item
    let labelTargetMode: MeasureMode | null = null
    let labelTargetPoints: readonly WorldCoordinates[] | null = null
    let labelRadialSweepRad: number | undefined
    let isPreviewLabel = false

    if (draftWithPreview.length >= 2) {
      labelTargetMode = mode
      labelTargetPoints = draftWithPreview
      isPreviewLabel = true
    } else if (selectedItem && selectedItem.points.length >= 2) {
      labelTargetMode = selectedItem.mode
      labelTargetPoints = selectedItem.points
      labelRadialSweepRad = selectedItem.radialSweepRad
      isPreviewLabel = false
    }

    if (labelTargetMode && labelTargetPoints) {
      const anchor = computeLabelAnchor(labelTargetMode, labelTargetPoints)
      if (anchor) {
        const summary = formatItemSummary(labelTargetMode, labelTargetPoints, labelRadialSweepRad)
        labelDistEl.textContent = summary.primary
        labelDeltasEl.textContent = summary.secondary
        labelEl.classList.remove('measure-label--hidden')
        labelEl.classList.toggle('measure-label--preview', isPreviewLabel)
        labelEl.style.left = `${anchor.x.toFixed(1)}px`
        labelEl.style.top = `${anchor.y.toFixed(1)}px`
      } else {
        labelEl.classList.add('measure-label--hidden')
      }
    } else {
      labelEl.classList.add('measure-label--hidden')
    }

    overlay.classList.toggle('measure-overlay--hidden', !hasGeometry)
    overlay.setAttribute('aria-hidden', String(!hasGeometry))
    updateBannerText()
  }

  const cancelDraft = (): void => {
    if (draftPoints.length === 0) {
      return
    }
    draftPoints = []
    previewPoint = null
    options.onStatusChange?.(`Traçado de ${MODE_LABELS[mode].toLowerCase()} cancelado.`)
    scheduleRender()
  }

  const finishDraft = (): boolean => {
    if (!canFinishDraft()) {
      if (!calibration.isActive()) {
        if (mode === 'area' && draftPoints.length > 0 && draftPoints.length < 3) {
          options.onStatusChange?.('Adicione pelo menos 3 vértices para calcular e fechar a área.')
        } else if (mode === 'polyline' && draftPoints.length === 1) {
          options.onStatusChange?.('Adicione pelo menos 2 pontos para concluir a polilinha.')
        }
      }
      return false
    }
    const committed = commitMeasurement(mode, draftPoints)
    const summary = formatItemSummary(committed.mode, committed.points)
    draftPoints = []
    previewPoint = null
    options.onStatusChange?.(
      `${MODE_LABELS[committed.mode]} #${committed.index} registrada: ${summary.primary} (${summary.secondary}).`
    )
    scheduleRender()
    return true
  }

  const setMode = (nextMode: MeasureMode): void => {
    if (mode === nextMode || calibration.isActive()) {
      return
    }
    mode = nextMode
    draftPoints = []
    previewPoint = null
    engine.setMeasureMode(nextMode)
    options.onModeChange?.(nextMode)
    options.onStatusChange?.(`Modo de medição alterado para ${MODE_LABELS[nextMode]}.`)
    scheduleRender()
  }

  const removeHistoryItem = (id: string): void => {
    const beforeLen = history.length
    history = history.filter((item) => item.id !== id)
    if (history.length === beforeLen) {
      return
    }
    if (selectedHistoryId === id) {
      selectedHistoryId = history[0]?.id ?? null
    }
    options.onStatusChange?.('Item removido do histórico de medições.')
    scheduleRender()
  }

  const clearHistory = (): void => {
    if (history.length === 0) {
      return
    }
    history = []
    selectedHistoryId = null
    nextHistoryNumber = 1
    options.onStatusChange?.('Histórico de medições limpo.')
    scheduleRender()
  }

  const clear = (): void => {
    draftPoints = []
    previewPoint = null
    history = []
    selectedHistoryId = null
    nextHistoryNumber = 1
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
    draftPoints = []
    previewPoint = null
    calibration.clear()
    activeSnap = null
    pointerStartX = null
    pointerStartY = null
    if (active) {
      engine.setMeasureMode(mode)
      options.onStatusChange?.(
        `Modo de medição ativo (${MODE_LABELS[mode]} · ${scaleStore.formatScaleBadge()}).`
      )
    }
    scheduleRender()
  }

  let orthoEnabled = false
  const snapToggleBtn = banner.querySelector<HTMLButtonElement>('[data-action="measure-toggle-snap"]')
  const orthoToggleBtn = banner.querySelector<HTMLButtonElement>('[data-action="measure-toggle-ortho"]')

  const syncSnapIndicator = (): void => {
    const enabled = engine.isSnapEnabled()
    if (snapToggleBtn) {
      snapToggleBtn.setAttribute('aria-pressed', String(enabled))
      snapToggleBtn.classList.toggle('measure-mode-btn--active', enabled)
    }
  }

  const syncOrthoIndicator = (): void => {
    if (orthoToggleBtn) {
      orthoToggleBtn.setAttribute('aria-pressed', String(orthoEnabled))
      orthoToggleBtn.classList.toggle('measure-mode-btn--active', orthoEnabled)
    }
  }

  const applyOrthoConstraint = (pt: WorldCoordinates): WorldCoordinates => {
    if (!orthoEnabled || draftPoints.length === 0) {
      return pt
    }
    const anchor = draftPoints[draftPoints.length - 1]
    const dx = pt.x - anchor.x
    const dy = pt.y - anchor.y
    if (Math.abs(dx) >= Math.abs(dy)) {
      return { x: pt.x, y: anchor.y }
    }
    return { x: anchor.x, y: pt.y }
  }

  const setOrthoEnabled = (enabled: boolean): void => {
    orthoEnabled = enabled
    syncOrthoIndicator()
    scheduleRender()
  }

  const toggleOrtho = (): boolean => {
    setOrthoEnabled(!orthoEnabled)
    return orthoEnabled
  }

  const removeLastDraftPoint = (): boolean => {
    if (!active || draftPoints.length === 0) {
      return false
    }
    draftPoints = draftPoints.slice(0, -1)
    if (draftPoints.length === 0) {
      previewPoint = null
      options.onStatusChange?.('Último ponto removido. Clique no ponto inicial (P1).')
    } else {
      options.onStatusChange?.(
        `Último ponto removido (${draftPoints.length} ponto${draftPoints.length > 1 ? 's' : ''} restante${draftPoints.length > 1 ? 's' : ''}).`
      )
    }
    scheduleRender()
    return true
  }

  snapToggleBtn?.addEventListener('click', () => {
    const next = !engine.isSnapEnabled()
    engine.setSnapEnabled(next)
    syncSnapIndicator()
    options.onStatusChange?.(next ? 'OSNAP (Snap) ativado.' : 'OSNAP (Snap) desativado.')
  })

  orthoToggleBtn?.addEventListener('click', () => {
    const next = toggleOrtho()
    options.onStatusChange?.(next ? 'Modo Ortho (0° / 90°) ativado.' : 'Modo Ortho desativado.')
  })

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
    const constrainedPoint = applyOrthoConstraint(resolved.point)
    const consumedByCal = calibration.handlePointerMove(constrainedPoint)
    if (!consumedByCal && draftPoints.length > 0) {
      previewPoint = constrainedPoint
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

    if (travel > CLICK_TRAVEL_THRESHOLD_PX) {
      return
    }

    const resolved = engine.resolveWorldPoint(event.clientX, event.clientY)
    if (!resolved) {
      return
    }

    activeSnap = resolved.snap
    const rawPoint: WorldCoordinates = { x: resolved.point.x, y: resolved.point.y }
    const snappedPoint: WorldCoordinates = applyOrthoConstraint(rawPoint)
    const snapLabel = resolved.snap ? resolved.snap.label : null

    if (calibration.handleClick(snappedPoint, snapLabel)) {
      return
    }

    const snapTag = snapLabel ? ` [${snapLabel}]` : ''

    if (mode === 'distance') {
      if (draftPoints.length === 0) {
        draftPoints = [snappedPoint]
        previewPoint = snappedPoint
        options.onStatusChange?.(`Ponto inicial (P1) definido${snapTag}. Clique no ponto final (P2).`)
        scheduleRender()
        return
      }

      const committed = commitMeasurement('distance', [draftPoints[0], snappedPoint])
      const summary = formatItemSummary('distance', committed.points)
      draftPoints = []
      previewPoint = null
      options.onStatusChange?.(
        `Distância #${committed.index}: ${summary.primary} (${summary.secondary})${snapTag}.`
      )
      scheduleRender()
      return
    }

    if (mode === 'angle') {
      if (draftPoints.length === 0) {
        draftPoints = [snappedPoint]
        previewPoint = snappedPoint
        options.onStatusChange?.(`Ângulo: P1 definido${snapTag}. Clique no Vértice.`)
        scheduleRender()
        return
      }
      if (draftPoints.length === 1) {
        if (pointsAreEqual(snappedPoint, draftPoints[0])) {
          options.onStatusChange?.('O Vértice precisa ser diferente de P1.')
          return
        }
        draftPoints = [draftPoints[0], snappedPoint]
        previewPoint = snappedPoint
        options.onStatusChange?.(`Ângulo: Vértice definido${snapTag}. Clique em P2.`)
        scheduleRender()
        return
      }
      const vertex = draftPoints[1]
      if (pointsAreEqual(snappedPoint, vertex)) {
        options.onStatusChange?.('O ponto P2 precisa ser diferente do Vértice.')
        return
      }
      const committed = commitMeasurement('angle', [draftPoints[0], vertex, snappedPoint])
      const summary = formatItemSummary('angle', committed.points)
      draftPoints = []
      previewPoint = null
      options.onStatusChange?.(
        `Ângulo #${committed.index}: ${summary.primary} (${summary.secondary})${snapTag}.`
      )
      scheduleRender()
      return
    }

    if (mode === 'radial') {
      const radialPick = engine.pickRadialEntityAtClient(event.clientX, event.clientY)
      if (radialPick) {
        const committed = commitMeasurement(
          'radial',
          [radialPick.center, radialPick.rimPoint],
          radialPick.sweepRad
        )
        const summary = formatItemSummary('radial', committed.points, committed.radialSweepRad)
        draftPoints = []
        previewPoint = null
        const entityLabel = radialPick.kind === 'arc' ? 'Arco' : 'Círculo'
        options.onStatusChange?.(
          `Radial #${committed.index} (${entityLabel}): ${summary.primary} (${summary.secondary}).`
        )
        scheduleRender()
        return
      }

      options.onStatusChange?.(
        'Nenhuma entidade circular encontrada aqui. Clique sobre ou próximo a um círculo ou arco para medir o raio.'
      )
      return
    }

    // Polyline or Area multi-vertex picking
    if (mode === 'area' && draftPoints.length >= 3) {
      const firstScreen = engine.worldToContainer(draftPoints[0])
      const currentScreen = engine.worldToContainer(snappedPoint)
      if (
        pointsAreEqual(snappedPoint, draftPoints[0]) ||
        (firstScreen &&
          currentScreen &&
          Math.hypot(currentScreen.x - firstScreen.x, currentScreen.y - firstScreen.y) <=
            CLOSE_LOOP_THRESHOLD_PX)
      ) {
        finishDraft()
        return
      }
    }

    const lastPoint = draftPoints[draftPoints.length - 1]
    if (lastPoint && (pointsAreEqual(snappedPoint, lastPoint) || event.detail >= 2)) {
      if (canFinishDraft()) {
        finishDraft()
      } else if (mode === 'area' && draftPoints.length < 3) {
        options.onStatusChange?.('Adicione pelo menos 3 vértices para calcular e fechar a área.')
      }
      return
    }

    if (mode === 'area' && draftPoints.length > 0 && draftPoints.length < 3 && pointsAreEqual(snappedPoint, draftPoints[0])) {
      options.onStatusChange?.('Adicione pelo menos 3 vértices para calcular e fechar a área.')
      return
    }

    draftPoints = [...draftPoints, snappedPoint]
    previewPoint = snappedPoint
    options.onStatusChange?.(
      `${MODE_LABELS[mode]}: vértice ${draftPoints.length} definido${snapTag}.`
    )
    scheduleRender()
  }

  const handleModeButtonClick = (event: MouseEvent): void => {
    const target = event.currentTarget as HTMLButtonElement | null
    const nextMode = target?.dataset.measureMode
    if (nextMode && isMeasureMode(nextMode)) {
      setMode(nextMode)
    }
  }

  const handleHistoryListClick = (event: MouseEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target) {
      return
    }
    const removeBtn = target.closest<HTMLButtonElement>('[data-action="measure-history-remove"]')
    if (removeBtn?.dataset.itemId) {
      removeHistoryItem(removeBtn.dataset.itemId)
      return
    }
    const selectBtn = target.closest<HTMLButtonElement>('[data-action="measure-history-select"]')
    if (selectBtn?.dataset.itemId) {
      selectedHistoryId = selectBtn.dataset.itemId
      scheduleRender()
    }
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
    draftPoints = []
    previewPoint = null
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
    if (active && (draftPoints.length > 0 || history.length > 0 || calibration.isActive() || activeSnap)) {
      scheduleRender()
    }
  })

  canvasContainer.addEventListener('pointerdown', handlePointerDown)
  canvasContainer.addEventListener('pointermove', handlePointerMove)
  canvasContainer.addEventListener('pointerup', handlePointerUp)
  canvasContainer.addEventListener('pointerleave', handlePointerLeave)
  finishButton.addEventListener('click', finishDraft)
  clearButton.addEventListener('click', cancelDraft)
  exitButton.addEventListener('click', options.onRequestExit)
  for (const btn of modeButtons) {
    btn.addEventListener('click', handleModeButtonClick)
  }
  unitSelect.addEventListener('change', handleUnitChange)
  calibrateButton.addEventListener('click', handleCalibrateClick)
  resetScaleButton.addEventListener('click', handleResetScaleClick)
  historyClearButton.addEventListener('click', clearHistory)
  historyListEl.addEventListener('click', handleHistoryListClick)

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
    finishButton.removeEventListener('click', finishDraft)
    clearButton.removeEventListener('click', cancelDraft)
    exitButton.removeEventListener('click', options.onRequestExit)
    for (const btn of modeButtons) {
      btn.removeEventListener('click', handleModeButtonClick)
    }
    unitSelect.removeEventListener('change', handleUnitChange)
    calibrateButton.removeEventListener('click', handleCalibrateClick)
    resetScaleButton.removeEventListener('click', handleResetScaleClick)
    historyClearButton.removeEventListener('click', clearHistory)
    historyListEl.removeEventListener('click', handleHistoryListClick)
    calibration.dispose()
    overlay.remove()
    banner.remove()
    snapOverlay?.clear()
  }

  return {
    setActive,
    isActive: () => active,
    getMode: () => mode,
    setMode,
    hasDraft: () => draftPoints.length > 0,
    cancelDraft,
    finishDraft,
    removeLastDraftPoint,
    isOrthoEnabled: () => orthoEnabled,
    setOrthoEnabled,
    toggleOrtho,
    syncSnapIndicator,
    isCalibrating: () => calibration.isActive(),
    cancelCalibration: () => calibration.cancel(),
    resetScale: () => calibration.resetScale(),
    getScale: () => scaleStore.getState(),
    getHistory: () => history,
    removeHistoryItem,
    clearHistory,
    clear,
    dispose
  }
}
