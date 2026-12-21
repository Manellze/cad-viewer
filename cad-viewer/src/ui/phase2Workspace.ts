import { ApiError } from '../api/client'
import {
  listDisciplines,
  listDocuments,
  listObraMembers,
  listObras,
  type DisciplineItem,
  type DocumentItem,
  type ObraItem,
  type ObraMemberItem
} from '../api/revisionsApi'
import type { ActiveRevisionContext } from '../api/revisionsApi'
import { can } from '../auth/permissions'
import { createAdminView } from './adminView'
import { createApprovalsQueueView } from './approvalsQueueView'
import type { BimCameraPersistState } from '../bim/bimViewer'
import { createBimView } from './bimView'
import { createCompareView } from './compareView'
import { createExecutiveBudgetView } from './executiveBudgetView'
import { createKanbanView } from './kanbanView'
import { createMarkupEditorView } from './markupEditorView'
import {
  createMyAnnotationsView,
  type AnnotationFocusTarget
} from './myAnnotationsView'
import { createProjectManagementView } from './projectManagementView'
import { createReportsView } from './reportsView'
import { createSchedulesView } from './schedulesView'

export type AppViewMode =
  | 'projects'
  | 'approvals'
  | 'budget'
  | 'viewer'
  | 'kanban'
  | 'schedules'
  | 'reports'
  | 'compare'
  | 'bim'
  | 'inbox'
  | 'users'
  | 'markups'

export interface Phase2WorkspaceOptions {
  onOpenRevisionInViewer: (documentId: string, revisionId: string) => void
  onOpenRevisionContext?: (context: ActiveRevisionContext) => void | Promise<void>
  onOpenQr?: (context: ActiveRevisionContext) => void
  onNavigateView?: (view: AppViewMode) => void
  onOpenAnnotationTarget?: (target: AnnotationFocusTarget) => void
  onPendingCountChange?: (count: number) => void
  onRequestLogin: () => void
  onToggleFullscreen?: () => void
  onExitFullscreen?: () => void
  onViewChanged?: (view: AppViewMode) => void
  onActiveObraChange?: (obra: ObraItem | null) => void
  onStatusMessage?: (message: string) => void
  showBusy?: (
    title: string,
    detail?: string,
    meta?: {
      stage?: 'init-wasm' | 'read-file' | 'parse-convert' | 'render' | 'complete'
      percentage?: number | null
      sizeBytes?: number
    }
  ) => void
  hideBusy?: () => void
}

export interface Phase2WorkspaceController {
  element: HTMLElement
  setView: (view: AppViewMode) => Promise<void>
  setAuthenticated: (authenticated: boolean) => void
  openIfcFileInBim: (file: File, revisionContext?: ActiveRevisionContext | null) => Promise<void>
  applyBimCameraSnapshot: (layerName: string | null | undefined) => boolean
  restoreBimCameraState: (state: BimCameraPersistState) => void
  setBimTheme: (theme: 'dark' | 'light') => void
  setBimPerformanceMode: (highPerformance: boolean) => void
  zoomToFitBim: () => void
  openComparePreset: (preset: {
    obraId?: string | null
    documentId?: string | null
    baseRevisionId?: string | null
    targetRevisionId?: string | null
  }) => Promise<void>
  dispose: () => void
}

