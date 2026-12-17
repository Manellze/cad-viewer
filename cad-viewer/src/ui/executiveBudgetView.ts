/**
 * executiveBudgetView.ts — Módulo de Orçamento Executivo BIM/CAD (perfis `orcamento` e `admin`).
 *
 * Permite levantar serviços executivos detalhados por:
 *  - Ambiente específico (ex.: Quarto 01 — piso, contrapiso, rodapé, reboco, pintura, esquadrias, pontos)
 *  - Etapa completa da obra (Fundação → Estrutura → Alvenaria → Instalações → Revestimentos → Acabamento)
 * com edição/validação humana obrigatória e exportação CSV/JSON.
 */

import {
  generateExecutiveBudget,
  type ExecutiveBudgetItem,
  type ObraItem
} from '../api/revisionsApi'
import { can, getPermissionDeniedReason } from '../auth/permissions'
import {
  exportBudgetItemsToCsv,
  exportBudgetItemsToJson,
  recordBudgetReviewAudit,
  type EditableBudgetItem
} from '../budget/budgetAssistant'

export interface ExecutiveBudgetViewOptions {
  onSelectObra?: (obraId: string) => void
  onStatusMessage?: (message: string) => void
}

export interface ExecutiveBudgetLoadContext {
  obraId: string | null
  obraLabel?: string
  obras?: readonly ObraItem[]
}

export interface ExecutiveBudgetViewController {
  element: HTMLElement
  load: (ctxOrObraId: ExecutiveBudgetLoadContext | string | null, obraLabel?: string) => void
  clear: () => void
  dispose: () => void
}

interface ParametricPreviewItem {
  code: string
  name: string
  unit: string
  qty: number
  unitCost: number
}

interface StageEapRow {
  item: string
  name: string
  disc: string
  pct: number
}

const OBRA_STAGES_EAP: readonly StageEapRow[] = [
  { item: '01.00', name: 'Serviços Preliminares & Canteiro', disc: 'TOPOGRAFIA • SONDAGEM', pct: 6.2 },
  { item: '02.00', name: 'Infraestrutura & Fundação', disc: 'FUNDACAO • TERRAPLENAGEM', pct: 16.8 },
  { item: '03.00', name: 'Supraestrutura em Concreto Armado', disc: 'ESTRUTURAL • FORMA', pct: 26.5 },
  { item: '04.00', name: 'Alvenaria, Vedações & Esquadrias', disc: 'ARQUITETURA • MODULACAO', pct: 18.4 },
  { item: '05.00', name: 'Instalações Hidrossanitárias, Elétricas & BIM', disc: 'DRENAGEM • ESGOTO • BIM', pct: 14.1 },
  { item: '06.00', name: 'Revestimentos, Pintura & Acabamentos', disc: 'DECORADO • LUMINOTECNICO', pct: 18.0 }
]

