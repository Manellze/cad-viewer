import {
  toRealUnits,
  type MeasurementScaleState
} from '../cad/measurementScale'
import type { SnapKind } from '../cad/snapEngine'
import type { NavigationMode, WorldCoordinates } from '../state/appState'

export interface CoordHudOptions {
  onModeChange?: (mode: NavigationMode) => void
}

export interface CoordHudController {
  element: HTMLElement
  setCoordinates: (coords: WorldCoordinates | null) => void
  setSnapKind: (kind: SnapKind | null) => void
  setScale: (scale: Readonly<MeasurementScaleState>) => void
  setDocumentActive: (active: boolean) => void
  setNavigationMode: (mode: NavigationMode) => void
  setBusy: (busy: boolean) => void
  dispose: () => void
}

const INACTIVE_LABEL = 'X: — | Y: —'

function formatCoordinateNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '0.000'
  }
  const normalized = Math.abs(value) < 0.0005 ? 0 : value
  return normalized.toFixed(3)
}

function formatWcsCoordinates(
  coords: WorldCoordinates | null,
  scale: Readonly<MeasurementScaleState>
): string {
  if (!coords || !Number.isFinite(coords.x) || !Number.isFinite(coords.y)) {
    return INACTIVE_LABEL
  }
  const x = toRealUnits(coords.x, scale.scaleFactor)
  const y = toRealUnits(coords.y, scale.scaleFactor)
  const suffix = scale.unit === 'unit' ? '' : ` ${scale.unit}`
  return `X: ${formatCoordinateNumber(x)}${suffix} | Y: ${formatCoordinateNumber(y)}${suffix}`
}

/**
 * Discreet WCS coordinate HUD mounted at the bottom of the CAD viewport.
 * Batches high-frequency pointer updates into `requestAnimationFrame` so DOM writes
 * occur at most once per animation frame, and guarantees stable numeric formatting without NaN.
 */
