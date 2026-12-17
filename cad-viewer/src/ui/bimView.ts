/**
 * bimView.ts — Interface da Fase 4: Visualizador BIM/IFC (Vistas, Cortes,
 * Quantitativo IFC com Destaque/Isolamento, Geração de Tarefas no Kanban e
 * Apoio de IA para Levantamento de Orçamento com Revisão Humana).
 */

import { getAuthToken } from '../api/client'
import { createKanbanTask, type KanbanPriority } from '../api/phase2Api'
import {
  createRevisionAnnotation,
  listRevisionAnnotations,
  type ActiveRevisionContext,
  type AnnotationItem,
  type DisciplineItem,
  type DocumentItem
} from '../api/revisionsApi'
import { can, getPermissionDeniedReason } from '../auth/permissions'
import {
  getPerformanceSettings,
  shouldUseHighPerformanceMode
} from '../state/performanceSettings'
import {
  createBimViewer,
  type BimViewPreset,
  type BimViewerController,
  type ClipAxis,
  type ClipPlaneState
} from '../bim/bimViewer'
import {
  parseIfcFile,
  type IfcQuantityGroup,
  type ParsedIfcModel
} from '../bim/ifcParser'
import {
  exportBudgetItemsToCsv,
  exportBudgetItemsToJson,
  recordBudgetReviewAudit,
  requestBudgetStructuring,
  type EditableBudgetItem
} from '../budget/budgetAssistant'

export interface BimViewOptions {
  container: HTMLElement
  showBusy: (title: string, detail?: string) => void
  hideBusy: () => void
  onBackToProjects?: () => void
  onStatusMessage?: (message: string) => void
}

export interface BimViewController {
  setContext: (ctx: {
    obraId: string | null
    obraLabel?: string
    disciplines?: DisciplineItem[]
    documents?: DocumentItem[]
  }) => void
  loadIfcFile: (file: File, revisionContext?: ActiveRevisionContext | null) => Promise<void>
  setCanvasTheme: (theme: 'dark' | 'light') => void
  setPerformanceMode: (highPerformance: boolean) => void
  zoomToFit: () => void
  dispose: () => void
}

type SideTab = 'quantities' | 'properties' | 'annotations' | 'budget'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fmtMetric(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return '—'
  return `${val.toFixed(2)} ${unit}`
}

