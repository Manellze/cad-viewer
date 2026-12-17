import { ApiError } from '../api/client'
import { can, getPermissionDeniedReason } from '../auth/permissions'
import {
  createDeliverableSchedule,
  fetchDeliverableSchedules,
  updateDeliverableSchedule,
  type DeliverableScheduleItem,
  type ScheduleStatus
} from '../api/phase2Api'
import type {
  DisciplineItem,
  DocumentItem,
  ObraItem,
  ObraMemberItem
} from '../api/revisionsApi'

export interface SchedulesViewOptions {
  onOpenRevision?: (documentId: string, revisionId: string) => void
  onSelectObra?: (obraId: string) => void
  onStatusMessage?: (message: string) => void
}

export interface SchedulesViewController {
  element: HTMLElement
  load: (context: {
    obraId: string
    obras: readonly ObraItem[]
    disciplines: readonly DisciplineItem[]
    members: readonly ObraMemberItem[]
    documents: readonly DocumentItem[]
  }) => Promise<void>
  clear: () => void
  dispose: () => void
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatDateBr(iso: string | null | undefined): string {
  if (!iso) return '—'
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim())
  if (!m) return iso
  return `${m[3]}/${m[2]}/${m[1]}`
}

function getErr(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error && err.message.trim()) return err.message
  return fallback
}

