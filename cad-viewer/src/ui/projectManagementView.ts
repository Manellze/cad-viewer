/**
 * projectManagementView.ts — Tela Principal de Gestão de Projetos.
 *
 * Coloca o ciclo de vida dos projetos em primeiro plano:
 *  - Seleção/criação de Obra e navegação por Pastas (Disciplinas) com contagem
 *  - Filtros por status (Rascunho, Em Validação, Vigente, Reprovada, Obsoleta) e busca
 *  - Envio de novos projetos e revisões (.dwg, .dxf, .pdf, .ifc)
 *  - Ações de gestão por revisão: Abrir Ferramenta (CAD/BIM/PDF), Enviar p/ Validação,
 *    Autorizar/Reprovar por alçada, Comparar, Plotagem/QR e Apontamentos & Histórico
 */

import { ApiError } from '../api/client'
import {
  approveRevision,
  createDocument,
  createObra,
  createObraFolder,
  deleteDraftRevision,
  downloadRevisionAsFile,
  emitRevisionPlot,
  formatRevisionStatusLabel,
  listAuditLogsForRevision,
  listDocumentsPage,
  listObraFolders,
  listRevisionAnnotations,
  rejectRevision,
  submitRevisionForReview,
  updateObraFolder,
  uploadRevision,
  type ActiveRevisionContext,
  type AnnotationItem,
  type AuditLogRow,
  type DisciplineItem,
  type DocumentItem,
  type ObraFolderItem,
  type ObraItem,
  type RevisionItem,
  type RevisionStatus
} from '../api/revisionsApi'
import { can, getEffectiveRole, getPermissionUser } from '../auth/permissions'
import { openCompareInViewerTab, openRevisionInViewerTab } from '../viewerLauncher'

export interface ProjectManagementViewOptions {
  onOpenInTool: (context: ActiveRevisionContext) => void | Promise<void>
  onOpenQr: (context: ActiveRevisionContext) => void
  onOpenCompare: () => void
  onNavigateView: (view: 'kanban' | 'schedules' | 'reports' | 'inbox' | 'bim' | 'viewer' | 'users') => void
  onSelectObra?: (obraId: string) => void
  onObraCreated?: (obraId: string) => Promise<void>
  onStatusMessage?: (message: string) => void
}

export interface ProjectManagementViewController {
  element: HTMLElement
  load: (ctx: {
    obraId: string | null
    obras: readonly ObraItem[]
    disciplines: readonly DisciplineItem[]
  }) => Promise<void>
  openNewObraModal: () => void
  clear: () => void
  dispose: () => void
}

interface DocWithRevs {
  doc: DocumentItem
  revisions: RevisionItem[]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

type FolderCategoryFilter = 'with_files' | 'all' | 'estrutural' | 'instalacoes' | 'arquitetura'
type FolderViewMode = 'list' | 'cards'

function normalizeForMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
}

function classifyFolderCategory(folderName: string): 'estrutural' | 'instalacoes' | 'arquitetura' | 'outros' {
  const n = normalizeForMatch(folderName)
  if (
    /ELETRIC|HIDR|SANIT|ESGOTO|AGUA|INCEND|SPDA|PPCI|GAS|CLIMAT|AVAC|HVAC|AR COND|LOGIC|REDE|TELECOM|CFTV|AUTOMAC|\bTI\b|DADOS|LUMINOTEC|EXAUST|BOMBA|MEP|INSTALAC/.test(
      n
    )
  ) {
    return 'instalacoes'
  }
  if (
    /ARQUITET|INTERIOR|AMBIENT|PAISAG|FACHAD|\bBIM\b|\b3D\b|MAQUETE|DECOR|LAYOUT|MARCENAR|ACABAM|REVEST|FORRO|ESQUADR|DETALH|HUMANIZ|SINALIZ|COMUNICACAO/.test(
      n
    )
  ) {
    return 'arquitetura'
  }
  if (
    /ESTRUTUR|FUNDAC|CONCRET|ALVENAR|TOPOGRAF|TERRAPLEN|CONTENC|SONDAG|CANT|OBRA|DRENAG|PAVIMENT|URBAN|INFRA|IMPLANT|DEMOLIC|ORCAMENT|CRONOGRAM|MEMORIAL|LAUDO|GEO|LEGAL|APROVAC|TERRENO/.test(
      n
    )
  ) {
    return 'estrutural'
  }
  return 'outros'
}

function getFileFormatTag(fileName: string): { label: string; toolLabel: string } {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.pdf')) return { label: 'PDF', toolLabel: 'Abrir PDF' }
  if (lower.endsWith('.ifc')) return { label: 'IFC', toolLabel: 'Abrir BIM / IFC' }
  if (lower.endsWith('.dwg')) return { label: 'DWG', toolLabel: 'Abrir CAD' }
  return { label: 'DXF', toolLabel: 'Abrir CAD' }
}

function suggestNextRevLabel(revs: readonly RevisionItem[]): string {
  if (revs.length === 0) return 'R00'
  const maxSeq = revs.reduce((acc, r) => Math.max(acc, Number(r.seq_number) || 0), -1)
  return `R${String(maxSeq + 1).padStart(2, '0')}`
}

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return iso
  }
}

