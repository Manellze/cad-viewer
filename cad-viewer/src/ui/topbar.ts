import { formatRevisionStatusLabel, type PlatformUser } from '../api/revisionsApi'
import { CAD_FILE_INPUT_ACCEPT } from '../cad/fileValidation'
import type { AppState } from '../state/appState'
import {
  formatMaxFileLimitLabel,
  getPerformanceSettings,
  updatePerformanceSettings,
  type MaxFileSizeMb,
  type RenderProfileMode
} from '../state/performanceSettings'
import { createToolbar } from './toolbar'

export interface TopbarElements {
  element: HTMLElement
  sidebarToggleButton: HTMLButtonElement
  inspectorToggleButton: HTMLButtonElement
  fullscreenButton: HTMLButtonElement
  measureToggleButton: HTMLButtonElement
  zoomToFitButton: HTMLButtonElement
  exportSvgButton: HTMLButtonElement
  exportPngButton: HTMLButtonElement
  themeToggleButton: HTMLButtonElement
  openQrButton: HTMLButtonElement
  mobileQrButton: HTMLButtonElement
  openFileButton: HTMLButtonElement
  logoutButton: HTMLButtonElement
  fileInput: HTMLInputElement
  viewNavButtons: HTMLButtonElement[]
  setActiveView: (view: 'projects' | 'approvals' | 'budget' | 'viewer' | 'kanban' | 'schedules' | 'reports' | 'compare' | 'bim' | 'inbox' | 'users' | 'markups') => void
  setActiveObraCode: (code: string | null) => void
  setPendingCount: (count: number) => void
  setAdminVisible: (visible: boolean) => void
  setCurrentUser: (user: PlatformUser | null) => void
  update: (state: Readonly<AppState>) => void
}