export function createCoordHud(options: CoordHudOptions = {}): CoordHudController {
  const hud = document.createElement('div')
  hud.className = 'coord-hud coord-hud--inactive'
  hud.dataset.role = 'coord-hud'
  hud.setAttribute('aria-label', 'Coordenadas WCS e modo de navegação')

  hud.innerHTML = `
    <div class="coord-hud__modes" role="group" aria-label="Modo de interação">
      <button
        type="button"
        class="coord-hud__mode-btn coord-hud__mode-btn--active"
        data-mode="pan"
        aria-pressed="true"
        title="Arrastar para mover o desenho — Pan (H ou segurar Espaço)"
      >
        Pan
      </button>
      <button
        type="button"
        class="coord-hud__mode-btn"
        data-mode="selection"
        aria-pressed="false"
        title="Selecionar / Inspecionar entidades (V)"
      >
        Seleção
      </button>
    </div>
    <span class="coord-hud__divider" aria-hidden="true"></span>
    <div class="coord-hud__readout">
      <span class="coord-hud__system">WCS</span>
      <span class="coord-hud__snap coord-hud__snap--hidden" data-role="coord-hud-snap"></span>
      <span class="coord-hud__values" data-role="coord-hud-values">${INACTIVE_LABEL}</span>
    </div>
  `

  const valuesEl = hud.querySelector<HTMLSpanElement>('[data-role="coord-hud-values"]')!
  const snapBadgeEl = hud.querySelector<HTMLSpanElement>('[data-role="coord-hud-snap"]')!
  const panButton = hud.querySelector<HTMLButtonElement>('[data-mode="pan"]')!
  const selectionButton = hud.querySelector<HTMLButtonElement>('[data-mode="selection"]')!

  let documentActive = false
  let hasPendingCoords = false
  let pendingX = 0
  let pendingY = 0
  let pendingSnapKind: SnapKind | null = null
  let activeScale: Readonly<MeasurementScaleState> = {
    unit: 'unit',
    scaleFactor: 1,
    calibrated: false
  }
  let rafId: number | null = null
  let lastRenderedText = INACTIVE_LABEL
  let lastRenderedActive = false
  let lastRenderedSnap: SnapKind | null = null

  const SNAP_BADGE_LABELS: Record<SnapKind, string> = {
    endpoint: 'Endpoint',
    center: 'Center',
    midpoint: 'Midpoint'
  }

  const flushRender = (): void => {
    rafId = null

    const isActiveReadout = documentActive && hasPendingCoords
    const nextText = isActiveReadout
      ? formatWcsCoordinates({ x: pendingX, y: pendingY }, activeScale)
      : INACTIVE_LABEL

    if (nextText !== lastRenderedText) {
      valuesEl.textContent = nextText
      lastRenderedText = nextText
    }

    if (isActiveReadout !== lastRenderedActive) {
      hud.classList.toggle('coord-hud--inactive', !isActiveReadout)
      lastRenderedActive = isActiveReadout
    }

    const effectiveSnap = isActiveReadout ? pendingSnapKind : null
    if (effectiveSnap !== lastRenderedSnap) {
      if (effectiveSnap) {
        snapBadgeEl.textContent = SNAP_BADGE_LABELS[effectiveSnap]
        snapBadgeEl.className = `coord-hud__snap coord-hud__snap--${effectiveSnap}`
      } else {
        snapBadgeEl.textContent = ''
        snapBadgeEl.className = 'coord-hud__snap coord-hud__snap--hidden'
      }
      lastRenderedSnap = effectiveSnap
    }
  }

  const scheduleRender = (): void => {
    if (rafId !== null) {
      return
    }
    rafId = window.requestAnimationFrame(flushRender)
  }

  const setCoordinates = (coords: WorldCoordinates | null): void => {
    if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y)) {
      pendingX = coords.x
      pendingY = coords.y
      hasPendingCoords = true
    } else {
      hasPendingCoords = false
    }
    scheduleRender()
  }

  const setSnapKind = (kind: SnapKind | null): void => {
    if (pendingSnapKind === kind) {
      return
    }
    pendingSnapKind = kind
    scheduleRender()
  }

  const setScale = (scale: Readonly<MeasurementScaleState>): void => {
    if (
      activeScale.unit === scale.unit &&
      activeScale.scaleFactor === scale.scaleFactor &&
      activeScale.calibrated === scale.calibrated
    ) {
      return
    }
    activeScale = scale
    scheduleRender()
  }

  const setDocumentActive = (active: boolean): void => {
    documentActive = active
    if (!active) {
      hasPendingCoords = false
    }
    scheduleRender()
  }

  const setNavigationMode = (mode: NavigationMode): void => {
    const isPan = mode === 'pan'
    panButton.classList.toggle('coord-hud__mode-btn--active', isPan)
    panButton.setAttribute('aria-pressed', String(isPan))
    selectionButton.classList.toggle('coord-hud__mode-btn--active', !isPan)
    selectionButton.setAttribute('aria-pressed', String(!isPan))
  }

  const setBusy = (busy: boolean): void => {
    panButton.disabled = busy
    selectionButton.disabled = busy
  }

  const handlePanClick = (): void => {
    if (panButton.disabled) {
      return
    }
    options.onModeChange?.('pan')
  }

  const handleSelectionClick = (): void => {
    if (selectionButton.disabled) {
      return
    }
    options.onModeChange?.('selection')
  }

  panButton.addEventListener('click', handlePanClick)
  selectionButton.addEventListener('click', handleSelectionClick)

  const dispose = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    panButton.removeEventListener('click', handlePanClick)
    selectionButton.removeEventListener('click', handleSelectionClick)
    hud.remove()
  }

  return {
    element: hud,
    setCoordinates,
    setSnapKind,
    setScale,
    setDocumentActive,
    setNavigationMode,
    setBusy,
    dispose
  }
}