export function createPhase2Workspace(
  options: Phase2WorkspaceOptions
): Phase2WorkspaceController {
  const host = document.createElement('div')
  host.className = 'p2-workspace'
  host.dataset.role = 'phase2-workspace'
  host.hidden = true

  host.innerHTML = `
    <div class="p2-header p2-no-print" data-role="p2-header">
      <div class="p2-header__left">
        <label class="p2-obra-picker">
          <span>Obra</span>
          <select class="platform-select" data-role="p2-obra-select" aria-label="Selecionar obra"></select>
        </label>
        <button type="button" class="btn btn--primary platform-submit-btn" data-action="p2-new-obra" hidden>+ Nova Obra</button>
        <button type="button" class="layers-dock__btn" data-action="p2-refresh">Atualizar</button>
      </div>
      <div class="p2-header__right">
        <span class="p2-header__hint" data-role="p2-section-label">Kanban Canteiro ↔ Escritório</span>
      </div>
    </div>

    <div class="p2-unauth" data-role="p2-unauth" hidden>
      <div class="empty-card">
        <h2 class="empty-card__title">Sessão encerrada</h2>
        <p class="empty-card__desc">
          Faça login na tela inicial para acessar a Gestão de Projetos, Kanban, Entregas e Relatórios.
        </p>
        <button type="button" class="btn btn--primary" data-action="p2-go-login">
          Ir para Tela de Login
        </button>
      </div>
    </div>

    <p class="platform-error p2-workspace__error" data-role="p2-error" hidden></p>
    <div class="p2-content" data-role="p2-content"></div>
  `

  const p2HeaderEl = host.querySelector<HTMLDivElement>('[data-role="p2-header"]')!
  const obraSelect = host.querySelector<HTMLSelectElement>('[data-role="p2-obra-select"]')!
  const newObraTopBtn = host.querySelector<HTMLButtonElement>('[data-action="p2-new-obra"]')!
  const refreshBtn = host.querySelector<HTMLButtonElement>('[data-action="p2-refresh"]')!
  const sectionLabel = host.querySelector<HTMLSpanElement>('[data-role="p2-section-label"]')!
  const unauthEl = host.querySelector<HTMLDivElement>('[data-role="p2-unauth"]')!
  const goLoginBtn = host.querySelector<HTMLButtonElement>('[data-action="p2-go-login"]')!
  const errorEl = host.querySelector<HTMLParagraphElement>('[data-role="p2-error"]')!
  const contentEl = host.querySelector<HTMLDivElement>('[data-role="p2-content"]')!

  const kanbanView = createKanbanView({
    onOpenRevision: options.onOpenRevisionInViewer,
    onOpenAnnotationTarget: options.onOpenAnnotationTarget,
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
        emitActiveObra()
        void loadActiveSubView()
      }
    },
    onBoardMutated: () => {
      if (isAuthenticated) {
        void inboxView.load(obras)
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const inboxView = createMyAnnotationsView({
    onOpenInDrawing: (target) => {
      options.onOpenAnnotationTarget?.(target)
    },
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
      }
    },
    onPendingCountChange: options.onPendingCountChange,
    onStatusMessage: options.onStatusMessage
  })
  const adminView = createAdminView({
    onObrasMutated: async () => {
      await loadObrasAndDisciplines()
    },
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const approvalsView = createApprovalsQueueView({
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const executiveBudgetView = createExecutiveBudgetView({
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const projectsView = createProjectManagementView({
    onOpenInTool: async (context) => {
      if (options.onOpenRevisionContext) {
        await options.onOpenRevisionContext(context)
      } else {
        options.onOpenRevisionInViewer(context.documentId, context.revisionId)
      }
    },
    onOpenQr: (context) => {
      options.onOpenQr?.(context)
    },
    onOpenCompare: () => {
      options.onNavigateView?.('compare')
    },
    onNavigateView: (v) => {
      options.onNavigateView?.(v)
    },
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
        emitActiveObra()
      }
    },
    onObraCreated: async (newObraId) => {
      await loadObrasAndDisciplines()
      if (obras.some((o) => o.id === newObraId)) {
        obraSelect.value = newObraId
        await loadActiveSubView()
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const schedulesView = createSchedulesView({
    onOpenRevision: options.onOpenRevisionInViewer,
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
        void loadActiveSubView()
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const reportsView = createReportsView({
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
        void loadActiveSubView()
      }
    },
    onStatusMessage: options.onStatusMessage
  })
  const compareHost = document.createElement('div')
  compareHost.className = 'p2-compare-host p2-compare-host--compare'
  compareHost.hidden = true
  const compareView = createCompareView({
    container: compareHost,
    showBusy: (title, detail) => {
      options.showBusy?.(title, detail)
    },
    hideBusy: () => {
      options.hideBusy?.()
    }
  })

  const bimHost = document.createElement('div')
  bimHost.className = 'p2-compare-host p2-compare-host--bim'
  bimHost.hidden = true
  const bimView = createBimView({
    container: bimHost,
    showBusy: (title, detail, meta) => {
      options.showBusy?.(title, detail, meta)
    },
    hideBusy: () => {
      options.hideBusy?.()
    },
    onBackToProjects: () => {
      if (window.location.pathname.startsWith('/viewer')) {
        window.location.assign('/')
        return
      }
      options.onNavigateView?.('projects')
    },
    onToggleFullscreen: options.onToggleFullscreen,
    onExitFullscreen: options.onExitFullscreen,
    onStatusMessage: options.onStatusMessage
  })

  const markupEditorView = createMarkupEditorView({
    onSelectObra: (obraId) => {
      if (obras.some((o) => o.id === obraId)) {
        obraSelect.value = obraId
        void loadActiveSubView()
      }
    },
    onStatusMessage: options.onStatusMessage
  })

  kanbanView.element.hidden = true
  schedulesView.element.hidden = true
  reportsView.element.hidden = true
  inboxView.element.hidden = true
  adminView.element.hidden = true
  projectsView.element.hidden = true
  approvalsView.element.hidden = true
  executiveBudgetView.element.hidden = true
  markupEditorView.element.hidden = true
  contentEl.append(
    projectsView.element,
    approvalsView.element,
    executiveBudgetView.element,
    kanbanView.element,
    schedulesView.element,
    reportsView.element,
    markupEditorView.element,
    compareHost,
    bimHost,
    inboxView.element,
    adminView.element
  )

  let currentView: AppViewMode = 'viewer'
  let isAuthenticated = false
  let obras: ObraItem[] = []
  let disciplines: DisciplineItem[] = []
  let members: ObraMemberItem[] = []
  let documents: DocumentItem[] = []

  const emitActiveObra = (): void => {
    const active = obras.find((o) => o.id === obraSelect.value) ?? obras[0] ?? null
    options.onActiveObraChange?.(active)
  }

  const SECTION_TITLES: Record<Exclude<AppViewMode, 'viewer'>, string> = {
    projects: 'Obras e Pastas — Gestão de Projetos e Revisões',
    approvals: 'Fluxo de Autorização — Fila de Engenheiros',
    budget: 'Orçamento Executivo BIM / CAD (Ambiente e Etapas)',
    kanban: 'Kanban Canteiro ↔ Escritório',
    schedules: 'Programação de Entregas dos Projetistas',
    reports: 'Relatórios Consolidados de Projetos em Obra',
    compare: 'Comparativo de Revisões (CAD / PDF)',
    bim: 'Visualizador BIM / IFC & Orçamento IA',
    inbox: 'Meus Apontamentos e Pendências (@Menções)',
    users: 'Administração — Obras, Usuários, Permissões, Alçadas e Auditoria',
    markups: 'Editor de Marcações em Imagem e PDF'
  }

  const loadActiveSubView = async (): Promise<void> => {
    if (currentView === 'viewer') return
    if (currentView === 'compare') {
      const obraId = isAuthenticated ? obraSelect.value || null : null
      const obraObj = obras.find((o) => o.id === obraId)
      compareView.setObraContext(
        obraId,
        obraObj ? `${obraObj.code} — ${obraObj.name}` : ''
      )
      return
    }
    if (currentView === 'bim') {
      const obraId = isAuthenticated ? obraSelect.value || null : null
      const obraObj = obras.find((o) => o.id === obraId)
      let loadedDocs: DocumentItem[] = []
      if (obraId) {
        loadedDocs = await listDocuments(obraId).catch(() => [] as DocumentItem[])
      }
      bimView.setContext({
        obraId,
        obraLabel: obraObj ? `${obraObj.code} — ${obraObj.name}` : '',
        disciplines,
        documents: loadedDocs
      })
      return
    }
    if (!isAuthenticated) return
    if (currentView === 'projects') {
      await projectsView.load({
        obraId: obraSelect.value || null,
        obras,
        disciplines
      })
      return
    }
    if (currentView === 'approvals') {
      await approvalsView.load({
        obraId: obraSelect.value || null,
        obras
      })
      return
    }
    if (currentView === 'budget') {
      const obraId = obraSelect.value || null
      const obraObj = obras.find((o) => o.id === obraId)
      executiveBudgetView.load({
        obraId,
        obraLabel: obraObj ? `${obraObj.code} — ${obraObj.name}` : '',
        obras
      })
      return
    }
    if (currentView === 'inbox') {
      await inboxView.load(obras)
      return
    }
    if (currentView === 'markups') {
      await markupEditorView.load(obraSelect.value || null, obras)
      return
    }
    if (currentView === 'users') {
      if (!can('manage_users')) {
        errorEl.hidden = false
        errorEl.textContent = 'Acesso restrito ao perfil Administrador.'
        return
      }
      await adminView.load()
      return
    }
    const obraId = obraSelect.value
    if (!obraId) return

    try {
      errorEl.hidden = true
      const [loadedMembers, loadedDocs] = await Promise.all([
        listObraMembers(obraId).catch(() => [] as ObraMemberItem[]),
        listDocuments(obraId).catch(() => [] as DocumentItem[])
      ])
      members = loadedMembers
      documents = loadedDocs

      if (currentView === 'kanban') {
        await kanbanView.load({ obraId, obras, disciplines, members, documents })
      } else if (currentView === 'schedules') {
        await schedulesView.load({ obraId, obras, disciplines, members, documents })
      } else if (currentView === 'reports') {
        await reportsView.load({ obraId, obras, disciplines })
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      errorEl.hidden = false
      errorEl.textContent =
        err instanceof Error ? err.message : 'Falha ao carregar dados da Fase 2.'
    }
  }

  const loadObrasAndDisciplines = async (): Promise<void> => {
    if (!isAuthenticated) return
    try {
      errorEl.hidden = true
      const [loadedObras, loadedDiscs] = await Promise.all([listObras(), listDisciplines()])
      obras = loadedObras
      disciplines = loadedDiscs
      const prevObra = obraSelect.value
      obraSelect.innerHTML =
        obras.length > 0
          ? obras.map((o) => `<option value="${o.id}">${o.code} — ${o.name}</option>`).join('')
          : '<option value="">Nenhuma obra vinculada</option>'
      if (prevObra && obras.some((o) => o.id === prevObra)) {
        obraSelect.value = prevObra
      }
      emitActiveObra()
      await loadActiveSubView()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      errorEl.hidden = false
      errorEl.textContent = err instanceof Error ? err.message : 'Falha ao carregar obras.'
    }
  }

  const syncVisibility = (): void => {
    if (currentView === 'viewer') {
      host.hidden = true
      return
    }
    host.hidden = false

    sectionLabel.textContent = SECTION_TITLES[currentView]
    p2HeaderEl.hidden =
      currentView === 'projects' ||
      currentView === 'approvals' ||
      currentView === 'inbox' ||
      currentView === 'kanban' ||
      currentView === 'schedules' ||
      currentView === 'budget' ||
      currentView === 'reports' ||
      currentView === 'markups' ||
      currentView === 'users'
    const allowAnonymous = currentView === 'compare' || currentView === 'bim'
    unauthEl.hidden = isAuthenticated || allowAnonymous
    contentEl.hidden = !isAuthenticated && !allowAnonymous
    projectsView.element.hidden = !isAuthenticated || currentView !== 'projects'
    approvalsView.element.hidden = !isAuthenticated || currentView !== 'approvals'
    executiveBudgetView.element.hidden = !isAuthenticated || currentView !== 'budget'
    const canCreateObra =
      isAuthenticated &&
      (can('manage_obras') || can('create_document') || obras.length === 0)
    newObraTopBtn.hidden = currentView !== 'projects' || !canCreateObra
    kanbanView.element.hidden = !isAuthenticated || currentView !== 'kanban'
    schedulesView.element.hidden = !isAuthenticated || currentView !== 'schedules'
    reportsView.element.hidden = !isAuthenticated || currentView !== 'reports'
    markupEditorView.element.hidden = !isAuthenticated || currentView !== 'markups'
    compareHost.hidden = currentView !== 'compare'
    bimHost.hidden = currentView !== 'bim'
    inboxView.element.hidden = !isAuthenticated || currentView !== 'inbox'
    adminView.element.hidden = !isAuthenticated || !can('manage_users') || currentView !== 'users'
  }

  const setView = async (view: AppViewMode): Promise<void> => {
    currentView = view
    syncVisibility()
    if (view === 'compare' || view === 'bim') {
      if (isAuthenticated && obras.length === 0) {
        await loadObrasAndDisciplines()
      } else {
        await loadActiveSubView()
      }
      return
    }
    if (view !== 'viewer' && isAuthenticated) {
      if (obras.length === 0) {
        await loadObrasAndDisciplines()
      } else {
        await loadActiveSubView()
      }
    }
  }

  const setAuthenticated = (authenticated: boolean): void => {
    isAuthenticated = authenticated
    if (!authenticated) {
      obras = []
      disciplines = []
      members = []
      documents = []
      projectsView.clear()
      approvalsView.clear()
      executiveBudgetView.clear()
      kanbanView.clear()
      schedulesView.clear()
      reportsView.clear()
      markupEditorView.clear()
      inboxView.clear()
      adminView.clear()
      options.onPendingCountChange?.(0)
      options.onActiveObraChange?.(null)
      compareView.setObraContext(null, '')
      bimView.setContext({ obraId: null, obraLabel: '', disciplines: [], documents: [] })
    }
    syncVisibility()
    if (authenticated) {
      if (currentView !== 'viewer') {
        void loadObrasAndDisciplines()
      } else {
        void compareView.refresh()
      }
    }
  }

  const onObraChange = (): void => {
    emitActiveObra()
    void loadActiveSubView()
  }
  const onNewObraTopClick = (): void => {
    projectsView.openNewObraModal()
  }
  const onRefreshClick = (): void => {
    void loadObrasAndDisciplines()
  }

  obraSelect.addEventListener('change', onObraChange)
  newObraTopBtn.addEventListener('click', onNewObraTopClick)
  refreshBtn.addEventListener('click', onRefreshClick)
  goLoginBtn.addEventListener('click', options.onRequestLogin)

  return {
    element: host,
    setView,
    setAuthenticated,
    openIfcFileInBim: async (file: File, revisionContext?: ActiveRevisionContext | null) => {
      await setView('bim')
      options.onViewChanged?.('bim')
      await bimView.loadIfcFile(file, revisionContext ?? null)
    },
    applyBimCameraSnapshot: (layerName) => bimView.applyCameraSnapshotFromLayerName(layerName),
    restoreBimCameraState: (state) => bimView.restoreCameraState(state),
    setBimTheme: (theme: 'dark' | 'light') => {
      bimView.setCanvasTheme(theme)
    },
    setBimPerformanceMode: (highPerformance: boolean) => {
      bimView.setPerformanceMode(highPerformance)
    },
    zoomToFitBim: () => {
      bimView.zoomToFit()
    },
    openComparePreset: async (preset) => {
      currentView = 'compare'
      syncVisibility()
      if (isAuthenticated && obras.length === 0) {
        await loadObrasAndDisciplines()
      }
      if (preset.obraId && obras.some((o) => o.id === preset.obraId)) {
        obraSelect.value = preset.obraId
      }
      const resolvedObraId = preset.obraId || obraSelect.value || null
      const obraObj = obras.find((o) => o.id === resolvedObraId)
      compareView.setObraContext(
        resolvedObraId,
        obraObj ? `${obraObj.code} — ${obraObj.name}` : ''
      )
      await compareView.openPreset({
        obraId: resolvedObraId,
        documentId: preset.documentId,
        baseRevisionId: preset.baseRevisionId,
        targetRevisionId: preset.targetRevisionId
      })
    },
    dispose: () => {
      obraSelect.removeEventListener('change', onObraChange)
      newObraTopBtn.removeEventListener('click', onNewObraTopClick)
      refreshBtn.removeEventListener('click', onRefreshClick)
      goLoginBtn.removeEventListener('click', options.onRequestLogin)
      projectsView.dispose()
      approvalsView.dispose()
      executiveBudgetView.dispose()
      kanbanView.dispose()
      schedulesView.dispose()
      reportsView.dispose()
      inboxView.dispose()
      adminView.dispose()
      compareView.destroy()
      bimView.dispose()
      host.remove()
    }
  }
}