export function createBimView(options: BimViewOptions): BimViewController {
  const { container, showBusy, hideBusy, onStatusMessage } = options

  let activeObraId: string | null = null
  let activeObraLabel = ''
  let disciplines: DisciplineItem[] = []
  let documents: DocumentItem[] = []

  let model: ParsedIfcModel | null = null
  let activeRevision: ActiveRevisionContext | null = null
  let annotations: AnnotationItem[] = []
  let annotationsLoading = false
  let annotationDraftPrefill = ''
  let sideTab: SideTab = 'quantities'
  let storeyFilter = ''
  let searchFilter = ''
  let activeGroupKey: string | null = null
  let isIsolated = false
  let selectedExpressId: number | null = null

  let clipState: ClipPlaneState = {
    enabled: false,
    axis: 'y',
    positionRatio: 0.65,
    inverted: false
  }

  // Estado do Orçamento IA (revisão humana)
  let budgetNotice = ''
  let budgetMode = ''
  let budgetItems: EditableBudgetItem[] = []

  container.innerHTML = ''
  const root = document.createElement('div')
  root.className = 'bim-view'
  container.appendChild(root)

  root.innerHTML = `
    <div class="bim-topbar">
      <div class="bim-topbar__left">
        <button type="button" class="layers-dock__btn platform-btn--accent" data-action="bim-back-projects">← Voltar para Gestão de Projetos</button>
        <label class="compare-btn compare-btn--primary bim-upload-label">
          <span>Abrir arquivo 3D</span>
          <input type="file" accept=".ifc,.glb,.gltf" class="sr-only" data-role="ifc-file-input" />
        </label>
        <span class="bim-file-meta" data-role="ifc-file-meta">Nenhum modelo IFC carregado</span>
      </div>

      <div class="bim-topbar__views" role="group" aria-label="Vistas 3D">
        <button type="button" class="compare-btn" data-bim-view="perspective">Perspectiva</button>
        <button type="button" class="compare-btn" data-bim-view="top">Topo</button>
        <button type="button" class="compare-btn" data-bim-view="front">Frontal</button>
        <button type="button" class="compare-btn" data-bim-view="side">Lateral</button>
        <button type="button" class="compare-btn" data-bim-view="fit">Enquadrar</button>
        <button
          type="button"
          class="compare-btn bim-walk-toggle-btn"
          data-action="bim-toggle-walk"
          aria-pressed="false"
          disabled
          title="Alternar entre Órbita 3D e Passeio Virtual em 1ª Pessoa (altura 1,70 m)"
        >
          🚶 Passeio 1ª Pessoa
        </button>
      </div>

      <div class="bim-topbar__clip" role="group" aria-label="Plano de corte">
        <label class="compare-toggle">
          <input type="checkbox" data-role="clip-enabled" />
          <span>Corte</span>
        </label>
        <select class="compare-select bim-axis-select" data-role="clip-axis" aria-label="Eixo de corte">
          <option value="y" selected>Eixo Y (Planta)</option>
          <option value="x">Eixo X (Corte X)</option>
          <option value="z">Eixo Z (Corte Z)</option>
        </select>
        <input type="range" min="0" max="100" value="65" class="bim-clip-slider" data-role="clip-pos" aria-label="Posição do corte" />
        <button type="button" class="compare-btn" data-action="clip-invert" title="Inverter direção do corte">Inverter</button>
      </div>
    </div>

    <div class="compare-error" data-role="bim-error" hidden></div>
    <div class="bim-info-banner" data-role="bim-info" hidden></div>

    <div class="bim-workspace">
      <div class="bim-viewport-card">
        <div class="bim-viewport-stage">
          <div class="bim-viewport-host" data-role="bim-3d-host">
            <div class="bim-empty-3d" data-role="bim-empty-3d">
              <h3>Visualizador BIM / IFC (3D)</h3>
              <p>Clique em <strong>Abrir arquivo 3D</strong> para visualizar o modelo 3D, aplicar vistas, passeio virtual em 1ª pessoa e cortes, extrair quantitativos e estruturar itens de orçamento.</p>
            </div>
          </div>
          <div class="bim-walk-hud" data-role="bim-walk-hud" hidden>
            <div class="bim-walk-hud__top">
              <span class="bim-walk-hud__badge">🚶 PASSEIO 1ª PESSOA • 1,70 m</span>
              <span class="bim-walk-hud__elev" data-role="bim-walk-elev">Cota: +1,70 m</span>
              <label class="bim-walk-hud__noclip" title="Desativa colisão com paredes e gravidade para inspecionar shafts e entreforros">
                <input type="checkbox" data-role="bim-noclip" />
                <span>Atravessar Paredes (Noclip)</span>
              </label>
              <button type="button" class="bim-walk-hud__exit" data-action="bim-exit-walk" title="Voltar para modo Órbita 3D (Esc)">
                Órbita 3D
              </button>
            </div>
            <div class="bim-walk-hud__hints">
              <span><strong>WASD / Setas</strong> Andar</span>
              <span><strong>Shift</strong> Correr</span>
              <span><strong>Q / E</strong> Subir/Descer</span>
              <span><strong>Arrastar</strong> Olhar</span>
              <span><strong>2× Clique piso</strong> Teleportar</span>
              <span><strong>Esc</strong> Sair</span>
            </div>
          </div>
        </div>
        <div class="bim-selection-bar" data-role="bim-selection-bar">
          <span data-role="bim-selection-text">Clique em um elemento 3D ou grupo de quantitativo para inspecionar.</span>
          <button type="button" class="compare-btn" data-action="bim-show-all" hidden>Mostrar todos</button>
        </div>
      </div>

      <aside class="bim-sidepanel">
        <div class="bim-side-tabs" role="tablist">
          <button type="button" class="compare-tab is-active" data-bim-tab="quantities" role="tab">Quantitativo</button>
          <button type="button" class="compare-tab" data-bim-tab="properties" role="tab">Propriedades</button>
          <button type="button" class="compare-tab" data-bim-tab="annotations" role="tab">Apontamentos</button>
          <button type="button" class="compare-tab" data-bim-tab="budget" role="tab">Orçamento IA</button>
        </div>
        <div class="bim-side-content" data-role="bim-side-content"></div>
      </aside>
    </div>
  `

  const fileInput = root.querySelector<HTMLInputElement>('[data-role="ifc-file-input"]')!
  root.querySelector<HTMLButtonElement>('[data-action="bim-back-projects"]')?.addEventListener('click', () => {
    options.onBackToProjects?.()
  })
  const fileMetaEl = root.querySelector<HTMLSpanElement>('[data-role="ifc-file-meta"]')!
  const errorEl = root.querySelector<HTMLDivElement>('[data-role="bim-error"]')!
  const infoEl = root.querySelector<HTMLDivElement>('[data-role="bim-info"]')!
  const host3d = root.querySelector<HTMLDivElement>('[data-role="bim-3d-host"]')!
  const selectionTextEl = root.querySelector<HTMLSpanElement>('[data-role="bim-selection-text"]')!
  const showAllBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-show-all"]')!
  const sideContentEl = root.querySelector<HTMLDivElement>('[data-role="bim-side-content"]')!
  const clipEnabledEl = root.querySelector<HTMLInputElement>('[data-role="clip-enabled"]')!
  const clipAxisEl = root.querySelector<HTMLSelectElement>('[data-role="clip-axis"]')!
  const clipPosEl = root.querySelector<HTMLInputElement>('[data-role="clip-pos"]')!
  const clipInvertBtn = root.querySelector<HTMLButtonElement>('[data-action="clip-invert"]')!
  const walkToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-toggle-walk"]')!
  const walkHudEl = root.querySelector<HTMLDivElement>('[data-role="bim-walk-hud"]')!
  const walkElevEl = root.querySelector<HTMLSpanElement>('[data-role="bim-walk-elev"]')!
  const walkNoclipEl = root.querySelector<HTMLInputElement>('[data-role="bim-noclip"]')!
  const walkExitBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-exit-walk"]')!

  const setError = (msg: string): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg
  }

  const setInfo = (msg: string): void => {
    infoEl.hidden = !msg
    infoEl.textContent = msg
  }

  const bimViewer: BimViewerController = createBimViewer({
    container: host3d,
    onWalkStatusChange: (status) => {
      const isWalk = status.mode === 'walk'
      walkToggleBtn.classList.toggle('is-active', isWalk)
      walkToggleBtn.setAttribute('aria-pressed', String(isWalk))
      walkToggleBtn.textContent = isWalk ? '🔄 Órbita 3D' : '🚶 Passeio 1ª Pessoa'
      walkHudEl.hidden = !isWalk
      walkNoclipEl.checked = status.noclip
      const sign = status.elevationM >= 0 ? '+' : ''
      walkElevEl.textContent = `Cota: ${sign}${status.elevationM.toFixed(2).replace('.', ',')} m`
    },
    onElementSelected: (expressID) => {
      selectedExpressId = expressID
      if (!expressID || !model) {
        selectionTextEl.textContent = 'Clique em um elemento 3D ou grupo de quantitativo para inspecionar.'
        return
      }
      const el = model.elements.find((e) => e.expressID === expressID)
      if (!el) {
        selectionTextEl.textContent = `Elemento IFC #${expressID} selecionado.`
        return
      }
      const metrics = [
        el.areaM2 !== null ? `Área: ${el.areaM2.toFixed(2)} m²` : null,
        el.volumeM3 !== null ? `Vol.: ${el.volumeM3.toFixed(2)} m³` : null,
        el.lengthM !== null ? `Comp.: ${el.lengthM.toFixed(2)} m` : null
      ]
        .filter(Boolean)
        .join(' · ')
      selectionTextEl.textContent = `${el.ifcClass} (#${el.expressID}) — ${el.name} · ${el.storey}${metrics ? ` · ${metrics}` : ''}`
      if (sideTab === 'properties' || sideTab === 'quantities') {
        sideTab = 'properties'
        renderSidePanel()
      }
    }
  })

  async function refreshRevisionAnnotations(): Promise<void> {
    if (!activeRevision || !getAuthToken()) {
      annotations = []
      if (sideTab === 'annotations') renderSidePanel()
      return
    }
    annotationsLoading = true
    if (sideTab === 'annotations') renderSidePanel()
    try {
      annotations = await listRevisionAnnotations(activeRevision.revisionId)
    } catch {
      annotations = []
    } finally {
      annotationsLoading = false
      if (sideTab === 'annotations') renderSidePanel()
    }
  }

  function renderPropertiesTab(): void {
    if (!model) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Carregue um arquivo <code>.ifc</code> e clique em um elemento 3D para inspecionar suas propriedades BIM.</p>
        </div>
      `
      return
    }
    const el =
      selectedExpressId !== null
        ? model.elements.find((item) => item.expressID === selectedExpressId) ?? null
        : null

    if (!el) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Nenhum elemento 3D selecionado. Clique diretamente em uma geometria no palco 3D para visualizar Classe IFC, ExpressID, Pavimento e quantitativos.</p>
        </div>
      `
      return
    }

    sideContentEl.innerHTML = `
      <div class="bim-prop-card">
        <div class="bim-prop-card__head">
          <span class="bim-prop-badge">${escapeHtml(el.ifcClass)}</span>
          <span class="bim-prop-id">#${el.expressID}</span>
        </div>
        <h4 class="bim-prop-title">${escapeHtml(el.name || 'Sem nome')}</h4>
        <dl class="bim-prop-grid">
          <div class="bim-prop-row"><dt>Pavimento</dt><dd>${escapeHtml(el.storey)}</dd></div>
          <div class="bim-prop-row"><dt>Área</dt><dd>${escapeHtml(fmtMetric(el.areaM2, 'm²'))}</dd></div>
          <div class="bim-prop-row"><dt>Volume</dt><dd>${escapeHtml(fmtMetric(el.volumeM3, 'm³'))}</dd></div>
          <div class="bim-prop-row"><dt>Comprimento</dt><dd>${escapeHtml(fmtMetric(el.lengthM, 'm'))}</dd></div>
          <div class="bim-prop-row"><dt>Schema IFC</dt><dd>${escapeHtml(model.schema)}</dd></div>
          <div class="bim-prop-row"><dt>Qto_* presente</dt><dd>${el.hasQuantities ? 'Sim' : 'Não'}</dd></div>
        </dl>
        <div class="bim-prop-actions">
          <button type="button" class="compare-btn compare-btn--primary" data-action="bim-annotate-selected">
            Criar apontamento neste elemento
          </button>
        </div>
      </div>
    `

    sideContentEl
      .querySelector<HTMLButtonElement>('[data-action="bim-annotate-selected"]')
      ?.addEventListener('click', () => {
        annotationDraftPrefill = `[${el.ifcClass} #${el.expressID} — ${el.name} (${el.storey})] `
        sideTab = 'annotations'
        renderSidePanel()
        const input = sideContentEl.querySelector<HTMLTextAreaElement>('[data-role="bim-ann-body"]')
        input?.focus()
      })
  }

  function renderAnnotationsTab(): void {
    if (!activeRevision) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Este modelo foi aberto como arquivo local avulso. Abra uma revisão BIM vinculada a uma obra/pasta para registrar apontamentos com <code>@menção</code>.</p>
        </div>
      `
      return
    }

    const canCreate = can('write_annotation')
    const selectedEl =
      model && selectedExpressId !== null
        ? model.elements.find((item) => item.expressID === selectedExpressId) ?? null
        : null
    const targetTag = selectedEl
      ? `Elemento alvo: ${selectedEl.ifcClass} #${selectedEl.expressID} (${selectedEl.storey})`
      : `Revisão ativa: ${activeRevision.documentCode} ${activeRevision.revLabel}`

    const listHtml = annotationsLoading
      ? `<p class="bim-ann-empty">Carregando apontamentos...</p>`
      : annotations.length === 0
        ? `<p class="bim-ann-empty">Nenhum apontamento registrado nesta revisão BIM.</p>`
        : annotations
            .map((a) => {
              const statusLabel =
                a.status === 'resolved'
                  ? 'Resolvido'
                  : a.status === 'in_progress'
                    ? 'Em andamento'
                    : 'Aberto'
              const createdStr = a.created_at
                ? new Date(a.created_at).toLocaleString('pt-BR', {
                    day: '2-digit',
                    month: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit'
                  })
                : ''
              return `
                <article class="bim-ann-card">
                  <div class="bim-ann-card__head">
                    <strong>${escapeHtml(a.author_name || 'Usuário')}</strong>
                    <span class="bim-ann-status bim-ann-status--${escapeHtml(a.status)}">${statusLabel}</span>
                  </div>
                  ${a.layer_name ? `<div class="bim-ann-layer">Alvo: ${escapeHtml(a.layer_name)}</div>` : ''}
                  <p class="bim-ann-body">${escapeHtml(a.body)}</p>
                  <div class="bim-ann-meta">${escapeHtml(createdStr)}</div>
                </article>
              `
            })
            .join('')

    sideContentEl.innerHTML = `
      <div class="bim-ann-panel">
        <div class="bim-ann-context">${escapeHtml(targetTag)}</div>
        ${
          canCreate
            ? `
          <form class="bim-ann-form" data-role="bim-ann-form">
            <textarea
              class="compare-input bim-ann-textarea"
              data-role="bim-ann-body"
              rows="3"
              placeholder="Descreva o apontamento no modelo BIM (use @email ou @nome para mencionar)..."
              required
            >${escapeHtml(annotationDraftPrefill)}</textarea>
            <button type="submit" class="compare-btn compare-btn--primary" data-role="bim-ann-submit">
              Registrar apontamento
            </button>
          </form>
        `
            : `<p class="bim-ann-empty">Seu perfil não possui permissão para criar novos apontamentos.</p>`
        }
        <div class="bim-ann-list">${listHtml}</div>
      </div>
    `

    const form = sideContentEl.querySelector<HTMLFormElement>('[data-role="bim-ann-form"]')
    const textarea = sideContentEl.querySelector<HTMLTextAreaElement>('[data-role="bim-ann-body"]')
    const submitBtn = sideContentEl.querySelector<HTMLButtonElement>('[data-role="bim-ann-submit"]')
    form?.addEventListener('submit', (e) => {
      e.preventDefault()
      const body = textarea?.value.trim() ?? ''
      if (!body || !activeRevision) return
      if (submitBtn) submitBtn.disabled = true
      setError('')
      void (async () => {
        try {
          await createRevisionAnnotation(activeRevision.revisionId, {
            body,
            layerName: selectedEl ? `${selectedEl.ifcClass} #${selectedEl.expressID}` : 'BIM-3D'
          })
          annotationDraftPrefill = ''
          setInfo('Apontamento BIM registrado com sucesso.')
          onStatusMessage?.('Apontamento BIM registrado com sucesso.')
          await refreshRevisionAnnotations()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao registrar apontamento BIM.')
        } finally {
          if (submitBtn) submitBtn.disabled = false
        }
      })()
    })
  }

  function syncTabs(): void {
    root.querySelectorAll<HTMLButtonElement>('[data-bim-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.bimTab === sideTab)
    })
  }

  function renderSidePanel(): void {
    syncTabs()
    if (sideTab === 'properties') {
      renderPropertiesTab()
      return
    }
    if (sideTab === 'annotations') {
      renderAnnotationsTab()
      return
    }
    if (!model) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Carregue um arquivo <code>.ifc</code> para visualizar o quantitativo por classe/pavimento e gerar a estrutura preliminar de orçamento.</p>
        </div>
      `
      return
    }

    if (sideTab === 'quantities') {
      renderQuantitiesTab()
    } else {
      renderBudgetTab()
    }
  }

  function renderQuantitiesTab(): void {
    if (!model) return
    const filtered = model.quantityGroups.filter((g) => {
      if (storeyFilter && g.storey !== storeyFilter) return false
      if (searchFilter) {
        const needle = searchFilter.toLowerCase()
        const hay = `${g.ifcClass} ${g.storey} ${g.sampleNames.join(' ')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })

    const storeyOptions = [
      '<option value="">Todos os pavimentos</option>',
      ...Array.from(new Set(model.quantityGroups.map((g) => g.storey))).map(
        (st) => `<option value="${escapeHtml(st)}" ${st === storeyFilter ? 'selected' : ''}>${escapeHtml(st)}</option>`
      )
    ].join('')

    const canCreateKanbanTask = !getAuthToken() || can('write_kanban', { obraId: activeObraId })
    const kanbanDeniedHint = canCreateKanbanTask ? '' : getPermissionDeniedReason('write_kanban')

    const groupCards = filtered
      .map((g) => {
        const isActive = g.key === activeGroupKey
        return `
          <div class="bim-qty-card ${isActive ? 'is-active' : ''}" data-group-key="${escapeHtml(g.key)}">
            <div class="bim-qty-card__top">
              <strong>${escapeHtml(g.ifcClass)}</strong>
              <span class="diff-badge diff-badge--modified">${g.count} un</span>
            </div>
            <div class="bim-qty-card__meta">
              <span>Pav.: ${escapeHtml(g.storey)}</span>
              <span>Área: ${fmtMetric(g.totalAreaM2, 'm²')}</span>
              <span>Vol.: ${fmtMetric(g.totalVolumeM3, 'm³')}</span>
              <span>Comp.: ${fmtMetric(g.totalLengthM, 'm')}</span>
            </div>
            ${g.missingQuantities ? '<div class="bim-qty-warn">Sem Qto_* no IFC (contagem por unidade)</div>' : ''}
            <div class="bim-qty-card__actions">
              <button type="button" class="compare-btn" data-qty-action="highlight" data-group-key="${escapeHtml(g.key)}">Destacar</button>
              <button type="button" class="compare-btn" data-qty-action="isolate" data-group-key="${escapeHtml(g.key)}">Isolar</button>
              <button type="button" class="compare-btn compare-btn--primary" data-qty-action="task" data-group-key="${escapeHtml(g.key)}" ${canCreateKanbanTask ? '' : `disabled title="${escapeHtml(kanbanDeniedHint)}"`}>+ Tarefa Kanban</button>
            </div>
          </div>
        `
      })
      .join('')

    sideContentEl.innerHTML = `
      <div class="bim-qty-filters">
        <select class="compare-select" data-role="qty-storey-filter">${storeyOptions}</select>
        <input type="text" class="compare-select" data-role="qty-search" placeholder="Filtrar classe ou nome..." value="${escapeHtml(searchFilter)}" />
      </div>
      <div class="bim-qty-summary">
        <span>${model.totalElements} elemento(s) · ${model.quantityGroups.length} grupo(s)</span>
        <button type="button" class="compare-btn" data-action="go-budget-ai">Estruturar Orçamento (IA) →</button>
      </div>
      <div class="bim-qty-list">
        ${groupCards || '<p class="compare-hint">Nenhum grupo encontrado com os filtros atuais.</p>'}
      </div>
    `

    sideContentEl.querySelector<HTMLSelectElement>('[data-role="qty-storey-filter"]')?.addEventListener('change', (e) => {
      storeyFilter = (e.target as HTMLSelectElement).value
      renderQuantitiesTab()
    })

    sideContentEl.querySelector<HTMLInputElement>('[data-role="qty-search"]')?.addEventListener('input', (e) => {
      searchFilter = (e.target as HTMLInputElement).value
      renderQuantitiesTab()
    })

    sideContentEl.querySelector('[data-action="go-budget-ai"]')?.addEventListener('click', () => {
      sideTab = 'budget'
      renderSidePanel()
      if (budgetItems.length === 0) {
        void runBudgetStructuring()
      }
    })

    sideContentEl.querySelectorAll<HTMLButtonElement>('[data-qty-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.groupKey ?? ''
        const action = btn.dataset.qtyAction
        const group = model?.quantityGroups.find((g) => g.key === key)
        if (!group) return

        if (action === 'highlight') {
          activeGroupKey = group.key
          isIsolated = false
          bimViewer.highlightElements(group.expressIds, false)
          showAllBtn.hidden = false
          selectionTextEl.textContent = `Destacado: ${group.ifcClass} (${group.storey}) — ${group.count} elemento(s).`
          renderQuantitiesTab()
        } else if (action === 'isolate') {
          activeGroupKey = group.key
          isIsolated = true
          bimViewer.highlightElements(group.expressIds, true)
          showAllBtn.hidden = false
          selectionTextEl.textContent = `Isolado: ${group.ifcClass} (${group.storey}) — ${group.count} elemento(s).`
          renderQuantitiesTab()
        } else if (action === 'task') {
          void createKanbanTaskFromIfcGroup(group)
        }
      })
    })
  }

  async function createKanbanTaskFromIfcGroup(group: IfcQuantityGroup): Promise<void> {
    if (!model) return
    if (!getAuthToken() || !activeObraId) {
      setError('Faça login na aba CAD (Projetos) e selecione uma obra para enviar tarefas ao Kanban.')
      return
    }
    setError('')

    const matchedDiscipline =
      disciplines.find((d) => {
        const code = d.code.toUpperCase()
        if (group.ifcClass.includes('BEAM') || group.ifcClass.includes('COLUMN') || group.ifcClass.includes('SLAB')) {
          return code.includes('EST')
        }
        return code.includes('ARQ')
      }) ?? disciplines[0] ?? null

    const metricSummary = [
      `${group.count} un`,
      group.totalAreaM2 !== null ? `Área ${group.totalAreaM2.toFixed(2)} m²` : null,
      group.totalVolumeM3 !== null ? `Vol. ${group.totalVolumeM3.toFixed(2)} m³` : null,
      group.totalLengthM !== null ? `Comp. ${group.totalLengthM.toFixed(2)} m` : null
    ]
      .filter(Boolean)
      .join(' | ')

    const title = `[BIM] Conferir ${group.ifcClass} (${group.storey})`
    const description = `Gerado a partir do modelo IFC "${model.fileName}".\nQuantitativo: ${metricSummary}.\nAmostra: ${group.sampleNames.join(', ') || '—'}.${selectedExpressId ? `\nElemento selecionado: #${selectedExpressId}.` : ''}`

    showBusy('Criando tarefa no Kanban', title)
    try {
      const priority: KanbanPriority = group.missingQuantities ? 'high' : 'medium'
      await createKanbanTask(activeObraId, {
        disciplineId: matchedDiscipline?.id ?? null,
        documentId: documents[0]?.id ?? null,
        title,
        description,
        origin: 'escritorio',
        priority
      })
      const msg = `Tarefa "${title}" criada no Kanban da obra ${activeObraLabel || ''} e registrada no audit_logs.`
      setInfo(msg)
      onStatusMessage?.(msg)
    } catch (err) {
      console.error('[BimView] Falha ao criar tarefa Kanban:', err)
      setError(
        err instanceof Error
          ? `Não foi possível criar a tarefa no Kanban: ${err.message}`
          : 'Erro ao criar tarefa no Kanban.'
      )
    } finally {
      hideBusy()
    }
  }

  async function runBudgetStructuring(): Promise<void> {
    if (!model) return
    setError('')
    showBusy('Estruturando orçamento com IA', `${model.quantityGroups.length} grupo(s) IFC`)
    try {
      const res = await requestBudgetStructuring({
        groups: model.quantityGroups,
        fileName: model.fileName,
        obraId: activeObraId
      })
      budgetNotice = res.notice
      budgetMode = res.mode
      budgetItems = res.items.map((item) => ({ ...item }))
      renderBudgetTab()
      onStatusMessage?.(`Estrutura preliminar de orçamento gerada (${budgetItems.length} itens) para revisão humana.`)
    } catch (err) {
      console.error('[BimView] Erro ao estruturar orçamento:', err)
      setError(err instanceof Error ? err.message : 'Falha ao gerar estrutura preliminar de orçamento.')
    } finally {
      hideBusy()
    }
  }

  function renderBudgetTab(): void {
    if (!model) return

    const reviewedCount = budgetItems.filter((i) => i.approvedByHuman).length

    const rowsHtml = budgetItems
      .map((item, idx) => {
        const alertsHtml =
          item.reviewAlerts.length > 0
            ? `<div class="bim-budget-alerts">${item.reviewAlerts
                .map((a) => `<span class="bim-alert-pill">⚠ ${escapeHtml(a)}</span>`)
                .join('')}</div>`
            : ''
        return `
          <div class="bim-budget-card ${item.approvedByHuman ? 'is-approved' : ''}" data-budget-idx="${idx}">
            <div class="bim-budget-card__head">
              <label class="compare-toggle">
                <input type="checkbox" data-bgt-field="approvedByHuman" data-idx="${idx}" ${item.approvedByHuman ? 'checked' : ''} />
                <span>Revisado</span>
              </label>
              <span class="diff-badge ${item.confidence === 'alta' ? 'diff-badge--added' : item.confidence === 'media' ? 'diff-badge--modified' : 'diff-badge--removed'}">
                Confiança: ${escapeHtml(item.confidence)}
              </span>
              <span class="bim-budget-origin">${escapeHtml(item.ifcClass)} · ${escapeHtml(item.storey)}</span>
            </div>
            <div class="bim-budget-grid">
              <label class="bim-bgt-field bim-bgt-field--wide">
                <span>Serviço / Item</span>
                <input type="text" class="compare-select" data-bgt-field="serviceName" data-idx="${idx}" value="${escapeHtml(item.serviceName)}" />
              </label>
              <label class="bim-bgt-field">
                <span>Disciplina</span>
                <input type="text" class="compare-select" data-bgt-field="discipline" data-idx="${idx}" value="${escapeHtml(item.discipline)}" />
              </label>
              <label class="bim-bgt-field">
                <span>Unid.</span>
                <input type="text" class="compare-select" data-bgt-field="unit" data-idx="${idx}" value="${escapeHtml(item.unit)}" />
              </label>
              <label class="bim-bgt-field">
                <span>Quantidade</span>
                <input type="number" step="0.01" class="compare-select" data-bgt-field="quantity" data-idx="${idx}" value="${item.quantity}" />
              </label>
              <label class="bim-bgt-field bim-bgt-field--wide">
                <span>Observações de conferência</span>
                <input type="text" class="compare-select" data-bgt-field="notes" data-idx="${idx}" value="${escapeHtml(item.notes)}" />
              </label>
            </div>
            ${alertsHtml}
          </div>
        `
      })
      .join('')

    const canUseBudget = !getAuthToken() || can('use_budget_ai', { obraId: activeObraId })
    const budgetDeniedHint = canUseBudget ? '' : getPermissionDeniedReason('use_budget_ai')

    sideContentEl.innerHTML = `
      <div class="bim-budget-toolbar">
        <button type="button" class="compare-btn compare-btn--primary" data-action="run-ai-budget" ${canUseBudget ? '' : `disabled title="${escapeHtml(budgetDeniedHint)}"`}>
          ${budgetItems.length > 0 ? 'Regerar estrutura (IA)' : 'Gerar estrutura preliminar (IA)'}
        </button>
        ${
          budgetItems.length > 0
            ? `<button type="button" class="compare-btn" data-action="approve-all-budget">Marcar todos revisados</button>`
            : ''
        }
      </div>

      ${
        budgetNotice
          ? `<div class="bim-budget-notice" data-mode="${escapeHtml(budgetMode)}">${escapeHtml(budgetNotice)}</div>`
          : '<p class="compare-hint">Clique em <strong>Gerar estrutura preliminar (IA)</strong> para consolidar os quantitativos IFC em itens editáveis para revisão humana.</p>'
      }

      ${
        budgetItems.length > 0
          ? `
        <div class="bim-budget-review-bar">
          <span>Revisão humana: <strong>${reviewedCount} / ${budgetItems.length}</strong> itens confirmados</span>
          <div class="bim-budget-export-actions">
            <button type="button" class="compare-btn" data-action="export-budget-csv">Exportar CSV</button>
            <button type="button" class="compare-btn" data-action="export-budget-json">Exportar JSON</button>
            <button type="button" class="compare-btn compare-btn--primary" data-action="send-budget-kanban" ${reviewedCount === 0 ? 'disabled title="Marque ao menos um item como revisado antes de enviar"' : ''}>
              Enviar ao Orçamento (Kanban)
            </button>
          </div>
        </div>
        <div class="bim-budget-list">${rowsHtml}</div>
      `
          : ''
      }
    `

    sideContentEl.querySelector('[data-action="run-ai-budget"]')?.addEventListener('click', () => {
      void runBudgetStructuring()
    })

    sideContentEl.querySelector('[data-action="approve-all-budget"]')?.addEventListener('click', () => {
      budgetItems = budgetItems.map((i) => ({ ...i, approvedByHuman: true }))
      renderBudgetTab()
    })

    sideContentEl.querySelectorAll<HTMLInputElement>('[data-bgt-field]').forEach((input) => {
      const eventName = input.type === 'checkbox' ? 'change' : 'input'
      input.addEventListener(eventName, () => {
        const idx = Number.parseInt(input.dataset.idx ?? '-1', 10)
        const field = input.dataset.bgtField
        if (idx < 0 || idx >= budgetItems.length || !field) return
        const current = budgetItems[idx]
        if (field === 'approvedByHuman') {
          current.approvedByHuman = input.checked
          renderBudgetTab()
        } else if (field === 'quantity') {
          const parsed = Number.parseFloat(input.value)
          current.quantity = Number.isFinite(parsed) ? parsed : 0
        } else if (field === 'serviceName') {
          current.serviceName = input.value
        } else if (field === 'discipline') {
          current.discipline = input.value
        } else if (field === 'unit') {
          current.unit = input.value
        } else if (field === 'notes') {
          current.notes = input.value
        }
      })
    })

    sideContentEl.querySelector('[data-action="export-budget-csv"]')?.addEventListener('click', () => {
      if (!model) return
      const name = exportBudgetItemsToCsv(budgetItems, model.fileName)
      void recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: model.fileName,
        exportFormat: 'csv',
        itemCount: budgetItems.length,
        reviewedCount: budgetItems.filter((i) => i.approvedByHuman).length
      })
      setInfo(`Orçamento revisado exportado em CSV (${name}).`)
    })

    sideContentEl.querySelector('[data-action="export-budget-json"]')?.addEventListener('click', () => {
      if (!model) return
      const name = exportBudgetItemsToJson(budgetItems, model.fileName)
      void recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: model.fileName,
        exportFormat: 'json',
        itemCount: budgetItems.length,
        reviewedCount: budgetItems.filter((i) => i.approvedByHuman).length
      })
      setInfo(`Orçamento revisado exportado em JSON (${name}).`)
    })

    sideContentEl.querySelector('[data-action="send-budget-kanban"]')?.addEventListener('click', () => {
      void sendReviewedBudgetToKanban()
    })
  }

  async function sendReviewedBudgetToKanban(): Promise<void> {
    if (!model) return
    const approved = budgetItems.filter((i) => i.approvedByHuman)
    if (approved.length === 0) {
      setError('Revise e marque ao menos um item antes de enviar para a etapa de orçamento.')
      return
    }
    if (!getAuthToken() || !activeObraId) {
      setError('Faça login na aba CAD (Projetos) e selecione uma obra para encaminhar ao Kanban.')
      return
    }

    setError('')
    showBusy('Enviando levantamento revisado ao orçamento', `${approved.length} item(ns)`)
    try {
      const lines = approved
        .map((i) => `- ${i.serviceName} [${i.discipline}]: ${i.quantity} ${i.unit}`)
        .join('\n')
      await createKanbanTask(activeObraId, {
        disciplineId: disciplines[0]?.id ?? null,
        documentId: documents[0]?.id ?? null,
        title: `[Orçamento BIM] Levantamento revisado — ${model.fileName}`,
        description: `Itens revisados e confirmados manualmente (${approved.length}/${budgetItems.length}):\n${lines}`,
        origin: 'escritorio',
        priority: 'medium'
      })
      await recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: model.fileName,
        exportFormat: 'budget_stage',
        itemCount: budgetItems.length,
        reviewedCount: approved.length
      })
      const msg = `Levantamento revisado (${approved.length} itens) encaminhado ao Kanban de orçamento e registrado no audit_logs.`
      setInfo(msg)
      onStatusMessage?.(msg)
    } catch (err) {
      setError(
        err instanceof Error
          ? `Falha ao encaminhar ao orçamento: ${err.message}`
          : 'Erro ao enviar levantamento ao Kanban.'
      )
    } finally {
      hideBusy()
    }
  }

  async function handleIfcFileSelected(
    file: File,
    revisionContext: ActiveRevisionContext | null = null
  ): Promise<void> {
    setError('')
    setInfo('')
    activeRevision = revisionContext
    annotations = []
    annotationDraftPrefill = ''
    showBusy(
      'Carregando modelo 3D / BIM',
      shouldUseHighPerformanceMode(file.size)
        ? `Modo Alto Desempenho (LOD) ativo — lendo "${file.name}"...`
        : `Inicializando motor 3D e lendo "${file.name}"...`
    )
    try {
      const perf = getPerformanceSettings()
      const useHighPerf = shouldUseHighPerformanceMode(file.size)
      if (perf.disposePreviousScene) {
        bimViewer.clearScene()
      }
      bimViewer.setPerformanceMode(useHighPerf)
      const lowerName = file.name.trim().toLowerCase()
      const isGltf = lowerName.endsWith('.glb') || lowerName.endsWith('.gltf')
      let parsed: ParsedIfcModel

      if (isGltf) {
        const gltfResult = await bimViewer.loadGltfFile(file)
        if (gltfResult.meshCount === 0) {
          throw new Error(`O arquivo "${file.name}" não contém malhas 3D visíveis.`)
        }
        const gltfElements = gltfResult.elements.map((item) => ({
          expressID: item.expressID,
          ifcClass: lowerName.endsWith('.glb') ? 'GLB_MESH' : 'GLTF_MESH',
          name: item.name,
          storey: 'Modelo 3D',
          areaM2: null,
          volumeM3: null,
          lengthM: null,
          hasQuantities: false
        }))
        parsed = {
          fileName: file.name,
          fileSizeBytes: file.size,
          schema: lowerName.endsWith('.glb') ? 'GLB 2.0' : 'GLTF 2.0',
          meshes: [],
          elements: gltfElements,
          quantityGroups: [
            {
              key: `${gltfElements[0].ifcClass}::Modelo 3D`,
              ifcClass: gltfElements[0].ifcClass,
              storey: 'Modelo 3D',
              count: gltfElements.length,
              totalAreaM2: null,
              totalVolumeM3: null,
              totalLengthM: null,
              expressIds: gltfElements.map((e) => e.expressID),
              sampleNames: gltfElements.slice(0, 4).map((e) => e.name),
              missingQuantities: true
            }
          ],
          storeys: ['Modelo 3D'],
          totalElements: gltfElements.length,
          hasAnyQuantities: false,
          usedFallbackBoxes: false
        }
      } else {
        parsed = await parseIfcFile(file)
        await bimViewer.loadMeshes(parsed.meshes)
      }

      model = parsed
      storeyFilter = ''
      searchFilter = ''
      activeGroupKey = null
      isIsolated = false
      selectedExpressId = null
      budgetItems = []
      budgetNotice = ''
      budgetMode = ''
      showAllBtn.hidden = true
      walkToggleBtn.disabled = false
      bimViewer.setNavigationMode('orbit')

      fileMetaEl.textContent = revisionContext
        ? `${revisionContext.documentCode} ${revisionContext.revLabel} · ${parsed.fileName} (${parsed.schema} · ${parsed.totalElements} elementos)`
        : `${parsed.fileName} (${parsed.schema} · ${parsed.totalElements} elementos)`
      selectionTextEl.textContent = 'Clique em um elemento 3D ou grupo de quantitativo para inspecionar.'

      const warnings: string[] = []
      if (!parsed.hasAnyQuantities) {
        warnings.push('Este arquivo IFC não traz propriedades Qto_* (áreas/volumes); o quantitativo foi agrupado por contagem de elementos.')
      }
      if (parsed.usedFallbackBoxes) {
        warnings.push('Geometria BREP explícita ausente no arquivo; exibida representação volumétrica esquemática dos elementos IFC.')
      }
      setInfo(warnings.join(' '))

      renderSidePanel()
      if (revisionContext) {
        void refreshRevisionAnnotations()
      }
      onStatusMessage?.(`Modelo IFC "${parsed.fileName}" carregado (${parsed.totalElements} elementos).`)
    } catch (err) {
      console.error('[BimView] Falha ao abrir arquivo IFC:', err)
      setError(
        err instanceof Error
          ? err.message
          : `Não foi possível abrir o arquivo IFC "${file.name}".`
      )
    } finally {
      hideBusy()
    }
  }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    fileInput.value = ''
    if (file) {
      void handleIfcFileSelected(file)
    }
  })

  root.querySelectorAll<HTMLButtonElement>('[data-bim-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.bimView as BimViewPreset
      bimViewer.setViewPreset(preset)
    })
  })

  walkToggleBtn.addEventListener('click', () => {
    if (!model) return
    const nextMode = bimViewer.getNavigationMode() === 'walk' ? 'orbit' : 'walk'
    bimViewer.setNavigationMode(nextMode)
    onStatusMessage?.(
      nextMode === 'walk'
        ? 'Passeio Virtual (1ª Pessoa — 1,70 m) ativado. Use WASD/Setas para andar e arraste para olhar.'
        : 'Modo Órbita 3D restaurado.'
    )
  })

  walkExitBtn.addEventListener('click', () => {
    bimViewer.setNavigationMode('orbit')
    onStatusMessage?.('Modo Órbita 3D restaurado.')
  })

  walkNoclipEl.addEventListener('change', () => {
    bimViewer.setNoclip(walkNoclipEl.checked)
    onStatusMessage?.(
      walkNoclipEl.checked
        ? 'Atravessar Paredes (Noclip) ativado — livre para inspecionar shafts e entreforros.'
        : 'Colisão leve e gravidade de piso reativadas.'
    )
  })

  const syncClip = (): void => {
    clipState = {
      enabled: clipEnabledEl.checked,
      axis: clipAxisEl.value as ClipAxis,
      positionRatio: Number(clipPosEl.value) / 100,
      inverted: clipState.inverted
    }
    bimViewer.setClipState(clipState)
  }

  clipEnabledEl.addEventListener('change', syncClip)
  clipAxisEl.addEventListener('change', syncClip)
  clipPosEl.addEventListener('input', syncClip)
  clipInvertBtn.addEventListener('click', () => {
    clipState = { ...clipState, inverted: !clipState.inverted }
    clipInvertBtn.classList.toggle('is-active', clipState.inverted)
    bimViewer.setClipState(clipState)
  })

  showAllBtn.addEventListener('click', () => {
    activeGroupKey = null
    isIsolated = false
    bimViewer.clearHighlight()
    showAllBtn.hidden = true
    selectionTextEl.textContent = 'Todos os elementos visíveis.'
    renderSidePanel()
  })

  root.querySelectorAll<HTMLButtonElement>('[data-bim-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sideTab = btn.dataset.bimTab as SideTab
      renderSidePanel()
    })
  })

  renderSidePanel()
  void isIsolated

  return {
    setContext: (ctx) => {
      activeObraId = ctx.obraId
      activeObraLabel = ctx.obraLabel ?? ''
      disciplines = ctx.disciplines ?? []
      documents = ctx.documents ?? []
    },
    loadIfcFile: handleIfcFileSelected,
    setCanvasTheme: (theme) => {
      bimViewer.setCanvasTheme(theme)
    },
    setPerformanceMode: (highPerformance) => {
      bimViewer.setPerformanceMode(highPerformance)
    },
    zoomToFit: () => {
      bimViewer.setViewPreset('fit')
    },
    dispose: () => {
      bimViewer.dispose()
      container.innerHTML = ''
    }
  }
}
