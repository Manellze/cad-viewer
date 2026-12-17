import type { AppState } from '../state/appState'

export interface StatusbarElements {
  element: HTMLElement
  update: (state: Readonly<AppState>) => void
  setScale: (label: string, calibrated: boolean) => void
  setMode: (mode: 'management' | 'viewer') => void
}

export function createStatusbar(): StatusbarElements {
  const footer = document.createElement('footer')
  footer.className = 'statusbar statusbar--management'

  footer.innerHTML = `
    <div class="statusbar__group">
      <span class="status-indicator">
        <span class="status-indicator__dot" data-role="status-dot"></span>
        <span class="status-indicator__text" data-role="status-message"></span>
      </span>
    </div>
    <div class="statusbar__group statusbar__group--cad" data-role="statusbar-cad-group" hidden>
      <span
        class="statusbar__mono statusbar__scale"
        data-role="statusbar-scale"
        hidden
        title="Escala e unidade ativas para medições e coordenadas"
      >
        Escala: 1.0000x (unit)
      </span>
      <span class="statusbar__mono" data-role="nav-mode">Pan</span>
      <span class="statusbar__mono">2D</span>
    </div>
    <div class="statusbar__group statusbar__group--brand" data-role="statusbar-brand-group">
      <span class="statusbar__mono statusbar__brand-tag">AC ENGENHARIA</span>
    </div>
  `

  const statusDot = footer.querySelector<HTMLElement>('[data-role="status-dot"]')!
  const statusMessage = footer.querySelector<HTMLElement>('[data-role="status-message"]')!
  const scaleBadge = footer.querySelector<HTMLElement>('[data-role="statusbar-scale"]')!
  const navMode = footer.querySelector<HTMLElement>('[data-role="nav-mode"]')!
  const cadGroup = footer.querySelector<HTMLElement>('[data-role="statusbar-cad-group"]')!
  const brandGroup = footer.querySelector<HTMLElement>('[data-role="statusbar-brand-group"]')!

  const update = (state: Readonly<AppState>): void => {
    statusDot.className = `status-indicator__dot status-indicator__dot--${state.status}`
    statusMessage.textContent = state.statusMessage
    scaleBadge.hidden = state.document === null
    navMode.textContent =
      state.activeTool === 'measure'
        ? 'Medir'
        : state.navigationMode === 'pan'
          ? 'Pan'
          : 'Seleção'
  }

  const setScale = (label: string, calibrated: boolean): void => {
    scaleBadge.textContent = label
    scaleBadge.classList.toggle('statusbar__scale--calibrated', calibrated)
  }

  const setMode = (mode: 'management' | 'viewer'): void => {
    const isViewer = mode === 'viewer'
    footer.classList.toggle('statusbar--management', !isViewer)
    cadGroup.hidden = !isViewer
    brandGroup.hidden = isViewer
  }

  return {
    element: footer,
    update,
    setScale,
    setMode
  }
}
