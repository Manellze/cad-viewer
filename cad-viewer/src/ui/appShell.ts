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
import { clearViewerResumeSnapshot } from '../state/viewerResumeState'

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
  getActiveObraCode: () => string | null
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

  const isTouchViewport = (): boolean => window.matchMedia('(max-width: 1023px)').matches
  let activeCadSheet: 'none' | 'left' | 'right' = 'none'

  const setCadSheet = (sheet: 'none' | 'left' | 'right'): void => {
    activeCadSheet = sheet
    root.classList.toggle('is-cad-sheet-left', sheet === 'left')
    root.classList.toggle('is-cad-sheet-right', sheet === 'right')
    cadSheetBackdrop.hidden = sheet === 'none'
    cadTouchLayersBtn.classList.toggle('is-active', sheet === 'left')
    cadTouchAnnBtn.classList.toggle('is-active', sheet === 'right')
  }

  const handleToggleSidebar = (): void => {
    if (isTouchViewport()) {
      setCadSheet(activeCadSheet === 'left' ? 'none' : 'left')
      return
    }
    const { sidebarOpen } = store.getState()
    store.setState({ sidebarOpen: !sidebarOpen })
  }

  const handleToggleInspector = (): void => {
    if (isTouchViewport()) {
      setCadSheet(activeCadSheet === 'right' ? 'none' : 'right')
      return
    }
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

  // Cabeçalho mobile de Bottom Sheet para os painéis do Visualizador 2D (< 1024px)
  const leftSheetHandle = document.createElement('div')
  leftSheetHandle.className = 'mobile-sheet-bar'
  leftSheetHandle.innerHTML = `
    <span class="mobile-sheet-bar__pill" aria-hidden="true"></span>
    <div class="mobile-sheet-bar__row">
      <span class="mobile-sheet-bar__title">CAMADAS &amp; DOCUMENTO</span>
      <button type="button" class="mobile-sheet-bar__close" data-action="close-cad-sheet" aria-label="Fechar painel">×</button>
    </div>
  `
  sidebar.element.prepend(leftSheetHandle)

  const rightSheetHandle = document.createElement('div')
  rightSheetHandle.className = 'mobile-sheet-bar'
  rightSheetHandle.innerHTML = `
    <span class="mobile-sheet-bar__pill" aria-hidden="true"></span>
    <div class="mobile-sheet-bar__row">
      <span class="mobile-sheet-bar__title">PROPRIEDADES &amp; APONTAMENTOS</span>
      <button type="button" class="mobile-sheet-bar__close" data-action="close-cad-sheet" aria-label="Fechar painel">×</button>
    </div>
  `
  inspectorColumn.prepend(rightSheetHandle)

  const cadSheetBackdrop = document.createElement('div')
  cadSheetBackdrop.className = 'cad-sheet-backdrop'
  cadSheetBackdrop.hidden = true

  // Dock flutuante compacto de toque no rodapé do Visualizador 2D (< 1024px)
  const cadTouchDock = document.createElement('div')
  cadTouchDock.className = 'viewer-touch-dock p2-no-print'
  cadTouchDock.setAttribute('role', 'toolbar')
  cadTouchDock.setAttribute('aria-label', 'Ferramentas rápidas do visualizador')
  cadTouchDock.innerHTML = `
    <button type="button" class="viewer-touch-dock__btn" data-touch-cad="layers" aria-label="Camadas">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
        <polyline points="2 17 12 22 22 17"></polyline>
        <polyline points="2 12 12 17 22 12"></polyline>
      </svg>
      <span>Camadas</span>
    </button>
    <button type="button" class="viewer-touch-dock__btn" data-touch-cad="measure" aria-label="Medir">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M21.3 8.7 8.7 21.3c-1 1-2.5 1-3.4 0l-2.6-2.6c-1-1-1-2.5 0-3.4L15.3 2.7c1-1 2.5-1 3.4 0l2.6 2.6c1 1 1 2.5 0 3.4Z"></path>
        <path d="m7.5 10.5 2 2"></path>
        <path d="m10.5 7.5 2 2"></path>
        <path d="m13.5 4.5 2 2"></path>
      </svg>
      <span>Medir</span>
    </button>
    <button type="button" class="viewer-touch-dock__btn" data-touch-cad="annotations" aria-label="Apontamentos e Propriedades">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
      </svg>
      <span>Apont.</span>
    </button>
    <button type="button" class="viewer-touch-dock__btn" data-touch-cad="fit" aria-label="Enquadrar desenho">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <polyline points="15 3 21 3 21 9"></polyline>
        <polyline points="9 21 3 21 3 15"></polyline>
        <line x1="21" y1="3" x2="14" y2="10"></line>
        <line x1="3" y1="21" x2="10" y2="14"></line>
      </svg>
      <span>Ajustar</span>
    </button>
    <button type="button" class="viewer-touch-dock__btn" data-touch-cad="fullscreen" aria-label="Tela Cheia">
      <span data-role="cad-touch-fs-icon" aria-hidden="true">⛶</span>
      <span data-role="cad-touch-fs-label">Tela Cheia</span>
    </button>
  `
  const cadTouchLayersBtn = cadTouchDock.querySelector<HTMLButtonElement>('[data-touch-cad="layers"]')!
  const cadTouchMeasureBtn = cadTouchDock.querySelector<HTMLButtonElement>('[data-touch-cad="measure"]')!
  const cadTouchAnnBtn = cadTouchDock.querySelector<HTMLButtonElement>('[data-touch-cad="annotations"]')!
  const cadTouchFitBtn = cadTouchDock.querySelector<HTMLButtonElement>('[data-touch-cad="fit"]')!
  const cadTouchFsBtn = cadTouchDock.querySelector<HTMLButtonElement>('[data-touch-cad="fullscreen"]')!
  const cadTouchFsIcon = cadTouchDock.querySelector<HTMLSpanElement>('[data-role="cad-touch-fs-icon"]')!
  const cadTouchFsLabel = cadTouchDock.querySelector<HTMLSpanElement>('[data-role="cad-touch-fs-label"]')!

  const workspace = document.createElement('div')
  workspace.className = 'workspace'
  workspace.append(sidebar.element, viewport.element, inspectorColumn, cadSheetBackdrop, cadTouchDock)

  // Tab Bar inferior fixa para Mobile (< 768px) + Gaveta "Mais"
  let mobileProjectsFocus: 'obras' | 'pastas' = 'obras'
  let mobileMoreOpen = false

  const mobileSheetBackdrop = document.createElement('div')
  mobileSheetBackdrop.className = 'mobile-sheet-backdrop p2-no-print'
  mobileSheetBackdrop.hidden = true

  const mobileMoreSheet = document.createElement('div')
  mobileMoreSheet.className = 'mobile-more-sheet p2-no-print'
  mobileMoreSheet.setAttribute('role', 'dialog')
  mobileMoreSheet.setAttribute('aria-label', 'Mais módulos da plataforma')
  mobileMoreSheet.hidden = true
  mobileMoreSheet.innerHTML = `
    <div class="mobile-sheet-bar__pill" aria-hidden="true"></div>
    <div class="mobile-more-sheet__head">
      <span class="mobile-more-sheet__title">MÓDULOS DA PLATAFORMA</span>
      <button type="button" class="mobile-sheet-bar__close" data-action="close-mobile-more" aria-label="Fechar menu">×</button>
    </div>
    <div class="mobile-more-grid">
      <button type="button" class="mobile-more-tile" data-mobile-view="approvals">
        <span class="mobile-more-tile__icon" aria-hidden="true">✓</span>
        <span>Autorizações</span>
      </button>
      <button type="button" class="mobile-more-tile" data-mobile-view="schedules">
        <span class="mobile-more-tile__icon" aria-hidden="true">📅</span>
        <span>Entregas</span>
      </button>
      <button type="button" class="mobile-more-tile" data-mobile-view="budget">
        <span class="mobile-more-tile__icon" aria-hidden="true">🧮</span>
        <span>Orçamento</span>
      </button>
      <button type="button" class="mobile-more-tile" data-mobile-view="reports">
        <span class="mobile-more-tile__icon" aria-hidden="true">📊</span>
        <span>Relatórios</span>
      </button>
      <button type="button" class="mobile-more-tile" data-mobile-view="markups">
        <span class="mobile-more-tile__icon" aria-hidden="true">🖍</span>
        <span>Marcações</span>
      </button>
      <button type="button" class="mobile-more-tile" data-mobile-view="viewer">
        <span class="mobile-more-tile__icon" aria-hidden="true">📐</span>
        <span>Visualizador</span>
      </button>
      <button type="button" class="mobile-more-tile" data-mobile-view="users" data-role="mobile-nav-admin" hidden>
        <span class="mobile-more-tile__icon" aria-hidden="true">⚙</span>
        <span>Administração</span>
      </button>
    </div>
    <div class="mobile-more-footer" data-role="mobile-more-user-bar" hidden>
      <div class="mobile-more-user">
        <strong class="mobile-more-user__name" data-role="mobile-user-name">—</strong>
        <span class="mobile-more-user__role" data-role="mobile-user-role">—</span>
      </div>
      <button type="button" class="mobile-more-logout-btn" data-action="mobile-logout">Sair</button>
    </div>
  `
  const mobileAdminTileBtn = mobileMoreSheet.querySelector<HTMLButtonElement>('[data-role="mobile-nav-admin"]')!
  const mobileMoreTiles = Array.from(mobileMoreSheet.querySelectorAll<HTMLButtonElement>('[data-mobile-view]'))
  const mobileMoreUserBar = mobileMoreSheet.querySelector<HTMLDivElement>('[data-role="mobile-more-user-bar"]')!
  const mobileUserNameEl = mobileMoreSheet.querySelector<HTMLElement>('[data-role="mobile-user-name"]')!
  const mobileUserRoleEl = mobileMoreSheet.querySelector<HTMLElement>('[data-role="mobile-user-role"]')!
  const mobileLogoutBtn = mobileMoreSheet.querySelector<HTMLButtonElement>('[data-action="mobile-logout"]')!

  const mobileTabBar = document.createElement('nav')
  mobileTabBar.className = 'mobile-tab-bar p2-no-print'
  mobileTabBar.dataset.role = 'mobile-tab-bar'
  mobileTabBar.setAttribute('aria-label', 'Navegação principal mobile')
  mobileTabBar.innerHTML = `
    <button type="button" class="mobile-tab-bar__btn" data-mobile-tab="obras" aria-label="Obras">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
        <path d="M3 21h18"></path>
        <path d="M5 21V7l8-4v18"></path>
        <path d="M19 21V11l-6-4"></path>
      </svg>
      <span>Obras</span>
    </button>
    <button type="button" class="mobile-tab-bar__btn" data-mobile-tab="pastas" aria-label="Pastas">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
        <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"></path>
      </svg>
      <span>Pastas</span>
    </button>
    <button type="button" class="mobile-tab-bar__btn" data-mobile-tab="inbox" aria-label="Pendências">
      <span class="mobile-tab-bar__icon-wrap">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
          <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
        </svg>
        <span class="mobile-tab-badge" data-role="mobile-inbox-badge" hidden>0</span>
      </span>
      <span>Pendências</span>
    </button>
    <button type="button" class="mobile-tab-bar__btn" data-mobile-tab="kanban" aria-label="Kanban">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
        <rect x="3" y="3" width="5" height="18" rx="1"></rect>
        <rect x="10" y="3" width="5" height="12" rx="1"></rect>
        <rect x="17" y="3" width="4" height="16" rx="1"></rect>
      </svg>
      <span>Kanban</span>
    </button>
    <button type="button" class="mobile-tab-bar__btn" data-mobile-tab="more" aria-expanded="false" aria-label="Mais módulos">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="5" cy="12" r="1.5"></circle>
        <circle cx="12" cy="12" r="1.5"></circle>
        <circle cx="19" cy="12" r="1.5"></circle>
      </svg>
      <span>Mais</span>
    </button>
  `
  const mobileTabButtons = Array.from(mobileTabBar.querySelectorAll<HTMLButtonElement>('[data-mobile-tab]'))
  const mobileInboxBadgeEl = mobileTabBar.querySelector<HTMLSpanElement>('[data-role="mobile-inbox-badge"]')!
  const mobileMoreTabBtn = mobileTabBar.querySelector<HTMLButtonElement>('[data-mobile-tab="more"]')!

  const MORE_VIEWS = new Set<AppViewMode>([
    'approvals',
    'schedules',
    'budget',
    'reports',
    'markups',
    'viewer',
    'users'
  ])

  const setMobileMoreOpen = (open: boolean): void => {
    mobileMoreOpen = open
    mobileMoreSheet.hidden = !open
    mobileSheetBackdrop.hidden = !open
    mobileMoreTabBtn.setAttribute('aria-expanded', String(open))
    mobileMoreTabBtn.classList.toggle('is-open', open)
  }

  const syncMobileTabState = (view: AppViewMode): void => {
    for (const btn of mobileTabButtons) {
      const tab = btn.dataset.mobileTab
      let active = false
      if (tab === 'obras') active = view === 'projects' && mobileProjectsFocus === 'obras'
      else if (tab === 'pastas') active = view === 'projects' && mobileProjectsFocus === 'pastas'
      else if (tab === 'inbox') active = view === 'inbox'
      else if (tab === 'kanban') active = view === 'kanban'
      else if (tab === 'more') active = MORE_VIEWS.has(view)
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-current', active ? 'page' : 'false')
    }
    for (const tile of mobileMoreTiles) {
      tile.classList.toggle('is-active', tile.dataset.mobileView === view)
    }
  }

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
      mobileTabBar.hidden = true
      setMobileMoreOpen(false)
      setCadSheet('none')
      return
    }
    topbar.element.hidden = false
    statusbar.element.hidden = false
    root.classList.toggle('is-bim-active', view === 'bim')
    const isViewer = view === 'viewer'
    const isImmersiveTool = isViewer || view === 'bim' || view === 'compare'
    root.classList.toggle('is-viewer-active', isViewer)
    mobileTabBar.hidden = isImmersiveTool
    if (isImmersiveTool) {
      setMobileMoreOpen(false)
    }
    if (!isViewer) {
      setCadSheet('none')
    }
    toolHeader.hidden = !isViewer
    workspace.hidden = !isViewer
    statusbar.setMode(isViewer ? 'viewer' : 'management')
    syncMobileTabState(view)
    if (view === 'bim') {
      topbar.zoomToFitButton.disabled = false
      topbar.zoomToFitButton.title = 'Zoom to Fit — enquadrar modelo 3D BIM'
    }
  }

  let activeAppView: AppViewMode = 'projects'
  let activeObraCode: string | null = null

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
    clearViewerResumeSnapshot()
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
      const lowerCtx = context.fileName.toLowerCase()
      const isBim3d =
        lowerCtx.endsWith('.ifc') || lowerCtx.endsWith('.glb') || lowerCtx.endsWith('.gltf')
      if (!isBim3d) {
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
      mobileInboxBadgeEl.hidden = count <= 0
      mobileInboxBadgeEl.textContent = count > 99 ? '99+' : String(count)
    },
    onRequestLogin: () => {
      showLoginScreen()
    },
    onStatusMessage: options.onPlatformStatusMessage,
    showBusy: (title, detail, meta) => {
      const progress = {
        stage: meta?.stage ?? 'read-file',
        message: detail ?? title,
        percentage: meta?.percentage ?? null
      }
      if (viewport.busyOverlay.isVisible()) {
        viewport.busyOverlay.update(progress)
      } else {
        viewport.busyOverlay.show(
          { name: title, sizeBytes: meta?.sizeBytes ?? 0 },
          progress
        )
      }
    },
    hideBusy: () => {
      viewport.busyOverlay.hide()
    },
    onToggleFullscreen: () => {
      handleToggleFullscreenClick()
    },
    onExitFullscreen: () => {
      if (isFullscreenActive) {
        void exitFullscreen()
      }
    },
    onViewChanged: (view) => {
      root.classList.toggle('is-bim-active', view === 'bim')
      mobileTabBar.hidden = view === 'viewer' || view === 'bim' || view === 'compare'
    },
    onActiveObraChange: (obra) => {
      activeObraCode = obra?.code ?? null
      topbar.setActiveObraCode(activeObraCode)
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
    setMobileMoreOpen(false)
    void options.onLogout?.()
  }
  topbar.logoutButton.addEventListener('click', handleLogoutClick)
  mobileLogoutBtn.addEventListener('click', handleLogoutClick)

  root.append(
    loginView.element,
    topbar.element,
    toolHeader,
    workspace,
    phase2Workspace.element,
    statusbar.element,
    mobileSheetBackdrop,
    mobileMoreSheet,
    mobileTabBar,
    viewport.busyOverlay.element
  )
  applyShellVisibility(activeAppView)
  mountTarget.replaceChildren(root)

  // Eventos da Tab Bar Mobile e Gaveta "Mais"
  const handleMobileTabClick = (event: MouseEvent): void => {
    const btn = event.currentTarget as HTMLButtonElement | null
    const tab = btn?.dataset.mobileTab
    if (!tab) return
    if (tab === 'more') {
      setMobileMoreOpen(!mobileMoreOpen)
      return
    }
    setMobileMoreOpen(false)
    if (tab === 'obras') {
      mobileProjectsFocus = 'obras'
      setAppView('projects')
      window.requestAnimationFrame(() => {
        const obrasCol = phase2Workspace.element.querySelector<HTMLElement>('.md-obras-col')
        obrasCol?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
      return
    }
    if (tab === 'pastas') {
      mobileProjectsFocus = 'pastas'
      setAppView('projects')
      window.requestAnimationFrame(() => {
        const filesEl = phase2Workspace.element.querySelector<HTMLElement>('[data-role="pm-level-files"]:not([hidden])')
        const foldersEl = phase2Workspace.element.querySelector<HTMLElement>('[data-role="pm-level-folders"]')
        ;(filesEl ?? foldersEl)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
      return
    }
    if (tab === 'inbox' || tab === 'kanban') {
      setAppView(tab)
    }
  }
  for (const btn of mobileTabButtons) {
    btn.addEventListener('click', handleMobileTabClick)
  }

  const handleMobileMoreTileClick = (event: MouseEvent): void => {
    const btn = event.currentTarget as HTMLButtonElement | null
    const nextView = btn?.dataset.mobileView as AppViewMode | undefined
    if (!nextView) return
    setMobileMoreOpen(false)
    setAppView(nextView)
  }
  for (const tile of mobileMoreTiles) {
    tile.addEventListener('click', handleMobileMoreTileClick)
  }

  const closeMobileMoreBtn = mobileMoreSheet.querySelector<HTMLButtonElement>('[data-action="close-mobile-more"]')
  const handleCloseMobileMore = (): void => setMobileMoreOpen(false)
  closeMobileMoreBtn?.addEventListener('click', handleCloseMobileMore)
  mobileSheetBackdrop.addEventListener('click', handleCloseMobileMore)

  const handleMobileFocusPastas = (): void => {
    mobileProjectsFocus = 'pastas'
    syncMobileTabState(activeAppView)
  }
  phase2Workspace.element.addEventListener('ac:mobile-focus-pastas', handleMobileFocusPastas)

  // Eventos do Dock de Toque e Bottom Sheets do Visualizador 2D CAD (< 1024px)
  const handleCloseCadSheet = (): void => setCadSheet('none')
  cadSheetBackdrop.addEventListener('click', handleCloseCadSheet)
  leftSheetHandle
    .querySelector<HTMLButtonElement>('[data-action="close-cad-sheet"]')
    ?.addEventListener('click', handleCloseCadSheet)
  rightSheetHandle
    .querySelector<HTMLButtonElement>('[data-action="close-cad-sheet"]')
    ?.addEventListener('click', handleCloseCadSheet)

  cadTouchLayersBtn.addEventListener('click', () => {
    sidebar.setActiveTab('layers')
    setCadSheet(activeCadSheet === 'left' ? 'none' : 'left')
  })
  cadTouchMeasureBtn.addEventListener('click', () => {
    setCadSheet('none')
    options.onToggleMeasure?.()
  })
  cadTouchAnnBtn.addEventListener('click', () => {
    setInspectorTab('annotations')
    setCadSheet(activeCadSheet === 'right' ? 'none' : 'right')
  })
  cadTouchFitBtn.addEventListener('click', () => {
    options.onZoomToFit?.()
  })
  cadTouchFsBtn.addEventListener('click', () => {
    setCadSheet('none')
    handleToggleFullscreenClick()
  })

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
    cadTouchFsBtn.classList.toggle('is-active', active)
    cadTouchFsIcon.textContent = active ? '🗗' : '⛶'
    cadTouchFsLabel.textContent = active ? 'Sair' : 'Tela Cheia'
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
    if (e.key === 'Escape') {
      if (mobileMoreOpen) {
        setMobileMoreOpen(false)
        return
      }
      if (activeCadSheet !== 'none') {
        setCadSheet('none')
        return
      }
      if (isFullscreenActive && !document.fullscreenElement) {
        void exitFullscreen()
      }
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
  topbar.mobileQrButton.addEventListener('click', handleOpenQrClick)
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
    cadTouchMeasureBtn.classList.toggle('is-active', state.activeTool === 'measure')
    cadTouchMeasureBtn.disabled = !hasDocument || isBusy
    cadTouchFitBtn.disabled = !hasDocument || isBusy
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
    topbar.mobileQrButton.removeEventListener('click', handleOpenQrClick)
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
    for (const btn of mobileTabButtons) {
      btn.removeEventListener('click', handleMobileTabClick)
    }
    for (const tile of mobileMoreTiles) {
      tile.removeEventListener('click', handleMobileMoreTileClick)
    }
    closeMobileMoreBtn?.removeEventListener('click', handleCloseMobileMore)
    mobileSheetBackdrop.removeEventListener('click', handleCloseMobileMore)
    phase2Workspace.element.removeEventListener('ac:mobile-focus-pastas', handleMobileFocusPastas)
    cadSheetBackdrop.removeEventListener('click', handleCloseCadSheet)
    topbar.logoutButton.removeEventListener('click', handleLogoutClick)
    mobileLogoutBtn.removeEventListener('click', handleLogoutClick)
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
    setPendingCount: (count: number) => {
      topbar.setPendingCount(count)
      mobileInboxBadgeEl.hidden = count <= 0
      mobileInboxBadgeEl.textContent = count > 99 ? '99+' : String(count)
    },
    setAdminVisible: (visible: boolean) => {
      topbar.setAdminVisible(visible)
      mobileAdminTileBtn.hidden = !visible
    },
    setCurrentUser: (user: PlatformUser | null) => {
      topbar.setCurrentUser(user)
      if (!user) {
        mobileMoreUserBar.hidden = true
        mobileUserNameEl.textContent = '—'
        mobileUserRoleEl.textContent = '—'
        return
      }
      mobileMoreUserBar.hidden = false
      mobileUserNameEl.textContent = user.name
      mobileUserRoleEl.textContent = user.role
    },
    getActiveObraCode: () => activeObraCode,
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
