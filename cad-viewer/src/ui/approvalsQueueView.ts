/**
 * approvalsQueueView.ts — Tela "Fluxo de Autorização" (Engenheiros Verificadores e Aprovadores).
 *
 * Lista revisões submetidas (`in_review`) aguardando verificação ou autorização final,
 * permitindo Abrir no Visualizador (nova aba), Comparar com versão Vigente/Obsoleta anterior,
 * Autorizar (promovendo a Vigente e tornando a anterior Obsoleta) ou Devolver/Reprovar com justificativa.
 */

import { ApiError } from '../api/client'
import {
  approveRevision,
  fetchApprovalQueue,
  rejectRevision,
  type ApprovalQueueItem,
  type ObraItem
} from '../api/revisionsApi'
import { openCompareInViewerTab, openRevisionInViewerTab } from '../viewerLauncher'

export interface ApprovalsQueueViewOptions {
  onSelectObra?: (obraId: string) => void
  onStatusMessage?: (message: string) => void
}

export interface ApprovalsQueueLoadContext {
  obraId?: string | null
  obras?: readonly ObraItem[]
}

export interface ApprovalsQueueViewController {
  element: HTMLElement
  load: (ctx?: ApprovalsQueueLoadContext) => Promise<void>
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

export function createApprovalsQueueView(
  options: ApprovalsQueueViewOptions = {}
): ApprovalsQueueViewController {
  const root = document.createElement('section')
  root.className = 'p2-view approvals-queue-view'
  root.dataset.role = 'approvals-queue-view'

  root.innerHTML = `
    <div class="auth-view-stack">
      <!-- Faixa de Contexto Superior -->
      <section class="context-strip" aria-label="Contexto da Obra em Autorização">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="aq-obra-select" aria-label="Filtrar fila por obra">
            <option value="">Todas as obras</option>
          </select>
          <button type="button" class="btn-ghost-tech" data-action="aq-refresh-top">
            <span aria-hidden="true">↻</span>
            <span>Atualizar</span>
          </button>
        </div>
        <div class="context-strip-left">
          <span class="context-strip-title">Fluxo de Autorização — Fila de Engenheiros</span>
        </div>
      </section>

      <!-- Cabeçalho Técnico da Fila -->
      <section class="pm-page-header" aria-labelledby="aqHeading">
        <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
        <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>ALÇADAS TÉCNICAS &amp; VIGÊNCIA</span>
          </div>
          <div class="auth-heading-row">
            <h1 id="aqHeading" class="pm-page-title">Fila de Fluxo de Autorização</h1>
            <span class="folders-count-badge" data-role="aq-count">0 aguardando decisão</span>
          </div>
          <p class="pm-page-subtitle">Validação técnica, conferência de revisões e liberação oficial para execução em obra.</p>
        </div>

        <div class="pm-header-actions">
          <button type="button" class="btn-primary-tech" data-action="aq-refresh">
            <span aria-hidden="true">↻</span>
            <span>Atualizar fila</span>
          </button>
        </div>
      </section>

      <p class="platform-error auth-feedback" data-role="aq-error" hidden></p>
      <p class="platform-success auth-feedback" data-role="aq-success" hidden></p>

      <!-- Contêiner da Fila / Estado Vazio -->
      <section class="folders-section-card" aria-label="Itens da Fila de Autorização">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">REVISÕES SUBMETIDAS PARA ANÁLISE</span>
          </div>
          <div class="folders-summary-right">
            <span>SLA • VERIFICAÇÃO &amp; APROVAÇÃO</span>
          </div>
        </div>

        <div data-role="aq-list"></div>
      </section>
    </div>
  `

  const obraSelectEl = root.querySelector<HTMLSelectElement>('[data-role="aq-obra-select"]')!
  const countEl = root.querySelector<HTMLSpanElement>('[data-role="aq-count"]')!
  const refreshTopBtn = root.querySelector<HTMLButtonElement>('[data-action="aq-refresh-top"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="aq-refresh"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="aq-error"]')!
  const successEl = root.querySelector<HTMLParagraphElement>('[data-role="aq-success"]')!
  const listEl = root.querySelector<HTMLDivElement>('[data-role="aq-list"]')!

  let queue: ApprovalQueueItem[] = []
  let obras: readonly ObraItem[] = []
  let selectedObraId: string = ''
  let rejectingRevId: string | null = null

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

  const syncObraSelectOptions = (): void => {
    const prevValue = selectedObraId
    const optionsHtml = [
      `<option value="">Todas as obras</option>`,
      ...obras.map(
        (o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`
      )
    ].join('')
    obraSelectEl.innerHTML = optionsHtml
    if (prevValue && obras.some((o) => o.id === prevValue)) {
      obraSelectEl.value = prevValue
    } else {
      obraSelectEl.value = ''
      selectedObraId = ''
    }
  }

  const renderQueue = (): void => {
    const visibleItems = selectedObraId
      ? queue.filter((item) => item.obra_id === selectedObraId)
      : queue

    countEl.textContent = `${visibleItems.length} aguardando decisão`

    if (visibleItems.length === 0) {
      const scopeHint = selectedObraId
        ? 'Não há revisões aguardando verificação técnica ou aprovação final para o seu perfil nesta obra.'
        : 'Não há revisões aguardando verificação técnica ou aprovação final para o seu perfil no momento.'
      listEl.innerHTML = `
        <div class="empty-blueprint-state">
          <div class="empty-icon-box" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
              <polyline points="22 4 12 14.01 9 11.01"></polyline>
            </svg>
          </div>
          <div class="pm-page-kicker pm-page-kicker--center">FILA DE AUTORIZAÇÃO LIMPA</div>
          <div class="empty-blueprint-title">Nenhuma revisão pendente de decisão no momento</div>
          <p class="pm-page-subtitle empty-blueprint-desc">${escapeHtml(scopeHint)}</p>
        </div>
      `
      return
    }

    listEl.innerHTML = `
      <div class="auth-queue-list">
        ${visibleItems
          .map((item) => {
            const isRejecting = rejectingRevId === item.revision_id
            const stageLabel =
              item.required_role === 'verificador'
                ? `Etapa ${item.step_order} · Aguardando Verificação`
                : `Etapa ${item.step_order} · Aguardando Aprovação Final`

            return `
              <article class="auth-item-card" data-revision-id="${escapeHtml(item.revision_id)}">
                <div class="auth-item-main">
                  <div class="auth-item-top">
                    <span class="pm-obra-code-tag">${escapeHtml(item.document_code)}</span>
                    <span class="auth-rev-pill">${escapeHtml(item.rev_label)}</span>
                    <span class="auth-stage-pill">${escapeHtml(stageLabel)}</span>
                    <span class="auth-disc-tag">${escapeHtml(item.discipline_code)}</span>
                  </div>
                  <h2 class="auth-item-title">${escapeHtml(item.document_title)}</h2>
                  <div class="auth-item-meta">
                    <span>Obra: <strong>${escapeHtml(item.obra_code)} — ${escapeHtml(item.obra_name)}</strong></span>
                    <span class="auth-meta-mono">• ${escapeHtml(item.file_name)}</span>
                    ${
                      item.previous_rev_label
                        ? `<span class="auth-meta-mono">• Anterior: ${escapeHtml(item.previous_rev_label)}</span>`
                        : ''
                    }
                  </div>
                </div>

                <div class="auth-item-actions">
                  ${
                    item.previous_revision_id
                      ? `<button type="button" class="btn-ghost-tech" data-aq-action="compare" data-obra-id="${escapeHtml(item.obra_id)}" data-doc-id="${escapeHtml(item.document_id)}" data-base-id="${escapeHtml(item.previous_revision_id)}" data-target-id="${escapeHtml(item.revision_id)}">
                          Comparar (${escapeHtml(item.previous_rev_label ?? 'Anterior')} ↔ ${escapeHtml(item.rev_label)})
                        </button>`
                      : ''
                  }
                  <button type="button" class="btn-ghost-tech" data-aq-action="open-viewer" data-doc-id="${escapeHtml(item.document_id)}" data-rev-id="${escapeHtml(item.revision_id)}">
                    Abrir ↗
                  </button>
                  <button type="button" class="btn-reject-tech" data-aq-action="toggle-reject" data-rev-id="${escapeHtml(item.revision_id)}">
                    Devolver
                  </button>
                  <button type="button" class="btn-approve-tech" data-aq-action="approve" data-rev-id="${escapeHtml(item.revision_id)}">
                    ✓ Aprovar
                  </button>
                </div>

                ${
                  isRejecting
                    ? `
                  <form class="auth-reject-form" data-action="aq-reject-form" data-rev-id="${escapeHtml(item.revision_id)}">
                    <input type="text" class="pm-search-input-field auth-reject-input" data-field="reason" placeholder="Justificativa obrigatória para devolução / reprovação..." required />
                    <button type="submit" class="btn-reject-tech">Confirmar Devolução</button>
                    <button type="button" class="btn-ghost-tech" data-aq-action="cancel-reject">Cancelar</button>
                  </form>
                `
                    : ''
                }
              </article>
            `
          })
          .join('')}
      </div>
    `
  }

  const refresh = async (ctx?: ApprovalsQueueLoadContext): Promise<void> => {
    if (ctx?.obras) {
      obras = ctx.obras
    }
    if (ctx && 'obraId' in ctx) {
      selectedObraId = ctx.obraId ?? ''
    }
    syncObraSelectOptions()

    try {
      setError(null)
      queue = await fetchApprovalQueue()
      renderQueue()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao carregar fila de autorizações.')
    }
  }

  obraSelectEl.addEventListener('change', () => {
    selectedObraId = obraSelectEl.value
    if (selectedObraId) {
      options.onSelectObra?.(selectedObraId)
    }
    renderQueue()
  })

  listEl.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>(
      '[data-aq-action]'
    )
    if (!btn) return
    const action = btn.dataset.aqAction

    if (action === 'open-viewer' && btn.dataset.docId && btn.dataset.revId) {
      e.preventDefault()
      e.stopPropagation()
      openRevisionInViewerTab({ documentId: btn.dataset.docId, revisionId: btn.dataset.revId })
      return
    }

    if (action === 'compare') {
      e.preventDefault()
      e.stopPropagation()
      openCompareInViewerTab({
        obraId: btn.dataset.obraId ?? null,
        documentId: btn.dataset.docId ?? null,
        baseRevisionId: btn.dataset.baseId ?? null,
        targetRevisionId: btn.dataset.targetId ?? null
      })
      return
    }

    if (action === 'toggle-reject' && btn.dataset.revId) {
      rejectingRevId = rejectingRevId === btn.dataset.revId ? null : btn.dataset.revId
      renderQueue()
      return
    }

    if (action === 'cancel-reject') {
      rejectingRevId = null
      renderQueue()
      return
    }

    if (action === 'approve' && btn.dataset.revId) {
      const revId = btn.dataset.revId
      btn.disabled = true
      void (async () => {
        try {
          const res = await approveRevision(revId)
          const msg =
            res.status === 'approved'
              ? 'Revisão autorizada na alçada final, arquivada como Vigente e versão anterior marcada como Obsoleta!'
              : 'Etapa de verificação autorizada e encaminhada à próxima alçada.'
          setSuccess(msg)
          options.onStatusMessage?.(msg)
          await refresh()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao autorizar revisão.')
        } finally {
          btn.disabled = false
        }
      })()
    }
  })

  listEl.addEventListener('submit', (e) => {
    const form = e.target
    if (!(form instanceof HTMLFormElement) || form.dataset.action !== 'aq-reject-form') return
    e.preventDefault()
    const revId = form.dataset.revId
    const reason = form.querySelector<HTMLInputElement>('[data-field="reason"]')?.value.trim() ?? ''
    if (!revId || !reason) {
      setError('Informe a justificativa da devolução / reprovação.')
      return
    }
    const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]')
    if (btn) btn.disabled = true
    void (async () => {
      try {
        await rejectRevision(revId, reason)
        rejectingRevId = null
        const msg = 'Revisão reprovada e devolvida ao projetista com justificativa.'
        setSuccess(msg)
        options.onStatusMessage?.(msg)
        await refresh()
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao reprovar revisão.')
      } finally {
        if (btn) btn.disabled = false
      }
    })()
  })

  const handleRefreshClick = (): void => {
    void refresh().then(() => {
      options.onStatusMessage?.('Fila de autorização atualizada.')
    })
  }

  refreshTopBtn.addEventListener('click', handleRefreshClick)
  refreshBtn.addEventListener('click', handleRefreshClick)

  return {
    element: root,
    load: refresh,
    clear: () => {
      queue = []
      rejectingRevId = null
      listEl.innerHTML = ''
    },
    dispose: () => {
      root.remove()
    }
  }
}