const REF_COST_PER_SQM = 2850 // R$/m² base paramétrica SINAPI/AC Engenharia

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatBRL(num: number): string {
  return num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function formatNumBr(num: number, decimals = 2): string {
  return num.toFixed(decimals).replace('.', ',')
}

function parsePtNumber(val: string | number, fallback: number): number {
  const parsed = Number.parseFloat(String(val ?? '').replace(',', '.'))
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function createExecutiveBudgetView(
  options: ExecutiveBudgetViewOptions = {}
): ExecutiveBudgetViewController {
  const root = document.createElement('section')
  root.className = 'p2-view exec-budget-view'
  root.dataset.role = 'executive-budget-view'

  let activeObraId: string | null = null
  let activeObraLabel = ''
  let obras: readonly ObraItem[] = []
  let mode: 'room' | 'stage' = 'room'
  let notice = ''
  let items: ExecutiveBudgetItem[] = []
  let itemsMode: 'room' | 'stage' | null = null
  let errorMsg = ''

  // Estado dos parâmetros do formulário (preservado entre renders)
  let roomName = 'Quarto 01'
  let areaM2 = 12
  let perimeterM = 14
  let ceilingHeightM = 2.8
  let doorsCount = 1
  let windowsCount = 1

  let stageName = 'Todas as Etapas'
  let builtAreaM2 = 180

  const computeRoomTakeoff = (): {
    netWallArea: number
    totalCost: number
    costPerSqm: number
    previewItems: ParametricPreviewItem[]
  } => {
    const grossWallArea = perimeterM * ceilingHeightM
    const openingsArea = doorsCount * (0.8 * 2.1) + windowsCount * (1.5 * 1.2)
    const netWallArea = Math.max(0, grossWallArea - openingsArea)
    const baseboardLen = Math.max(0, perimeterM - doorsCount * 0.8)

    const previewItems: ParametricPreviewItem[] = [
      { code: 'ALV-01', name: 'Alvenaria de vedação em bloco cerâmico (descontando vãos)', unit: 'm²', qty: netWallArea, unitCost: 78.5 },
      { code: 'REV-02', name: 'Chapisco e reboco interno desempenado em paredes', unit: 'm²', qty: netWallArea * 2, unitCost: 34.2 },
      { code: 'PIS-03', name: 'Contrapiso regularizado + porcelanato retificado', unit: 'm²', qty: areaM2 * 1.08, unitCost: 118.9 },
      { code: 'ROD-04', name: 'Rodapé em porcelanato h=10cm assentado', unit: 'm', qty: baseboardLen, unitCost: 26.4 },
      { code: 'FOR-05', name: 'Forro de gesso acartonado + pintura PVA teto', unit: 'm²', qty: areaM2, unitCost: 68.0 },
      { code: 'PIN-06', name: 'Massa corrida PVA + pintura acrílica fosca (2 demãos)', unit: 'm²', qty: netWallArea * 2, unitCost: 29.8 }
    ]

    if (doorsCount > 0) {
      previewItems.push({
        code: 'ESQ-07',
        name: 'Kit porta de madeira completa (80×210cm) instalada',
        unit: 'un',
        qty: doorsCount,
        unitCost: 740.0
      })
    }
    if (windowsCount > 0) {
      previewItems.push({
        code: 'ESQ-08',
        name: 'Esquadria de alumínio branco + vidro temperado (150×120cm)',
        unit: 'un',
        qty: windowsCount,
        unitCost: 890.0
      })
    }

    const totalCost = previewItems.reduce((acc, it) => acc + it.qty * it.unitCost, 0)
    const costPerSqm = areaM2 > 0 ? totalCost / areaM2 : 0
    return { netWallArea, totalCost, costPerSqm, previewItems }
  }

  const toEditableItems = (): EditableBudgetItem[] => {
    if (items.length > 0) {
      return items.map((i) => ({
        id: i.id,
        serviceName: i.serviceName,
        discipline: i.discipline,
        unit: i.unit,
        quantity: i.quantity,
        ifcClass: i.stage,
        storey: mode === 'room' ? roomName : stageName,
        elementCount: 1,
        notes: i.notes,
        reviewAlerts: i.reviewAlerts,
        confidence: 'media',
        approvedByHuman: i.approvedByHuman
      }))
    }
    const { previewItems } = computeRoomTakeoff()
    return previewItems.map((it) => ({
      id: it.code,
      serviceName: it.name,
      discipline: it.code.split('-')[0] || 'ARQ',
      unit: it.unit,
      quantity: Number(it.qty.toFixed(2)),
      ifcClass: 'Ambiente',
      storey: roomName,
      elementCount: 1,
      notes: `Unitário ref. R$ ${formatBRL(it.unitCost)}`,
      reviewAlerts: [],
      confidence: 'media',
      approvedByHuman: false
    }))
  }

  const render = (): void => {
    const allowed = can('use_budget_ai', { obraId: activeObraId })
    const deniedHint = allowed ? '' : getPermissionDeniedReason('use_budget_ai')
    const reviewedCount = items.filter((i) => i.approvedByHuman).length
    const hasApiItemsForMode = items.length > 0 && itemsMode === mode

    const obraSelectHtml =
      obras.length > 0
        ? obras
            .map(
              (o) =>
                `<option value="${escapeHtml(o.id)}"${o.id === activeObraId ? ' selected' : ''}>${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`
            )
            .join('')
        : `<option value="">${escapeHtml(activeObraLabel || 'Obra ativa')}</option>`

    const { netWallArea, totalCost, costPerSqm, previewItems } = computeRoomTakeoff()

    // EAP global proporcional à área construída informada
    const globalTotal = Math.max(0, builtAreaM2) * REF_COST_PER_SQM
    const directCost = globalTotal / 1.2195
    const bdiCost = globalTotal - directCost

    const editableTableSectionHtml = hasApiItemsForMode
      ? `
        <section class="folders-section-card" aria-label="Levantamento Executivo Editável">
          <div class="folders-toolbar">
            <div class="folders-toolbar-left">
              <span class="folders-count-label">
                LEVANTAMENTO EXECUTIVO — ${escapeHtml((mode === 'room' ? roomName : stageName).toUpperCase())}
              </span>
              <span class="folders-count-badge">${items.length} serviços</span>
              <span class="budget-review-pill">Validação humana: <strong>${reviewedCount} / ${items.length}</strong></span>
            </div>
            <div class="context-strip-left">
              <button type="button" class="btn-ghost-tech budget-toolbar-btn" data-action="exec-approve-all">
                <span>✓</span>
                <span>Marcar todos conferidos</span>
              </button>
              <button type="button" class="btn-ghost-tech budget-toolbar-btn" data-action="exec-export-csv">
                <span>↓</span>
                <span>Exportar CSV</span>
              </button>
              <button type="button" class="btn-ghost-tech budget-toolbar-btn" data-action="exec-export-json">
                <span>Exportar JSON</span>
              </button>
            </div>
          </div>

          ${notice ? `<div class="budget-notice-strip">${escapeHtml(notice)}</div>` : ''}

          <div class="table-responsive-wrap">
            <table class="corp-tech-table">
              <thead>
                <tr>
                  <th>OK</th>
                  <th>Etapa</th>
                  <th>Serviço Executivo</th>
                  <th>Disc.</th>
                  <th>Unid.</th>
                  <th class="corp-tech-th-right">Qtd.</th>
                  <th>Observações</th>
                </tr>
              </thead>
              <tbody>
                ${items
                  .map(
                    (item, idx) => `
                  <tr>
                    <td>
                      <input type="checkbox" class="budget-check" data-exec-field="approvedByHuman" data-idx="${idx}" ${item.approvedByHuman ? 'checked' : ''} />
                    </td>
                    <td><span class="pm-obra-code-tag">${escapeHtml(item.stage)}</span></td>
                    <td><input type="text" class="param-input param-input--cell" style="font-family: var(--font-sans);" data-exec-field="serviceName" data-idx="${idx}" value="${escapeHtml(item.serviceName)}" /></td>
                    <td><input type="text" class="param-input param-input--cell param-input--sm" data-exec-field="discipline" data-idx="${idx}" value="${escapeHtml(item.discipline)}" /></td>
                    <td><input type="text" class="param-input param-input--cell param-input--xs" data-exec-field="unit" data-idx="${idx}" value="${escapeHtml(item.unit)}" /></td>
                    <td class="corp-tech-cell-actions"><input type="number" step="0.01" class="param-input param-input--cell param-input--num" data-exec-field="quantity" data-idx="${idx}" value="${item.quantity}" /></td>
                    <td><input type="text" class="param-input param-input--cell" style="font-family: var(--font-sans);" data-exec-field="notes" data-idx="${idx}" value="${escapeHtml(item.notes)}" /></td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `
      : ''

    const roomModeHtml = `
      <!-- Formulário Paramétrico do Ambiente -->
      <section class="folders-section-card" aria-label="Parâmetros Geométricos do Ambiente">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">PARÂMETROS GEOMÉTRICOS DO AMBIENTE</span>
          </div>
          <span class="folders-summary-right">CÁLCULO AUTOMÁTICO DE ÁREAS LÍQUIDAS &amp; INSUMOS</span>
        </div>

        <form data-role="exec-budget-form" novalidate>
          <div class="param-form-grid">
            <div class="param-field">
              <label for="execRoomName">Ambiente</label>
              <input id="execRoomName" type="text" class="param-input param-input--sans" data-field="roomName" value="${escapeHtml(roomName)}" required />
            </div>
            <div class="param-field">
              <label for="execAreaM2">Área do Piso (m²)</label>
              <input id="execAreaM2" type="number" step="0.1" min="0" class="param-input" data-field="areaM2" value="${areaM2}" required />
            </div>
            <div class="param-field">
              <label for="execPerimM">Perímetro (m)</label>
              <input id="execPerimM" type="number" step="0.1" min="0" class="param-input" data-field="perimeterM" value="${perimeterM}" required />
            </div>
            <div class="param-field">
              <label for="execHeightM">Pé-Direito (m)</label>
              <input id="execHeightM" type="number" step="0.1" min="0" class="param-input" data-field="ceilingHeightM" value="${ceilingHeightM}" required />
            </div>
            <div class="param-field">
              <label for="execDoors">Portas (un)</label>
              <input id="execDoors" type="number" min="0" class="param-input" data-field="doorsCount" value="${doorsCount}" required />
            </div>
            <div class="param-field">
              <label for="execWindows">Janelas (un)</label>
              <input id="execWindows" type="number" min="0" class="param-input" data-field="windowsCount" value="${windowsCount}" required />
            </div>
          </div>

          <div class="param-form-footer">
            <span class="folders-summary-right">
              Desconto padrão de vãos: Porta (0,80 × 2,10 m) • Janela (1,50 × 1,20 m)
            </span>
            <button type="submit" class="btn-primary-tech" data-action="exec-generate" ${allowed ? '' : `disabled title="${escapeHtml(deniedHint)}"`}>
              <span class="btn-dot" aria-hidden="true"></span>
              <span>Gerar Levantamento Executivo</span>
            </button>
          </div>
        </form>
      </section>

      <!-- KPIs Calculados do Ambiente -->
      <section class="pm-kpi-strip" aria-label="Indicadores do Ambiente">
        <div class="pm-kpi-cell pm-kpi-cell--accent">
          <span class="pm-kpi-label">Estimativa Total do Ambiente</span>
          <span class="pm-kpi-val pm-kpi-val--yellow">R$ ${formatBRL(totalCost)}</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Alvenaria Líquida (m²)</span>
          <span class="pm-kpi-val">${formatNumBr(netWallArea)} m²</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Revestimento Piso / Forro</span>
          <span class="pm-kpi-val pm-kpi-val--green">${formatNumBr(areaM2)} m²</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Custo Médio / m² Piso</span>
          <span class="pm-kpi-val">R$ ${formatBRL(costPerSqm)}</span>
        </div>
      </section>

      ${
        hasApiItemsForMode
          ? editableTableSectionHtml
          : `
        <!-- Tabela Corporativa Detalhada (Memória Paramétrica) -->
        <section class="folders-section-card" aria-label="Memória de Cálculo do Ambiente">
          <div class="folders-toolbar">
            <div class="folders-toolbar-left">
              <span class="folders-count-label">LEVANTAMENTO EXECUTIVO — ${escapeHtml(roomName.toUpperCase())}</span>
              <span class="folders-count-badge">${previewItems.length} serviços</span>
            </div>
            <button type="button" class="btn-ghost-tech budget-toolbar-btn" data-action="exec-export-csv">
              <span>↓</span>
              <span>Exportar Memória (CSV)</span>
            </button>
          </div>

          <div class="table-responsive-wrap">
            <table class="corp-tech-table">
              <thead>
                <tr>
                  <th>Código</th>
                  <th>Etapa / Serviço</th>
                  <th>Unid.</th>
                  <th class="corp-tech-th-right">Quantitativo</th>
                  <th class="corp-tech-th-right">Unitário (R$)</th>
                  <th class="corp-tech-th-right">Subtotal (R$)</th>
                </tr>
              </thead>
              <tbody>
                ${previewItems
                  .map((it) => {
                    const subtotal = it.qty * it.unitCost
                    return `
                      <tr>
                        <td><span class="pm-obra-code-tag">${escapeHtml(it.code)}</span></td>
                        <td class="corp-tech-cell-title">${escapeHtml(it.name)}</td>
                        <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(it.unit)}</td>
                        <td class="corp-tech-cell-mono corp-tech-cell-actions">${formatNumBr(it.qty)}</td>
                        <td class="corp-tech-cell-mono corp-tech-cell-secondary corp-tech-cell-actions">${formatBRL(it.unitCost)}</td>
                        <td class="corp-tech-cell-mono corp-tech-cell-title corp-tech-cell-actions">${formatBRL(subtotal)}</td>
                      </tr>
                    `
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `
      }
    `

    const stageModeHtml = `
      <!-- KPIs Globais por Etapa -->
      <section class="pm-kpi-strip" aria-label="Resumo Global por Etapas">
        <div class="pm-kpi-cell pm-kpi-cell--accent">
          <span class="pm-kpi-label">Orçamento Global Consolidado</span>
          <span class="pm-kpi-val pm-kpi-val--yellow">R$ ${formatBRL(globalTotal)}</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Custo Direto (Materiais + M.O.)</span>
          <span class="pm-kpi-val">R$ ${formatBRL(directCost)}</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">BDI / Encargos (21,95%)</span>
          <span class="pm-kpi-val pm-kpi-val--blue">R$ ${formatBRL(bdiCost)}</span>
        </div>
        <div class="pm-kpi-cell">
          <span class="pm-kpi-label">Etapas Construtivas</span>
          <span class="pm-kpi-val pm-kpi-val--green">06 etapas</span>
        </div>
      </section>

      <!-- Parâmetros da Etapa para Geração via API -->
      <section class="folders-section-card" aria-label="Parâmetros de Consolidação por Etapa">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">PARÂMETROS DE CONSOLIDAÇÃO POR ETAPA</span>
          </div>
          <span class="folders-summary-right">BASE SINAPI / COMPOSIÇÕES AC ENGENHARIA</span>
        </div>

        <form data-role="exec-budget-form" novalidate>
          <div class="param-form-grid param-form-grid--2">
            <div class="param-field">
              <label for="execStageName">Etapa da Obra</label>
              <select id="execStageName" class="param-input param-input--sans" data-field="stageName">
                <option value="Todas as Etapas"${stageName === 'Todas as Etapas' ? ' selected' : ''}>Obra Completa (Fundação → Acabamento)</option>
                <option value="Fundação"${stageName === 'Fundação' ? ' selected' : ''}>Fundação</option>
                <option value="Estrutura"${stageName === 'Estrutura' ? ' selected' : ''}>Estrutura</option>
                <option value="Alvenaria"${stageName === 'Alvenaria' ? ' selected' : ''}>Alvenaria</option>
                <option value="Instalações"${stageName === 'Instalações' ? ' selected' : ''}>Instalações</option>
                <option value="Revestimentos"${stageName === 'Revestimentos' ? ' selected' : ''}>Revestimentos</option>
                <option value="Pintura"${stageName === 'Pintura' ? ' selected' : ''}>Pintura / Piso / Acabamento</option>
              </select>
            </div>
            <div class="param-field">
              <label for="execBuiltArea">Área Construída de Referência (m²)</label>
              <input id="execBuiltArea" type="number" step="1" min="1" class="param-input" data-field="builtAreaM2" value="${builtAreaM2}" required />
            </div>
          </div>

          <div class="param-form-footer">
            <span class="folders-summary-right">
              Referência executiva consolidada: R$ ${formatBRL(REF_COST_PER_SQM)} / m² • BDI 21,95%
            </span>
            <button type="submit" class="btn-primary-tech" data-action="exec-generate" ${allowed ? '' : `disabled title="${escapeHtml(deniedHint)}"`}>
              <span class="btn-dot" aria-hidden="true"></span>
              <span>Gerar Levantamento Executivo</span>
            </button>
          </div>
        </form>
      </section>

      <!-- Estrutura Analítica de Projeto (EAP) -->
      <section class="folders-section-card" aria-label="Estrutura Analítica por Etapa da Obra">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">ESTRUTURA ANALÍTICA DE PROJETO (EAP) — FUNDAÇÃO → ACABAMENTO</span>
          </div>
          <span class="folders-summary-right">BASE SINAPI / COMPOSIÇÕES AC ENGENHARIA</span>
        </div>

        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Item</th>
                <th>Etapa Construtiva</th>
                <th>Disciplinas Vinculadas</th>
                <th>Participação</th>
                <th class="corp-tech-th-right">Valor Estimado (R$)</th>
              </tr>
            </thead>
            <tbody>
              ${OBRA_STAGES_EAP.map((st) => {
                const stageVal = (globalTotal * st.pct) / 100
                const barWidth = Math.min(100, st.pct * 3.2)
                return `
                  <tr>
                    <td><span class="pm-obra-code-tag">${escapeHtml(st.item)}</span></td>
                    <td class="corp-tech-cell-title">${escapeHtml(st.name)}</td>
                    <td><span class="disc-tag">${escapeHtml(st.disc)}</span></td>
                    <td>
                      <span class="stage-progress-track">
                        <span class="stage-progress-fill" style="width: ${barWidth.toFixed(1)}%;"></span>
                      </span>
                      <span class="corp-tech-cell-mono corp-tech-cell-secondary">${formatNumBr(st.pct, 1)}%</span>
                    </td>
                    <td class="corp-tech-cell-mono corp-tech-cell-title corp-tech-cell-actions">${formatBRL(stageVal)}</td>
                  </tr>
                `
              }).join('')}
            </tbody>
          </table>
        </div>
      </section>

      ${hasApiItemsForMode ? editableTableSectionHtml : ''}
    `

    root.innerHTML = `
      <div class="auth-view-stack">
        <!-- Faixa de Contexto Superior -->
        <section class="context-strip" aria-label="Contexto de Orçamento">
          <div class="context-strip-left">
            <span class="context-label">Obra</span>
            <select class="pm-filter-select auth-obra-select" data-role="budget-obra-select" aria-label="Selecionar obra do orçamento">
              ${obraSelectHtml}
            </select>
            <button type="button" class="btn-ghost-tech" data-action="budget-refresh">
              <span aria-hidden="true">↻</span>
              <span>Atualizar</span>
            </button>
          </div>
          <div class="context-strip-left">
            <span class="context-strip-title">Orçamento Executivo BIM / CAD (Ambiente e Etapas)</span>
          </div>
        </section>

        <!-- Cabeçalho Técnico + Sub-abas -->
        <section class="pm-page-header" aria-labelledby="budgetHeading">
          <span class="corner-tick corner-tick--tl" aria-hidden="true"></span>
          <span class="corner-tick corner-tick--tr" aria-hidden="true"></span>
          <span class="corner-tick corner-tick--bl" aria-hidden="true"></span>
          <span class="corner-tick corner-tick--br" aria-hidden="true"></span>

          <div class="pm-page-title-block">
            <div class="pm-page-kicker">
              <span>QUANTITATIVOS PARAMÉTRICOS &amp; EAP CONSTRUTIVA</span>
            </div>
            <div class="auth-heading-row">
              <h1 id="budgetHeading" class="pm-page-title">Orçamento Executivo BIM / CAD</h1>
              <span class="pm-obra-code-tag">${escapeHtml(activeObraLabel || 'Obra ativa')}</span>
            </div>
            <p class="pm-page-subtitle">Levantamento automático de insumos por geometria de ambiente ou consolidação por etapa construtiva.</p>
          </div>

          <div class="pm-header-actions">
            <div class="sub-tabs-bar" role="tablist" aria-label="Modo de Levantamento">
              <button type="button" class="sub-tab-btn ${mode === 'room' ? 'is-active' : ''}" role="tab" aria-selected="${String(mode === 'room')}" data-exec-mode="room">
                Por Ambiente (ex.: Quarto 01)
              </button>
              <button type="button" class="sub-tab-btn ${mode === 'stage' ? 'is-active' : ''}" role="tab" aria-selected="${String(mode === 'stage')}" data-exec-mode="stage">
                Por Etapa da Obra (Fundação → Acabamento)
              </button>
            </div>
          </div>
        </section>

        ${errorMsg ? `<p class="platform-error auth-feedback">${escapeHtml(errorMsg)}</p>` : ''}

        ${mode === 'room' ? roomModeHtml : stageModeHtml}
      </div>
    `
  }

  root.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>(
      '[data-exec-mode], [data-action]'
    )
    if (!btn) return

    if (btn.dataset.execMode === 'room' || btn.dataset.execMode === 'stage') {
      mode = btn.dataset.execMode
      render()
      return
    }

    if (btn.dataset.action === 'budget-refresh') {
      render()
      options.onStatusMessage?.('Parâmetros e composições do orçamento atualizados.')
      return
    }

    if (btn.dataset.action === 'exec-approve-all') {
      items = items.map((i) => ({ ...i, approvedByHuman: true }))
      render()
      return
    }

    if (btn.dataset.action === 'exec-export-csv') {
      const exportList = toEditableItems()
      const name = exportBudgetItemsToCsv(exportList, activeObraLabel || 'orcamento_executivo')
      void recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: name,
        exportFormat: 'csv',
        itemCount: exportList.length,
        reviewedCount: exportList.filter((i) => i.approvedByHuman).length
      })
      options.onStatusMessage?.(`Orçamento executivo exportado (${name}).`)
      return
    }

    if (btn.dataset.action === 'exec-export-json') {
      const exportList = toEditableItems()
      const name = exportBudgetItemsToJson(exportList, activeObraLabel || 'orcamento_executivo')
      void recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: name,
        exportFormat: 'json',
        itemCount: exportList.length,
        reviewedCount: exportList.filter((i) => i.approvedByHuman).length
      })
      options.onStatusMessage?.(`Orçamento executivo exportado (${name}).`)
    }
  })

  root.addEventListener('input', (e) => {
    const el = e.target
    if (!(el instanceof HTMLInputElement)) return

    if (el.dataset.field) {
      const f = el.dataset.field
      if (f === 'roomName') roomName = el.value
      else if (f === 'areaM2') areaM2 = parsePtNumber(el.value, 12)
      else if (f === 'perimeterM') perimeterM = parsePtNumber(el.value, 14)
      else if (f === 'ceilingHeightM') ceilingHeightM = parsePtNumber(el.value, 2.8)
      else if (f === 'doorsCount') doorsCount = Math.max(0, Math.round(parsePtNumber(el.value, 1)))
      else if (f === 'windowsCount') windowsCount = Math.max(0, Math.round(parsePtNumber(el.value, 1)))
      else if (f === 'builtAreaM2') builtAreaM2 = Math.max(1, parsePtNumber(el.value, 180))
      return
    }

    if (!el.dataset.execField) return
    const idx = Number(el.dataset.idx)
    if (!items[idx]) return
    const field = el.dataset.execField
    if (field === 'serviceName') items[idx].serviceName = el.value
    else if (field === 'discipline') items[idx].discipline = el.value
    else if (field === 'unit') items[idx].unit = el.value
    else if (field === 'notes') items[idx].notes = el.value
    else if (field === 'quantity') {
      const n = Number.parseFloat(el.value)
      items[idx].quantity = Number.isFinite(n) ? n : 0
    }
  })

  root.addEventListener('change', (e) => {
    const el = e.target
    if (el instanceof HTMLSelectElement && el.dataset.role === 'budget-obra-select') {
      const nextObraId = el.value || null
      activeObraId = nextObraId
      const matched = obras.find((o) => o.id === nextObraId)
      activeObraLabel = matched ? `${matched.code} — ${matched.name}` : ''
      if (nextObraId) {
        options.onSelectObra?.(nextObraId)
      }
      render()
      options.onStatusMessage?.(`Orçamento carregado para ${activeObraLabel || 'obra selecionada'}.`)
      return
    }

    if (el instanceof HTMLSelectElement && el.dataset.field === 'stageName') {
      stageName = el.value
      return
    }

    if (el instanceof HTMLInputElement && el.dataset.execField === 'approvedByHuman') {
      const idx = Number(el.dataset.idx)
      if (items[idx]) {
        items[idx].approvedByHuman = el.checked
        render()
      }
    }
  })

  root.addEventListener('submit', (e) => {
    const form = e.target
    if (!(form instanceof HTMLFormElement) || form.dataset.role !== 'exec-budget-form') return
    e.preventDefault()

    // Sincroniza valores do form antes do envio
    if (mode === 'room') {
      roomName = form.querySelector<HTMLInputElement>('[data-field="roomName"]')?.value.trim() || 'Quarto 01'
      areaM2 = parsePtNumber(form.querySelector<HTMLInputElement>('[data-field="areaM2"]')?.value ?? '12', 12)
      perimeterM = parsePtNumber(form.querySelector<HTMLInputElement>('[data-field="perimeterM"]')?.value ?? '14', 14)
      ceilingHeightM = parsePtNumber(form.querySelector<HTMLInputElement>('[data-field="ceilingHeightM"]')?.value ?? '2.8', 2.8)
      doorsCount = Math.max(0, Math.round(parsePtNumber(form.querySelector<HTMLInputElement>('[data-field="doorsCount"]')?.value ?? '1', 1)))
      windowsCount = Math.max(0, Math.round(parsePtNumber(form.querySelector<HTMLInputElement>('[data-field="windowsCount"]')?.value ?? '1', 1)))
    } else {
      stageName = form.querySelector<HTMLSelectElement>('[data-field="stageName"]')?.value || 'Todas as Etapas'
      builtAreaM2 = Math.max(1, parsePtNumber(form.querySelector<HTMLInputElement>('[data-field="builtAreaM2"]')?.value ?? '180', 180))
    }

    const btn = form.querySelector<HTMLButtonElement>('[data-action="exec-generate"]')
    if (btn) btn.disabled = true
    errorMsg = ''

    void (async () => {
      try {
        const payload =
          mode === 'room'
            ? {
                obraId: activeObraId,
                mode: 'room' as const,
                roomName,
                areaM2,
                perimeterM,
                ceilingHeightM,
                doorsCount,
                windowsCount
              }
            : {
                obraId: activeObraId,
                mode: 'stage' as const,
                stageName,
                builtAreaM2
              }

        const res = await generateExecutiveBudget(payload)
        notice = res.notice
        items = res.items
        itemsMode = mode
        render()
        options.onStatusMessage?.(`Levantamento executivo gerado (${items.length} serviços).`)
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : 'Falha ao gerar levantamento executivo.'
        render()
      } finally {
        if (btn) btn.disabled = false
      }
    })()
  })

  render()

  return {
    element: root,
    load: (ctxOrObraId, obraLabel = '') => {
      if (ctxOrObraId && typeof ctxOrObraId === 'object') {
        activeObraId = ctxOrObraId.obraId
        activeObraLabel = ctxOrObraId.obraLabel ?? ''
        if (ctxOrObraId.obras) obras = ctxOrObraId.obras
      } else {
        activeObraId = ctxOrObraId
        activeObraLabel = obraLabel
      }
      render()
    },
    clear: () => {
      items = []
      itemsMode = null
      notice = ''
      errorMsg = ''
      render()
    },
    dispose: () => {
      root.remove()
    }
  }
}
