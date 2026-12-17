import type { AppState } from '../state/appState'

export interface ToolbarElements {
  element: HTMLElement
  measureToggleButton: HTMLButtonElement
  zoomToFitButton: HTMLButtonElement
  exportSvgButton: HTMLButtonElement
  exportPngButton: HTMLButtonElement
  themeToggleButton: HTMLButtonElement
  update: (state: Readonly<AppState>) => void
}

const SUN_ICON_SVG = `
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
    <circle cx="12" cy="12" r="4"></circle>
    <path d="M12 2v2"></path>
    <path d="M12 20v2"></path>
    <path d="m4.93 4.93 1.41 1.41"></path>
    <path d="m17.66 17.66 1.41 1.41"></path>
    <path d="M2 12h2"></path>
    <path d="M20 12h2"></path>
    <path d="m6.34 17.66-1.41 1.41"></path>
    <path d="m19.07 4.93-1.41 1.41"></path>
  </svg>
`

const MOON_ICON_SVG = `
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path>
  </svg>
`

export function createToolbar(): ToolbarElements {
  const container = document.createElement('div')
  container.className = 'toolbar'
  container.setAttribute('role', 'toolbar')
  container.setAttribute('aria-label', 'Ferramentas de visualização, exportação e tema')

  container.innerHTML = `
    <button
      type="button"
      class="btn toolbar__btn"
      data-action="toggle-measure"
      disabled
      aria-pressed="false"
      title="Medir Distância (D) / Área (A)"
      aria-label="Medir distância"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.4 2.4 0 0 1 0-3.4l2.6-2.6a2.4 2.4 0 0 1 3.4 0Z"></path>
        <path d="m14.5 12.5 2-2"></path>
        <path d="m11.5 9.5 2-2"></path>
        <path d="m8.5 6.5 2-2"></path>
        <path d="m17.5 15.5 2-2"></path>
      </svg>
      <span>Medir</span>
    </button>
    <button
      type="button"
      class="btn toolbar__btn"
      data-action="zoom-to-fit"
      disabled
      title="Zoom to Fit (Z)"
      aria-label="Zoom to Fit"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M15 3h6v6"></path>
        <path d="M9 21H3v-6"></path>
        <path d="M21 3l-7 7"></path>
        <path d="M3 21l7-7"></path>
      </svg>
      <span>Zoom to Fit</span>
    </button>
    <span class="toolbar__separator" aria-hidden="true"></span>
    <button
      type="button"
      class="btn toolbar__btn"
      data-action="export-svg"
      disabled
      title="Abra um arquivo .dwg ou .dxf para exportar em SVG"
      aria-label="Exportar SVG"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M12 3v12"></path>
        <path d="m7 10 5 5 5-5"></path>
        <path d="M5 20h14"></path>
      </svg>
      <span>Exportar SVG</span>
    </button>
    <button
      type="button"
      class="btn toolbar__btn"
      data-action="export-png"
      disabled
      title="Abra um arquivo .dwg ou .dxf para exportar em PNG"
      aria-label="Exportar PNG"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2"></rect>
        <circle cx="8.5" cy="8.5" r="1.5"></circle>
        <path d="m21 15-5-5L5 21"></path>
      </svg>
      <span>Exportar PNG</span>
    </button>
    <span class="toolbar__separator" aria-hidden="true"></span>
    <button
      type="button"
      class="btn toolbar__btn toolbar__btn--theme"
      data-action="toggle-theme"
      aria-pressed="false"
      title="Tema atual: Escuro — clique para alternar para Claro"
      aria-label="Alternar para tema claro (tema atual: escuro)"
    >
      <span class="toolbar__icon" data-role="theme-icon">${MOON_ICON_SVG}</span>
      <span data-role="theme-label">Escuro</span>
    </button>
  `

  const measureToggleButton = container.querySelector<HTMLButtonElement>('[data-action="toggle-measure"]')!
  const zoomToFitButton = container.querySelector<HTMLButtonElement>('[data-action="zoom-to-fit"]')!
  const exportSvgButton = container.querySelector<HTMLButtonElement>('[data-action="export-svg"]')!
  const exportPngButton = container.querySelector<HTMLButtonElement>('[data-action="export-png"]')!
  const themeToggleButton = container.querySelector<HTMLButtonElement>('[data-action="toggle-theme"]')!
  const themeIconEl = container.querySelector<HTMLSpanElement>('[data-role="theme-icon"]')!
  const themeLabelEl = container.querySelector<HTMLSpanElement>('[data-role="theme-label"]')!

  const update = (state: Readonly<AppState>): void => {
    const canUseTools = state.document !== null && state.status !== 'loading'
    const isMeasuring = canUseTools && state.activeTool === 'measure'
    const isLight = state.theme === 'light'

    measureToggleButton.disabled = !canUseTools
    measureToggleButton.setAttribute('aria-pressed', String(isMeasuring))
    measureToggleButton.classList.toggle('toolbar__btn--active', isMeasuring)
    measureToggleButton.title = canUseTools
      ? isMeasuring
        ? 'Sair do modo de medição (Esc)'
        : 'Medir Distância (D) / Medir Área (A)'
      : 'Abra um arquivo .dwg ou .dxf para medir'

    zoomToFitButton.disabled = !canUseTools
    zoomToFitButton.title = canUseTools
      ? 'Zoom to Fit — enquadrar desenho inteiro (Z ou 0)'
      : 'Abra um arquivo .dwg ou .dxf para usar o Zoom to Fit'

    exportSvgButton.disabled = !canUseTools
    exportSvgButton.title = canUseTools
      ? 'Exportar desenho atual para SVG vetorial'
      : state.status === 'loading'
        ? 'Aguarde a operação atual terminar para exportar'
        : 'Abra um arquivo .dwg ou .dxf para exportar em SVG'

    exportPngButton.disabled = !canUseTools
    exportPngButton.title = canUseTools
      ? 'Exportar captura do viewport atual em PNG'
      : state.status === 'loading'
        ? 'Aguarde a operação atual terminar para exportar'
        : 'Abra um arquivo .dwg ou .dxf para exportar em PNG'

    themeToggleButton.setAttribute('aria-pressed', String(isLight))
    themeIconEl.innerHTML = isLight ? SUN_ICON_SVG : MOON_ICON_SVG
    themeLabelEl.textContent = isLight ? 'Claro' : 'Escuro'
    themeToggleButton.title = isLight
      ? 'Fundo do canvas: Claro — clique para alternar para Escuro'
      : 'Fundo do canvas: Escuro — clique para alternar para Claro'
    themeToggleButton.setAttribute(
      'aria-label',
      isLight
        ? 'Alternar fundo do canvas para escuro (atual: claro)'
        : 'Alternar fundo do canvas para claro (atual: escuro)'
    )
  }

  return {
    element: container,
    measureToggleButton,
    zoomToFitButton,
    exportSvgButton,
    exportPngButton,
    themeToggleButton,
    update
  }
}
