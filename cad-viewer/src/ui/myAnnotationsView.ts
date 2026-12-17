/**
 * myAnnotationsView.ts — Visão "Pendências & Apontamentos" unificada para todas
 * as obras/pastas permitidas ao usuário (com filtro por obra, status e busca rápida,
 * abertura direta no desenho nas coordenadas X / Y e tratativa/nova revisão).
 */

import { ApiError } from '../api/client'
import {
  fetchMyAnnotations,
  updateAnnotationStatus,
  uploadRevision,
  type AnnotationStatus,
  type MyAnnotationItem,
  type ObraItem
} from '../api/revisionsApi'
import { can } from '../auth/permissions'

export interface AnnotationFocusTarget {
  documentId: string
  revisionId: string
  annotationId: string
  anchorX: number | null
  anchorY: number | null
  layerName: string | null
}

export interface MyAnnotationsViewOptions {
  onOpenInDrawing: (target: AnnotationFocusTarget) => void
  onSelectObra?: (obraId: string) => void
  onPendingCountChange?: (count: number) => void
  onStatusMessage?: (message: string) => void
}

export interface MyAnnotationsViewController {
  element: HTMLElement
  load: (obras: readonly ObraItem[]) => Promise<void>
  clear: () => void
  dispose: () => void
}

const STATUS_LABELS: Record<AnnotationStatus, string> = {
  open: 'Em aberto',
  in_progress: 'Em andamento',
  resolved: 'Resolvido'
}