export function createProjectManagementView(
  options: ProjectManagementViewOptions
): ProjectManagementViewController {
  const root = document.createElement('section')
  root.className = 'p2-view pm-view'
  root.dataset.role = 'project-management-view'

  root.innerHTML = `
    <div class="pm-toast-stack" aria-live="polite">
      <div class="pm-toast pm-toast--error" data-role="pm-error" hidden></div>
      <div class="pm-toast pm-toast--success" data-role="pm-success" hidden></div>
    </div>

    <!-- Nível 1/2 Unificado: Layout Mestre-Detalhe (Obras à Esquerda | Pastas à Direita) -->
    <section class="pm-level pm-level--obras" data-role="pm-level-obras">
      <div class="pm-page-header">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>PORTFÓLIO DE EMPREENDIMENTOS</span>
          </div>
          <h1 class="pm-page-title">Gestão de Projetos</h1>
          <p class="pm-page-subtitle">Selecione uma obra na coluna esquerda para explorar pastas, disciplinas e revisões no painel ao lado.</p>
        </div>

        <div class="pm-header-actions">
          <div class="pm-search-box">
            <svg class="pm-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              type="search"
              class="pm-search-input-field"
              data-role="pm-obra-search"
              placeholder="Buscar obra por código, nome ou engenheiro..."
            />
          </div>

          <select class="pm-filter-select" data-role="pm-obra-status-filter" aria-label="Filtrar obras por status">
            <option value="all">Todas as obras</option>
            <option value="ativa">Ativas</option>
            <option value="pausada">Pausadas</option>
            <option value="concluida">Concluídas</option>
          </select>

          <button type="button" class="btn-primary-tech" data-action="pm-new-obra" hidden>
            <span class="btn-dot" aria-hidden="true"></span>
            <span>+ Nova Obra</span>
          </button>
        </div>
      </div>

      <div class="pm-kpi-strip" aria-label="Resumo do Portfólio">
        <div class="pm-kpi-cell pm-kpi-cell--accent">
          <span class="pm-kpi-label">Obras Ativas</span>
          <span class="pm-kpi-val pm-kpi-val--yellow" data-role="pm-kpi-obras">00</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Documentos Totais</span>
          <span class="pm-kpi-val" data-role="pm-kpi-docs">00</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Revisões Vigentes</span>
          <span class="pm-kpi-val pm-kpi-val--green" data-role="pm-kpi-vig">00</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Em Validação / Pend.</span>
          <span class="pm-kpi-val" data-role="pm-kpi-val">00</span>
        </div>
      </div>

      <div class="master-detail" data-role="pm-master-detail">
        <!-- Coluna Esquerda: Lista Compacta de Obras -->
        <aside class="md-obras-col" aria-label="Obras Cadastradas">
          <div class="md-obras-col__header">
            <span class="md-obras-col__title">OBRAS</span>
            <span class="folders-count-badge" data-role="pm-obras-count">0</span>
          </div>
          <div class="md-obras-list" data-role="pm-obras-grid"></div>
        </aside>

        <!-- Coluna Direita: Detalhe da Obra Selecionada & Pastas -->
        <div class="md-detail-col" data-role="pm-level-folders">
          <div class="md-detail-empty" data-role="pm-detail-empty" hidden>
            <div class="pm-page-kicker pm-page-kicker--center">NENHUMA OBRA SELECIONADA</div>
            <p class="pm-page-subtitle">Selecione uma obra à esquerda ou cadastre uma nova obra para visualizar suas pastas.</p>
          </div>

          <div class="md-detail-content" data-role="pm-detail-content">
            <div class="pm-page-header md-obra-header">
              <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
              <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
              <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
              <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

              <div class="pm-page-title-block">
                <div class="pm-folders-breadcrumb-row">
                  <span class="pm-obra-code-tag" data-role="pm-folders-obra-code">OBRA</span>
                  <span class="pm-status-badge pm-status-badge--active" data-role="pm-folders-obra-status">● ATIVA</span>
                </div>
                <h2 class="pm-page-title md-obra-header__title" data-role="pm-folders-obra-title">Pastas da Obra</h2>
                <p class="pm-page-subtitle" data-role="pm-obra-subtitle"></p>
              </div>

              <div class="pm-header-actions">
                <button type="button" class="btn-primary-tech" data-action="pm-add-folder" hidden>
                  <span class="btn-dot" aria-hidden="true"></span>
                  <span>+ Pasta Extra</span>
                </button>
              </div>
            </div>

            <section class="folders-section-card" data-role="pm-folders-section" aria-label="Pastas e Disciplinas da Obra">
              <div class="folders-toolbar md-folders-toolbar">
                <div class="md-folders-top-row">
                  <div class="folders-count-label">
                    <span>PASTAS DA OBRA</span>
                    <span class="folders-count-badge" data-role="pm-folders-heading">0</span>
                  </div>

                  <div class="pm-search-box md-folder-search-box">
                    <svg class="pm-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <circle cx="11" cy="11" r="8"></circle>
                      <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                    </svg>
                    <input
                      type="search"
                      class="pm-search-input-field md-folder-search-input"
                      data-role="pm-folder-search"
                      placeholder="Pesquisar pasta, disciplina ou arquivo..."
                    />
                  </div>

                  <div class="md-view-toggle" role="group" aria-label="Modo de visualização das pastas">
                    <button
                      type="button"
                      class="md-view-toggle__btn is-active"
                      data-folder-view="list"
                      aria-pressed="true"
                      title="Lista compacta (padrão)"
                    >
                      <span aria-hidden="true">≡</span>
                      <span>Lista</span>
                    </button>
                    <button
                      type="button"
                      class="md-view-toggle__btn"
                      data-folder-view="cards"
                      aria-pressed="false"
                      title="Cards detalhados"
                    >
                      <span aria-hidden="true">⊞</span>
                      <span>Cards</span>
                    </button>
                  </div>
                </div>

                <div class="md-folders-filter-bar">
                  <div class="md-filter-pills" role="tablist" aria-label="Filtrar pastas por categoria" data-role="pm-folder-pills">
                    <button type="button" class="md-filter-pill is-active" role="tab" aria-selected="true" data-folder-filter="with_files">
                      Com arquivos
                    </button>
                    <button type="button" class="md-filter-pill" role="tab" aria-selected="false" data-folder-filter="all">
                      Todas
                    </button>
                    <button type="button" class="md-filter-pill" role="tab" aria-selected="false" data-folder-filter="estrutural">
                      Estrutural &amp; Obra
                    </button>
                    <button type="button" class="md-filter-pill" role="tab" aria-selected="false" data-folder-filter="instalacoes">
                      Instalações
                    </button>
                    <button type="button" class="md-filter-pill" role="tab" aria-selected="false" data-folder-filter="arquitetura">
                      Arquitetura
                    </button>
                  </div>
                  <div class="folders-summary-right md-folders-shown-count" data-role="pm-folders-summary">0 exibida(s)</div>
                </div>
              </div>

              <div class="folders-grid md-folders-grid md-folders-grid--list" data-role="pm-folders-list"></div>
            </section>
          </div>
        </div>
      </div>
    </section>

    <!-- Nível 3: Arquivos da Pasta -->
    <section class="pm-level pm-level--files" data-role="pm-level-files" hidden>
      <div class="pm-hero-bar pm-files-header">
        <div class="pm-hero-bar__left">
          <nav class="pm-breadcrumb" aria-label="Caminho atual" data-role="pm-files-breadcrumb"></nav>
          <div class="pm-breadcrumb-row">
            <button type="button" class="layers-dock__btn" data-action="pm-back-to-folders">← Voltar para Pastas</button>
            <h2 class="pm-hero-bar__title" data-role="pm-files-folder-title">Arquivos da Pasta</h2>
            <div class="pm-folder-summary-pills" data-role="pm-files-kpis"></div>
          </div>
        </div>
        <div class="pm-hero-bar__actions">
          <button type="button" class="btn btn--primary platform-submit-btn" data-action="pm-new-project" hidden>+ Anexar Projeto / Revisão</button>
        </div>
      </div>

      <div class="pm-drawer" data-role="pm-drawer" hidden></div>

      <div class="pm-layout pm-layout--stacked">
        <div class="pm-main-col">
          <div class="pm-filter-bar pm-filter-bar--single">
            <input
              type="search"
              class="layers-dock__filter pm-search-input"
              data-role="pm-search"
              placeholder="Buscar por código, título ou arquivo..."
            />
            <select class="platform-select pm-status-select" data-role="pm-status-filter" aria-label="Filtrar por status">
              <option value="">Todos os status</option>
              <option value="approved">Vigente</option>
              <option value="in_review">Em Validação</option>
              <option value="draft">Rascunho</option>
              <option value="rejected">Reprovada</option>
              <option value="obsolete">Obsoleta</option>
            </select>
            <label class="compare-toggle pm-history-toggle" data-role="pm-obra-history-wrap">
              <input type="checkbox" data-role="pm-obra-show-history" />
              <span>Mostrar revisões anteriores / obsoletas</span>
            </label>
          </div>

          <div class="pm-cards-list" data-role="pm-cards-list"></div>
        </div>
      </div>
    </section>
  `

  const levelObrasEl = root.querySelector<HTMLElement>('[data-role="pm-level-obras"]')!
  const levelFilesEl = root.querySelector<HTMLElement>('[data-role="pm-level-files"]')!
  const detailEmptyEl = root.querySelector<HTMLDivElement>('[data-role="pm-detail-empty"]')!
  const detailContentEl = root.querySelector<HTMLDivElement>('[data-role="pm-detail-content"]')!
  const obrasCountBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="pm-obras-count"]')!
  const obrasGridEl = root.querySelector<HTMLDivElement>('[data-role="pm-obras-grid"]')!
  const obraSearchInput = root.querySelector<HTMLInputElement>('[data-role="pm-obra-search"]')!
  const obraStatusFilterEl = root.querySelector<HTMLSelectElement>('[data-role="pm-obra-status-filter"]')!
  const kpiObrasEl = root.querySelector<HTMLSpanElement>('[data-role="pm-kpi-obras"]')!
  const kpiDocsEl = root.querySelector<HTMLSpanElement>('[data-role="pm-kpi-docs"]')!
  const kpiVigEl = root.querySelector<HTMLSpanElement>('[data-role="pm-kpi-vig"]')!
  const kpiValEl = root.querySelector<HTMLSpanElement>('[data-role="pm-kpi-val"]')!
  const foldersObraTitleEl = root.querySelector<HTMLHeadingElement>('[data-role="pm-folders-obra-title"]')!
  const foldersObraCodeEl = root.querySelector<HTMLSpanElement>('[data-role="pm-folders-obra-code"]')!
  const foldersObraStatusEl = root.querySelector<HTMLSpanElement>('[data-role="pm-folders-obra-status"]')!
  const foldersHeadingEl = root.querySelector<HTMLElement>('[data-role="pm-folders-heading"]')!
  const foldersSummaryEl = root.querySelector<HTMLDivElement>('[data-role="pm-folders-summary"]')!
  const filesBreadcrumbEl = root.querySelector<HTMLElement>('[data-role="pm-files-breadcrumb"]')!
  const filesFolderTitleEl = root.querySelector<HTMLHeadingElement>('[data-role="pm-files-folder-title"]')!
  const filesKpisEl = root.querySelector<HTMLDivElement>('[data-role="pm-files-kpis"]')!
  const backToFoldersBtn = root.querySelector<HTMLButtonElement>('[data-action="pm-back-to-folders"]')!
  const subtitleEl = root.querySelector<HTMLSpanElement>('[data-role="pm-obra-subtitle"]')!
  const newObraBtn = root.querySelector<HTMLButtonElement>('[data-action="pm-new-obra"]')!
  const newProjectBtn = root.querySelector<HTMLButtonElement>('[data-action="pm-new-project"]')!
  const errorEl = root.querySelector<HTMLDivElement>('[data-role="pm-error"]')!
  const successEl = root.querySelector<HTMLDivElement>('[data-role="pm-success"]')!
  const drawerEl = root.querySelector<HTMLDivElement>('[data-role="pm-drawer"]')!
  const foldersListEl = root.querySelector<HTMLDivElement>('[data-role="pm-folders-list"]')!
  const folderSearchInput = root.querySelector<HTMLInputElement>('[data-role="pm-folder-search"]')!
  const folderViewButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-folder-view]'))
  const folderFilterPills = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-folder-filter]'))
  const addFolderBtn = root.querySelector<HTMLButtonElement>('[data-action="pm-add-folder"]')!
  const obraHistoryWrapEl = root.querySelector<HTMLLabelElement>('[data-role="pm-obra-history-wrap"]')!
  const obraShowHistoryEl = root.querySelector<HTMLInputElement>('[data-role="pm-obra-show-history"]')!
  const searchInput = root.querySelector<HTMLInputElement>('[data-role="pm-search"]')!
  const statusFilterEl = root.querySelector<HTMLSelectElement>('[data-role="pm-status-filter"]')!
  const cardsListEl = root.querySelector<HTMLDivElement>('[data-role="pm-cards-list"]')!

  type PmLevel = 'obras' | 'folders' | 'files'
  let currentLevel: PmLevel = 'obras'
  let activeObraId: string | null = null
  let obras: readonly ObraItem[] = []
  let disciplines: readonly DisciplineItem[] = []
  let folders: ObraFolderItem[] = []
  let isLoadingFolders = false
  let foldersRequestSeq = 0
  let items: DocWithRevs[] = []
  const DOCS_PAGE_SIZE = 20
  let docsTotal = 0
  let docsHasMore = false
  let isLoadingDocs = false
  let isLoadingMoreDocs = false
  let obraSearchQuery = ''
  let obraStatusFilter: 'all' | 'ativa' | 'pausada' | 'concluida' = 'all'
  let selectedFolderId: string = ''
  let selectedFolderName: string = ''
  let folderSearchQuery = ''
  let folderCategoryFilter: FolderCategoryFilter = 'with_files'
  let folderViewMode: FolderViewMode = 'list'
  let obraShowHistory = false
  let searchQuery = ''
  let statusFilter: RevisionStatus | '' = ''

  // Modal de Nova Obra
  const obraModalBackdrop = document.createElement('div')
  obraModalBackdrop.className = 'obra-modal-backdrop'
  obraModalBackdrop.dataset.role = 'obra-modal'
  obraModalBackdrop.hidden = true
  obraModalBackdrop.innerHTML = `
    <div class="obra-modal" role="dialog" aria-modal="true" aria-labelledby="obra-modal-title">
      <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
      <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
      <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
      <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

      <div class="obra-modal__header">
        <h3 id="obra-modal-title">Cadastrar Nova Obra</h3>
        <button type="button" class="obra-modal__close" data-action="close-obra-modal" aria-label="Fechar">×</button>
      </div>
      <form class="obra-modal__form" data-role="obra-modal-form" novalidate>
        <label class="obra-modal__field">
          <span>Código da Obra *</span>
          <input type="text" data-field="code" placeholder="ex.: OBRA-003" required />
        </label>
        <label class="obra-modal__field">
          <span>Nome do Empreendimento *</span>
          <input type="text" data-field="name" placeholder="ex.: Residencial Aruana Prime" required />
        </label>
        <label class="obra-modal__field">
          <span>Engenheiro Responsável</span>
          <input type="text" data-field="engineer" placeholder="ex.: Eng. Alysson" />
        </label>
        <label class="obra-modal__field">
          <span>Cidade / UF</span>
          <input type="text" data-field="location" placeholder="ex.: Aracaju-SE" />
        </label>
        <label class="obra-modal__field">
          <span>Status</span>
          <select data-field="status">
            <option value="ativa" selected>Ativa</option>
            <option value="pausada">Pausada</option>
            <option value="concluida">Concluída</option>
          </select>
        </label>
        <p class="obra-modal__hint">
          Ao salvar, serão criadas automaticamente as <strong>31 pastas padrão do projeto</strong> (ARQUITETURA, ESTRUTURAL, BIM, FUNDAÇÃO, TOPOGRAFIA, etc.) e seu usuário será vinculado à obra.
        </p>
        <p class="platform-error" data-role="obra-modal-error" hidden></p>
        <div class="obra-modal__footer">
          <button type="button" class="topbar-user__logout" data-action="close-obra-modal">Cancelar</button>
          <button type="submit" class="btn-primary-tech" data-role="obra-modal-submit">
            <span class="btn-dot" aria-hidden="true"></span>
            <span data-role="obra-modal-submit-label">Salvar Obra</span>
          </button>
        </div>
      </form>
    </div>
  `
  root.appendChild(obraModalBackdrop)

  const obraModalForm = obraModalBackdrop.querySelector<HTMLFormElement>('[data-role="obra-modal-form"]')!
  const obraModalError = obraModalBackdrop.querySelector<HTMLParagraphElement>('[data-role="obra-modal-error"]')!
  const obraModalSubmitBtn = obraModalBackdrop.querySelector<HTMLButtonElement>('[data-role="obra-modal-submit"]')!
  const obraModalSubmitLabel = obraModalBackdrop.querySelector<HTMLSpanElement>('[data-role="obra-modal-submit-label"]')!

  const closeObraModal = (): void => {
    obraModalBackdrop.hidden = true
    obraModalError.hidden = true
    obraModalForm.reset()
  }

  // Modal de Pasta Extra
  const folderModalBackdrop = document.createElement('div')
  folderModalBackdrop.className = 'obra-modal-backdrop'
  folderModalBackdrop.dataset.role = 'folder-modal'
  folderModalBackdrop.hidden = true
  folderModalBackdrop.innerHTML = `
    <div class="obra-modal" role="dialog" aria-modal="true" aria-labelledby="folder-modal-title">
      <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
      <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
      <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
      <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

      <div class="obra-modal__header">
        <h3 id="folder-modal-title">Criar Pasta Extra na Obra</h3>
        <button type="button" class="obra-modal__close" data-action="close-folder-modal" aria-label="Fechar">×</button>
      </div>
      <form class="obra-modal__form" data-role="folder-modal-form" novalidate>
        <label class="obra-modal__field">
          <span>Nome da Pasta / Disciplina *</span>
          <input type="text" data-field="folderName" placeholder="ex.: AUTOMACAO PREDIAL" required />
        </label>
        <p class="platform-error" data-role="folder-modal-error" hidden></p>
        <div class="obra-modal__footer">
          <button type="button" class="topbar-user__logout" data-action="close-folder-modal">Cancelar</button>
          <button type="submit" class="btn-primary-tech" data-role="folder-modal-submit">
            <span class="btn-dot" aria-hidden="true"></span>
            <span data-role="folder-modal-submit-label">Adicionar Pasta</span>
          </button>
        </div>
      </form>
    </div>
  `
  root.appendChild(folderModalBackdrop)

  const folderModalForm = folderModalBackdrop.querySelector<HTMLFormElement>('[data-role="folder-modal-form"]')!
  const folderModalError = folderModalBackdrop.querySelector<HTMLParagraphElement>('[data-role="folder-modal-error"]')!
  const folderModalSubmitBtn = folderModalBackdrop.querySelector<HTMLButtonElement>('[data-role="folder-modal-submit"]')!
  const folderModalSubmitLabel = folderModalBackdrop.querySelector<HTMLSpanElement>('[data-role="folder-modal-submit-label"]')!

  const closeFolderModal = (): void => {
    folderModalBackdrop.hidden = true
    folderModalError.hidden = true
    folderModalForm.reset()
  }

  const openFolderModal = (): void => {
    if (!activeObraId) return
    folderModalError.hidden = true
    folderModalBackdrop.hidden = false
    folderModalForm.querySelector<HTMLInputElement>('[data-field="folderName"]')?.focus()
  }

  folderModalBackdrop.querySelectorAll('[data-action="close-folder-modal"]').forEach((btn) => {
    btn.addEventListener('click', closeFolderModal)
  })

  folderModalBackdrop.addEventListener('click', (e) => {
    if (e.target === folderModalBackdrop) closeFolderModal()
  })

  folderModalForm.addEventListener('submit', (e) => {
    e.preventDefault()
    if (!activeObraId) return
    const name = folderModalForm.querySelector<HTMLInputElement>('[data-field="folderName"]')!.value.trim()
    if (!name) {
      folderModalError.hidden = false
      folderModalError.textContent = 'Informe o nome da pasta / disciplina.'
      return
    }
    void (async () => {
      folderModalSubmitBtn.disabled = true
      folderModalSubmitLabel.textContent = 'Criando pasta...'
      folderModalError.hidden = true
      try {
        await createObraFolder(activeObraId!, name)
        closeFolderModal()
        const msg = `Pasta "${name.toUpperCase()}" criada na obra.`
        setSuccess(msg)
        options.onStatusMessage?.(msg)
        await refreshDocuments()
      } catch (err) {
        folderModalError.hidden = false
        folderModalError.textContent =
          err instanceof Error ? err.message : 'Falha ao criar pasta extra.'
      } finally {
        folderModalSubmitBtn.disabled = false
        folderModalSubmitLabel.textContent = 'Adicionar Pasta'
      }
    })()
  })

  const openNewObraModal = (): void => {
    obraModalError.hidden = true
    obraModalBackdrop.hidden = false
    obraModalForm.querySelector<HTMLInputElement>('[data-field="code"]')?.focus()
  }

  obraModalBackdrop.querySelectorAll('[data-action="close-obra-modal"]').forEach((btn) => {
    btn.addEventListener('click', closeObraModal)
  })

  obraModalBackdrop.addEventListener('click', (e) => {
    if (e.target === obraModalBackdrop) closeObraModal()
  })

  obraModalForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const code = obraModalForm.querySelector<HTMLInputElement>('[data-field="code"]')!.value.trim().toUpperCase()
    const name = obraModalForm.querySelector<HTMLInputElement>('[data-field="name"]')!.value.trim()
    const engineer = obraModalForm.querySelector<HTMLInputElement>('[data-field="engineer"]')?.value.trim() ?? ''
    const location = obraModalForm.querySelector<HTMLInputElement>('[data-field="location"]')!.value.trim()
    const status = obraModalForm.querySelector<HTMLSelectElement>('[data-field="status"]')!
      .value as 'ativa' | 'pausada' | 'concluida'

    if (!code || !name) {
      obraModalError.hidden = false
      obraModalError.textContent = 'Preencha o Código e o Nome da obra.'
      return
    }

    void (async () => {
      obraModalSubmitBtn.disabled = true
      obraModalSubmitLabel.textContent = 'Criando obra e pastas...'
      obraModalError.hidden = true
      try {
        const created = await createObra({
          code,
          name,
          responsibleEngineer: engineer || null,
          location: location || null,
          status
        })
        closeObraModal()
        const msg = `Obra ${created.code} — ${created.name} criada com as 31 pastas padrão!`
        setSuccess(msg)
        options.onStatusMessage?.(msg)
        await options.onObraCreated?.(created.id)
      } catch (err) {
        obraModalError.hidden = false
        obraModalError.textContent =
          err instanceof Error ? err.message : 'Falha ao cadastrar nova obra.'
      } finally {
        obraModalSubmitBtn.disabled = false
        obraModalSubmitLabel.textContent = 'Salvar Obra'
      }
    })()
  })

  // Estado de drawers inline por revisão
  let expandedHistoryRevId: string | null = null
  const expandedDocHistoryIds = new Set<string>()
  let openMoreMenuDocId: string | null = null
  let historyCache = new Map<string, { annotations: AnnotationItem[]; logs: AuditLogRow[] | null }>()
  let rejectTargetRevId: string | null = null
  let uploadTargetDocId: string | null = null
  let activeTopForm: 'none' | 'obra' | 'project' = 'none'

  let toastTimer: number | null = null

  const clearToasts = (): void => {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer)
      toastTimer = null
    }
    errorEl.hidden = true
    errorEl.textContent = ''
    successEl.hidden = true
    successEl.textContent = ''
  }

  const setError = (msg: string | null): void => {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer)
      toastTimer = null
    }
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
    if (msg) {
      successEl.hidden = true
      toastTimer = window.setTimeout(() => {
        errorEl.hidden = true
        toastTimer = null
      }, 5500)
    }
  }

  const setSuccess = (msg: string | null): void => {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer)
      toastTimer = null
    }
    successEl.hidden = !msg
    successEl.textContent = msg ?? ''
    if (msg) {
      errorEl.hidden = true
      toastTimer = window.setTimeout(() => {
        successEl.hidden = true
        toastTimer = null
      }, 4500)
    }
  }

  const syncHeaderActions = (): void => {
    const canCreateObra = can('manage_obras') || can('create_document') || obras.length === 0
    newObraBtn.hidden = !canCreateObra
    newProjectBtn.hidden = !activeObraId || !can('create_document', { obraId: activeObraId })
    addFolderBtn.hidden = !activeObraId || !can('manage_obras')
    obraHistoryWrapEl.hidden = false
  }

  const closeTopDrawer = (): void => {
    activeTopForm = 'none'
    drawerEl.hidden = true
    drawerEl.innerHTML = ''
  }

  const renderTopDrawer = (): void => {
    if (activeTopForm === 'none') {
      drawerEl.hidden = true
      drawerEl.innerHTML = ''
      return
    }
    drawerEl.hidden = false

    if (activeTopForm === 'obra') {
      drawerEl.innerHTML = `
        <form class="p2-card-form" data-role="pm-form-obra" novalidate>
          <div class="p2-card-form__header">
            <strong>Cadastrar Nova Obra</strong>
            <button type="button" class="layers-dock__btn" data-action="pm-close-drawer">Fechar</button>
          </div>
          <div class="p2-card-form__grid">
            <label class="platform-field">
              <span class="platform-field__label">Código *</span>
              <input type="text" class="layers-dock__filter" data-field="code" placeholder="EX.: OBRA-002" required />
            </label>
            <label class="platform-field">
              <span class="platform-field__label">Nome *</span>
              <input type="text" class="layers-dock__filter" data-field="name" placeholder="Residencial Parque" required />
            </label>
            <label class="platform-field p2-span-2">
              <span class="platform-field__label">Localização</span>
              <input type="text" class="layers-dock__filter" data-field="location" placeholder="São Paulo - SP" />
            </label>
          </div>
          <div class="p2-card-form__footer">
            <button type="submit" class="btn btn--primary platform-submit-btn" data-role="pm-submit">Salvar Obra</button>
          </div>
        </form>
      `
      const form = drawerEl.querySelector<HTMLFormElement>('[data-role="pm-form-obra"]')!
      form.querySelector('[data-action="pm-close-drawer"]')?.addEventListener('click', closeTopDrawer)
      form.addEventListener('submit', (e) => {
        e.preventDefault()
        const code = form.querySelector<HTMLInputElement>('[data-field="code"]')!.value.trim()
        const name = form.querySelector<HTMLInputElement>('[data-field="name"]')!.value.trim()
        const location = form.querySelector<HTMLInputElement>('[data-field="location"]')!.value.trim()
        const btn = form.querySelector<HTMLButtonElement>('[data-role="pm-submit"]')!
        if (!code || !name) {
          setError('Informe código e nome da obra.')
          return
        }
        void (async () => {
          btn.disabled = true
          try {
            const created = await createObra({ code, name, location: location || null })
            closeTopDrawer()
            setSuccess(`Obra ${created.code} — ${created.name} cadastrada.`)
            await options.onObraCreated?.(created.id)
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Falha ao cadastrar obra.')
          } finally {
            btn.disabled = false
          }
        })()
      })
      return
    }

    if (activeTopForm === 'project') {
      const folderSource =
        folders.length > 0
          ? folders
              .filter((f) => f.discipline_id)
              .map((f) => ({ id: f.discipline_id!, label: f.name }))
          : disciplines.map((d) => ({ id: d.id, label: `${d.code} — ${d.name}` }))
      const discOpts = folderSource
        .map(
          (d) =>
            `<option value="${escapeHtml(d.id)}" ${d.id === selectedFolderId ? 'selected' : ''}>${escapeHtml(d.label)}</option>`
        )
        .join('')
      drawerEl.innerHTML = `
        <form class="p2-card-form" data-role="pm-form-project" novalidate>
          <div class="p2-card-form__header">
            <strong>Novo Projeto / Prancha na Pasta</strong>
            <button type="button" class="layers-dock__btn" data-action="pm-close-drawer">Fechar</button>
          </div>
          <div class="p2-card-form__grid">
            <label class="platform-field">
              <span class="platform-field__label">Pasta / Disciplina *</span>
              <select class="platform-select" data-field="discipline">${discOpts}</select>
            </label>
            <label class="platform-field">
              <span class="platform-field__label">Código da Prancha *</span>
              <input type="text" class="layers-dock__filter" data-field="code" placeholder="EX.: ARQ-PR-01" required />
            </label>
            <label class="platform-field p2-span-2">
              <span class="platform-field__label">Título *</span>
              <input type="text" class="layers-dock__filter" data-field="title" placeholder="Planta Baixa Pavimento Tipo" required />
            </label>
            <label class="platform-field">
              <span class="platform-field__label">Arquivo inicial R00 (opcional — .dwg, .dxf, .pdf, .ifc)</span>
              <input type="file" class="platform-file-input" data-field="file" accept=".dwg,.dxf,.pdf,.ifc" />
            </label>
            <label class="platform-field">
              <span class="platform-field__label">Status inicial do arquivo</span>
              <select class="platform-select" data-field="mode">
                <option value="draft">Salvar como Rascunho</option>
                <option value="in_review">Enviar para Validação</option>
              </select>
            </label>
          </div>
          <div class="p2-card-form__footer">
            <button type="submit" class="btn btn--primary platform-submit-btn" data-role="pm-submit">Cadastrar Projeto</button>
          </div>
        </form>
      `
      const form = drawerEl.querySelector<HTMLFormElement>('[data-role="pm-form-project"]')!
      form.querySelector('[data-action="pm-close-drawer"]')?.addEventListener('click', closeTopDrawer)
      form.addEventListener('submit', (e) => {
        e.preventDefault()
        if (!activeObraId) return
        const disciplineId = form.querySelector<HTMLSelectElement>('[data-field="discipline"]')!.value
        const code = form.querySelector<HTMLInputElement>('[data-field="code"]')!.value.trim()
        const title = form.querySelector<HTMLInputElement>('[data-field="title"]')!.value.trim()
        const file = form.querySelector<HTMLInputElement>('[data-field="file"]')!.files?.[0] ?? null
        const mode = form.querySelector<HTMLSelectElement>('[data-field="mode"]')!.value
        const btn = form.querySelector<HTMLButtonElement>('[data-role="pm-submit"]')!

        if (!disciplineId || !code || !title) {
          setError('Preencha pasta/disciplina, código e título da prancha.')
          return
        }

        void (async () => {
          btn.disabled = true
          setError(null)
          try {
            const doc = await createDocument(activeObraId!, { disciplineId, code, title })
            if (file) {
              await uploadRevision(doc.id, {
                file,
                revLabel: 'R00',
                submitForReview: mode === 'in_review'
              })
            }
            closeTopDrawer()
            await refreshDocuments()
            const msg = file
              ? `Projeto ${doc.code} criado com revisão R00 (${file.name}).`
              : `Projeto ${doc.code} criado com sucesso.`
            setSuccess(msg)
            options.onStatusMessage?.(msg)
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Falha ao cadastrar projeto.')
          } finally {
            btn.disabled = false
          }
        })()
      })
    }
  }

  const buildContext = (doc: DocumentItem, rev: RevisionItem, allRevs: readonly RevisionItem[]): ActiveRevisionContext => {
    const obra = obras.find((o) => o.id === doc.obra_id)
    const disc = disciplines.find((d) => d.id === doc.discipline_id)
    const currentRev =
      allRevs.find((r) => r.id === doc.current_revision_id) ??
      allRevs.find((r) => r.status === 'approved') ??
      null
    return {
      obraId: doc.obra_id,
      obraCode: obra?.code ?? 'OBRA',
      obraName: obra?.name ?? '',
      disciplineId: doc.discipline_id,
      disciplineCode: doc.discipline_code || disc?.code || 'DISC',
      documentId: doc.id,
      documentCode: doc.code,
      documentTitle: doc.title,
      revisionId: rev.id,
      revLabel: rev.rev_label,
      status: rev.status,
      fileName: rev.file_name,
      fileSha256: rev.file_sha256,
      qrToken: rev.qr_token,
      currentRevisionId: doc.current_revision_id ?? currentRev?.id ?? null,
      currentRevLabel: currentRev?.rev_label ?? doc.current_rev_label ?? null
    }
  }

  const formatObraStatusLabel = (status: string): string => {
    const s = status.toLowerCase()
    if (s === 'active' || s === 'ativa') return 'Ativa'
    if (s === 'paused' || s === 'pausada') return 'Pausada'
    if (s === 'completed' || s === 'concluida') return 'Concluída'
    return status
  }

  const syncLevelVisibility = (): void => {
    const isFilesLevel = currentLevel === 'files'
    levelObrasEl.hidden = isFilesLevel
    levelFilesEl.hidden = !isFilesLevel

    const obra = obras.find((o) => o.id === activeObraId) ?? null
    detailEmptyEl.hidden = Boolean(obra)
    detailContentEl.hidden = !obra

    if (obra) {
      const normalized = normalizeObraStatus(obra.status)
      const statusLabel = formatObraStatusLabel(obra.status).toUpperCase()
      const statusClass =
        normalized === 'ativa'
          ? 'pm-status-badge--active'
          : normalized === 'pausada'
            ? 'pm-status-badge--paused'
            : 'pm-status-badge--done'

      foldersObraCodeEl.textContent = obra.code
      foldersObraStatusEl.textContent = `● ${statusLabel}`
      foldersObraStatusEl.className = `pm-status-badge ${statusClass}`
      foldersObraTitleEl.textContent = `${obra.code} — ${obra.name}`
      const engineerLabel = obra.responsible_engineer
        ? `Eng.: ${obra.responsible_engineer}`
        : 'Eng. responsável não informado'
      const locationLabel = obra.location || 'Cidade não informada'
      subtitleEl.textContent = `${engineerLabel} • ${locationLabel}`

      filesFolderTitleEl.textContent = selectedFolderName || 'Arquivos da Pasta'
      filesBreadcrumbEl.innerHTML = `
        <button type="button" class="pm-breadcrumb__link" data-action="pm-back-to-obras">Obras e Pastas</button>
        <span class="pm-breadcrumb__sep">/</span>
        <button type="button" class="pm-breadcrumb__link" data-action="pm-back-to-folders">${escapeHtml(obra.code)} — ${escapeHtml(obra.name)}</button>
        <span class="pm-breadcrumb__sep">/</span>
        <span class="pm-breadcrumb__current">${escapeHtml(selectedFolderName || 'Pasta')}</span>
      `
    }
    syncHeaderActions()
  }

  const normalizeObraStatus = (status: string): 'ativa' | 'pausada' | 'concluida' => {
    const s = status.toLowerCase()
    if (s === 'active' || s === 'ativa') return 'ativa'
    if (s === 'paused' || s === 'pausada') return 'pausada'
    return 'concluida'
  }

  const updatePortfolioKpis = (list: readonly ObraItem[]): void => {
    const activeCount = list.filter((o) => normalizeObraStatus(o.status) === 'ativa').length
    const docsTotal = list.reduce((acc, o) => acc + Number(o.documents_count ?? 0), 0)
    const vigTotal = list.reduce((acc, o) => acc + Number(o.approved_count ?? 0), 0)
    const valPendTotal = list.reduce(
      (acc, o) => acc + Number(o.in_review_count ?? 0) + Number(o.open_annotations_count ?? 0),
      0
    )
    kpiObrasEl.textContent = String(activeCount).padStart(2, '0')
    kpiDocsEl.textContent = String(docsTotal).padStart(2, '0')
    kpiVigEl.textContent = String(vigTotal).padStart(2, '0')
    kpiValEl.textContent = String(valPendTotal).padStart(2, '0')
  }

  const renderObrasGrid = (): void => {
    if (obras.length === 0) {
      updatePortfolioKpis([])
      obrasCountBadgeEl.textContent = '0'
      if (!can('manage_obras')) {
        obrasGridEl.innerHTML = `
          <div class="md-obras-empty" data-role="pm-no-obras-restricted">
            <div class="pm-page-kicker pm-page-kicker--center">NENHUMA OBRA LIBERADA</div>
            <p class="pm-page-subtitle">Você ainda não possui obras vinculadas. Solicite liberação ao administrador.</p>
          </div>
        `
        return
      }
      obrasGridEl.innerHTML = `
        <div class="md-obras-empty">
          <div class="pm-page-kicker pm-page-kicker--center">NENHUMA OBRA CADASTRADA</div>
          <p class="pm-page-subtitle">Cadastre sua primeira obra para gerar automaticamente as 31 pastas padrão.</p>
          <button type="button" class="btn-primary-tech" data-action="pm-first-obra">
            <span class="btn-dot" aria-hidden="true"></span>
            <span>+ Cadastrar Primeira Obra</span>
          </button>
        </div>
      `
      return
    }

    const needle = obraSearchQuery.trim().toLowerCase()
    const filtered = obras.filter((o) => {
      const normalizedStatus = normalizeObraStatus(o.status)
      if (obraStatusFilter !== 'all' && normalizedStatus !== obraStatusFilter) {
        return false
      }
      if (!needle) return true
      const hay = `${o.code} ${o.name} ${o.location ?? ''} ${o.responsible_engineer ?? ''}`.toLowerCase()
      return hay.includes(needle)
    })

    updatePortfolioKpis(filtered)
    obrasCountBadgeEl.textContent =
      filtered.length === obras.length ? String(obras.length) : `${filtered.length}/${obras.length}`

    if (filtered.length === 0) {
      obrasGridEl.innerHTML = `
        <div class="md-obras-empty">
          <div class="pm-page-kicker pm-page-kicker--center">NENHUM REGISTRO</div>
          <p class="pm-page-subtitle">Nenhuma obra corresponde ao filtro aplicado.</p>
        </div>
      `
      return
    }

    obrasGridEl.innerHTML = filtered
      .map((o) => {
        const docsCount = Number(o.documents_count ?? 0)
        const vigCount = Number(o.approved_count ?? 0)
        const valCount = Number(o.in_review_count ?? 0)
        const pendCount = Number(o.open_annotations_count ?? 0)
        const normalized = normalizeObraStatus(o.status)
        const statusLabel = formatObraStatusLabel(o.status).toUpperCase()
        const statusClass =
          normalized === 'ativa'
            ? 'pm-status-badge--active'
            : normalized === 'pausada'
              ? 'pm-status-badge--paused'
              : 'pm-status-badge--done'
        const locationLabel = o.location || 'Cidade não informada'
        const isSelected = o.id === activeObraId

        return `
          <article
            class="md-obra-item obra-card${isSelected ? ' is-selected' : ''}"
            role="button"
            tabindex="0"
            aria-current="${isSelected ? 'true' : 'false'}"
            data-open-obra-id="${escapeHtml(o.id)}"
            aria-label="Selecionar obra ${escapeHtml(o.code)} — ${escapeHtml(o.name)}"
          >
            <div class="md-obra-item__top">
              <span class="pm-obra-code-tag">${escapeHtml(o.code)}</span>
              <span class="pm-status-badge ${statusClass}">● ${escapeHtml(statusLabel)}</span>
            </div>

            <h3 class="md-obra-item__name">${escapeHtml(o.name)}</h3>

            <div class="md-obra-item__meta">
              <span class="md-obra-item__city" title="${escapeHtml(locationLabel)}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                  <circle cx="12" cy="10" r="3"></circle>
                </svg>
                <span>${escapeHtml(locationLabel)}</span>
              </span>
              <span class="md-obra-item__docs">${docsCount} ${docsCount === 1 ? 'doc' : 'docs'}</span>
            </div>

            <div class="md-obra-item__footer">
              <div class="md-obra-item__stats">
                <span class="md-mini-stat md-mini-stat--blue" title="Documentos">Docs ${docsCount}</span>
                <span class="md-mini-stat md-mini-stat--green" title="Vigentes">Vig. ${vigCount}</span>
                <span class="md-mini-stat ${pendCount > 0 ? 'md-mini-stat--red' : 'md-mini-stat--muted'}" title="Pendências">Pend. ${pendCount}</span>
                ${valCount > 0 ? `<span class="md-mini-stat md-mini-stat--yellow" title="Em validação">Val ${valCount}</span>` : ''}
              </div>
              <button type="button" class="md-obra-item__details-btn" data-info-obra-id="${escapeHtml(o.id)}" title="Detalhes da obra">
                Detalhes
              </button>
            </div>
          </article>
        `
      })
      .join('')

    obrasGridEl.querySelectorAll<HTMLElement>('.obra-card').forEach((cardEl) => {
      const obraId = cardEl.dataset.openObraId ?? ''
      if (!obraId) return

      cardEl.addEventListener('click', () => {
        openObraFolders(obraId)
      })

      cardEl.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        const targetEl = e.target instanceof HTMLElement ? e.target : null
        if (targetEl?.closest('[data-info-obra-id]')) return
        e.preventDefault()
        openObraFolders(obraId)
      })

      const detailsBtn = cardEl.querySelector<HTMLButtonElement>('[data-info-obra-id]')
      detailsBtn?.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation()
        showObraDetails(obraId)
      })
    })
  }

  const syncFolderControlsUi = (): void => {
    for (const btn of folderViewButtons) {
      const active = btn.dataset.folderView === folderViewMode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
    for (const pill of folderFilterPills) {
      const active = pill.dataset.folderFilter === folderCategoryFilter
      pill.classList.toggle('is-active', active)
      pill.setAttribute('aria-selected', String(active))
    }
    foldersListEl.classList.toggle('md-folders-grid--list', folderViewMode === 'list')
    foldersListEl.classList.toggle('md-folders-grid--cards', folderViewMode === 'cards')
  }

  const renderFolders = (): void => {
    syncFolderControlsUi()
    const fNeedle = folderSearchQuery.trim().toLowerCase()
    const isAdmin = can('manage_obras')

    if (!activeObraId) {
      foldersHeadingEl.textContent = '0'
      foldersSummaryEl.textContent = '0 exibida(s)'
      foldersListEl.innerHTML = ''
      return
    }

    if (isLoadingFolders && folders.length === 0) {
      foldersHeadingEl.textContent = '...'
      foldersSummaryEl.textContent = 'Carregando...'
      foldersListEl.innerHTML = `
        <div class="folders-empty-state">
          <div class="pm-page-kicker pm-page-kicker--center">CARREGANDO PASTAS DA OBRA</div>
          <p class="pm-page-subtitle">Consultando disciplinas, documentos e última revisão...</p>
        </div>
      `
      return
    }

    const populatedCount = folders.filter((f) => f.documentCount > 0).length
    const visibleFolders = folders.filter((f) => {
      if (folderCategoryFilter === 'with_files' && f.documentCount === 0) {
        return false
      }
      if (
        folderCategoryFilter === 'estrutural' ||
        folderCategoryFilter === 'instalacoes' ||
        folderCategoryFilter === 'arquitetura'
      ) {
        if (classifyFolderCategory(f.name) !== folderCategoryFilter) {
          return false
        }
      }
      if (!fNeedle) return true
      const searchable = [
        f.name,
        f.latestRevLabel ?? '',
        f.latestFileName ?? '',
        f.latestDocCode ?? '',
        f.searchableFiles ?? ''
      ]
        .join(' ')
        .toLowerCase()
      return searchable.includes(fNeedle)
    })

    foldersHeadingEl.textContent = `${populatedCount}/${folders.length}`
    foldersSummaryEl.textContent = `${visibleFolders.length} exibida(s)`

    if (visibleFolders.length === 0) {
      const canShowAllShortcut = folderCategoryFilter !== 'all' && folders.length > 0
      const emptyReason =
        folderCategoryFilter === 'with_files' && populatedCount === 0
          ? 'Esta obra ainda não possui arquivos enviados em nenhuma pasta.'
          : 'Nenhuma pasta ou arquivo corresponde ao filtro aplicado.'
      foldersListEl.innerHTML = `
        <div class="folders-empty-state">
          <div class="pm-page-kicker pm-page-kicker--center">NENHUMA PASTA EXIBIDA</div>
          <p class="pm-page-subtitle">${emptyReason}</p>
          ${
            canShowAllShortcut
              ? `<button type="button" class="btn-ghost-tech md-empty-show-all-btn" data-action="pm-show-all-folders">Ver todas as ${folders.length} pasta(s)</button>`
              : ''
          }
        </div>
      `
      return
    }

    if (folderViewMode === 'list') {
      foldersListEl.innerHTML = visibleFolders
        .map((f) => {
          const discKey = f.discipline_id ?? f.id
          const total = f.documentCount
          const vig = f.approvedCount ?? 0
          const hasDocs = total > 0
          const stateClass = hasDocs ? 'folder-card--has-docs' : 'folder-card--empty'
          const hiddenClass = f.isHidden ? 'is-hidden-folder' : ''
          const latestHint = [f.latestDocCode, f.latestRevLabel, f.latestFileName].filter(Boolean).join(' · ')
          return `
            <article
              role="button"
              tabindex="0"
              class="folder-card folder-compact-item ${stateClass} ${hiddenClass}"
              data-folder-id="${escapeHtml(discKey)}"
              data-folder-name="${escapeHtml(f.name)}"
              data-folder-has-docs="${hasDocs ? 'true' : 'false'}"
              title="${escapeHtml(f.name)} — Vigentes: ${vig} / Docs: ${total}${latestHint ? ` (${escapeHtml(latestHint)})` : ''}"
            >
              <div class="folder-compact-item__left">
                <svg class="folder-icon folder-compact-item__icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"></path>
                </svg>
                <span class="folder-compact-item__name">${escapeHtml(f.name)}</span>
              </div>
              <div class="folder-compact-item__right">
                <span class="folder-compact-item__ratio${hasDocs ? ' is-populated' : ''}" title="Vigentes / Documentos">${vig}/${total}</span>
                ${
                  hasDocs
                    ? `<button type="button" class="folder-compact-qr-btn" data-folder-action="open-qr" data-folder-id="${escapeHtml(discKey)}" data-folder-name="${escapeHtml(f.name)}" title="QR Vigência">QR</button>`
                    : ''
                }
                <span class="folder-arrow" aria-hidden="true">→</span>
              </div>
            </article>
          `
        })
        .join('')
      return
    }

    const folderCards = visibleFolders
      .map((f) => {
        const discKey = f.discipline_id ?? f.id
        const total = f.documentCount
        const vig = f.approvedCount ?? 0
        const val = f.inReviewCount ?? 0
        const pend = f.openAnnotationsCount ?? 0
        const hasDocs = total > 0
        const stateClass = hasDocs ? 'folder-card--has-docs' : 'folder-card--empty'
        const hiddenClass = f.isHidden ? 'is-hidden-folder' : ''
        const hiddenBadge = f.isHidden
          ? `<span class="pm-folder-hidden-pill">Oculta</span>`
          : ''
        const adminToggle = isAdmin
          ? `<span class="folder-hide-action" data-toggle-folder-hide="${escapeHtml(f.id)}" data-is-hidden="${String(Boolean(f.isHidden))}" title="${f.isHidden ? 'Exibir pasta para usuários' : 'Ocultar pasta vazia'}">${f.isHidden ? 'Exibir' : 'Ocultar'}</span>`
          : ''

        const latestRevHtml =
          f.latestRevLabel || f.latestFileName
            ? `
              <div class="folder-latest-rev" title="${escapeHtml([f.latestDocCode, f.latestRevLabel, f.latestFileName].filter(Boolean).join(' · '))}">
                ${f.latestRevLabel ? `<span class="folder-latest-rev__pill">${escapeHtml(f.latestRevLabel)}</span>` : ''}
                <span class="folder-latest-rev__file">${escapeHtml(f.latestFileName || f.latestDocCode || 'Revisão recente')}</span>
              </div>
            `
            : `<div class="folder-latest-rev folder-latest-rev--empty">Sem revisões enviadas</div>`

        return `
          <article
            role="button"
            tabindex="0"
            class="folder-card md-folder-card ${stateClass} ${hiddenClass}"
            data-folder-id="${escapeHtml(discKey)}"
            data-folder-name="${escapeHtml(f.name)}"
            data-folder-has-docs="${hasDocs ? 'true' : 'false'}"
            title="${escapeHtml(f.name)} — Docs: ${total}, Vigentes: ${vig}"
          >
            <div class="folder-card-head">
              <div class="folder-title-wrap">
                <svg class="folder-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"></path>
                </svg>
                <span class="folder-name">${escapeHtml(f.name)}</span>
              </div>
              <div class="folder-card-head-right">
                ${hiddenBadge}
                ${adminToggle}
                <span class="folder-arrow" aria-hidden="true">→</span>
              </div>
            </div>

            ${latestRevHtml}

            <div class="folder-stats-row">
              <div class="folder-stat"><span>Docs:</span><strong>${total}</strong></div>
              <div class="folder-stat folder-stat--green"><span>Vig:</span><strong>${vig}</strong></div>
              <div class="folder-stat folder-stat--yellow"><span>Val:</span><strong>${val}</strong></div>
              <div class="folder-stat folder-stat--red"><span>Pend:</span><strong>${pend}</strong></div>
            </div>

            <div class="folder-touch-actions">
              <button
                type="button"
                class="folder-touch-btn folder-touch-btn--primary"
                data-folder-action="open-project"
                data-folder-id="${escapeHtml(discKey)}"
                data-folder-name="${escapeHtml(f.name)}"
                data-folder-has-docs="${hasDocs ? 'true' : 'false'}"
              >
                <span>${hasDocs ? 'Abrir Projeto' : 'Abrir Pasta'}</span>
              </button>
              <button
                type="button"
                class="folder-touch-btn folder-touch-btn--qr"
                data-folder-action="open-qr"
                data-folder-id="${escapeHtml(discKey)}"
                data-folder-name="${escapeHtml(f.name)}"
                ${hasDocs ? '' : 'disabled'}
                title="Consultar QR Vigência da revisão mais recente"
              >
                <span>QR</span>
              </button>
            </div>
          </article>
        `
      })
      .join('')

    foldersListEl.innerHTML = folderCards
  }

  const renderFolderHeaderKpis = (): void => {
    const folderItems = items.filter(({ doc }) => !selectedFolderId || doc.discipline_id === selectedFolderId)
    let vig = 0
    let val = 0
    let pend = 0
    for (const { revisions } of folderItems) {
      if (revisions.some((r) => r.status === 'approved')) vig += 1
      if (revisions.some((r) => r.status === 'in_review')) val += 1
      for (const r of revisions) {
        pend += Number(r.open_annotations_count ?? 0)
      }
    }
    const totalDisplay = Math.max(docsTotal, folderItems.length)
    filesKpisEl.innerHTML = `
      <span class="pm-kpi-pill">Total: <strong>${totalDisplay}</strong></span>
      <span class="pm-kpi-pill pm-kpi-pill--green">Vigentes: <strong>${vig}</strong></span>
      <span class="pm-kpi-pill pm-kpi-pill--amber">Em Validação: <strong>${val}</strong></span>
      <span class="pm-kpi-pill pm-kpi-pill--red">Pendências: <strong>${pend}</strong></span>
    `
  }

  const renderCards = (): void => {
    renderFolderHeaderKpis()

    if (obras.length === 0) {
      if (!can('manage_obras')) {
        cardsListEl.innerHTML = `
          <div class="compare-empty-state pm-empty-obras" data-role="pm-no-obras-restricted">
            <h3>Nenhuma obra liberada</h3>
            <p>Você ainda não possui obras vinculadas. Solicite liberação ao administrador.</p>
          </div>
        `
        return
      }
      cardsListEl.innerHTML = `
        <div class="compare-empty-state pm-empty-obras">
          <h3>Nenhuma obra cadastrada ainda</h3>
          <p>Comece cadastrando sua primeira obra para criar automaticamente as 31 pastas padrão do projeto.</p>
          <button type="button" class="btn btn--primary" data-action="pm-first-obra">+ Cadastrar Primeira Obra</button>
        </div>
      `
      return
    }

    if (isLoadingDocs && items.length === 0) {
      cardsListEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Carregando documentos da pasta...</p>
        </div>
      `
      return
    }

    const needle = searchQuery.trim().toLowerCase()
    const filtered = items.filter(({ doc, revisions }) => {
      if (selectedFolderId && doc.discipline_id !== selectedFolderId) return false
      if (statusFilter) {
        const hasStatus = revisions.some((r) => r.status === statusFilter)
        if (!hasStatus) return false
      }
      if (needle) {
        const hay = `${doc.code} ${doc.title} ${doc.discipline_code} ${revisions.map((r) => `${r.rev_label} ${r.file_name}`).join(' ')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })

    if (filtered.length === 0) {
      cardsListEl.innerHTML = `
        <div class="compare-empty-state">
          <h3>Nenhum projeto encontrado nesta pasta</h3>
          <p>Altere os filtros ou clique em <strong>+ Anexar Projeto / Revisão</strong> para cadastrar um novo documento.</p>
        </div>
      `
      return
    }

    cardsListEl.innerHTML = filtered
      .map(({ doc, revisions }) => {
        const canUpload = can('upload_revision', { obraId: doc.obra_id, disciplineId: doc.discipline_id })
        const canSubmit = can('submit_revision', { obraId: doc.obra_id, disciplineId: doc.discipline_id })
        const canApprove =
          can('approve_step_first', { obraId: doc.obra_id, disciplineId: doc.discipline_id }) ||
          can('approve_step_final', { obraId: doc.obra_id, disciplineId: doc.discipline_id })
        const canReject = can('reject_revision', { obraId: doc.obra_id, disciplineId: doc.discipline_id })
        const canPlot = can('emit_plot', { obraId: doc.obra_id, disciplineId: doc.discipline_id })

        const isObraRole = getEffectiveRole(doc.obra_id) === 'obra'
        const currentUserId = getPermissionUser()?.id ?? ''
        const allowedRevs = isObraRole
          ? revisions.filter((r) =>
              obraShowHistory ? r.status === 'approved' || r.status === 'obsolete' : r.status === 'approved'
            )
          : revisions

        const matchingRevs = statusFilter
          ? allowedRevs.filter((r) => r.status === statusFilter)
          : allowedRevs

        // Revisão principal exibida no card: vigente atual ou mais recente compatível
        const primaryRev =
          (statusFilter
            ? matchingRevs[0]
            : allowedRevs.find((r) => r.id === doc.current_revision_id) ??
              allowedRevs.find((r) => r.status === 'approved') ??
              allowedRevs[0]) ?? null

        const historicalRevs = primaryRev
          ? allowedRevs.filter((r) => r.id !== primaryRev.id)
          : []

        const uploadFormHtml =
          uploadTargetDocId === doc.id && canUpload
            ? `
          <form class="pm-inline-upload" data-action="pm-upload-rev-form" data-doc-id="${escapeHtml(doc.id)}" novalidate>
            <input type="file" class="platform-file-input" data-field="file" accept=".dwg,.dxf,.pdf,.ifc" required />
            <input type="text" class="layers-dock__filter pm-rev-input" data-field="revLabel" value="${escapeHtml(suggestNextRevLabel(revisions))}" />
            <select class="platform-select pm-mode-select" data-field="mode">
              <option value="draft">Rascunho</option>
              <option value="in_review">Enviar p/ Validação</option>
            </select>
            <button type="submit" class="btn btn--primary platform-submit-btn">Enviar</button>
            <button type="button" class="layers-dock__btn" data-action="pm-cancel-upload">Cancelar</button>
          </form>
        `
            : ''

        if (!primaryRev) {
          return `
            <article class="pm-doc-v3-card" data-doc-id="${escapeHtml(doc.id)}">
              <div class="pm-doc-v3-main">
                <div class="pm-doc-v3-id">
                  <div class="pm-doc-v3-title-row">
                    <strong class="pm-doc-v3-code">${escapeHtml(doc.code)}</strong>
                    <span class="pm-doc-v3-title">${escapeHtml(doc.title)}</span>
                  </div>
                  <div class="pm-doc-v3-meta">Nenhuma revisão visível para este documento.</div>
                </div>
                <div class="pm-doc-v3-status">
                  <span class="rev-status-pill rev-status-pill--draft">Sem revisão</span>
                </div>
                <div class="pm-doc-v3-actions">
                  ${
                    canUpload
                      ? `<button type="button" class="btn btn--primary platform-submit-btn" data-pm-action="toggle-upload" data-doc-id="${escapeHtml(doc.id)}">+ Nova Revisão</button>`
                      : ''
                  }
                </div>
              </div>
              ${uploadFormHtml}
            </article>
          `
        }

        const fmt = getFileFormatTag(primaryRev.file_name)
        const statusLabel = formatRevisionStatusLabel(primaryRev.status)
        const openNotesCount = Number(primaryRev.open_annotations_count ?? 0)
        const isRejecting = rejectTargetRevId === primaryRev.id
        const isHistoryOpen = expandedHistoryRevId === primaryRev.id
        const hist = historyCache.get(primaryRev.id)
        const isMoreOpen = openMoreMenuDocId === doc.id
        const canDeleteDraft =
          primaryRev.status === 'draft' &&
          (can('manage_obras') || (canSubmit && primaryRev.uploaded_by === currentUserId))

        // Botão contextual único conforme estado e permissão
        let contextualBtnHtml = ''
        if ((primaryRev.status === 'draft' || primaryRev.status === 'rejected') && canSubmit) {
          contextualBtnHtml = `<button type="button" class="layers-dock__btn platform-btn--accent" data-pm-action="submit" data-rev-id="${escapeHtml(primaryRev.id)}">Enviar p/ Validação</button>`
        } else if (primaryRev.status === 'in_review' && canApprove) {
          contextualBtnHtml = `<button type="button" class="layers-dock__btn platform-btn--accent" data-pm-action="approve" data-rev-id="${escapeHtml(primaryRev.id)}">Avaliar / Autorizar</button>`
        } else if (primaryRev.status === 'approved') {
          contextualBtnHtml = `<button type="button" class="layers-dock__btn" data-pm-action="qr" data-doc-id="${escapeHtml(doc.id)}" data-rev-id="${escapeHtml(primaryRev.id)}">${canPlot ? 'Plotagem / QR' : 'QR / Vigência'}</button>`
        }

        const moreMenuHtml = isMoreOpen
          ? `
          <div class="pm-more-dropdown" role="menu" data-role="pm-more-dropdown">
            <button type="button" class="pm-more-item" role="menuitem" data-pm-action="compare" data-doc-id="${escapeHtml(doc.id)}">Comparar Revisões ↗</button>
            ${
              canUpload
                ? `<button type="button" class="pm-more-item" role="menuitem" data-pm-action="toggle-upload" data-doc-id="${escapeHtml(doc.id)}">+ Nova Revisão</button>`
                : ''
            }
            ${
              primaryRev.status === 'in_review' && canReject
                ? `<button type="button" class="pm-more-item pm-more-item--danger" role="menuitem" data-pm-action="reject" data-rev-id="${escapeHtml(primaryRev.id)}">Reprovar c/ Justificativa</button>`
                : ''
            }
            ${
              primaryRev.status === 'approved' && canPlot
                ? `<button type="button" class="pm-more-item" role="menuitem" data-pm-action="plot" data-rev-id="${escapeHtml(primaryRev.id)}">Emitir Plotagem Oficial</button>`
                : ''
            }
            <button type="button" class="pm-more-item" role="menuitem" data-pm-action="history" data-doc-id="${escapeHtml(doc.id)}" data-rev-id="${escapeHtml(primaryRev.id)}">
              ${isHistoryOpen ? 'Fechar Apontamentos & Auditoria' : 'Apontamentos & Histórico'}
            </button>
            <button type="button" class="pm-more-item" role="menuitem" data-pm-action="download-file" data-rev-id="${escapeHtml(primaryRev.id)}" data-file-name="${escapeHtml(primaryRev.file_name)}">Baixar Arquivo</button>
            ${
              canDeleteDraft
                ? `<button type="button" class="pm-more-item pm-more-item--danger" role="menuitem" data-pm-action="delete-draft" data-rev-id="${escapeHtml(primaryRev.id)}">Excluir Rascunho</button>`
                : ''
            }
          </div>
        `
          : ''

        const rejectFormHtml = isRejecting
          ? `
          <form class="pm-reject-form" data-action="pm-reject-form" data-rev-id="${escapeHtml(primaryRev.id)}">
            <input type="text" class="layers-dock__filter" data-field="reason" placeholder="Motivo obrigatório da reprovação..." required />
            <button type="submit" class="layers-dock__btn" style="color:#f87171">Confirmar Reprovação</button>
            <button type="button" class="layers-dock__btn" data-action="pm-cancel-reject">Cancelar</button>
          </form>
        `
          : ''

        const historyDrawerHtml = isHistoryOpen
          ? `
          <div class="pm-history-box" data-role="pm-history-box">
            <div class="pm-history-col">
              <strong>Apontamentos (${hist?.annotations.length ?? 0})</strong>
              ${
                !hist
                  ? '<span class="compare-hint">Carregando...</span>'
                  : hist.annotations.length === 0
                    ? '<span class="compare-hint">Nenhum apontamento nesta revisão.</span>'
                    : `<ul class="pm-mini-list">${hist.annotations
                        .map(
                          (a) =>
                            `<li><span class="inbox-tag">${escapeHtml(a.status)}</span> <strong>${escapeHtml(a.author_name)}:</strong> ${escapeHtml(a.body)}</li>`
                        )
                        .join('')}</ul>`
              }
            </div>
            <div class="pm-history-col">
              <strong>Rastreabilidade (Auditoria)</strong>
              ${
                !hist
                  ? '<span class="compare-hint">Carregando...</span>'
                  : hist.logs === null
                    ? '<span class="compare-hint">Histórico detalhado de auditoria restrito a Admin/Aprovador.</span>'
                    : hist.logs.length === 0
                      ? '<span class="compare-hint">Sem eventos registrados.</span>'
                      : `<ul class="pm-mini-list">${hist.logs
                          .slice(0, 8)
                          .map(
                            (l) =>
                              `<li><span class="inbox-tag">${escapeHtml(l.action)}</span> ${escapeHtml(l.actor_name ?? 'Sistema')} · ${escapeHtml(formatDateTime(l.created_at))}</li>`
                          )
                          .join('')}</ul>`
              }
            </div>
          </div>
        `
          : ''

        const isSublistExpanded = obraShowHistory || expandedDocHistoryIds.has(doc.id)
        const sublistHtml =
          historicalRevs.length > 0
            ? `
          <div class="pm-rev-sublist-wrap">
            <button type="button" class="pm-rev-sublist-toggle" data-pm-action="toggle-doc-revs" data-doc-id="${escapeHtml(doc.id)}">
              ${isSublistExpanded ? '▾' : '▸'} Histórico de revisões anteriores (${historicalRevs.length})
            </button>
            ${
              isSublistExpanded
                ? `<div class="pm-rev-sublist" data-role="pm-rev-sublist">
                    ${historicalRevs
                      .map((hr) => {
                        const hStatusLabel = formatRevisionStatusLabel(hr.status)
                        const hFmt = getFileFormatTag(hr.file_name)
                        return `
                        <div class="pm-rev-subrow" data-rev-id="${escapeHtml(hr.id)}">
                          <div class="pm-rev-subrow__info">
                            <span class="pm-rev-label">${escapeHtml(hr.rev_label)}</span>
                            <span class="inbox-tag">${hFmt.label}</span>
                            <span class="rev-status-pill rev-status-pill--${hr.status}">${escapeHtml(hStatusLabel)}</span>
                            <span class="pm-rev-subrow__file" title="${escapeHtml(hr.file_name)}">${escapeHtml(hr.file_name)}</span>
                            <span class="pm-rev-subrow__meta">
                              ${hr.approved_by_name ? `Aprovado por ${escapeHtml(hr.approved_by_name)} · ` : ''}
                              ${escapeHtml(formatDateTime(hr.uploaded_at))}
                            </span>
                            ${
                              hr.status === 'rejected' && hr.rejection_reason
                                ? `<span class="pm-rev-subrow__reason">Motivo: ${escapeHtml(hr.rejection_reason)}</span>`
                                : ''
                            }
                          </div>
                          <div class="pm-rev-subrow__actions">
                            <button type="button" class="layers-dock__btn" data-pm-action="open-tool" data-doc-id="${escapeHtml(doc.id)}" data-rev-id="${escapeHtml(hr.id)}">Abrir Visualizador ↗</button>
                            <button type="button" class="layers-dock__btn" data-pm-action="compare" data-doc-id="${escapeHtml(doc.id)}" data-base-id="${escapeHtml(hr.id)}" data-target-id="${escapeHtml(primaryRev.id)}">Comparar ↗</button>
                          </div>
                        </div>
                      `
                      })
                      .join('')}
                  </div>`
                : ''
            }
          </div>
        `
            : ''

        return `
          <article class="pm-doc-v3-card" data-doc-id="${escapeHtml(doc.id)}" data-rev-id="${escapeHtml(primaryRev.id)}">
            <div class="pm-doc-v3-main">
              <!-- Zona 1: Identificação (esquerda) -->
              <div class="pm-doc-v3-id">
                <div class="pm-doc-v3-title-row">
                  <strong class="pm-doc-v3-code">${escapeHtml(doc.code)}</strong>
                  <span class="pm-doc-v3-title">${escapeHtml(doc.title)}</span>
                  <span class="inbox-tag pm-ext-badge">${fmt.label}</span>
                  <span class="pm-rev-label">${escapeHtml(primaryRev.rev_label)}</span>
                </div>
                <div class="pm-doc-v3-meta">
                  <span class="pm-rev-filename" title="${escapeHtml(primaryRev.file_name)}">${escapeHtml(primaryRev.file_name)}</span>
                  <span class="pm-meta-dot">•</span>
                  <span>Enviado por <strong>${escapeHtml(primaryRev.uploaded_by_name ?? 'Usuário')}</strong></span>
                  <span class="pm-meta-dot">•</span>
                  <span>${escapeHtml(formatDateTime(primaryRev.uploaded_at))}</span>
                </div>
              </div>

              <!-- Zona 2: Status e Indicadores (centro) -->
              <div class="pm-doc-v3-status">
                <span class="rev-status-pill rev-status-pill--${primaryRev.status}">${escapeHtml(statusLabel)}</span>
                <span class="pm-notes-indicator ${openNotesCount > 0 ? 'has-open' : ''}">
                  ${openNotesCount > 0 ? `${openNotesCount} apontamento${openNotesCount > 1 ? 's' : ''} aberto${openNotesCount > 1 ? 's' : ''}` : 'Sem pendências'}
                </span>
              </div>

              <!-- Zona 3: Ações (direita) -->
              <div class="pm-doc-v3-actions">
                <button type="button" class="btn btn--primary platform-submit-btn" data-pm-action="open-tool" data-doc-id="${escapeHtml(doc.id)}" data-rev-id="${escapeHtml(primaryRev.id)}">
                  Abrir Visualizador ↗
                </button>
                ${contextualBtnHtml}
                <div class="pm-more-wrap">
                  <button type="button" class="layers-dock__btn pm-more-trigger" data-pm-action="toggle-more-menu" data-doc-id="${escapeHtml(doc.id)}" aria-haspopup="menu" aria-expanded="${String(isMoreOpen)}" title="Mais ações">
                    ⋯
                  </button>
                  ${moreMenuHtml}
                </div>
              </div>
            </div>

            ${uploadFormHtml}
            ${rejectFormHtml}
            ${historyDrawerHtml}
            ${sublistHtml}
          </article>
        `
      })
      .join('') +
      (docsHasMore
        ? `
          <div class="pm-pagination-bar" style="display:flex;justify-content:center;padding:12px 0 4px;">
            <button type="button" class="layers-dock__btn" data-pm-action="load-more-docs" ${isLoadingMoreDocs ? 'disabled' : ''}>
              ${isLoadingMoreDocs ? 'Carregando...' : `Carregar mais documentos (${items.length} de ${docsTotal})`}
            </button>
          </div>
        `
        : '')
  }

  const loadFolderDocumentsPage = async (append: boolean): Promise<void> => {
    if (!activeObraId || currentLevel !== 'files') return
    const offset = append ? items.length : 0
    if (append) {
      isLoadingMoreDocs = true
      renderCards()
    } else {
      isLoadingDocs = true
      items = []
      docsTotal = 0
      docsHasMore = false
      renderCards()
    }

    try {
      const page = await listDocumentsPage(activeObraId, {
        disciplineId: selectedFolderId || undefined,
        limit: DOCS_PAGE_SIZE,
        offset
      })
      const mapped: DocWithRevs[] = page.documents.map((doc) => ({
        doc,
        revisions: doc.revisions ?? []
      }))
      items = append ? [...items, ...mapped] : mapped
      docsTotal = page.total
      docsHasMore = page.hasMore
    } finally {
      isLoadingDocs = false
      isLoadingMoreDocs = false
      renderCards()
    }
  }

  const refreshDocuments = async (): Promise<void> => {
    syncLevelVisibility()
    renderObrasGrid()

    if (!activeObraId) {
      folders = []
      isLoadingFolders = false
      items = []
      docsTotal = 0
      docsHasMore = false
      renderFolders()
      renderCards()
      return
    }

    const reqSeq = ++foldersRequestSeq
    const targetObraId = activeObraId

    try {
      setError(null)
      if (currentLevel !== 'files') {
        // Modo Mestre-Detalhe: carrega somente os metadados + última revisão das pastas da obra selecionada
        isLoadingFolders = true
        renderFolders()
        const loaded = await listObraFolders(targetObraId).catch(() => [] as ObraFolderItem[])
        if (reqSeq !== foldersRequestSeq || activeObraId !== targetObraId) return
        folders = loaded
        isLoadingFolders = false
        renderFolders()
        return
      }

      // Nível 3 (Arquivos da Pasta): carrega a pasta ativa paginada em 1 única consulta (includeRevisions=1)
      const [loadedFolders] = await Promise.all([
        listObraFolders(targetObraId).catch(() => folders),
        loadFolderDocumentsPage(false)
      ])
      if (reqSeq !== foldersRequestSeq || activeObraId !== targetObraId) return
      folders = loadedFolders
      isLoadingFolders = false
      renderFolders()
    } catch (err) {
      isLoadingFolders = false
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao carregar projetos da obra.')
    }
  }

  obraSearchInput.addEventListener('input', () => {
    obraSearchQuery = obraSearchInput.value
    renderObrasGrid()
  })

  obraStatusFilterEl.addEventListener('change', () => {
    const val = obraStatusFilterEl.value
    obraStatusFilter = val === 'ativa' || val === 'pausada' || val === 'concluida' ? val : 'all'
    renderObrasGrid()
  })

  const showObraDetails = (infoObraId: string): void => {
    const obraInfo = obras.find((o) => o.id === infoObraId)
    if (!obraInfo) return
    const docs = Number(obraInfo.documents_count ?? 0)
    const vig = Number(obraInfo.approved_count ?? 0)
    const val = Number(obraInfo.in_review_count ?? 0)
    const pend = Number(obraInfo.open_annotations_count ?? 0)
    const summary = `${obraInfo.code} — ${obraInfo.name}: ${docs} doc(s), ${vig} vigente(s), ${val} em validação, ${pend} pendência(s).`
    setSuccess(summary)
    options.onStatusMessage?.(summary)
  }

  const openObraFolders = (nextObraId: string): void => {
    if (!nextObraId) return
    const changedObra = activeObraId !== nextObraId
    clearToasts()
    closeTopDrawer()
    activeObraId = nextObraId
    selectedFolderId = ''
    selectedFolderName = ''
    if (changedObra) {
      folders = []
    }
    folderSearchQuery = ''
    folderSearchInput.value = ''
    searchQuery = ''
    searchInput.value = ''
    statusFilter = ''
    statusFilterEl.value = ''
    currentLevel = 'folders'
    options.onSelectObra?.(nextObraId)
    void refreshDocuments()
    if (window.matchMedia('(max-width: 767px)').matches) {
      root.dispatchEvent(new CustomEvent('ac:mobile-focus-pastas', { bubbles: true }))
    }
  }

  obrasGridEl.addEventListener('click', (e) => {
    const target = e.target instanceof HTMLElement ? e.target : null
    const firstBtn = target?.closest<HTMLButtonElement>('[data-action="pm-first-obra"]')
    if (firstBtn) {
      openNewObraModal()
      return
    }
  })

  const goBackToObras = (): void => {
    clearToasts()
    closeTopDrawer()
    selectedFolderId = ''
    selectedFolderName = ''
    currentLevel = 'folders'
    syncLevelVisibility()
    renderObrasGrid()
    renderFolders()
  }

  const goBackToFolders = (): void => {
    clearToasts()
    closeTopDrawer()
    selectedFolderId = ''
    selectedFolderName = ''
    currentLevel = 'folders'
    syncLevelVisibility()
    renderObrasGrid()
    renderFolders()
  }

  backToFoldersBtn.addEventListener('click', goBackToFolders)
  filesBreadcrumbEl.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>('[data-action]')
    if (!btn) return
    if (btn.dataset.action === 'pm-back-to-obras') goBackToObras()
    else if (btn.dataset.action === 'pm-back-to-folders') goBackToFolders()
  })

  const openFolderFilesList = (folderId: string, folderName: string): void => {
    clearToasts()
    closeTopDrawer()
    selectedFolderId = folderId
    selectedFolderName = folderName
    searchQuery = ''
    searchInput.value = ''
    statusFilter = ''
    statusFilterEl.value = ''
    currentLevel = 'files'
    syncLevelVisibility()
    void loadFolderDocumentsPage(false).catch((err) => {
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao carregar documentos da pasta.')
    })
  }

  const resolveLatestFolderRevision = async (
    folderId: string
  ): Promise<{ doc: DocumentItem; rev: RevisionItem; allRevs: RevisionItem[] } | null> => {
    if (!activeObraId) return null
    const page = await listDocumentsPage(activeObraId, {
      disciplineId: folderId,
      limit: 5,
      offset: 0
    })
    for (const entry of page.documents) {
      const revs = entry.revisions ?? []
      const preferred =
        revs.find((r) => r.id === entry.current_revision_id) ??
        revs.find((r) => r.status === 'approved') ??
        revs[0]
      if (preferred) {
        return { doc: entry, rev: preferred, allRevs: revs }
      }
    }
    return null
  }

  foldersListEl.addEventListener('click', (e) => {
    const target = e.target instanceof HTMLElement ? e.target : null
    const hideToggle = target?.closest<HTMLElement>('[data-toggle-folder-hide]')
    if (hideToggle && activeObraId) {
      e.stopPropagation()
      const folderId = hideToggle.dataset.toggleFolderHide!
      const nextHidden = hideToggle.dataset.isHidden !== 'true'
      void (async () => {
        try {
          await updateObraFolder(activeObraId!, folderId, { isHidden: nextHidden })
          await refreshDocuments()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao alterar visibilidade da pasta.')
        }
      })()
      return
    }

    const showAllBtn = target?.closest<HTMLButtonElement>('[data-action="pm-show-all-folders"]')
    if (showAllBtn) {
      e.stopPropagation()
      folderCategoryFilter = 'all'
      renderFolders()
      return
    }

    const folderActionBtn = target?.closest<HTMLButtonElement>('[data-folder-action]')
    if (folderActionBtn) {
      e.stopPropagation()
      const folderAction = folderActionBtn.dataset.folderAction
      const folderId = folderActionBtn.dataset.folderId ?? ''
      const folderName = folderActionBtn.dataset.folderName ?? ''
      const hasDocs = folderActionBtn.dataset.folderHasDocs === 'true'
      if (!folderId) return

      if (folderAction === 'open-project') {
        if (!hasDocs) {
          openFolderFilesList(folderId, folderName)
          return
        }
        folderActionBtn.disabled = true
        void (async () => {
          try {
            const latest = await resolveLatestFolderRevision(folderId)
            if (latest) {
              openRevisionInViewerTab({
                documentId: latest.doc.id,
                revisionId: latest.rev.id
              })
            } else {
              openFolderFilesList(folderId, folderName)
            }
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Falha ao abrir projeto da pasta.')
          } finally {
            folderActionBtn.disabled = false
          }
        })()
        return
      }

      if (folderAction === 'open-qr') {
        folderActionBtn.disabled = true
        void (async () => {
          try {
            const latest = await resolveLatestFolderRevision(folderId)
            if (latest) {
              options.onOpenQr(buildContext(latest.doc, latest.rev, latest.allRevs))
            } else {
              setError('Nenhuma revisão disponível com QR Code nesta pasta.')
            }
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Falha ao consultar QR Vigência da pasta.')
          } finally {
            folderActionBtn.disabled = false
          }
        })()
        return
      }
    }

    const card = target?.closest<HTMLElement>('.folder-card[data-folder-id]')
    if (!card) return
    openFolderFilesList(card.dataset.folderId ?? '', card.dataset.folderName ?? '')
  })

  foldersListEl.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const target = e.target instanceof HTMLElement ? e.target : null
    if (target?.closest('button, [data-toggle-folder-hide]')) return
    const card = target?.closest<HTMLElement>('.folder-card[data-folder-id]')
    if (!card) return
    e.preventDefault()
    openFolderFilesList(card.dataset.folderId ?? '', card.dataset.folderName ?? '')
  })

  folderSearchInput.addEventListener('input', () => {
    folderSearchQuery = folderSearchInput.value
    renderFolders()
  })

  for (const btn of folderViewButtons) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.folderView
      if (next === 'list' || next === 'cards') {
        folderViewMode = next
        renderFolders()
      }
    })
  }

  for (const pill of folderFilterPills) {
    pill.addEventListener('click', () => {
      const next = pill.dataset.folderFilter as FolderCategoryFilter | undefined
      if (next) {
        folderCategoryFilter = next
        renderFolders()
      }
    })
  }

  obraShowHistoryEl.addEventListener('change', () => {
    obraShowHistory = obraShowHistoryEl.checked
    renderCards()
  })

  addFolderBtn.addEventListener('click', () => {
    openFolderModal()
  })

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value
    renderCards()
  })

  statusFilterEl.addEventListener('change', () => {
    statusFilter = statusFilterEl.value as RevisionStatus | ''
    renderCards()
  })

  newObraBtn.addEventListener('click', () => {
    openNewObraModal()
  })

  newProjectBtn.addEventListener('click', () => {
    activeTopForm = activeTopForm === 'project' ? 'none' : 'project'
    renderTopDrawer()
  })

  cardsListEl.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>(
      '[data-pm-action], [data-action="pm-cancel-upload"], [data-action="pm-cancel-reject"], [data-action="pm-first-obra"]'
    )
    if (!btn) return

    if (btn.dataset.action === 'pm-first-obra') {
      openNewObraModal()
      return
    }

    if (btn.dataset.action === 'pm-cancel-upload') {
      uploadTargetDocId = null
      renderCards()
      return
    }
    if (btn.dataset.action === 'pm-cancel-reject') {
      rejectTargetRevId = null
      renderCards()
      return
    }

    const action = btn.dataset.pmAction
    const docId = btn.dataset.docId ?? ''
    const revId = btn.dataset.revId ?? ''

    if (action === 'load-more-docs') {
      e.preventDefault()
      if (!isLoadingMoreDocs && docsHasMore) {
        void loadFolderDocumentsPage(true).catch((err) => {
          if (err instanceof ApiError && err.status === 401) return
          setError(err instanceof Error ? err.message : 'Falha ao carregar mais documentos.')
        })
      }
      return
    }

    if (action === 'toggle-more-menu') {
      e.preventDefault()
      e.stopPropagation()
      openMoreMenuDocId = openMoreMenuDocId === docId ? null : docId
      renderCards()
      return
    }

    if (action === 'toggle-doc-revs') {
      e.preventDefault()
      e.stopPropagation()
      if (expandedDocHistoryIds.has(docId)) expandedDocHistoryIds.delete(docId)
      else expandedDocHistoryIds.add(docId)
      renderCards()
      return
    }

    // Qualquer ação escolhida fecha o menu ⋯
    if (openMoreMenuDocId !== null) {
      openMoreMenuDocId = null
    }

    if (action === 'download-file' && revId) {
      e.preventDefault()
      e.stopPropagation()
      const fileName = btn.dataset.fileName || 'projeto.dwg'
      void (async () => {
        try {
          const file = await downloadRevisionAsFile(revId, fileName)
          const url = URL.createObjectURL(file)
          const a = document.createElement('a')
          a.href = url
          a.download = file.name
          document.body.appendChild(a)
          a.click()
          a.remove()
          window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao baixar arquivo.')
        }
      })()
      renderCards()
      return
    }

    if (action === 'toggle-upload') {
      uploadTargetDocId = uploadTargetDocId === docId ? null : docId
      renderCards()
      return
    }

    if (action === 'open-tool') {
      e.preventDefault()
      e.stopPropagation()
      if (docId && revId) {
        openRevisionInViewerTab({ documentId: docId, revisionId: revId })
      }
      return
    }

    if (action === 'delete-draft') {
      btn.disabled = true
      void (async () => {
        try {
          await deleteDraftRevision(revId)
          setSuccess('Rascunho excluído com sucesso.')
          await refreshDocuments()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao excluir rascunho.')
        } finally {
          btn.disabled = false
        }
      })()
      return
    }

    if (action === 'qr') {
      const entry = items.find((i) => i.doc.id === docId)
      const rev = entry?.revisions.find((r) => r.id === revId)
      if (entry && rev) {
        options.onOpenQr(buildContext(entry.doc, rev, entry.revisions))
      }
      return
    }

    if (action === 'compare') {
      e.preventDefault()
      e.stopPropagation()
      openCompareInViewerTab({
        obraId: activeObraId,
        documentId: docId,
        baseRevisionId: btn.dataset.baseId ?? null,
        targetRevisionId: btn.dataset.targetId ?? null
      })
      return
    }

    if (action === 'submit') {
      btn.disabled = true
      void (async () => {
        try {
          await submitRevisionForReview(revId)
          setSuccess('Revisão enviada para validação (Em análise).')
          await refreshDocuments()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao enviar para validação.')
        } finally {
          btn.disabled = false
        }
      })()
      return
    }

    if (action === 'approve') {
      btn.disabled = true
      void (async () => {
        try {
          const res = await approveRevision(revId)
          setSuccess(
            res.status === 'approved'
              ? 'Revisão autorizada na alçada final e promovida para Vigente!'
              : 'Etapa de verificação autorizada com sucesso.'
          )
          await refreshDocuments()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Não foi possível autorizar esta etapa.')
        } finally {
          btn.disabled = false
        }
      })()
      return
    }

    if (action === 'reject') {
      rejectTargetRevId = rejectTargetRevId === revId ? null : revId
      renderCards()
      return
    }

    if (action === 'plot') {
      btn.disabled = true
      void (async () => {
        try {
          const res = await emitRevisionPlot(revId, { copiesCount: 1 })
          setSuccess(`Plotagem registrada (${res.emission.copies_count} cópia) e gravada no audit_logs.`)
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao registrar plotagem.')
        } finally {
          btn.disabled = false
        }
      })()
      return
    }

    if (action === 'history') {
      if (expandedHistoryRevId === revId) {
        expandedHistoryRevId = null
        renderCards()
        return
      }
      expandedHistoryRevId = revId
      renderCards()
      void (async () => {
        try {
          const [annotations, logs] = await Promise.all([
            listRevisionAnnotations(revId).catch(() => [] as AnnotationItem[]),
            activeObraId && can('view_audit_logs', { obraId: activeObraId })
              ? listAuditLogsForRevision({ obraId: activeObraId, documentId: docId, revisionId: revId }).catch(
                  () => null
                )
              : Promise.resolve(null)
          ])
          historyCache.set(revId, { annotations, logs })
          renderCards()
        } catch {
          // keep empty state
        }
      })()
    }
  })

  cardsListEl.addEventListener('submit', (e) => {
    const form = e.target
    if (!(form instanceof HTMLFormElement)) return

    if (form.dataset.action === 'pm-reject-form') {
      e.preventDefault()
      const revId = form.dataset.revId
      const reason = form.querySelector<HTMLInputElement>('[data-field="reason"]')?.value.trim() ?? ''
      if (!revId || !reason) {
        setError('Informe o motivo da reprovação.')
        return
      }
      void (async () => {
        try {
          await rejectRevision(revId, reason)
          rejectTargetRevId = null
          setSuccess('Revisão reprovada e devolvida com justificativa registrada.')
          await refreshDocuments()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao reprovar revisão.')
        }
      })()
      return
    }

    if (form.dataset.action === 'pm-upload-rev-form') {
      e.preventDefault()
      const docId = form.dataset.docId
      const file = form.querySelector<HTMLInputElement>('[data-field="file"]')?.files?.[0]
      const revLabel = form.querySelector<HTMLInputElement>('[data-field="revLabel"]')?.value.trim()
      const mode = form.querySelector<HTMLSelectElement>('[data-field="mode"]')?.value
      if (!docId || !file) {
        setError('Selecione um arquivo (.dwg, .dxf, .pdf ou .ifc).')
        return
      }
      const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]')
      if (btn) btn.disabled = true
      void (async () => {
        try {
          await uploadRevision(docId, {
            file,
            revLabel: revLabel || undefined,
            submitForReview: mode === 'in_review'
          })
          uploadTargetDocId = null
          setSuccess(`Nova revisão (${file.name}) enviada com sucesso.`)
          await refreshDocuments()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao enviar revisão.')
        } finally {
          if (btn) btn.disabled = false
        }
      })()
    }
  })

  root.addEventListener('click', (e) => {
    if (!openMoreMenuDocId) return
    const target = e.target instanceof HTMLElement ? e.target : null
    if (!target?.closest('.pm-more-wrap')) {
      openMoreMenuDocId = null
      renderCards()
    }
  })

  return {
    element: root,
    load: async (ctx) => {
      obras = ctx.obras
      disciplines = ctx.disciplines
      expandedHistoryRevId = null
      historyCache.clear()

      const hasCurrentValid = Boolean(activeObraId && obras.some((o) => o.id === activeObraId))
      const hasCtxValid = Boolean(ctx.obraId && obras.some((o) => o.id === ctx.obraId))

      if (!hasCurrentValid) {
        activeObraId = hasCtxValid ? ctx.obraId : obras[0]?.id ?? null
        selectedFolderId = ''
        selectedFolderName = ''
        folderSearchQuery = ''
        folderSearchInput.value = ''
        folders = []
        currentLevel = activeObraId ? 'folders' : 'obras'
      } else if (currentLevel === 'obras' && activeObraId) {
        currentLevel = 'folders'
      }

      if (!activeObraId) {
        clearToasts()
        syncLevelVisibility()
        renderObrasGrid()
        renderFolders()
        return
      }

      await refreshDocuments()
    },
    openNewObraModal,
    clear: () => {
      clearToasts()
      currentLevel = 'obras'
      activeObraId = null
      items = []
      folders = []
      selectedFolderId = ''
      selectedFolderName = ''
      expandedHistoryRevId = null
      historyCache.clear()
      closeTopDrawer()
      obrasGridEl.innerHTML = ''
      cardsListEl.innerHTML = ''
      foldersListEl.innerHTML = ''
      syncLevelVisibility()
    },
    dispose: () => {
      clearToasts()
      root.remove()
    }
  }
}
