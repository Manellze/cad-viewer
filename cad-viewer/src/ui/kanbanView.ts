import { ApiError } from '../api/client'
import { can, getPermissionDeniedReason } from '../auth/permissions'
import {
  addKanbanComment,
  createKanbanTask,
  fetchKanbanBoard,
  moveKanbanTask,
  updateKanbanTask,
  type KanbanColumnItem,
  type KanbanOrigin,
  type KanbanPriority,
  type KanbanTaskItem
} from '../api/phase2Api'
import type {
  DisciplineItem,
  DocumentItem,
  ObraItem,
  ObraMemberItem
} from '../api/revisionsApi'

import type { AnnotationFocusTarget } from './myAnnotationsView'

export interface KanbanViewOptions {
  onOpenRevision?: (documentId: string, revisionId: string) => void
  onOpenAnnotationTarget?: (target: AnnotationFocusTarget) => void
  onSelectObra?: (obraId: string) => void
  onBoardMutated?: () => void
  onStatusMessage?: (message: string) => void
}

export interface KanbanViewController {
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

const PRIORITY_LABELS: Record<KanbanPriority, string> = {
  low: 'Baixa',
  medium: 'Média',
  high: 'Alta',
  urgent: 'Urgente'
}

const ORIGIN_LABELS: Record<KanbanOrigin, string> = {
  canteiro: 'Canteiro',
  escritorio: 'Escritório'
}

const COLUMN_ACCENTS = ['#facc15', '#3b82f6', '#38bdf8', '#4ade80']

function resolveColumnAccent(col: KanbanColumnItem, index: number): string {
  const slug = (col.slug || '').toLowerCase()
  const title = (col.title || '').toLowerCase()
  if (slug.includes('done') || slug.includes('conclu') || title.includes('conclu') || title.includes('liberado')) {
    return '#4ade80'
  }
  if (slug.includes('verif') || slug.includes('review') || title.includes('verif')) {
    return '#38bdf8'
  }
  if (slug.includes('proj') || slug.includes('progress') || title.includes('projeto') || title.includes('escrit')) {
    return '#3b82f6'
  }
  if (slug.includes('demand') || slug.includes('canteiro') || slug.includes('todo') || title.includes('canteiro')) {
    return '#facc15'
  }
  return COLUMN_ACCENTS[index % COLUMN_ACCENTS.length]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function getErr(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error && err.message.trim()) return err.message
  return fallback
}

export function createKanbanView(options: KanbanViewOptions = {}): KanbanViewController {
  const root = document.createElement('section')
  root.className = 'p2-view p2-kanban'
  root.dataset.role = 'kanban-view'

  root.innerHTML = `
    <div class="auth-view-stack">
      <!-- Faixa de Contexto Superior -->
      <section class="context-strip" aria-label="Contexto do Kanban">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="kb-obra-select" aria-label="Selecionar obra do Kanban"></select>
          <button type="button" class="btn-ghost-tech" data-action="kb-refresh">
            <span aria-hidden="true">↻</span>
            <span>Atualizar</span>
          </button>
        </div>
        <div class="context-strip-left">
          <span class="context-strip-title">Kanban Canteiro ↔ Escritório</span>
        </div>
      </section>

      <!-- Cabeçalho Técnico + Filtros do Quadro -->
      <section class="pm-page-header" aria-labelledby="kanbanHeading">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>FLUXO INTEGRADO OBRA • PROJETO</span>
          </div>
          <h1 id="kanbanHeading" class="pm-page-title">Kanban Canteiro ↔ Escritório</h1>
          <p class="pm-page-subtitle">Acompanhe demandas de campo, revisão técnica, verificação e liberação de pranchas.</p>
        </div>

        <div class="pm-header-actions">
          <select class="pm-filter-select" data-role="kb-filter-discipline" aria-label="Filtrar por disciplina">
            <option value="">Todas as disciplinas</option>
          </select>
          <select class="pm-filter-select" data-role="kb-filter-origin" aria-label="Filtrar por origem">
            <option value="">Origem: Todas</option>
            <option value="canteiro">Canteiro</option>
            <option value="escritorio">Escritório</option>
          </select>
          <select class="pm-filter-select" data-role="kb-filter-priority" aria-label="Filtrar por prioridade">
            <option value="">Prioridade: Todas</option>
            <option value="urgent">Urgente</option>
            <option value="high">Alta</option>
            <option value="medium">Média</option>
            <option value="low">Baixa</option>
          </select>
          <button type="button" class="btn-primary-tech" data-action="kb-toggle-form">
            <span class="btn-dot" aria-hidden="true"></span>
            <span>+ Nova tarefa</span>
          </button>
        </div>
      </section>

      <p class="platform-error auth-feedback" data-role="kb-error" hidden></p>

      <!-- Quadro de 4 Colunas Uniformes -->
      <section class="kanban-board" data-role="kb-board" aria-label="Colunas do Kanban"></section>
    </div>

    <!-- Modal Nova / Editar Tarefa Kanban -->
    <div class="obra-modal-backdrop" data-role="kb-task-modal" hidden>
      <div class="obra-modal kb-modal-card" role="dialog" aria-modal="true" aria-labelledby="kbModalTitle">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="obra-modal__header">
          <h3 id="kbModalTitle" data-role="kb-form-title">Nova Tarefa — Kanban Canteiro ↔ Escritório</h3>
          <button type="button" class="obra-modal__close" data-action="kb-cancel-form" aria-label="Fechar">×</button>
        </div>

        <form class="obra-modal__form" data-role="kb-task-form" novalidate>
          <label class="obra-modal__field">
            <span>Título da Tarefa *</span>
            <input type="text" data-role="kb-input-title" placeholder="ex.: Compatibilizar passagem de prumada na viga V-12" required />
          </label>

          <label class="obra-modal__field">
            <span>Descrição Técnica</span>
            <textarea class="pendency-respond-textarea" rows="2" data-role="kb-input-desc" placeholder="Detalhes da demanda ou ajuste necessário..."></textarea>
          </label>

          <div class="kb-modal-grid">
            <label class="obra-modal__field">
              <span>Origem</span>
              <select data-role="kb-input-origin">
                <option value="canteiro">Canteiro</option>
                <option value="escritorio">Escritório</option>
              </select>
            </label>
            <label class="obra-modal__field">
              <span>Prioridade</span>
              <select data-role="kb-input-priority">
                <option value="medium">Média</option>
                <option value="high">Alta</option>
                <option value="urgent">Urgente</option>
                <option value="low">Baixa</option>
              </select>
            </label>
            <label class="obra-modal__field">
              <span>Disciplina</span>
              <select data-role="kb-input-discipline"></select>
            </label>
            <label class="obra-modal__field">
              <span>Responsável</span>
              <select data-role="kb-input-assignee"></select>
            </label>
            <label class="obra-modal__field">
              <span>Prancha vinculada</span>
              <select data-role="kb-input-document"></select>
            </label>
            <label class="obra-modal__field">
              <span>Prazo</span>
              <input type="date" data-role="kb-input-due" />
            </label>
          </div>

          <div class="obra-modal__footer">
            <button type="button" class="topbar-user__logout" data-action="kb-cancel-form">Cancelar</button>
            <button type="submit" class="btn-primary-tech" data-action="kb-submit-form">
              <span class="btn-dot" aria-hidden="true"></span>
              <span data-role="kb-submit-label">Salvar Tarefa</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  `

  const obraSelectEl = root.querySelector<HTMLSelectElement>('[data-role="kb-obra-select"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="kb-refresh"]')!
  const filterDisc = root.querySelector<HTMLSelectElement>('[data-role="kb-filter-discipline"]')!
  const filterOrigin = root.querySelector<HTMLSelectElement>('[data-role="kb-filter-origin"]')!
  const filterPriority = root.querySelector<HTMLSelectElement>('[data-role="kb-filter-priority"]')!
  const toggleFormBtn = root.querySelector<HTMLButtonElement>('[data-action="kb-toggle-form"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="kb-error"]')!
  const modalBackdropEl = root.querySelector<HTMLDivElement>('[data-role="kb-task-modal"]')!
  const formEl = root.querySelector<HTMLFormElement>('[data-role="kb-task-form"]')!
  const formTitleEl = root.querySelector<HTMLElement>('[data-role="kb-form-title"]')!
  const inputTitle = root.querySelector<HTMLInputElement>('[data-role="kb-input-title"]')!
  const inputOrigin = root.querySelector<HTMLSelectElement>('[data-role="kb-input-origin"]')!
  const inputPriority = root.querySelector<HTMLSelectElement>('[data-role="kb-input-priority"]')!
  const inputDisc = root.querySelector<HTMLSelectElement>('[data-role="kb-input-discipline"]')!
  const inputAssignee = root.querySelector<HTMLSelectElement>('[data-role="kb-input-assignee"]')!
  const inputDocument = root.querySelector<HTMLSelectElement>('[data-role="kb-input-document"]')!
  const inputDue = root.querySelector<HTMLInputElement>('[data-role="kb-input-due"]')!
  const inputDesc = root.querySelector<HTMLTextAreaElement>('[data-role="kb-input-desc"]')!
  const submitBtn = root.querySelector<HTMLButtonElement>('[data-action="kb-submit-form"]')!
  const submitLabelEl = root.querySelector<HTMLSpanElement>('[data-role="kb-submit-label"]')!
  const boardEl = root.querySelector<HTMLElement>('[data-role="kb-board"]')!

  let activeObraId: string | null = null
  let obras: readonly ObraItem[] = []
  let disciplines: readonly DisciplineItem[] = []
  let members: readonly ObraMemberItem[] = []
  let documents: readonly DocumentItem[] = []
  let columns: KanbanColumnItem[] = []
  let tasks: KanbanTaskItem[] = []
  let editingTaskId: string | null = null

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

    const prevFilterDisc = filterDisc.value
    filterDisc.innerHTML = [
      '<option value="">Todas as disciplinas</option>',
      ...disciplines.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.code)} — ${escapeHtml(d.name)}</option>`)
    ].join('')
    if (prevFilterDisc && disciplines.some((d) => d.id === prevFilterDisc)) {
      filterDisc.value = prevFilterDisc
    }

    inputDisc.innerHTML = [
      '<option value="">Sem disciplina</option>',
      ...disciplines.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.code)} — ${escapeHtml(d.name)}</option>`)
    ].join('')

    inputAssignee.innerHTML = [
      '<option value="">Sem responsável</option>',
      ...members.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (${escapeHtml(m.effectiveRole)})</option>`)
    ].join('')

    inputDocument.innerHTML = [
      '<option value="">Sem prancha vinculada</option>',
      ...documents.map((doc) => `<option value="${escapeHtml(doc.id)}">${escapeHtml(doc.code)} — ${escapeHtml(doc.title)}</option>`)
    ].join('')
  }

  const renderBoard = (): void => {
    const canWrite = can('write_kanban', { obraId: activeObraId })
    const deniedHint = canWrite ? '' : getPermissionDeniedReason('write_kanban')
    toggleFormBtn.hidden = !canWrite
    if (!canWrite) {
      modalBackdropEl.hidden = true
    }

    const fragment = document.createDocumentFragment()

    columns.forEach((col, index) => {
      const colTasks = tasks.filter((t) => t.column_id === col.id)
      const colAccent = resolveColumnAccent(col, index)

      const colEl = document.createElement('section')
      colEl.className = 'kanban-col'
      colEl.dataset.role = 'kb-column'
      colEl.dataset.columnId = col.id
      colEl.dataset.columnSlug = col.slug
      colEl.style.setProperty('--col-accent', colAccent)

      colEl.innerHTML = `
        <header class="kanban-col-head">
          <div class="kanban-col-title">
            <span class="kanban-col-dot" aria-hidden="true"></span>
            <span>${escapeHtml(col.title)}</span>
          </div>
          <span class="folders-count-badge">${colTasks.length}</span>
        </header>
        <div class="kanban-col-body"></div>
      `

      const cardsHost = colEl.querySelector<HTMLDivElement>('.kanban-col-body')!

      if (colTasks.length === 0) {
        cardsHost.innerHTML = '<div class="kanban-empty-slot">Nenhuma tarefa nesta coluna.</div>'
      } else {
        const isDoneCol = colAccent === '#4ade80'
        for (const task of colTasks) {
          const card = document.createElement('article')
          card.className = `kanban-card ${isDoneCol ? 'kanban-card--resolved' : 'kanban-card--open'}`
          card.dataset.role = 'kb-task-card'
          card.dataset.taskId = task.id

          const sheetLabel = task.document_code
            ? `Prancha ${task.document_code}${task.rev_label ? ` ${task.rev_label}` : ''}`
            : ''
          const sheetRefHtml = sheetLabel
            ? task.document_id && task.revision_id
              ? `<button type="button" class="kanban-sheet-ref kanban-sheet-ref--btn" data-action="kb-open-rev" data-doc-id="${escapeHtml(task.document_id)}" data-rev-id="${escapeHtml(task.revision_id)}" title="${escapeHtml(sheetLabel)}">
                  <span class="kanban-sheet-ref__label">${escapeHtml(sheetLabel)}</span>
                  <span class="kanban-sheet-ref__tag">CAD</span>
                </button>`
              : `<div class="kanban-sheet-ref" title="${escapeHtml(sheetLabel)}">
                  <span class="kanban-sheet-ref__label">${escapeHtml(sheetLabel)}</span>
                  <span class="kanban-sheet-ref__tag">CAD</span>
                </div>`
            : ''

          const colOptions = columns
            .map(
              (c) =>
                `<option value="${escapeHtml(c.id)}"${c.id === task.column_id ? ' selected' : ''}>${escapeHtml(c.title)}</option>`
            )
            .join('')

          const commentsHtml = task.comments
            .map(
              (c) =>
                `<li class="kanban-comment-item"><strong>${escapeHtml(c.author_name)}:</strong> <span></span></li>`
            )
            .join('')

          const linkedAnnBadgeHtml = task.annotation_id
            ? '<span class="ktag ktag--linked" data-role="kb-linked-annotation-badge">Apontamento Vinculado</span>'
            : ''

          const hasViewAction = Boolean(
            (task.annotation_id && task.document_id && task.revision_id) ||
              (task.document_id && task.revision_id)
          )
          const viewActionHtml = hasViewAction
            ? task.annotation_id
              ? `<button type="button" class="btn-kanban-sm btn-kanban-sm--primary" data-action="kb-view-annotation" data-task-id="${escapeHtml(task.id)}">Ver no Projeto ↗</button>`
              : `<button type="button" class="btn-kanban-sm btn-kanban-sm--primary" data-action="kb-open-rev" data-doc-id="${escapeHtml(task.document_id!)}" data-rev-id="${escapeHtml(task.revision_id!)}">Ver no Projeto ↗</button>`
            : ''

          const metaBits: string[] = []
          if (task.assignee_name) metaBits.push(`Resp.: ${escapeHtml(task.assignee_name)}`)
          if (task.due_date) metaBits.push(`Prazo: ${escapeHtml(task.due_date)}`)
          const metaRowHtml =
            metaBits.length > 0 ? `<div class="kanban-card-meta">${metaBits.join(' · ')}</div>` : ''

          card.innerHTML = `
            <div class="kanban-tags">
              <span class="ktag ktag--origin">${escapeHtml(ORIGIN_LABELS[task.origin])}</span>
              <span class="ktag">${escapeHtml(PRIORITY_LABELS[task.priority])}</span>
              ${task.discipline_code ? `<span class="ktag">${escapeHtml(task.discipline_code)}</span>` : ''}
              ${linkedAnnBadgeHtml}
            </div>

            <h2 class="kanban-card-title"></h2>
            ${task.description ? '<p class="kanban-card-desc"></p>' : ''}
            ${metaRowHtml}
            ${sheetRefHtml}

            <div class="kanban-stage-row">
              <select class="kanban-stage-select" data-action="kb-move-select" data-task-id="${escapeHtml(task.id)}" aria-label="Mover tarefa para coluna" ${canWrite ? '' : `disabled title="${escapeHtml(deniedHint)}"`}>
                ${colOptions}
              </select>
            </div>

            ${
              viewActionHtml || canWrite
                ? `<div class="kanban-action-row">
                    ${viewActionHtml}
                    ${canWrite ? `<button type="button" class="btn-kanban-sm" data-action="kb-edit-task" data-task-id="${escapeHtml(task.id)}">Editar</button>` : ''}
                  </div>`
                : ''
            }

            ${commentsHtml ? `<ul class="kanban-comments-list">${commentsHtml}</ul>` : ''}

            ${
              canWrite
                ? `<form class="kanban-comment-box" data-action="kb-comment-form" data-task-id="${escapeHtml(task.id)}">
                    <input type="text" class="kanban-comment-input" data-role="kb-comment-input" placeholder="Adicionar comentário..." />
                    <button type="submit" class="btn-kanban-sm">Enviar</button>
                  </form>`
                : ''
            }
          `

          card.querySelector<HTMLElement>('.kanban-card-title')!.textContent = task.title
          if (task.description) {
            card.querySelector<HTMLElement>('.kanban-card-desc')!.textContent = task.description
          }
          const commentSpans = card.querySelectorAll<HTMLSpanElement>('.kanban-comment-item span')
          task.comments.forEach((c, i) => {
            if (commentSpans[i]) commentSpans[i].textContent = c.body
          })

          cardsHost.appendChild(card)
        }
      }

      fragment.appendChild(colEl)
    })

    boardEl.replaceChildren(fragment)
  }

  const refreshBoard = async (): Promise<void> => {
    if (!activeObraId) return
    try {
      setError(null)
      const data = await fetchKanbanBoard(activeObraId, {
        disciplineId: filterDisc.value || undefined,
        origin: filterOrigin.value || undefined,
        priority: filterPriority.value || undefined
      })
      columns = data.columns
      tasks = data.tasks
      renderBoard()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(getErr(err, 'Falha ao carregar quadro Kanban.'))
    }
  }

  const resetForm = (): void => {
    editingTaskId = null
    formTitleEl.textContent = 'Nova Tarefa — Kanban Canteiro ↔ Escritório'
    submitLabelEl.textContent = 'Criar Tarefa'
    inputTitle.value = ''
    inputOrigin.value = 'canteiro'
    inputPriority.value = 'medium'
    inputDisc.value = ''
    inputAssignee.value = ''
    inputDocument.value = ''
    inputDue.value = ''
    inputDesc.value = ''
  }

  const closeModal = (): void => {
    modalBackdropEl.hidden = true
    resetForm()
  }

  const openEditForm = (task: KanbanTaskItem): void => {
    editingTaskId = task.id
    formTitleEl.textContent = 'Editar Tarefa — Kanban'
    submitLabelEl.textContent = 'Salvar Alterações'
    inputTitle.value = task.title
    inputOrigin.value = task.origin
    inputPriority.value = task.priority
    inputDisc.value = task.discipline_id ?? ''
    inputAssignee.value = task.assignee_id ?? ''
    inputDocument.value = task.document_id ?? ''
    inputDue.value = task.due_date ?? ''
    inputDesc.value = task.description ?? ''
    modalBackdropEl.hidden = false
    inputTitle.focus()
  }

  const handleFormSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (!activeObraId) return
    const title = inputTitle.value.trim()
    if (!title) {
      setError('Informe o título da tarefa.')
      return
    }
    const selectedDoc = documents.find((d) => d.id === inputDocument.value) ?? null

    submitBtn.disabled = true
    const prevLabel = submitLabelEl.textContent ?? 'Salvar Tarefa'
    submitLabelEl.textContent = 'Salvando...'
    setError(null)
    try {
      const payload = {
        title,
        description: inputDesc.value.trim() || null,
        origin: inputOrigin.value as KanbanOrigin,
        priority: inputPriority.value as KanbanPriority,
        disciplineId: inputDisc.value || null,
        assigneeId: inputAssignee.value || null,
        documentId: selectedDoc?.id ?? null,
        revisionId: selectedDoc?.current_revision_id ?? null,
        dueDate: inputDue.value || null
      }
      if (editingTaskId) {
        await updateKanbanTask(editingTaskId, payload)
        options.onStatusMessage?.(`Tarefa "${title}" atualizada.`)
      } else {
        await createKanbanTask(activeObraId, payload)
        options.onStatusMessage?.(`Tarefa "${title}" criada no Kanban.`)
      }
      closeModal()
      await refreshBoard()
    } catch (err) {
      setError(getErr(err, 'Falha ao salvar tarefa Kanban.'))
    } finally {
      submitBtn.disabled = false
      submitLabelEl.textContent = prevLabel
    }
  }

  const handleBoardChange = async (event: Event): Promise<void> => {
    const target = event.target
    if (!(target instanceof HTMLSelectElement) || target.dataset.action !== 'kb-move-select') {
      return
    }
    const taskId = target.dataset.taskId
    const nextColId = target.value
    if (!taskId || !nextColId) return

    target.disabled = true
    try {
      await moveKanbanTask(taskId, nextColId)
      options.onStatusMessage?.('Tarefa movida no quadro Kanban.')
      options.onBoardMutated?.()
      await refreshBoard()
    } catch (err) {
      setError(getErr(err, 'Falha ao mover tarefa.'))
      await refreshBoard()
    } finally {
      target.disabled = false
    }
  }

  const handleBoardClick = (event: MouseEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target) return

    const editBtn = target.closest<HTMLButtonElement>('[data-action="kb-edit-task"]')
    if (editBtn?.dataset.taskId) {
      const task = tasks.find((t) => t.id === editBtn.dataset.taskId)
      if (task) openEditForm(task)
      return
    }

    const viewAnnBtn = target.closest<HTMLButtonElement>('[data-action="kb-view-annotation"]')
    if (viewAnnBtn?.dataset.taskId) {
      event.preventDefault()
      event.stopPropagation()
      const task = tasks.find((t) => t.id === viewAnnBtn.dataset.taskId)
      if (task?.annotation_id && task.document_id && task.revision_id) {
        options.onOpenAnnotationTarget?.({
          documentId: task.document_id,
          revisionId: task.revision_id,
          annotationId: task.annotation_id,
          anchorX: task.annotation_anchor_x ?? null,
          anchorY: task.annotation_anchor_y ?? null,
          layerName: task.annotation_layer_name ?? null
        })
      }
      return
    }

    const openRevBtn = target.closest<HTMLButtonElement>('[data-action="kb-open-rev"]')
    if (openRevBtn?.dataset.docId && openRevBtn.dataset.revId) {
      event.preventDefault()
      event.stopPropagation()
      options.onOpenRevision?.(openRevBtn.dataset.docId, openRevBtn.dataset.revId)
    }
  }

  const handleBoardSubmit = async (event: SubmitEvent): Promise<void> => {
    const form = event.target
    if (!(form instanceof HTMLFormElement) || form.dataset.action !== 'kb-comment-form') {
      return
    }
    event.preventDefault()
    const taskId = form.dataset.taskId
    const input = form.querySelector<HTMLInputElement>('[data-role="kb-comment-input"]')
    const body = input?.value.trim() ?? ''
    if (!taskId || !body) return

    try {
      await addKanbanComment(taskId, body)
      if (input) input.value = ''
      options.onStatusMessage?.('Comentário registrado na tarefa.')
      await refreshBoard()
    } catch (err) {
      setError(getErr(err, 'Falha ao enviar comentário.'))
    }
  }

  const onObraChange = (): void => {
    const nextObraId = obraSelectEl.value
    if (!nextObraId) return
    activeObraId = nextObraId
    options.onSelectObra?.(nextObraId)
  }

  const onRefreshClick = (): void => {
    void refreshBoard().then(() => {
      options.onStatusMessage?.('Quadro Kanban atualizado.')
    })
  }

  const onFilterChange = (): void => {
    void refreshBoard()
  }

  const onToggleForm = (): void => {
    resetForm()
    modalBackdropEl.hidden = false
    inputTitle.focus()
  }

  const onBackdropClick = (e: MouseEvent): void => {
    if (e.target === modalBackdropEl) closeModal()
  }

  const onTaskFormSubmit = (e: SubmitEvent): void => {
    void handleFormSubmit(e)
  }
  const onBoardChange = (e: Event): void => {
    void handleBoardChange(e)
  }
  const onBoardSubmit = (e: SubmitEvent): void => {
    void handleBoardSubmit(e)
  }

  obraSelectEl.addEventListener('change', onObraChange)
  refreshBtn.addEventListener('click', onRefreshClick)
  filterDisc.addEventListener('change', onFilterChange)
  filterOrigin.addEventListener('change', onFilterChange)
  filterPriority.addEventListener('change', onFilterChange)
  toggleFormBtn.addEventListener('click', onToggleForm)
  modalBackdropEl.querySelectorAll('[data-action="kb-cancel-form"]').forEach((btn) => {
    btn.addEventListener('click', closeModal)
  })
  modalBackdropEl.addEventListener('click', onBackdropClick)
  formEl.addEventListener('submit', onTaskFormSubmit)
  boardEl.addEventListener('change', onBoardChange)
  boardEl.addEventListener('click', handleBoardClick)
  boardEl.addEventListener('submit', onBoardSubmit)

  return {
    element: root,
    load: async (ctx) => {
      activeObraId = ctx.obraId
      obras = ctx.obras
      disciplines = ctx.disciplines
      members = ctx.members
      documents = ctx.documents
      syncSelects()
      await refreshBoard()
    },
    clear: () => {
      activeObraId = null
      columns = []
      tasks = []
      boardEl.replaceChildren()
      modalBackdropEl.hidden = true
    },
    dispose: () => {
      obraSelectEl.removeEventListener('change', onObraChange)
      refreshBtn.removeEventListener('click', onRefreshClick)
      filterDisc.removeEventListener('change', onFilterChange)
      filterOrigin.removeEventListener('change', onFilterChange)
      filterPriority.removeEventListener('change', onFilterChange)
      toggleFormBtn.removeEventListener('click', onToggleForm)
      modalBackdropEl.removeEventListener('click', onBackdropClick)
      formEl.removeEventListener('submit', onTaskFormSubmit)
      boardEl.removeEventListener('change', onBoardChange)
      boardEl.removeEventListener('click', handleBoardClick)
      boardEl.removeEventListener('submit', onBoardSubmit)
      root.remove()
    }
  }
}