export function createTopbar(): TopbarElements {
  const header = document.createElement('header')
  header.className = 'topbar'

  header.innerHTML = `
    <div class="topbar__left">
      <button
        type="button"
        class="btn btn--icon"
        data-action="toggle-sidebar"
        title="Alternar painel de Camadas (L)"
        aria-label="Alternar painel de Camadas"
        aria-expanded="true"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2"></rect>
          <line x1="9" y1="3" x2="9" y2="21"></line>
        </svg>
      </button>
      <div class="brand">
        <span class="brand__mark" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 64 64" fill="none">
            <rect width="64" height="64" rx="14" fill="#091d3d" />
            <rect x="2" y="2" width="60" height="60" rx="12" stroke="#1d63c8" stroke-width="2" stroke-opacity="0.7" />
            <path d="M16 46L32 15L48 46" stroke="#ffffff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M23 36H41" stroke="#facc15" stroke-width="5.5" stroke-linecap="round" />
            <rect x="48" y="8" width="8" height="8" rx="1.5" fill="#facc15" />
          </svg>
        </span>
        <div class="brand__text">
          <div class="brand__title-row">
            <span class="brand__title" data-role="brand-title">AC Gestão de Projetos</span>
            <span class="brand__obra-code" data-role="topbar-active-obra" hidden></span>
          </div>
          <span class="brand__sub">AC ENGENHARIA</span>
        </div>
      </div>
      <nav class="app-view-nav p2-no-print" role="tablist" aria-label="Módulos da plataforma">
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="projects" aria-selected="false">Obras e Pastas</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="approvals" aria-selected="false">Autorizações</button>
        <button type="button" class="app-view-nav__btn app-view-nav__btn--inbox" role="tab" data-app-view="inbox" aria-selected="false" title="Meus Apontamentos e Pendências">
          <span>Pendências</span>
          <span class="inbox-nav-badge" data-role="inbox-badge" hidden>0</span>
        </button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="kanban" aria-selected="false">Kanban</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="schedules" aria-selected="false">Entregas</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="budget" aria-selected="false">Orçamento</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="reports" aria-selected="false">Relatórios</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="markups" aria-selected="false" title="Editor de Marcações em Imagem e PDF">Marcações</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="viewer" aria-selected="false" title="Visualizador Direto de Arquivos CAD, BIM e PDF">Visualizador</button>
        <button type="button" class="app-view-nav__btn" role="tab" data-app-view="users" aria-selected="false" data-role="nav-admin-users" hidden>Administração</button>
      </nav>
    </div>

    <div class="topbar__center">
      <div class="doc-pill" data-role="doc-pill" title="Arquivo carregado">
        <span class="doc-pill__format" data-role="doc-format-badge" hidden></span>
        <span class="doc-pill__name" data-role="doc-name">Nenhum arquivo aberto</span>
      </div>
      <div class="rev-pill" data-role="revision-context-pill" hidden>
        <span class="rev-pill__code" data-role="revision-context-code"></span>
        <span class="rev-status-pill" data-role="revision-context-status"></span>
        <button
          type="button"
          class="rev-pill__qr-btn"
          data-action="open-qr-modal"
          title="Ver QR Code e consultar vigência da revisão"
        >
          QR
        </button>
      </div>
    </div>

    <div class="topbar__right">
      <div data-role="toolbar-slot"></div>
      <span class="topbar__divider" aria-hidden="true"></span>
      <input
        id="dwg-file-input"
        class="sr-only"
        type="file"
        accept="${CAD_FILE_INPUT_ACCEPT}"
        aria-label="Selecionar arquivo DWG, DXF, IFC, GLB, GLTF ou PDF"
      />
      <button
        type="button"
        class="btn btn--primary"
        data-action="open-file"
        title="Abrir arquivo .dwg, .dxf, .ifc, .glb, .gltf ou .pdf (Ctrl+O)"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="17 8 12 3 7 8"></polyline>
          <line x1="12" y1="3" x2="12" y2="15"></line>
        </svg>
        <span data-role="open-file-label">Abrir arquivo</span>
      </button>
      <button
        type="button"
        class="btn btn--icon"
        data-action="toggle-inspector"
        title="Alternar painel de propriedades"
        aria-label="Alternar painel de propriedades"
        aria-expanded="true"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2"></rect>
          <line x1="15" y1="3" x2="15" y2="21"></line>
        </svg>
      </button>
      <button
        type="button"
        class="btn toolbar__btn topbar-fullscreen-btn"
        data-action="toggle-fullscreen"
        title="Entrar em Tela Cheia"
        aria-pressed="false"
      >
        <span data-role="fullscreen-icon" aria-hidden="true">⛶</span>
        <span data-role="fullscreen-label">Tela Cheia</span>
      </button>
      <button
        type="button"
        class="btn toolbar__btn topbar-perf-btn"
        data-action="perf-settings"
        title="Configurações de Desempenho e Limite de Arquivo"
        aria-haspopup="dialog"
        aria-expanded="false"
      >
        <span aria-hidden="true">⚙</span>
        <span>Desempenho</span>
      </button>
      <div class="perf-popover" data-role="perf-popover" role="dialog" aria-label="Configurações de Desempenho" hidden>
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="perf-popover__head">
          <span>DESEMPENHO &amp; LIMITE DE ARQUIVO</span>
          <span class="rev-vigente-pill" data-role="perf-limit-badge">ATÉ 500 MB</span>
        </div>

        <div class="perf-setting-row">
          <label for="perf-max-size-select">Limite máximo permitido por arquivo</label>
          <select id="perf-max-size-select" class="perf-select" data-role="perf-max-size">
            <option value="250">250 MB (Padrão CAD / PDF)</option>
            <option value="500">500 MB (Recomendado CAD + BIM)</option>
            <option value="1024">1.024 MB / 1 GB (Modelos Pesados)</option>
          </select>
        </div>

        <div class="perf-setting-row">
          <label for="perf-profile-select">Perfil de Renderização (LOD)</label>
          <select id="perf-profile-select" class="perf-select" data-role="perf-profile">
            <option value="auto">Automático (Otimiza acima de 50 MB)</option>
            <option value="performance">Alto Desempenho (FPS Máximo)</option>
            <option value="quality">Alta Precisão (Todas as hachuras/curvas)</option>
          </select>
        </div>

        <label class="perf-toggle-line">
          <span>Simplificar hachuras e curvas em arquivos &gt; 50 MB</span>
          <input type="checkbox" data-role="perf-simplify" />
        </label>

        <label class="perf-toggle-line">
          <span>Liberar geometria/texturas WebGL do desenho anterior</span>
          <input type="checkbox" data-role="perf-dispose" />
        </label>
      </div>
      <button
        type="button"
        class="topbar-mobile-qr-btn"
        data-action="mobile-qr-vigencia"
        title="Consultar QR Vigência"
        aria-label="Consultar QR Vigência"
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1"></rect>
          <rect x="14" y="3" width="7" height="7" rx="1"></rect>
          <rect x="3" y="14" width="7" height="7" rx="1"></rect>
          <path d="M14 14h3v3h-3z"></path>
          <path d="M18 18h3v3h-3z"></path>
          <path d="M14 20h2"></path>
          <path d="M20 14h1"></path>
        </svg>
        <span>QR Vigência</span>
      </button>
      <div class="topbar-user" data-role="topbar-user-pill" hidden>
        <div class="topbar-user__meta">
          <span class="topbar-user__name" data-role="topbar-user-name">—</span>
          <span class="topbar-user__role" data-role="topbar-user-role">—</span>
        </div>
        <button type="button" class="layers-dock__btn topbar-user__logout" data-action="topbar-logout" title="Encerrar sessão">
          Sair
        </button>
      </div>
    </div>
  `

  const toolbar = createToolbar()
  const toolbarSlot = header.querySelector<HTMLDivElement>('[data-role="toolbar-slot"]')!
  toolbarSlot.replaceWith(toolbar.element)

  const sidebarToggleButton = header.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar"]')!
  const inspectorToggleButton = header.querySelector<HTMLButtonElement>('[data-action="toggle-inspector"]')!
  const fullscreenButton = header.querySelector<HTMLButtonElement>('[data-action="toggle-fullscreen"]')!
  const openFileButton = header.querySelector<HTMLButtonElement>('[data-action="open-file"]')!
  const openFileLabel = header.querySelector<HTMLSpanElement>('[data-role="open-file-label"]')!
  const fileInput = header.querySelector<HTMLInputElement>('#dwg-file-input')!
  const docPill = header.querySelector<HTMLDivElement>('[data-role="doc-pill"]')!
  const docFormatBadge = header.querySelector<HTMLSpanElement>('[data-role="doc-format-badge"]')!
  const docName = header.querySelector<HTMLSpanElement>('[data-role="doc-name"]')!
  const revPill = header.querySelector<HTMLDivElement>('[data-role="revision-context-pill"]')!
  const revCodeEl = header.querySelector<HTMLSpanElement>('[data-role="revision-context-code"]')!
  const revStatusEl = header.querySelector<HTMLSpanElement>('[data-role="revision-context-status"]')!
  const openQrButton = header.querySelector<HTMLButtonElement>('[data-action="open-qr-modal"]')!
  const mobileQrButton = header.querySelector<HTMLButtonElement>('[data-action="mobile-qr-vigencia"]')!
  const activeObraBadgeEl = header.querySelector<HTMLSpanElement>('[data-role="topbar-active-obra"]')!
  const inboxBadgeEl = header.querySelector<HTMLSpanElement>('[data-role="inbox-badge"]')!
  const adminUsersNavBtn = header.querySelector<HTMLButtonElement>('[data-role="nav-admin-users"]')!
  const userPillEl = header.querySelector<HTMLDivElement>('[data-role="topbar-user-pill"]')!
  const userNameEl = header.querySelector<HTMLSpanElement>('[data-role="topbar-user-name"]')!
  const userRoleEl = header.querySelector<HTMLSpanElement>('[data-role="topbar-user-role"]')!
  const logoutButton = header.querySelector<HTMLButtonElement>('[data-action="topbar-logout"]')!
  const brandTitleEl = header.querySelector<HTMLSpanElement>('[data-role="brand-title"]')!
  const perfBtn = header.querySelector<HTMLButtonElement>('[data-action="perf-settings"]')!
  const perfPopover = header.querySelector<HTMLDivElement>('[data-role="perf-popover"]')!
  document.body.appendChild(perfPopover)
  const perfLimitBadge = perfPopover.querySelector<HTMLSpanElement>('[data-role="perf-limit-badge"]')!
  const perfMaxSizeSelect = perfPopover.querySelector<HTMLSelectElement>('[data-role="perf-max-size"]')!
  const perfProfileSelect = perfPopover.querySelector<HTMLSelectElement>('[data-role="perf-profile"]')!
  const perfSimplifyInput = perfPopover.querySelector<HTMLInputElement>('[data-role="perf-simplify"]')!
  const perfDisposeInput = perfPopover.querySelector<HTMLInputElement>('[data-role="perf-dispose"]')!

  const syncPerfUi = (): void => {
    const s = getPerformanceSettings()
    perfMaxSizeSelect.value = String(s.maxFileSizeMb)
    perfProfileSelect.value = s.renderProfile
    perfSimplifyInput.checked = s.simplifyLargeFiles
    perfDisposeInput.checked = s.disposePreviousScene
    perfLimitBadge.textContent = s.maxFileSizeMb >= 1024 ? 'ATÉ 1 GB' : `ATÉ ${s.maxFileSizeMb} MB`
    perfBtn.title = `Desempenho e limite (${formatMaxFileLimitLabel(s.maxFileSizeMb)})`
  }
  syncPerfUi()

  const closePerfPopover = (): void => {
    perfPopover.hidden = true
    perfBtn.setAttribute('aria-expanded', 'false')
    perfBtn.classList.remove('toolbar__btn--active')
  }

  perfBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const nextHidden = !perfPopover.hidden
    perfPopover.hidden = nextHidden
    perfBtn.setAttribute('aria-expanded', String(!nextHidden))
    perfBtn.classList.toggle('toolbar__btn--active', !nextHidden)
    if (!nextHidden) {
      syncPerfUi()
    }
  })

  perfPopover.addEventListener('click', (e) => {
    e.stopPropagation()
  })

  document.addEventListener('click', () => {
    if (!perfPopover.hidden) {
      closePerfPopover()
    }
  })

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !perfPopover.hidden) {
      closePerfPopover()
    }
  })

  perfMaxSizeSelect.addEventListener('change', () => {
    const num = Number(perfMaxSizeSelect.value)
    const maxFileSizeMb: MaxFileSizeMb = num === 250 || num === 1024 ? num : 500
    updatePerformanceSettings({ maxFileSizeMb })
    syncPerfUi()
  })

  perfProfileSelect.addEventListener('change', () => {
    const val = perfProfileSelect.value
    const renderProfile: RenderProfileMode =
      val === 'performance' || val === 'quality' ? val : 'auto'
    updatePerformanceSettings({ renderProfile })
    syncPerfUi()
  })

  perfSimplifyInput.addEventListener('change', () => {
    updatePerformanceSettings({ simplifyLargeFiles: perfSimplifyInput.checked })
    syncPerfUi()
  })

  perfDisposeInput.addEventListener('change', () => {
    updatePerformanceSettings({ disposePreviousScene: perfDisposeInput.checked })
    syncPerfUi()
  })
  const viewNavButtons = Array.from(
    header.querySelectorAll<HTMLButtonElement>('[data-app-view]')
  )

  const setActiveView = (view: 'projects' | 'approvals' | 'budget' | 'viewer' | 'kanban' | 'schedules' | 'reports' | 'compare' | 'bim' | 'inbox' | 'users' | 'markups'): void => {
    const isManagementView = view !== 'viewer' && view !== 'compare' && view !== 'bim'
    header.classList.toggle('topbar--management', isManagementView)
    header.classList.toggle('topbar--viewer', !isManagementView)
    if (isManagementView) {
      closePerfPopover()
    }
    brandTitleEl.textContent = 'AC Gestão de Projetos'
    for (const btn of viewNavButtons) {
      const selected = btn.dataset.appView === view
      btn.classList.toggle('app-view-nav__btn--active', selected)
      btn.setAttribute('aria-selected', String(selected))
    }
  }

  const setActiveObraCode = (code: string | null): void => {
    const clean = code?.trim() ?? ''
    activeObraBadgeEl.textContent = clean
    activeObraBadgeEl.hidden = !clean
  }

  const setPendingCount = (count: number): void => {
    const safe = Math.max(0, Math.round(count))
    inboxBadgeEl.textContent = String(safe)
    inboxBadgeEl.hidden = safe === 0
  }

  const setAdminVisible = (visible: boolean): void => {
    adminUsersNavBtn.hidden = !visible
  }

  const setCurrentUser = (user: PlatformUser | null): void => {
    if (!user) {
      userPillEl.hidden = true
      userNameEl.textContent = '—'
      userRoleEl.textContent = '—'
      return
    }
    userPillEl.hidden = false
    userNameEl.textContent = user.name
    userRoleEl.textContent = user.role
  }

  const update = (state: Readonly<AppState>): void => {
    const isLoading = state.status === 'loading'
    sidebarToggleButton.setAttribute('aria-expanded', String(state.sidebarOpen))
    inspectorToggleButton.setAttribute('aria-expanded', String(state.inspectorOpen))
    openFileButton.disabled = isLoading
    fileInput.disabled = isLoading
    openFileLabel.textContent = isLoading ? 'Carregando...' : 'Abrir arquivo'
    toolbar.update(state)

    if (state.document) {
      const formatLabel = state.document.format.toUpperCase()
      docFormatBadge.hidden = false
      docFormatBadge.textContent = formatLabel
      docFormatBadge.className = `doc-pill__format doc-pill__format--${state.document.format}`
      docName.textContent = state.document.name
      docPill.title = `${state.document.name} (${formatLabel})`
      docPill.classList.add('doc-pill--active')
    } else {
      docFormatBadge.hidden = true
      docFormatBadge.textContent = ''
      docFormatBadge.className = 'doc-pill__format'
      docName.textContent = 'Nenhum arquivo aberto'
      docPill.title = 'Nenhum arquivo aberto'
      docPill.classList.remove('doc-pill--active')
    }

    if (state.activeRevision) {
      const rev = state.activeRevision
      docPill.hidden = true
      revPill.hidden = false
      revCodeEl.textContent = `${rev.obraCode} · ${rev.documentCode} · ${rev.revLabel}`
      revCodeEl.title = `${rev.obraCode} · ${rev.documentCode} · ${rev.revLabel} (${rev.fileName})`
      revStatusEl.textContent = formatRevisionStatusLabel(rev.status)
      revStatusEl.className = `rev-status-pill rev-status-pill--${rev.status}`
      openQrButton.disabled = isLoading
    } else {
      docPill.hidden = false
      revPill.hidden = true
      revCodeEl.textContent = ''
      revStatusEl.textContent = ''
    }
  }

  return {
    element: header,
    sidebarToggleButton,
    inspectorToggleButton,
    fullscreenButton,
    measureToggleButton: toolbar.measureToggleButton,
    zoomToFitButton: toolbar.zoomToFitButton,
    exportSvgButton: toolbar.exportSvgButton,
    exportPngButton: toolbar.exportPngButton,
    themeToggleButton: toolbar.themeToggleButton,
    openQrButton,
    mobileQrButton,
    openFileButton,
    logoutButton,
    fileInput,
    viewNavButtons,
    setActiveView,
    setActiveObraCode,
    setPendingCount,
    setAdminVisible,
    setCurrentUser,
    update
  }
}
