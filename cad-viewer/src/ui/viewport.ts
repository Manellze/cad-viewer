import type { AppState, NavigationMode } from '../state/appState'
import { createBusyOverlay, type BusyOverlayController } from './busyOverlay'
import { createCoordHud, type CoordHudController } from './coordHud'

export interface ViewportOptions {
  onNavigationModeChange?: (mode: NavigationMode) => void
}

export interface ViewportElements {
  element: HTMLElement
  canvasContainer: HTMLDivElement
  coordHud: CoordHudController
  busyOverlay: BusyOverlayController
  emptyOpenFileButton: HTMLButtonElement
  retryOpenFileButton: HTMLButtonElement
  reloadCanvasButton: HTMLButtonElement
  dismissNoticeButton: HTMLButtonElement
  openCurrentRevisionButton: HTMLButtonElement
  update: (state: Readonly<AppState>) => void
  dispose: () => void
}

export function createViewport(options: ViewportOptions = {}): ViewportElements {
  const main = document.createElement('main')
  main.className = 'viewport'
  main.setAttribute('aria-label', 'Área de visualização CAD')

  main.innerHTML = `
    <div id="cad-container" class="viewport__canvas"></div>
    <div class="obsolete-banner" data-role="obsolete-banner" role="alert" hidden>
      <div class="obsolete-banner__body">
        <strong class="obsolete-banner__badge">REVISÃO OBSOLETA</strong>
        <span class="obsolete-banner__text" data-role="obsolete-banner-text"></span>
      </div>
      <button
        type="button"
        class="obsolete-banner__btn"
        data-action="open-current-revision"
        hidden
      >
        Abrir vigente
      </button>
    </div>
    <div class="viewport-notice viewport-notice--hidden" data-role="viewport-notice" role="alert" aria-live="assertive">
      <div class="viewport-notice__body">
        <strong class="viewport-notice__title" data-role="viewport-notice-title" hidden></strong>
        <p class="viewport-notice__text" data-role="viewport-notice-text"></p>
        <p class="viewport-notice__guidance" data-role="viewport-notice-guidance" hidden></p>
      </div>
      <div class="viewport-notice__actions">
        <button
          type="button"
          class="viewport-notice__action"
          data-action="reload-canvas"
          hidden
        >
          Recarregar Canvas
        </button>
        <button
          type="button"
          class="viewport-notice__action"
          data-action="retry-open-file"
          hidden
        >
          Tentar outro arquivo
        </button>
        <button
          type="button"
          class="viewport-notice__close"
          data-action="dismiss-notice"
          aria-label="Fechar aviso"
          title="Fechar aviso"
        >
          Fechar
        </button>
      </div>
    </div>
    <div class="viewport__empty empty-dropzone-overlay" data-role="empty-state">
      <div
        class="empty-card dropzone-frame"
        data-role="dropzone-frame"
        role="button"
        tabindex="0"
        aria-label="Arraste um projeto aqui ou clique para abrir arquivo CAD, BIM ou PDF"
      >
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="dropzone-icon-box" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
        </div>

        <div class="dropzone-kicker">VISUALIZADOR TÉCNICO DIRETO • SEM VÍNCULO OBRIGATÓRIO</div>

        <h1 class="empty-card__title dropzone-title">Arraste um projeto aqui ou clique para abrir</h1>

        <p class="empty-card__desc dropzone-desc">
          Inspecione camadas, tire medidas, extraia quantitativos de blocos ou navegue em modelos 3D instantaneamente, sem precisar cadastrar ou abrir uma obra antes.
        </p>

        <div class="format-chips-row">
          <span class="format-chip">.DWG</span>
          <span class="format-chip">.DXF</span>
          <span class="format-chip format-chip--bim">.IFC (BIM 3D)</span>
          <span class="format-chip format-chip--bim">.GLB / .GLTF</span>
          <span class="format-chip">.PDF</span>
        </div>

        <div class="empty-card__actions">
          <button type="button" class="btn btn--primary dropzone-cta-btn" data-action="empty-open-file">
            <span class="btn-dot" aria-hidden="true"></span>
            <span data-role="empty-open-label">Selecionar Arquivo do Computador</span>
          </button>
        </div>
      </div>
    </div>
  `

  const coordHud = createCoordHud({
    onModeChange: options.onNavigationModeChange
  })
  const busyOverlay = createBusyOverlay()
  main.append(coordHud.element, busyOverlay.element)

  const canvasContainer = main.querySelector<HTMLDivElement>('#cad-container')!
  const obsoleteBanner = main.querySelector<HTMLDivElement>('[data-role="obsolete-banner"]')!
  const obsoleteBannerText = main.querySelector<HTMLSpanElement>('[data-role="obsolete-banner-text"]')!
  const openCurrentRevisionButton = main.querySelector<HTMLButtonElement>('[data-action="open-current-revision"]')!
  const noticeBanner = main.querySelector<HTMLDivElement>('[data-role="viewport-notice"]')!
  const noticeTitle = main.querySelector<HTMLElement>('[data-role="viewport-notice-title"]')!
  const noticeText = main.querySelector<HTMLParagraphElement>('[data-role="viewport-notice-text"]')!
  const noticeGuidance = main.querySelector<HTMLParagraphElement>('[data-role="viewport-notice-guidance"]')!
  const retryOpenFileButton = main.querySelector<HTMLButtonElement>('[data-action="retry-open-file"]')!
  const reloadCanvasButton = main.querySelector<HTMLButtonElement>('[data-action="reload-canvas"]')!
  const dismissNoticeButton = main.querySelector<HTMLButtonElement>('[data-action="dismiss-notice"]')!
  const emptyState = main.querySelector<HTMLDivElement>('[data-role="empty-state"]')!
  const dropzoneFrame = main.querySelector<HTMLDivElement>('[data-role="dropzone-frame"]')!
  const emptyOpenFileButton = main.querySelector<HTMLButtonElement>('[data-action="empty-open-file"]')!
  const emptyOpenLabel = main.querySelector<HTMLSpanElement>('[data-role="empty-open-label"]')!

  dropzoneFrame.addEventListener('click', (e) => {
    if (e.target instanceof HTMLElement && e.target.closest('[data-action="empty-open-file"]')) {
      return
    }
    if (!emptyOpenFileButton.disabled) {
      emptyOpenFileButton.click()
    }
  })

  dropzoneFrame.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    if (!emptyOpenFileButton.disabled) {
      emptyOpenFileButton.click()
    }
  })

  const update = (state: Readonly<AppState>): void => {
    const isLoading = state.status === 'loading'
    const hasDocument = state.document !== null

    main.classList.toggle('is-light-canvas', state.theme === 'light')
    canvasContainer.classList.toggle('is-light-canvas', state.theme === 'light')
    emptyState.classList.toggle('viewport__empty--hidden', hasDocument)
    emptyOpenFileButton.disabled = isLoading
    emptyOpenLabel.textContent = isLoading ? 'Carregando...' : 'Selecionar Arquivo do Computador'
    retryOpenFileButton.disabled = isLoading

    coordHud.setDocumentActive(hasDocument && !isLoading)
    coordHud.setNavigationMode(state.navigationMode)
    coordHud.setBusy(isLoading)

    const rev = state.activeRevision
    if (rev && rev.status === 'obsolete') {
      obsoleteBanner.hidden = false
      obsoleteBannerText.textContent = rev.currentRevLabel
        ? `A revisão ${rev.revLabel} (${rev.documentCode}) está obsoleta. Revisão vigente atual: ${rev.currentRevLabel}.`
        : `A revisão ${rev.revLabel} (${rev.documentCode}) está obsoleta.`
      const canJump = Boolean(rev.currentRevisionId)
      openCurrentRevisionButton.hidden = !canJump
      openCurrentRevisionButton.disabled = isLoading
      openCurrentRevisionButton.textContent = rev.currentRevLabel
        ? `Abrir vigente (${rev.currentRevLabel})`
        : 'Abrir vigente'
    } else {
      obsoleteBanner.hidden = true
      obsoleteBannerText.textContent = ''
      openCurrentRevisionButton.hidden = true
    }

    if (state.notice) {
      const hasTitle = Boolean(state.notice.title && state.notice.title.trim().length > 0)
      const hasGuidance = Boolean(state.notice.guidance && state.notice.guidance.trim().length > 0)

      noticeTitle.hidden = !hasTitle
      noticeTitle.textContent = state.notice.title ?? ''
      noticeText.textContent = state.notice.message
      noticeGuidance.hidden = !hasGuidance
      noticeGuidance.textContent = state.notice.guidance ?? ''
      retryOpenFileButton.hidden = !state.notice.showRetryAction
      reloadCanvasButton.hidden = state.notice.category !== 'WEBGL_CONTEXT_LOST'
      noticeBanner.dataset.errorCategory = state.notice.category ?? ''
      noticeBanner.className = `viewport-notice viewport-notice--${state.notice.kind}`
    } else {
      noticeTitle.hidden = true
      noticeTitle.textContent = ''
      noticeText.textContent = ''
      noticeGuidance.hidden = true
      noticeGuidance.textContent = ''
      retryOpenFileButton.hidden = true
      reloadCanvasButton.hidden = true
      delete noticeBanner.dataset.errorCategory
      noticeBanner.className = 'viewport-notice viewport-notice--hidden'
    }
  }

  const dispose = (): void => {
    busyOverlay.dispose()
    coordHud.dispose()
  }

  return {
    element: main,
    canvasContainer,
    coordHud,
    busyOverlay,
    emptyOpenFileButton,
    retryOpenFileButton,
    reloadCanvasButton,
    dismissNoticeButton,
    openCurrentRevisionButton,
    update,
    dispose
  }
}