export function createSchedulesView(
  options: SchedulesViewOptions = {}
): SchedulesViewController {
  const root = document.createElement('section')
  root.className = 'p2-view p2-schedules'
  root.dataset.role = 'schedules-view'

  root.innerHTML = `
    <div class="auth-view-stack">
      <!-- Faixa de Contexto Superior -->
      <section class="context-strip" aria-label="Contexto de Entregas">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="sch-obra-select" aria-label="Selecionar obra do cronograma"></select>
          <button type="button" class="btn-ghost-tech" data-action="sch-refresh">
            <span aria-hidden="true">↻</span>
            <span>Atualizar</span>
          </button>
        </div>
        <div class="context-strip-left">
          <span class="context-strip-title">Programação de Entregas dos Projetistas</span>
        </div>
      </section>

      <!-- Cabeçalho Técnico + Filtros + Ação Principal -->
      <section class="pm-page-header" aria-labelledby="delivHeading">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>CRONOGRAMA TÉCNICO &amp; MARCOS DE PROJETO</span>
          </div>
          <h1 id="delivHeading" class="pm-page-title">Programação de Entregas dos Projetistas</h1>
          <p class="pm-page-subtitle">Controle de datas planejadas, entregas realizadas, revisões vinculadas e cumprimento de SLA.</p>
        </div>

        <div class="pm-header-actions">
          <select class="pm-filter-select" data-role="sch-filter-discipline" aria-label="Filtrar por disciplina">
            <option value="">Todas as disciplinas</option>
          </select>
          <select class="pm-filter-select" data-role="sch-filter-designer" aria-label="Filtrar por projetista">
            <option value="">Todos os projetistas</option>
          </select>
          <select class="pm-filter-select" data-role="sch-filter-status" aria-label="Filtrar por status">
            <option value="">Status: Todos</option>
            <option value="planned">Programada</option>
            <option value="in_progress">Em andamento</option>
            <option value="delivered">Entregue</option>
            <option value="cancelled">Cancelada</option>
          </select>
          <button type="button" class="btn-primary-tech" data-action="sch-toggle-form">
            <span class="btn-dot" aria-hidden="true"></span>
            <span>+ Programar entrega</span>
          </button>
        </div>
      </section>

      <!-- Faixa Compacta de KPIs de Cronograma -->
      <section class="pm-kpi-strip" aria-label="Resumo do Cronograma de Entregas">
        <div class="pm-kpi-cell pm-kpi-cell--accent">
          <span class="pm-kpi-label">Entregas Programadas</span>
          <span class="pm-kpi-val pm-kpi-val--yellow" data-role="sch-kpi-total">00</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Realizadas / No Prazo</span>
          <span class="pm-kpi-val pm-kpi-val--green" data-role="sch-kpi-done">00</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Aguardando Entrega</span>
          <span class="pm-kpi-val" data-role="sch-kpi-pending">00</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Em Atraso</span>
          <span class="pm-kpi-val pm-kpi-val--red" data-role="sch-kpi-late">00</span>
        </div>
      </section>

      <p class="platform-error auth-feedback" data-role="sch-error" hidden></p>

      <!-- Contêiner da Tabela Corporativa de Entregas -->
      <section class="folders-section-card" aria-label="Tabela de Entregas Programadas">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">CRONOGRAMA DE MARCOS POR DISCIPLINA</span>
            <span class="folders-count-badge" data-role="sch-count-badge">0 registro(s)</span>
          </div>
          <div class="folders-summary-right">
            <span>SLA • DATAS PLANEJADAS &amp; REALIZADAS</span>
          </div>
        </div>

        <div data-role="sch-table-container"></div>
      </section>
    </div>

    <!-- Modal Programar Entrega Técnica -->
    <div class="obra-modal-backdrop" data-role="sch-modal" hidden>
      <div class="obra-modal kb-modal-card" role="dialog" aria-modal="true" aria-labelledby="schModalTitle">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="obra-modal__header">
          <h3 id="schModalTitle">Programar Entrega Técnica</h3>
          <button type="button" class="obra-modal__close" data-action="sch-cancel-form" aria-label="Fechar">×</button>
        </div>

        <form class="obra-modal__form" data-role="sch-form" novalidate>
          <label class="obra-modal__field">
            <span>Descrição da Entrega / Marco *</span>
            <input type="text" data-role="sch-input-title" placeholder="ex.: Projeto Executivo — Pavimento Tipo" required />
          </label>

          <div class="kb-modal-grid">
            <label class="obra-modal__field">
              <span>Disciplina *</span>
              <select data-role="sch-input-discipline"></select>
            </label>
            <label class="obra-modal__field">
              <span>Projetista Responsável</span>
              <select data-role="sch-input-designer"></select>
            </label>
            <label class="obra-modal__field">
              <span>Data Planejada *</span>
              <input type="date" data-role="sch-input-planned" required />
            </label>
            <label class="obra-modal__field">
              <span>Documento / Revisão</span>
              <select data-role="sch-input-document"></select>
            </label>
          </div>

          <p class="platform-error" data-role="sch-modal-error" hidden></p>

          <div class="obra-modal__footer">
            <button type="button" class="topbar-user__logout" data-action="sch-cancel-form">Cancelar</button>
            <button type="submit" class="btn-primary-tech" data-action="sch-submit">
              <span class="btn-dot" aria-hidden="true"></span>
              <span data-role="sch-submit-label">Salvar Programação</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  `

  const obraSelectEl = root.querySelector<HTMLSelectElement>('[data-role="sch-obra-select"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="sch-refresh"]')!
  const filterDisc = root.querySelector<HTMLSelectElement>('[data-role="sch-filter-discipline"]')!
  const filterDesigner = root.querySelector<HTMLSelectElement>('[data-role="sch-filter-designer"]')!
  const filterStatus = root.querySelector<HTMLSelectElement>('[data-role="sch-filter-status"]')!
  const toggleFormBtn = root.querySelector<HTMLButtonElement>('[data-action="sch-toggle-form"]')!
  const kpiTotalEl = root.querySelector<HTMLSpanElement>('[data-role="sch-kpi-total"]')!
  const kpiDoneEl = root.querySelector<HTMLSpanElement>('[data-role="sch-kpi-done"]')!
  const kpiPendingEl = root.querySelector<HTMLSpanElement>('[data-role="sch-kpi-pending"]')!
  const kpiLateEl = root.querySelector<HTMLSpanElement>('[data-role="sch-kpi-late"]')!
  const countBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="sch-count-badge"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="sch-error"]')!
  const tableContainerEl = root.querySelector<HTMLDivElement>('[data-role="sch-table-container"]')!
  const modalBackdropEl = root.querySelector<HTMLDivElement>('[data-role="sch-modal"]')!
  const formEl = root.querySelector<HTMLFormElement>('[data-role="sch-form"]')!
  const modalErrorEl = root.querySelector<HTMLParagraphElement>('[data-role="sch-modal-error"]')!
  const inputTitle = root.querySelector<HTMLInputElement>('[data-role="sch-input-title"]')!
  const inputDisc = root.querySelector<HTMLSelectElement>('[data-role="sch-input-discipline"]')!
  const inputDesigner = root.querySelector<HTMLSelectElement>('[data-role="sch-input-designer"]')!
  const inputPlanned = root.querySelector<HTMLInputElement>('[data-role="sch-input-planned"]')!
  const inputDoc = root.querySelector<HTMLSelectElement>('[data-role="sch-input-document"]')!
  const submitBtn = root.querySelector<HTMLButtonElement>('[data-action="sch-submit"]')!
  const submitLabelEl = root.querySelector<HTMLSpanElement>('[data-role="sch-submit-label"]')!

  let activeObraId: string | null = null
  let obras: readonly ObraItem[] = []
  let disciplines: readonly DisciplineItem[] = []
  let members: readonly ObraMemberItem[] = []
  let documents: readonly DocumentItem[] = []
  let schedules: DeliverableScheduleItem[] = []

  const setError = (msg: string | null): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
  }

  const syncSelects = (): void => {
    obraSelectEl.innerHTML =
      obras.length > 0
        ? obras
            .map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`)
            .join('')
        : '<option value="">Nenhuma obra vinculada</option>'
    if (activeObraId && obras.some((o) => o.id === activeObraId)) {
      obraSelectEl.value = activeObraId
    }

    const prevDisc = filterDisc.value
    filterDisc.innerHTML = [
      '<option value="">Todas as disciplinas</option>',
      ...disciplines.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.code)} — ${escapeHtml(d.name)}</option>`)
    ].join('')
    if (prevDisc && disciplines.some((d) => d.id === prevDisc)) {
      filterDisc.value = prevDisc
    }

    const prevDesigner = filterDesigner.value
    filterDesigner.innerHTML = [
      '<option value="">Todos os projetistas</option>',
      ...members.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`)
    ].join('')
    if (prevDesigner && members.some((m) => m.id === prevDesigner)) {
      filterDesigner.value = prevDesigner
    }

    inputDisc.innerHTML = disciplines
      .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.code)} — ${escapeHtml(d.name)}</option>`)
      .join('')

    inputDesigner.innerHTML = [
      '<option value="">Não atribuído</option>',
      ...members.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (${escapeHtml(m.effectiveRole)})</option>`)
    ].join('')

    inputDoc.innerHTML = [
      '<option value="">Sem documento vinculado</option>',
      ...documents.map((doc) => `<option value="${escapeHtml(doc.id)}">${escapeHtml(doc.code)} — ${escapeHtml(doc.title)}</option>`)
    ].join('')
  }

  const updateKpis = (): void => {
    const total = schedules.length
    const done = schedules.filter((s) => s.status === 'delivered').length
    const late = schedules.filter((s) => s.is_overdue).length
    const pending = schedules.filter(
      (s) => !s.is_overdue && (s.status === 'planned' || s.status === 'in_progress')
    ).length

    kpiTotalEl.textContent = String(total).padStart(2, '0')
    kpiDoneEl.textContent = String(done).padStart(2, '0')
    kpiPendingEl.textContent = String(pending).padStart(2, '0')
    kpiLateEl.textContent = String(late).padStart(2, '0')
    countBadgeEl.textContent = `${total} registro(s)`
  }

  const renderTable = (): void => {
    const canWrite = can('write_schedule', { obraId: activeObraId })
    const deniedHint = canWrite ? '' : getPermissionDeniedReason('write_schedule')
    toggleFormBtn.hidden = !canWrite
    if (!canWrite) {
      modalBackdropEl.hidden = true
    }

    updateKpis()

    if (schedules.length === 0) {
      tableContainerEl.innerHTML = `
        <div class="empty-blueprint-state">
          <div class="empty-icon-box" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2">
              <rect x="3" y="4" width="18" height="18" rx="2"></rect>
              <line x1="16" y1="2" x2="16" y2="6"></line>
              <line x1="8" y1="2" x2="8" y2="6"></line>
              <line x1="3" y1="10" x2="21" y2="10"></line>
            </svg>
          </div>
          <div class="pm-page-kicker pm-page-kicker--center">CRONOGRAMA SEM MARCOS EXIBIDOS</div>
          <div class="empty-blueprint-title">Nenhuma entrega programada para os filtros selecionados</div>
          <p class="pm-page-subtitle empty-blueprint-desc">
            Clique em "+ Programar entrega" para registrar um marco de disciplina e acompanhar datas planejadas e realizadas.
          </p>
        </div>
      `
      return
    }

    const wrap = document.createElement('div')
    wrap.className = 'table-responsive-wrap'
    wrap.innerHTML = `
      <table class="corp-tech-table" data-role="sch-table">
        <thead>
          <tr>
            <th>Disciplina</th>
            <th>Entrega</th>
            <th>Projetista</th>
            <th>Planejada</th>
            <th>Realizada</th>
            <th>Revisão</th>
            <th>Status</th>
            <th class="corp-tech-th-right">Ações</th>
          </tr>
        </thead>
        <tbody data-role="sch-tbody"></tbody>
      </table>
    `

    const tbody = wrap.querySelector<HTMLTableSectionElement>('[data-role="sch-tbody"]')!

    for (const item of schedules) {
      const tr = document.createElement('tr')
      tr.dataset.role = 'sch-row'
      tr.dataset.scheduleId = item.id
      tr.dataset.overdue = String(item.is_overdue)

      const revCellHtml =
        item.rev_label
          ? `<span class="auth-rev-pill">${escapeHtml(item.rev_label)}</span>`
          : item.document_code
            ? `<span class="disc-tag">${escapeHtml(item.document_code)}</span>`
            : '<span class="corp-tech-muted">—</span>'

      const statusBadgeHtml = item.is_overdue
        ? `<span class="pm-status-badge pm-status-badge--danger">ATRASADA</span>`
        : item.status === 'delivered'
          ? `<span class="pm-status-badge pm-status-badge--active">ENTREGUE</span>`
          : item.status === 'in_progress'
            ? `<span class="pm-status-badge pm-status-badge--paused">EM ANDAMENTO</span>`
            : item.status === 'cancelled'
              ? `<span class="pm-status-badge pm-status-badge--done">CANCELADA</span>`
              : `<span class="pm-status-badge pm-status-badge--info">PROGRAMADA</span>`

      const primaryActionHtml =
        canWrite && item.status !== 'delivered' && item.status !== 'cancelled'
          ? `<button type="button" class="btn-kanban-sm btn-kanban-sm--primary" data-action="sch-deliver" data-schedule-id="${escapeHtml(item.id)}">Registrar Entrega</button>`
          : item.document_id && item.revision_id
            ? `<button type="button" class="btn-kanban-sm" data-action="sch-open-rev" data-doc-id="${escapeHtml(item.document_id)}" data-rev-id="${escapeHtml(item.revision_id)}">Ver Revisão</button>`
            : ''

      const viewRevExtraHtml =
        canWrite && item.status !== 'delivered' && item.status !== 'cancelled' && item.document_id && item.revision_id
          ? `<button type="button" class="btn-kanban-sm" data-action="sch-open-rev" data-doc-id="${escapeHtml(item.document_id)}" data-rev-id="${escapeHtml(item.revision_id)}">Ver Revisão</button>`
          : ''

      const statusSelectHtml = canWrite
        ? `<select class="kanban-stage-select sch-inline-status" data-action="sch-status-select" data-schedule-id="${escapeHtml(item.id)}" aria-label="Alterar status">
            <option value="planned"${item.status === 'planned' ? ' selected' : ''}>Programada</option>
            <option value="in_progress"${item.status === 'in_progress' ? ' selected' : ''}>Em andamento</option>
            <option value="delivered"${item.status === 'delivered' ? ' selected' : ''}>Entregue</option>
            <option value="cancelled"${item.status === 'cancelled' ? ' selected' : ''}>Cancelada</option>
          </select>`
        : `<span class="corp-tech-muted" title="${escapeHtml(deniedHint)}">—</span>`

      tr.innerHTML = `
        <td><span class="disc-tag">${escapeHtml(item.discipline_code)}</span></td>
        <td class="corp-tech-cell-title"></td>
        <td class="corp-tech-cell-secondary">${escapeHtml(item.designer_name ?? '—')}</td>
        <td class="corp-tech-cell-mono">${escapeHtml(formatDateBr(item.planned_date))}</td>
        <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(formatDateBr(item.actual_date))}</td>
        <td>${revCellHtml}</td>
        <td>${statusBadgeHtml}</td>
        <td class="corp-tech-cell-actions">
          <div class="sch-actions-wrap">
            ${primaryActionHtml}
            ${viewRevExtraHtml}
            ${statusSelectHtml}
          </div>
        </td>
      `
      tr.querySelector<HTMLElement>('.corp-tech-cell-title')!.textContent = item.title
      tbody.appendChild(tr)
    }

    tableContainerEl.replaceChildren(wrap)
  }

  const refreshList = async (): Promise<void> => {
    if (!activeObraId) return
    try {
      setError(null)
      schedules = await fetchDeliverableSchedules(activeObraId, {
        disciplineId: filterDisc.value || undefined,
        designerId: filterDesigner.value || undefined,
        status: filterStatus.value || undefined
      })
      renderTable()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(getErr(err, 'Falha ao carregar programação de entregas.'))
    }
  }

  const closeModal = (): void => {
    modalBackdropEl.hidden = true
    modalErrorEl.hidden = true
    formEl.reset()
  }

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (!activeObraId) return
    const title = inputTitle.value.trim()
    const plannedDate = inputPlanned.value
    const disciplineId = inputDisc.value
    if (!title || !plannedDate || !disciplineId) {
      modalErrorEl.hidden = false
      modalErrorEl.textContent = 'Preencha descrição da entrega, disciplina e data planejada.'
      return
    }
    const selectedDoc = documents.find((d) => d.id === inputDoc.value) ?? null

    submitBtn.disabled = true
    submitLabelEl.textContent = 'Salvando...'
    modalErrorEl.hidden = true
    try {
      await createDeliverableSchedule(activeObraId, {
        disciplineId,
        documentId: selectedDoc?.id ?? null,
        revisionId: selectedDoc?.current_revision_id ?? null,
        title,
        designerId: inputDesigner.value || null,
        plannedDate
      })
      closeModal()
      options.onStatusMessage?.(`Entrega "${title}" programada para ${formatDateBr(plannedDate)}.`)
      await refreshList()
    } catch (err) {
      modalErrorEl.hidden = false
      modalErrorEl.textContent = getErr(err, 'Falha ao criar programação de entrega.')
    } finally {
      submitBtn.disabled = false
      submitLabelEl.textContent = 'Salvar Programação'
    }
  }

  const handleTableClick = async (event: MouseEvent): Promise<void> => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target) return

    const deliverBtn = target.closest<HTMLButtonElement>('[data-action="sch-deliver"]')
    if (deliverBtn?.dataset.scheduleId) {
      deliverBtn.disabled = true
      try {
        await updateDeliverableSchedule(deliverBtn.dataset.scheduleId, { status: 'delivered' })
        options.onStatusMessage?.('Entrega registrada como concluída.')
        await refreshList()
      } catch (err) {
        setError(getErr(err, 'Falha ao registrar entrega.'))
      } finally {
        deliverBtn.disabled = false
      }
      return
    }

    const openRevBtn = target.closest<HTMLButtonElement>('[data-action="sch-open-rev"]')
    if (openRevBtn?.dataset.docId && openRevBtn.dataset.revId) {
      event.preventDefault()
      event.stopPropagation()
      options.onOpenRevision?.(openRevBtn.dataset.docId, openRevBtn.dataset.revId)
    }
  }

  const handleTableChange = async (event: Event): Promise<void> => {
    const target = event.target
    if (!(target instanceof HTMLSelectElement) || target.dataset.action !== 'sch-status-select') {
      return
    }
    const id = target.dataset.scheduleId
    if (!id) return
    target.disabled = true
    try {
      await updateDeliverableSchedule(id, { status: target.value as ScheduleStatus })
      options.onStatusMessage?.('Status da programação atualizado.')
      await refreshList()
    } catch (err) {
      setError(getErr(err, 'Falha ao atualizar status da programação.'))
      await refreshList()
    } finally {
      target.disabled = false
    }
  }

  const onObraChange = (): void => {
    const nextObraId = obraSelectEl.value
    if (!nextObraId) return
    activeObraId = nextObraId
    options.onSelectObra?.(nextObraId)
  }

  const onRefreshClick = (): void => {
    void refreshList().then(() => {
      options.onStatusMessage?.('Cronograma de entregas atualizado.')
    })
  }

  const onFilterChange = (): void => {
    void refreshList()
  }

  const onToggleForm = (): void => {
    modalErrorEl.hidden = true
    modalBackdropEl.hidden = false
    inputTitle.focus()
  }

  const onBackdropClick = (e: MouseEvent): void => {
    if (e.target === modalBackdropEl) closeModal()
  }

  const onFormSubmit = (e: SubmitEvent): void => {
    void handleSubmit(e)
  }
  const onContainerClick = (e: MouseEvent): void => {
    void handleTableClick(e)
  }
  const onContainerChange = (e: Event): void => {
    void handleTableChange(e)
  }

  obraSelectEl.addEventListener('change', onObraChange)
  refreshBtn.addEventListener('click', onRefreshClick)
  filterDisc.addEventListener('change', onFilterChange)
  filterDesigner.addEventListener('change', onFilterChange)
  filterStatus.addEventListener('change', onFilterChange)
  toggleFormBtn.addEventListener('click', onToggleForm)
  modalBackdropEl.querySelectorAll('[data-action="sch-cancel-form"]').forEach((btn) => {
    btn.addEventListener('click', closeModal)
  })
  modalBackdropEl.addEventListener('click', onBackdropClick)
  formEl.addEventListener('submit', onFormSubmit)
  tableContainerEl.addEventListener('click', onContainerClick)
  tableContainerEl.addEventListener('change', onContainerChange)

  return {
    element: root,
    load: async (ctx) => {
      activeObraId = ctx.obraId
      obras = ctx.obras
      disciplines = ctx.disciplines
      members = ctx.members
      documents = ctx.documents
      syncSelects()
      await refreshList()
    },
    clear: () => {
      activeObraId = null
      schedules = []
      tableContainerEl.replaceChildren()
      modalBackdropEl.hidden = true
    },
    dispose: () => {
      obraSelectEl.removeEventListener('change', onObraChange)
      refreshBtn.removeEventListener('click', onRefreshClick)
      filterDisc.removeEventListener('change', onFilterChange)
      filterDesigner.removeEventListener('change', onFilterChange)
      filterStatus.removeEventListener('change', onFilterChange)
      toggleFormBtn.removeEventListener('click', onToggleForm)
      modalBackdropEl.removeEventListener('click', onBackdropClick)
      formEl.removeEventListener('submit', onFormSubmit)
      tableContainerEl.removeEventListener('click', onContainerClick)
      tableContainerEl.removeEventListener('change', onContainerChange)
      root.remove()
    }
  }
}
