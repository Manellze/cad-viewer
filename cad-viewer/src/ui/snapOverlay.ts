import type { SnapMatch } from '../cad/snapEngine'
import type { ViewerEngine } from '../cad/viewerEngine'

export interface SnapOverlayOptions {
  viewportElement: HTMLElement
  engine: ViewerEngine
}

export interface SnapOverlayController {
  setSnap: (match: SnapMatch | null) => void
  clear: () => void
  getSnap: () => SnapMatch | null
  dispose: () => void
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * Dedicated non-blocking (`pointer-events: none`) visual overlay for OSNAP markers.
 * Renders distinct vector shapes (square for Endpoint, triangle for Midpoint,
 * circle + crosshair for Center) alongside a discrete label and tracks camera changes.
 */
export function createSnapOverlay(options: SnapOverlayOptions): SnapOverlayController {
  const { viewportElement, engine } = options

  const root = document.createElement('div')
  root.className = 'snap-overlay snap-overlay--hidden'
  root.dataset.role = 'snap-overlay'
  root.setAttribute('aria-hidden', 'true')

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'snap-overlay__svg')

  const markerGroup = document.createElementNS(SVG_NS, 'g')
  markerGroup.setAttribute('class', 'measure-snap-marker measure-snap-marker--hidden')
  markerGroup.setAttribute('data-role', 'measure-snap-marker')

  const endpointRect = document.createElementNS(SVG_NS, 'rect')
  endpointRect.setAttribute('class', 'measure-snap-shape measure-snap-shape--endpoint')
  endpointRect.setAttribute('x', '-6')
  endpointRect.setAttribute('y', '-6')
  endpointRect.setAttribute('width', '12')
  endpointRect.setAttribute('height', '12')

  const midpointTri = document.createElementNS(SVG_NS, 'polygon')
  midpointTri.setAttribute('class', 'measure-snap-shape measure-snap-shape--midpoint')
  midpointTri.setAttribute('points', '0,-7.5 7,5.5 -7,5.5')

  const centerGroup = document.createElementNS(SVG_NS, 'g')
  centerGroup.setAttribute('class', 'measure-snap-shape measure-snap-shape--center')
  const centerCircle = document.createElementNS(SVG_NS, 'circle')
  centerCircle.setAttribute('r', '6')
  const centerH = document.createElementNS(SVG_NS, 'line')
  centerH.setAttribute('x1', '-9')
  centerH.setAttribute('y1', '0')
  centerH.setAttribute('x2', '9')
  centerH.setAttribute('y2', '0')
  const centerV = document.createElementNS(SVG_NS, 'line')
  centerV.setAttribute('x1', '0')
  centerV.setAttribute('y1', '-9')
  centerV.setAttribute('x2', '0')
  centerV.setAttribute('y2', '9')
  centerGroup.append(centerCircle, centerH, centerV)

  markerGroup.append(endpointRect, midpointTri, centerGroup)
  svg.appendChild(markerGroup)

  const labelEl = document.createElement('div')
  labelEl.className = 'measure-snap-label measure-snap-label--hidden'
  labelEl.dataset.role = 'measure-snap-label'

  root.append(svg, labelEl)
  viewportElement.appendChild(root)

  let currentSnap: SnapMatch | null = null
  let rafId: number | null = null

  const hideAll = (): void => {
    root.classList.add('snap-overlay--hidden')
    root.setAttribute('aria-hidden', 'true')
    markerGroup.classList.add('measure-snap-marker--hidden')
    markerGroup.removeAttribute('data-snap-kind')
    labelEl.className = 'measure-snap-label measure-snap-label--hidden'
    labelEl.textContent = ''
    delete labelEl.dataset.snapKind
  }

  const render = (): void => {
    rafId = null

    if (!currentSnap) {
      hideAll()
      return
    }

    const screenPt = engine.worldToContainer(currentSnap.point)
    if (!screenPt) {
      hideAll()
      return
    }

    root.classList.remove('snap-overlay--hidden')
    root.setAttribute('aria-hidden', 'false')

    markerGroup.classList.remove('measure-snap-marker--hidden')
    markerGroup.setAttribute('data-snap-kind', currentSnap.kind)
    markerGroup.setAttribute(
      'transform',
      `translate(${screenPt.x.toFixed(2)}, ${screenPt.y.toFixed(2)})`
    )

    endpointRect.style.display = currentSnap.kind === 'endpoint' ? '' : 'none'
    midpointTri.style.display = currentSnap.kind === 'midpoint' ? '' : 'none'
    centerGroup.style.display = currentSnap.kind === 'center' ? '' : 'none'

    labelEl.className = `measure-snap-label measure-snap-label--${currentSnap.kind}`
    labelEl.dataset.snapKind = currentSnap.kind
    labelEl.textContent = currentSnap.label
    labelEl.style.left = `${(screenPt.x + 12).toFixed(1)}px`
    labelEl.style.top = `${(screenPt.y - 12).toFixed(1)}px`
  }

  const scheduleRender = (): void => {
    if (rafId !== null) {
      return
    }
    rafId = window.requestAnimationFrame(render)
  }

  const setSnap = (match: SnapMatch | null): void => {
    currentSnap = match
    scheduleRender()
  }

  const clear = (): void => {
    if (currentSnap === null) {
      hideAll()
      return
    }
    currentSnap = null
    scheduleRender()
  }

  const unsubscribeViewChanged = engine.onViewChanged(() => {
    if (currentSnap) {
      scheduleRender()
    }
  })

  const dispose = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    unsubscribeViewChanged()
    currentSnap = null
    root.remove()
  }

  return {
    setSnap,
    clear,
    getSnap: () => currentSnap,
    dispose
  }
}
