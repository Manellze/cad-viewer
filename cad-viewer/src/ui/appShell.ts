import type { AcDbObjectId } from '@mlightcad/data-model'
import type { ActiveRevisionContext, AuthMeResponse, PlatformUser } from '../api/revisionsApi'
import type { AppStore, NavigationMode } from '../state/appState'
import type { BusyOverlayController } from './busyOverlay'
import type { CoordHudController } from './coordHud'
import type { LayersDockController } from './layersDock'
import { createLoginView } from './loginView'
import type { PlatformPanelController } from './platformPanel'
import type { AnnotationFocusTarget } from './myAnnotationsView'
import {
  createPhase2Workspace,
  type AppViewMode,
  type Phase2WorkspaceController
} from './phase2Workspace'
import {
  createPropertiesPanel,
  type PropertiesPanelController
} from './propertiesPanel'
import type { QuantityPanelController } from './quantityPanel'
import { createSidebar } from './sidebar'
import { createStatusbar, type StatusbarElements } from './statusbar'
import { createTopbar } from './topbar'
import { createViewport } from './viewport'
import { isViewerRoute, openRevisionInViewerTab } from '../viewerLauncher'

export interface AppShellOptions {
  onFileSelected?: (file: File) => void
  onDismissNotice?: () => void
  onNavigationModeChange?: (mode: NavigationMode) => void
  onToggleMeasure?: () => void
  onZoomToFit?: () => void
  onExportSvg?: () => void
  onExportPng?: () => void
  onToggleTheme?: () => void
  onToggleLayerVisibility?: (layerName: string, isOn: boolean) => void
  onChangeLayerColor?: (layerName: string, hexColor: string) => void
  onShowAllLayers?: () => void
  onHideOtherLayers?: () => void
  onClearSelection?: () => void
  onSelectQuantityEntities?: (ids: readonly AcDbObjectId[], label: string) => void
  onQuantityVisibleOnlyChange?: (onlyVisibleLayers: boolean) => void
  onQuantityStatusMessage?: (message: string) => void
  onOpenServerRevision?: (context: ActiveRevisionContext) => void | Promise<void>
  onOpenQrModal?: (context?: ActiveRevisionContext) => void
  onOpenCurrentRevision?: () => void
  onAuthenticated?: (auth: AuthMeResponse) => void | Promise<void>
  onLogout?: () => void | Promise<void>
  onPlatformStatusMessage?: (message: string) => void
  onOpenRevisionFromPhase2?: (documentId: string, revisionId: string) => void
  onOpenAnnotationTarget?: (target: AnnotationFocusTarget) => void
  onViewerCreateAnnotation?: () => void
  onViewerDownloadActive?: () => void
  onViewerToggleHelp?: () => void
  onAppViewChange?: (view: AppViewMode) => void
  onReloadCanvas?: () => void
}

export interface AppShell {
  root: HTMLDivElement
  viewportElement: HTMLElement
  canvasContainer: HTMLDivElement
  coordHud: CoordHudController
  busyOverlay: BusyOverlayController
  layersDock: LayersDockController
  quantityPanel: QuantityPanelController
  platformPanel: PlatformPanelController
  phase2Workspace: Phase2WorkspaceController
  setAppView: (view: AppViewMode) => void
  getAppView: () => AppViewMode
  setSidebarTab: (tab: 'layers' | 'quantity' | 'projects') => void
  setPendingCount: (count: number) => void
  setAdminVisible: (visible: boolean) => void
  setCurrentUser: (user: PlatformUser | null) => void
  showLoginScreen: (notice?: string | null) => void
  hideLoginScreen: () => void
  openIfcFileInBim: (file: File, revisionContext?: ActiveRevisionContext | null) => Promise<void>
  propertiesPanel: PropertiesPanelController
  inspectorAnnotationsHost: HTMLElement
  setInspectorTab: (tab: 'properties' | 'annotations') => void
  statusbar: StatusbarElements
  measureToggleButton: HTMLButtonElement
  zoomToFitButton: HTMLButtonElement
  exportSvgButton: HTMLButtonElement
  exportPngButton: HTMLButtonElement
  themeToggleButton: HTMLButtonElement
  openFileButton: HTMLButtonElement
  fileInput: HTMLInputElement
  openFilePicker: () => void
  dispose: () => void
}