const PRIORITY_LABELS: Record<string, string> = {
  low: 'Baixa',
  medium: 'Média',
  high: 'Alta',
  urgent: 'Urgente'
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function suggestNextRevFromLabel(currentLabel: string): string {
  const m = /^R(\d+)$/i.exec(currentLabel.trim())
  if (!m) return ''
  const next = Number.parseInt(m[1], 10) + 1
  return `R${String(next).padStart(2, '0')}`
}

function formatTargetLocation(item: MyAnnotationItem): string {
  const parts: string[] = []
  if (item.layer_name) {
    if (item.layer_name.startsWith('PDF:P')) {
      parts.push(`PDF Pág. ${item.layer_name.slice(5)}`)
    } else {
      parts.push(item.layer_name)
    }
  }
  if (typeof item.anchor_x === 'number' && typeof item.anchor_y === 'number') {
    parts.push(`X: ${item.anchor_x.toFixed(2)}, Y: ${item.anchor_y.toFixed(2)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : 'Sem ponto específico'
}

export function createMyAnnotationsView(
  options: MyAnnotationsViewOptions
): MyAnnotationsViewController {
  const root = document.createElement('section')
  root.className = 'p2-view inbox-view'
  root.dataset.role = 'my-annotations-view'

  root.innerHTML = `
    <div class="auth-view-stack">
      <!-- Faixa de Contexto Superior Unificada -->
      <section class="context-strip" aria-label="Contexto de Pendências">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="inbox-filter-obra" aria-label="Filtrar pendências por obra">
            <option value="">Todas as obras permitidas</option>
          </select>
          <button type="button" class="btn-ghost-tech" data-action="inbox-refresh">
            <span aria-hidden="true">↻</span>
            <span>Atualizar</span>
          </button>
        </div>

        <div class="context-strip-left">
          <span class="context-strip-title">Meus Apontamentos e Pendências (@Menções)</span>
        </div>
      </section>

      <!-- Cabeçalho Técnico da Tela de Pendências -->
      <section class="pm-page-header" aria-labelledby="pendHeading">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>REVISÃO TÉCNICA &amp; RASTREABILIDADE CAD</span>
          </div>
          <div class="auth-heading-row">
            <h1 id="pendHeading" class="pm-page-title">Apontamentos e Pendências</h1>
            <span class="folders-count-badge" data-role="inbox-summary-pill">0 pendência(s) em aberto</span>
          </div>
          <p class="pm-page-subtitle">Acompanhe apontamentos vinculados às coordenadas das pranchas, responda e libere revisões.</p>
        </div>

        <div class="pm-header-actions">
          <select class="pm-filter-select" data-role="inbox-filter-status" aria-label="Filtrar por status da pendência">
            <option value="">Todos os status</option>
            <option value="open">Em aberto</option>
            <option value="in_progress">Em andamento</option>
            <option value="resolved">Resolvidos</option>
          </select>

          <div class="pm-search-box">
            <svg class="pm-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              type="search"
              class="pm-search-input-field"
              data-role="inbox-search"
              placeholder="Buscar apontamento, prancha ou autor..."
            />
          </div>
        </div>
      </section>

      <p class="platform-error auth-feedback" data-role="inbox-error" hidden></p>
      <p class="platform-success auth-feedback" data-role="inbox-success" hidden></p>

      <!-- Lista Estruturada de Apontamentos -->
      <section class="folders-section-card" aria-label="Lista de Pendências">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">HISTÓRICO DE APONTAMENTOS NAS PRANCHAS</span>
            <span class="folders-count-badge" data-role="inbox-total-badge">0 registro(s)</span>
          </div>
          <div class="folders-summary-right">
            <span>VÍNCULO COORDENADO • X / Y</span>
          </div>
        </div>

        <div class="pendency-list" data-role="inbox-list"></div>
      </section>
    </div>
  `

  const statusFilterEl = root.querySelector<HTMLSelectElement>('[data-role="inbox-filter-status"]')!
  const obraFilterEl = root.querySelector<HTMLSelectElement>('[data-role="inbox-filter-obra"]')!
  const searchInputEl = root.querySelector<HTMLInputElement>('[data-role="inbox-search"]')!
  const summaryPillEl = root.querySelector<HTMLSpanElement>('[data-role="inbox-summary-pill"]')!
  const totalBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="inbox-total-badge"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="inbox-refresh"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="inbox-error"]')!
  const successEl = root.querySelector<HTMLParagraphElement>('[data-role="inbox-success"]')!
  const listEl = root.querySelector<HTMLDivElement>('[data-role="inbox-list"]')!

  let items: MyAnnotationItem[] = []
  let searchQuery = ''
  let expandedRespondId: string | null = null
  let expandedUploadId: string | null = null

  const setError = (msg: string | null): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
    if (msg) successEl.hidden = true
  }

  const setSuccess = (msg: string | null): void => {
    successEl.hidden = !msg
    successEl.textContent = msg ?? ''
    if (msg) errorEl.hidden = true
  }

  const renderItems = (): void => {
    const term = searchQuery.trim().toLowerCase()
    const filtered = items.filter((item) => {
      if (!term) return true
      const hay = `${item.obra_code} ${item.discipline_code} ${item.document_code} ${item.document_title} ${item.rev_label} ${item.body} ${item.author_name} ${item.kanban_column_title ?? ''}`.toLowerCase()
      return hay.includes(term)
    })

    totalBadgeEl.textContent = `${filtered.length} registro(s)`

    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-blueprint-state empty-blueprint-state--flush">
          <div class="pm-page-kicker pm-page-kicker--center">NENHUM APONTAMENTO ENCONTRADO</div>
          <p class="pm-page-subtitle">Ajuste os filtros de obra, status ou termo de busca.</p>
        </div>
      `
      return
    }

    listEl.innerHTML = filtered
      .map((item) => {
        const priorityKey = item.priority ?? 'medium'
        const priorityLabel = PRIORITY_LABELS[priorityKey] ?? 'Média'
        const isResolved = item.status === 'resolved'
        const statusBadgeLabel =
          item.status === 'resolved'
            ? '✓ RESOLVIDO'
            : item.status === 'in_progress'
              ? '● EM ANDAMENTO'
              : '● EM ABERTO'
        const targetLoc = formatTargetLocation(item)
        const isResponding = expandedRespondId === item.id
        const isUploading = expandedUploadId === item.id
        const canUploadRev = can('upload_revision', {
          obraId: item.obra_id,
          disciplineId: item.discipline_id
        })
        const mentionedLabel =
          item.mentioned_names && item.mentioned_names.length > 0
            ? item.mentioned_names.join(', ')
            : item.assignee_name || ''

        return `
          <article class="pendency-card ${isResolved ? '' : 'pendency-card--open'}" data-annotation-id="${escapeHtml(item.id)}">
            <div class="pendency-card-top">
              <div class="pendency-tags">
                <span class="pm-obra-code-tag">${escapeHtml(item.obra_code)}</span>
                <span class="disc-tag">${escapeHtml(item.discipline_code)}</span>
                <span class="pendency-doc-title">${escapeHtml(item.document_code)} · ${escapeHtml(item.rev_label)}</span>
                <span class="pendency-doc-sub">${escapeHtml(item.document_title)}</span>
              </div>

              <div class="pendency-status-right">
                <span>Criticidade: <strong>${escapeHtml(priorityLabel)}</strong></span>
                <span class="pm-status-badge ${isResolved ? 'pm-status-badge--active' : 'pm-status-badge--paused'}">
                  ${escapeHtml(statusBadgeLabel)}
                </span>
              </div>
            </div>

            <p class="pendency-comment">${escapeHtml(item.body)}</p>

            <div class="pendency-footer">
              <div class="pendency-meta-chips">
                <span>Solicitado por: <strong>${escapeHtml(item.author_name)}</strong></span>
                ${mentionedLabel ? `<span>@Menções: <strong>${escapeHtml(mentionedLabel)}</strong></span>` : ''}
                <span class="pendency-target-mono">Alvo: ${escapeHtml(targetLoc)}</span>
                ${item.kanban_column_title ? `<span>Kanban: <strong>${escapeHtml(item.kanban_column_title)}</strong></span>` : ''}
              </div>

              <div class="pendency-actions">
                <button type="button" class="btn-open-cad" data-action="inbox-open-drawing" data-ann-id="${escapeHtml(item.id)}">
                  <span>Abrir no Desenho</span>
                  <span aria-hidden="true">↗</span>
                </button>
                ${
                  canUploadRev && !isResolved
                    ? `<button type="button" class="btn-ghost-tech" data-action="inbox-toggle-upload-rev" data-ann-id="${escapeHtml(item.id)}">
                        ${isUploading ? 'Fechar Envio' : '+ Nova Revisão'}
                      </button>`
                    : ''
                }
                <button type="button" class="btn-ghost-tech" data-action="inbox-toggle-respond" data-ann-id="${escapeHtml(item.id)}">
                  <span>${isResponding ? 'Fechar tratativa' : isResolved ? 'Reabrir / Ver Tratativa' : 'Responder / Marcar Resolvido'}</span>
                </button>
              </div>
            </div>

            ${
              isUploading && canUploadRev
                ? `
              <form class="pendency-inline-panel" data-action="inbox-upload-rev-form" data-ann-id="${escapeHtml(item.id)}" data-doc-id="${escapeHtml(item.document_id)}" novalidate>
                <input type="file" class="platform-file-input" data-field="file" accept=".dwg,.dxf,.pdf,.ifc" required />
                <input type="text" class="pm-search-input-field pendency-rev-input" data-field="revLabel" value="${escapeHtml(suggestNextRevFromLabel(item.rev_label))}" placeholder="Ex.: R02" />
                <button type="submit" class="btn-primary-tech" data-role="inbox-upload-btn">
                  Enviar Revisão p/ Validação
                </button>
                <button type="button" class="btn-ghost-tech" data-action="inbox-cancel-upload-rev">Cancelar</button>
              </form>
            `
                : ''
            }

            ${
              isResponding
                ? `
              <div class="pendency-respond-box" data-role="inbox-respond-box">
                <textarea class="pendency-respond-textarea" rows="2" data-role="inbox-comment" placeholder="Registre a tratativa ou resposta técnica (opcional)..."></textarea>
                <div class="pendency-respond-actions">
                  ${
                    isResolved
                      ? `<button type="button" class="btn-ghost-tech" data-action="inbox-set-status" data-ann-id="${escapeHtml(item.id)}" data-next-status="open">
                          Reabrir Pendência
                        </button>`
                      : `<button type="button" class="btn-ghost-tech" data-action="inbox-set-status" data-ann-id="${escapeHtml(item.id)}" data-next-status="in_progress">
                          Em andamento
                        </button>
                        <button type="button" class="btn-approve-tech" data-action="inbox-set-status" data-ann-id="${escapeHtml(item.id)}" data-next-status="resolved">
                          ✓ Marcar Resolvido
                        </button>`
                  }
                </div>
              </div>
            `
                : ''
            }
          </article>
        `
      })
      .join('')
  }

  const refreshList = async (): Promise<void> => {
    try {
      setError(null)
      const statusVal = statusFilterEl.value as AnnotationStatus | ''
      const obraVal = obraFilterEl.value
      const res = await fetchMyAnnotations({
        status: statusVal,
        obraId: obraVal || undefined,
        scope: 'all'
      })
      items = res.annotations
      summaryPillEl.textContent = `${res.pendingCount} pendência(s) em aberto`
      options.onPendingCountChange?.(res.pendingCount)
      renderItems()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao carregar pendências.')
    }
  }

  const handleListClick = (event: MouseEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target) return

    const openBtn = target.closest<HTMLButtonElement>('[data-action="inbox-open-drawing"]')
    if (openBtn?.dataset.annId) {
      event.preventDefault()
      event.stopPropagation()
      const item = items.find((i) => i.id === openBtn.dataset.annId)
      if (!item) return
      options.onOpenInDrawing({
        documentId: item.document_id,
        revisionId: item.revision_id,
        annotationId: item.id,
        anchorX: item.anchor_x,
        anchorY: item.anchor_y,
        layerName: item.layer_name
      })
      return
    }

    const uploadToggleBtn = target.closest<HTMLButtonElement>('[data-action="inbox-toggle-upload-rev"]')
    if (uploadToggleBtn?.dataset.annId) {
      expandedUploadId = expandedUploadId === uploadToggleBtn.dataset.annId ? null : uploadToggleBtn.dataset.annId
      expandedRespondId = null
      renderItems()
      return
    }

    if (target.closest('[data-action="inbox-cancel-upload-rev"]')) {
      expandedUploadId = null
      renderItems()
      return
    }

    const toggleBtn = target.closest<HTMLButtonElement>('[data-action="inbox-toggle-respond"]')
    if (toggleBtn?.dataset.annId) {
      expandedRespondId = expandedRespondId === toggleBtn.dataset.annId ? null : toggleBtn.dataset.annId
      expandedUploadId = null
      renderItems()
      return
    }

    const statusBtn = target.closest<HTMLButtonElement>('[data-action="inbox-set-status"]')
    if (statusBtn?.dataset.annId && statusBtn.dataset.nextStatus) {
      const annId = statusBtn.dataset.annId
      const nextStatus = statusBtn.dataset.nextStatus as AnnotationStatus
      const card = statusBtn.closest<HTMLElement>('.pendency-card')
      const comment = card?.querySelector<HTMLTextAreaElement>('[data-role="inbox-comment"]')?.value.trim()
      statusBtn.disabled = true
      void (async () => {
        try {
          await updateAnnotationStatus(annId, nextStatus, comment || undefined)
          expandedRespondId = null
          const msg = `Apontamento atualizado para "${STATUS_LABELS[nextStatus]}".`
          setSuccess(msg)
          options.onStatusMessage?.(msg)
          await refreshList()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao atualizar status do apontamento.')
        } finally {
          statusBtn.disabled = false
        }
      })()
    }
  }

  const handleListSubmit = (event: SubmitEvent): void => {
    const form = event.target
    if (!(form instanceof HTMLFormElement) || form.dataset.action !== 'inbox-upload-rev-form') return
    event.preventDefault()

    const annId = form.dataset.annId
    const docId = form.dataset.docId
    const file = form.querySelector<HTMLInputElement>('[data-field="file"]')?.files?.[0] ?? null
    const revLabel = form.querySelector<HTMLInputElement>('[data-field="revLabel"]')?.value.trim() ?? ''
    const submitBtn = form.querySelector<HTMLButtonElement>('[data-role="inbox-upload-btn"]')
    if (!annId || !docId || !file) {
      setError('Selecione o novo arquivo (.dwg, .dxf, .pdf ou .ifc) para enviar a revisão.')
      return
    }

    const prevText = submitBtn?.textContent ?? ''
    if (submitBtn) {
      submitBtn.disabled = true
      submitBtn.textContent = 'Enviando...'
    }

    void (async () => {
      try {
        const rev = await uploadRevision(docId, {
          file,
          revLabel: revLabel || undefined,
          submitForReview: true,
          addressedAnnotationIds: [annId]
        })
        expandedUploadId = null
        const msg = `Nova revisão ${rev.rev_label} enviada para validação com apontamento tratado e pronta para comparação!`
        setSuccess(msg)
        options.onStatusMessage?.(msg)
        await refreshList()
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao enviar nova revisão.')
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false
          submitBtn.textContent = prevText
        }
      }
    })()
  }

  const handleFilterChange = (): void => {
    if (obraFilterEl.value) {
      options.onSelectObra?.(obraFilterEl.value)
    }
    void refreshList()
  }

  const handleSearchInput = (): void => {
    searchQuery = searchInputEl.value
    renderItems()
  }

  const handleRefreshClick = (): void => {
    void refreshList().then(() => {
      options.onStatusMessage?.('Lista de apontamentos atualizada.')
    })
  }

  statusFilterEl.addEventListener('change', handleFilterChange)
  obraFilterEl.addEventListener('change', handleFilterChange)
  searchInputEl.addEventListener('input', handleSearchInput)
  refreshBtn.addEventListener('click', handleRefreshClick)
  listEl.addEventListener('click', handleListClick)
  listEl.addEventListener('submit', handleListSubmit)

  return {
    element: root,
    load: async (obras) => {
      const currentObra = obraFilterEl.value
      obraFilterEl.innerHTML = [
        '<option value="">Todas as obras permitidas</option>',
        ...obras.map(
          (o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`
        )
      ].join('')
      if (currentObra && obras.some((o) => o.id === currentObra)) {
        obraFilterEl.value = currentObra
      }
      await refreshList()
    },
    clear: () => {
      items = []
      searchQuery = ''
      searchInputEl.value = ''
      expandedRespondId = null
      expandedUploadId = null
      listEl.innerHTML = ''
      summaryPillEl.textContent = '0 pendência(s) em aberto'
      totalBadgeEl.textContent = '0 registro(s)'
      options.onPendingCountChange?.(0)
      setError(null)
      setSuccess(null)
    },
    dispose: () => {
      statusFilterEl.removeEventListener('change', handleFilterChange)
      obraFilterEl.removeEventListener('change', handleFilterChange)
      searchInputEl.removeEventListener('input', handleSearchInput)
      refreshBtn.removeEventListener('click', handleRefreshClick)
      listEl.removeEventListener('click', handleListClick)
      listEl.removeEventListener('submit', handleListSubmit)
      root.remove()
    }
  }
}