export function createAppShell(
  mountTarget: HTMLElement,
  store: AppStore,
  options: AppShellOptions = {}
): AppShell {
  const root = document.createElement('div')
  root.className = 'app-shell'

  const handleToggleSidebar = (): void => {
    const { sidebarOpen } = store.getState()
    store.setState({ sidebarOpen: !sidebarOpen })
  }

  const handleToggleInspector = (): void => {
    const { inspectorOpen } = store.getState()
    store.setState({ inspectorOpen: !inspectorOpen })
  }

  const topbar = createTopbar()
  const sidebar = createSidebar({
    layersDock: {
      onToggleVisibility: (layerName, isOn) => {
        options.onToggleLayerVisibility?.(layerName, isOn)
      },
      onChangeColor: (layerName, hexColor) => {
        options.onChangeLayerColor?.(layerName, hexColor)
      },
      onShowAll: () => {
        options.onShowAllLayers?.()
      },
      onHideOthers: () => {
        options.onHideOtherLayers?.()
      },
      onCollapseToggle: handleToggleSidebar
    },
    quantityPanel: {
      onSelectEntities: (ids, label) => {
        options.onSelectQuantityEntities?.(ids, label)
      },
      onVisibleOnlyChange: (onlyVisible) => {
        options.onQuantityVisibleOnlyChange?.(onlyVisible)
      },
      onStatusMessage: (message) => {
        options.onQuantityStatusMessage?.(message)
      }
    },
    platformPanel: {
      onOpenRevision: (context) => options.onOpenServerRevision?.(context),
      onOpenQr: (context) => {
        options.onOpenQrModal?.(context)
      },
      onStatusMessage: (message) => {
        options.onPlatformStatusMessage?.(message)
      }
    }
  })
  const viewport = createViewport({
    onNavigationModeChange: options.onNavigationModeChange
  })
  const propertiesPanel = createPropertiesPanel({
    onClearSelection: () => {
      options.onClearSelection?.()
    },
    onCollapseToggle: handleToggleInspector
  })

  // Right inspector wrapper with tabs: Propriedades | Apontamentos
  const inspectorColumn = document.createElement('aside')
  inspectorColumn.className = 'inspector-column'
  inspectorColumn.setAttribute('aria-label', 'Propriedades e apontamentos')

  const inspectorTabs = document.createElement('div')
  inspectorTabs.className = 'sidebar-tabs inspector-tabs'
  inspectorTabs.setAttribute('role', 'tablist')
  inspectorTabs.innerHTML = `
    <button
      type="button"
      class="sidebar-tabs__btn sidebar-tabs__btn--active"
      role="tab"
      data-inspector-tab="properties"
      aria-selected="true"
    >
      Propriedades
    </button>
    <button
      type="button"
      class="sidebar-tabs__btn"
      role="tab"
      data-inspector-tab="annotations"
      aria-selected="false"
    >
      Apontamentos
    </button>
  `
  const inspectorAnnotationsHost = document.createElement('div')
  inspectorAnnotationsHost.className = 'inspector-slot'
  inspectorAnnotationsHost.hidden = true

  inspectorColumn.append(inspectorTabs, propertiesPanel.element, inspectorAnnotationsHost)

  const inspectorTabButtons = Array.from(
    inspectorTabs.querySelectorAll<HTMLButtonElement>('[data-inspector-tab]')
  )

  const setInspectorTab = (tab: 'properties' | 'annotations'): void => {
    propertiesPanel.element.hidden = tab !== 'properties'
    inspectorAnnotationsHost.hidden = tab !== 'annotations'
    for (const btn of inspectorTabButtons) {
      const selected = btn.dataset.inspectorTab === tab
      btn.classList.toggle('sidebar-tabs__btn--active', selected)
      btn.setAttribute('aria-selected', String(selected))
    }
  }

  const handleInspectorTabClick = (event: MouseEvent): void => {
    const btn = event.currentTarget as HTMLButtonElement | null
    const nextTab = btn?.dataset.inspectorTab
    if (nextTab === 'properties' || nextTab === 'annotations') {
      setInspectorTab(nextTab)
    }
  }
  for (const btn of inspectorTabButtons) {
    btn.addEventListener('click', handleInspectorTabClick)
  }

  const statusbar = createStatusbar()

  // Cabeçalho fixo do Visualizador (`/viewer` em aba separada ou Modo Ferramenta)
  const toolHeader = document.createElement('div')
  toolHeader.className = 'tool-mode-bar context-bar p2-no-print'
  toolHeader.dataset.role = 'tool-mode-bar'
  toolHeader.innerHTML = `
    <div class="tool-mode-bar__left breadcrumb-trail">
      <button type="button" class="btn-back-pill" data-action="back-to-projects">
        <span>←</span>
        <span>Voltar para Gestão</span>
      </button>
      <span class="tool-mode-bar__crumb" data-role="tool-mode-crumb">Visualizador Técnico (CAD / PDF / BIM)</span>
    </div>
    <div class="tool-mode-bar__actions context-actions">
      <button type="button" class="ctx-btn ctx-btn--accent" data-action="viewer-create-annotation" title="Criar Apontamento (M)">
        <span class="btn-dot"></span>
        <span>Criar Apontamento</span>
      </button>
      <button type="button" class="ctx-btn" data-action="viewer-open-compare" title="Comparar Revisões (C)">Comparar</button>
      <button type="button" class="ctx-btn" data-action="viewer-download-file">Baixar</button>
      <button type="button" class="ctx-btn mono" data-action="viewer-shortcuts-help" title="Atalhos de teclado (?)">?</button>
      <button type="button" class="ctx-btn" data-action="viewer-close-tab">Fechar Aba</button>
    </div>
  `
  const toolCrumbEl = toolHeader.querySelector<HTMLSpanElement>('[data-role="tool-mode-crumb"]')!
  const backToProjectsBtn = toolHeader.querySelector<HTMLButtonElement>('[data-action="back-to-projects"]')!
  const viewerCreateAnnBtn = toolHeader.querySelector<HTMLButtonElement>('[data-action="viewer-create-annotation"]')!
  const viewerCompareBtn = toolHeader.querySelector<HTMLButtonElement>('[data-action="viewer-open-compare"]')!
  const viewerDownloadBtn = toolHeader.querySelector<HTMLButtonElement>('[data-action="viewer-download-file"]')!
  const viewerShortcutsHelpBtn = toolHeader.querySelector<HTMLButtonElement>('[data-action="viewer-shortcuts-help"]')!
  const viewerCloseTabBtn = toolHeader.querySelector<HTMLButtonElement>('[data-action="viewer-close-tab"]')!

  const workspace = document.createElement('div')
  workspace.className = 'workspace'
  workspace.append(sidebar.element, viewport.element, inspectorColumn)

  const loginView = createLoginView({
    onAuthenticated: (auth) => options.onAuthenticated?.(auth)
  })

  let isAuthGateVisible = true

  const applyShellVisibility = (view: AppViewMode): void => {
    if (isAuthGateVisible) {
      topbar.element.hidden = true
      toolHeader.hidden = true
      workspace.hidden = true
      phase2Workspace.element.hidden = true
      statusbar.element.hidden = true
      return
    }
    topbar.element.hidden = false
    statusbar.element.hidden = false
    root.classList.toggle('is-bim-active', view === 'bim')
    const isViewer = view === 'viewer'
    toolHeader.hidden = !isViewer
    workspace.hidden = !isViewer
    statusbar.setMode(isViewer ? 'viewer' : 'management')
    if (view === 'bim') {
      topbar.zoomToFitButton.disabled = false
      topbar.zoomToFitButton.title = 'Zoom to Fit — enquadrar modelo 3D BIM'
    }
  }

  let activeAppView: AppViewMode = 'projects'

  const setAppView = (view: AppViewMode): void => {
    activeAppView = view
    options.onAppViewChange?.(view)
    applyShellVisibility(view)
    topbar.setActiveView(view)
    if (!isAuthGateVisible) {
      void phase2Workspace.setView(view)
    }
  }

  const showLoginScreen = (notice?: string | null): void => {
    isAuthGateVisible = true
    applyShellVisibility(activeAppView)
    loginView.show(notice)
  }

  const hideLoginScreen = (): void => {
    isAuthGateVisible = false
    loginView.hide()
    applyShellVisibility(activeAppView)
  }

  backToProjectsBtn.addEventListener('click', () => {
    if (window.location.pathname.startsWith('/viewer')) {
      window.location.assign('/')
      return
    }
    setAppView('projects')
  })

  viewerCreateAnnBtn.addEventListener('click', () => {
    options.onViewerCreateAnnotation?.()
  })

  viewerCompareBtn.addEventListener('click', () => {
    setAppView('compare')
  })

  viewerDownloadBtn.addEventListener('click', () => {
    options.onViewerDownloadActive?.()
  })

  viewerShortcutsHelpBtn.addEventListener('click', () => {
    options.onViewerToggleHelp?.()
  })

  viewerCloseTabBtn.addEventListener('click', () => {
    window.close()
    // Fallback caso o navegador impeça window.close() em aba não aberta por script
    window.setTimeout(() => {
      if (window.location.pathname.startsWith('/viewer')) {
        window.location.assign('/')
      } else {
        setAppView('projects')
      }
    }, 150)
  })

  const phase2Workspace = createPhase2Workspace({
    onOpenRevisionInViewer: (documentId, revisionId) => {
      if (!isViewerRoute()) {
        openRevisionInViewerTab({ documentId, revisionId })
        return
      }
      setAppView('viewer')
      options.onOpenRevisionFromPhase2?.(documentId, revisionId)
    },
    onOpenRevisionContext: async (context) => {
      if (!isViewerRoute()) {
        openRevisionInViewerTab({
          documentId: context.documentId,
          revisionId: context.revisionId
        })
        return
      }
      const isIfc = context.fileName.toLowerCase().endsWith('.ifc')
      if (!isIfc) {
        setAppView('viewer')
      }
      await options.onOpenServerRevision?.(context)
    },
    onOpenQr: (context) => {
      options.onOpenQrModal?.(context)
    },
    onNavigateView: (view) => {
      setAppView(view)
    },
    onOpenAnnotationTarget: (target) => {
      options.onOpenAnnotationTarget?.(target)
    },
    onPendingCountChange: (count) => {
      topbar.setPendingCount(count)
    },
    onRequestLogin: () => {
      showLoginScreen()
    },
    onStatusMessage: options.onPlatformStatusMessage,
    showBusy: (title, detail) => {
      viewport.busyOverlay.show(
        { name: title, sizeBytes: 0 },
        { stage: 'read-file', message: detail ?? title, percentage: null }
      )
    },
    hideBusy: () => {
      viewport.busyOverlay.hide()
    },
    onExitFullscreen: () => {
      if (isFullscreenActive) {
        void exitFullscreen()
      }
    },
    onViewChanged: (view) => {
      root.classList.toggle('is-bim-active', view === 'bim')
    }
  })

  const handleViewNavClick = (event: MouseEvent): void => {
    const btn = event.currentTarget as HTMLButtonElement | null
    const nextView = btn?.dataset.appView
    if (
      nextView === 'projects' ||
      nextView === 'approvals' ||
      nextView === 'budget' ||
      nextView === 'viewer' ||
      nextView === 'kanban' ||
      nextView === 'schedules' ||
      nextView === 'reports' ||
      nextView === 'compare' ||
      nextView === 'bim' ||
      nextView === 'inbox' ||
      nextView === 'users' ||
      nextView === 'markups'
    ) {
      setAppView(nextView)
    }
  }
  for (const btn of topbar.viewNavButtons) {
    btn.addEventListener('click', handleViewNavClick)
  }

  const handleLogoutClick = (): void => {
    void options.onLogout?.()
  }
  topbar.logoutButton.addEventListener('click', handleLogoutClick)

  root.append(
    loginView.element,
    topbar.element,
    toolHeader,
    workspace,
    phase2Workspace.element,
    statusbar.element,
    viewport.busyOverlay.element
  )
  applyShellVisibility(activeAppView)
  mountTarget.replaceChildren(root)

  const handleOpenFileClick = (): void => {
    if (store.getState().status === 'loading') {
      return
    }
    topbar.fileInput.click()
  }

  const handleFileInputChange = (): void => {
    const selectedFile = topbar.fileInput.files?.[0]
    topbar.fileInput.value = ''
    if (selectedFile && options.onFileSelected) {
      options.onFileSelected(selectedFile)
    }
  }

  const handleDismissNotice = (): void => {
    if (options.onDismissNotice) {
      options.onDismissNotice()
    } else {
      store.setState({ notice: null })
    }
  }

  const handleZoomToFitClick = (): void => {
    options.onZoomToFit?.()
  }

  const handleToggleMeasureClick = (): void => {
    options.onToggleMeasure?.()
  }

  const handleExportSvgClick = (): void => {
    options.onExportSvg?.()
  }

  const handleExportPngClick = (): void => {
    options.onExportPng?.()
  }

  const handleToggleThemeClick = (): void => {
    options.onToggleTheme?.()
  }

  const handleRetryOpenFileClick = (): void => {
    handleDismissNotice()
    handleOpenFileClick()
  }

  const handleOpenQrClick = (): void => {
    options.onOpenQrModal?.()
  }

  const handleOpenCurrentRevisionClick = (): void => {
    options.onOpenCurrentRevision?.()
  }

  const handleReloadCanvasClick = (): void => {
    options.onReloadCanvas?.()
  }

  let isFullscreenActive = false
  let savedSidebarOpen = true
  let savedInspectorOpen = true

  const syncFullscreenUi = (active: boolean): void => {
    isFullscreenActive = active
    root.classList.toggle('is-fullscreen-mode', active)
    topbar.fullscreenButton.classList.toggle('toolbar__btn--active', active)
    topbar.fullscreenButton.setAttribute('aria-pressed', String(active))
    topbar.fullscreenButton.title = active ? 'Sair da Tela Cheia (Esc)' : 'Entrar em Tela Cheia'
    const iconEl = topbar.fullscreenButton.querySelector<HTMLSpanElement>('[data-role="fullscreen-icon"]')
    const labelEl = topbar.fullscreenButton.querySelector<HTMLSpanElement>('[data-role="fullscreen-label"]')
    if (iconEl) iconEl.textContent = active ? '🗗' : '⛶'
    if (labelEl) labelEl.textContent = active ? 'Sair da Tela Cheia' : 'Tela Cheia'
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'))
    })
  }

  const enterFullscreen = async (): Promise<void> => {
    const current = store.getState()
    savedSidebarOpen = current.sidebarOpen
    savedInspectorOpen = current.inspectorOpen
    store.setState({ sidebarOpen: false, inspectorOpen: false })
    syncFullscreenUi(true)
    if (typeof root.requestFullscreen === 'function' && !document.fullscreenElement) {
      try {
        await root.requestFullscreen()
      } catch {
        // Fallback automático para modo expandido sem painéis caso navegador/iframe bloqueie a API nativa
      }
    }
  }

  const exitFullscreen = async (): Promise<void> => {
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      try {
        await document.exitFullscreen()
      } catch {
        // Ignora erro se já saiu da tela cheia
      }
    }
    store.setState({
      sidebarOpen: savedSidebarOpen,
      inspectorOpen: savedInspectorOpen
    })
    syncFullscreenUi(false)
  }

  const handleToggleFullscreenClick = (): void => {
    if (isFullscreenActive) {
      void exitFullscreen()
    } else {
      void enterFullscreen()
    }
  }

  const handleFullscreenChange = (): void => {
    const nativeActive = document.fullscreenElement === root
    if (!nativeActive && isFullscreenActive) {
      store.setState({
        sidebarOpen: savedSidebarOpen,
        inspectorOpen: savedInspectorOpen
      })
      syncFullscreenUi(false)
    } else if (nativeActive && !isFullscreenActive) {
      syncFullscreenUi(true)
    }
  }

  const handleFullscreenEscape = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && isFullscreenActive && !document.fullscreenElement) {
      void exitFullscreen()
    }
  }

  document.addEventListener('fullscreenchange', handleFullscreenChange)
  document.addEventListener('keydown', handleFullscreenEscape)

  topbar.sidebarToggleButton.addEventListener('click', handleToggleSidebar)
  topbar.inspectorToggleButton.addEventListener('click', handleToggleInspector)
  topbar.fullscreenButton.addEventListener('click', handleToggleFullscreenClick)
  topbar.measureToggleButton.addEventListener('click', handleToggleMeasureClick)
  topbar.zoomToFitButton.addEventListener('click', handleZoomToFitClick)
  topbar.exportSvgButton.addEventListener('click', handleExportSvgClick)
  topbar.exportPngButton.addEventListener('click', handleExportPngClick)
  topbar.themeToggleButton.addEventListener('click', handleToggleThemeClick)
  topbar.openQrButton.addEventListener('click', handleOpenQrClick)
  topbar.openFileButton.addEventListener('click', handleOpenFileClick)
  viewport.emptyOpenFileButton.addEventListener('click', handleOpenFileClick)
  viewport.retryOpenFileButton.addEventListener('click', handleRetryOpenFileClick)
  viewport.reloadCanvasButton.addEventListener('click', handleReloadCanvasClick)
  viewport.openCurrentRevisionButton.addEventListener('click', handleOpenCurrentRevisionClick)
  topbar.fileInput.addEventListener('change', handleFileInputChange)
  viewport.dismissNoticeButton.addEventListener('click', handleDismissNotice)

  const unsubscribe = store.subscribe((state) => {
    const hasDocument = state.document !== null
    const isBusy = state.status === 'loading'

    workspace.classList.toggle('workspace--sidebar-collapsed', !state.sidebarOpen)
    workspace.classList.toggle('workspace--inspector-collapsed', !state.inspectorOpen)
    topbar.update(state)
    if (activeAppView === 'bim') {
      topbar.zoomToFitButton.disabled = false
      topbar.zoomToFitButton.title = 'Zoom to Fit — enquadrar modelo 3D BIM'
    }
    sidebar.update(state)
    viewport.update(state)
    propertiesPanel.setStateFlags({ hasDocument, isBusy })
    statusbar.update(state)
    if (state.activeRevision) {
      const r = state.activeRevision
      const esc = (v: string) =>
        v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      const statusBadgeClass =
        r.status === 'approved'
          ? 'rev-vigente-pill'
          : r.status === 'obsolete' || r.status === 'rejected'
            ? 'status-badge status-badge--danger'
            : 'status-badge status-badge--paused'
      viewerDownloadBtn.hidden = false
      viewerCreateAnnBtn.title = 'Criar Apontamento (M)'
      toolCrumbEl.innerHTML = `
        <span class="mono crumb-strong">${esc(r.obraCode)}</span>
        <span class="crumb-sep">•</span>
        <span>${esc(r.disciplineCode)}</span>
        <span class="crumb-sep">•</span>
        <span>${esc(r.documentCode)}</span>
        <span class="crumb-sep">•</span>
        <span class="mono crumb-strong">${esc(r.fileName)}</span>
        <span class="crumb-sep">•</span>
        <span class="mono crumb-rev">${esc(r.revLabel)}</span>
        <span class="${statusBadgeClass}">${esc(r.status.toUpperCase())}</span>
      `
    } else if (state.document) {
      const esc = (v: string) =>
        v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      viewerDownloadBtn.hidden = true
      viewerCreateAnnBtn.title = 'Apontamentos vinculados requerem uma revisão de obra'
      toolCrumbEl.innerHTML = `
        <span class="rev-standalone-pill">MODO VISUALIZAÇÃO AVULSA</span>
        <span class="mono crumb-strong">${esc(state.document.name)}</span>
        <span class="ext-badge">${esc(state.document.format.toUpperCase())}</span>
      `
    } else {
      viewerDownloadBtn.hidden = true
      viewerCreateAnnBtn.title = 'Apontamentos vinculados requerem uma revisão de obra'
      toolCrumbEl.innerHTML = `
        <span class="rev-standalone-pill">MODO VISUALIZAÇÃO AVULSA</span>
        <span>Nenhum arquivo carregado — Selecione ou arraste um projeto</span>
      `
    }
  })

  const dispose = (): void => {
    topbar.sidebarToggleButton.removeEventListener('click', handleToggleSidebar)
    topbar.inspectorToggleButton.removeEventListener('click', handleToggleInspector)
    topbar.fullscreenButton.removeEventListener('click', handleToggleFullscreenClick)
    document.removeEventListener('fullscreenchange', handleFullscreenChange)
    document.removeEventListener('keydown', handleFullscreenEscape)
    topbar.measureToggleButton.removeEventListener('click', handleToggleMeasureClick)
    topbar.zoomToFitButton.removeEventListener('click', handleZoomToFitClick)
    topbar.exportSvgButton.removeEventListener('click', handleExportSvgClick)
    topbar.exportPngButton.removeEventListener('click', handleExportPngClick)
    topbar.themeToggleButton.removeEventListener('click', handleToggleThemeClick)
    topbar.openQrButton.removeEventListener('click', handleOpenQrClick)
    topbar.openFileButton.removeEventListener('click', handleOpenFileClick)
    viewport.emptyOpenFileButton.removeEventListener('click', handleOpenFileClick)
    viewport.retryOpenFileButton.removeEventListener('click', handleRetryOpenFileClick)
    viewport.openCurrentRevisionButton.removeEventListener('click', handleOpenCurrentRevisionClick)
    for (const btn of inspectorTabButtons) {
      btn.removeEventListener('click', handleInspectorTabClick)
    }
    for (const btn of topbar.viewNavButtons) {
      btn.removeEventListener('click', handleViewNavClick)
    }
    topbar.logoutButton.removeEventListener('click', handleLogoutClick)
    topbar.fileInput.removeEventListener('change', handleFileInputChange)
    viewport.dismissNoticeButton.removeEventListener('click', handleDismissNotice)
    unsubscribe()
    loginView.dispose()
    phase2Workspace.dispose()
    sidebar.dispose()
    propertiesPanel.dispose()
    viewport.dispose()
    root.remove()
  }

  return {
    root,
    viewportElement: viewport.element,
    canvasContainer: viewport.canvasContainer,
    coordHud: viewport.coordHud,
    busyOverlay: viewport.busyOverlay,
    layersDock: sidebar.layersDock,
    quantityPanel: sidebar.quantityPanel,
    platformPanel: sidebar.platformPanel,
    phase2Workspace,
    setAppView,
    getAppView: () => activeAppView,
    setSidebarTab: sidebar.setActiveTab,
    setPendingCount: topbar.setPendingCount,
    setAdminVisible: topbar.setAdminVisible,
    setCurrentUser: topbar.setCurrentUser,
    showLoginScreen,
    hideLoginScreen,
    openIfcFileInBim: async (file, revisionContext) => {
      setAppView('bim')
      await phase2Workspace.openIfcFileInBim(file, revisionContext ?? null)
    },
    propertiesPanel,
    inspectorAnnotationsHost,
    setInspectorTab,
    statusbar,
    measureToggleButton: topbar.measureToggleButton,
    zoomToFitButton: topbar.zoomToFitButton,
    exportSvgButton: topbar.exportSvgButton,
    exportPngButton: topbar.exportPngButton,
    themeToggleButton: topbar.themeToggleButton,
    openFileButton: topbar.openFileButton,
    fileInput: topbar.fileInput,
    openFilePicker: handleOpenFileClick,
    dispose
  }
}
