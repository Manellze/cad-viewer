import { ApiError } from '../api/client'
import {
  fetchObraReportOverview,
  type ObraReportOverviewResponse
} from '../api/phase2Api'
import type { DisciplineItem, ObraItem } from '../api/revisionsApi'

export interface ReportsViewOptions {
  onSelectObra?: (obraId: string) => void
  onStatusMessage?: (message: string) => void
}

export interface ReportsViewController {
  element: HTMLElement
  load: (context: {
    obraId: string
    obras: readonly ObraItem[]
    disciplines: readonly DisciplineItem[]
  }) => Promise<void>
  clear: () => void
  dispose: () => void
}

function getErr(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error && err.message.trim()) return err.message
  return fallback
}

function esc(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeLabel(value: string): string {
  return value.trim().toLowerCase().replace(/[_\s-]+/g, ' ')
}

function isSameCodeAndName(code: string, name: string): boolean {
  const trimmedName = name.trim()
  if (!trimmedName) return true
  return normalizeLabel(code) === normalizeLabel(trimmedName)
}

function buildReportCsv(report: ObraReportOverviewResponse): string {
  const header =
    'Disciplina,Nome,Documentos,Revisoes_Vigentes,Revisoes_Pendentes,Revisoes_Obsoletas,Apontamentos_Abertos,Kanban_Aberto,Kanban_Concluido,Entregas_Total,Entregas_Realizadas,Entregas_Atrasadas,Prazo_No_Prazo_%'
  const rows = report.byDiscipline.map((d) =>
    [
      d.disciplineCode,
      `"${d.disciplineName.replace(/"/g, '""')}"`,
      d.documentsCount,
      d.approvedRevisions,
      d.pendingRevisions,
      d.obsoleteRevisions,
      d.openAnnotations,
      d.openKanbanTasks,
      d.doneKanbanTasks,
      d.totalSchedules,
      d.deliveredSchedules,
      d.overdueSchedules,
      d.onTimeRatePercent === null ? '' : d.onTimeRatePercent
    ].join(',')
  )
  return [header, ...rows].join('\n')
}

export function createReportsView(options: ReportsViewOptions = {}): ReportsViewController {
  const root = document.createElement('section')
  root.className = 'p2-view p2-reports'
  root.dataset.role = 'reports-view'

  root.innerHTML = `
    <div class="auth-view-stack">
      <section class="context-strip p2-no-print" aria-label="Contexto do Relatório">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="rep-obra-select" aria-label="Selecionar obra"></select>
          <button type="button" class="btn-ghost-tech" data-action="rep-refresh">
            <span>↻</span>
            <span>Atualizar</span>
          </button>
        </div>
        <div class="context-strip-left">
          <span class="context-strip-title">Relatórios Consolidados de Projetos em Obra</span>
        </div>
      </section>

      <section class="pm-page-header" aria-labelledby="reportsViewHeading">
        <span class="corner-tick corner-tick--tl"></span>
        <span class="corner-tick corner-tick--tr"></span>
        <span class="corner-tick corner-tick--bl"></span>
        <span class="corner-tick corner-tick--br"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>INDICADORES EXECUTIVOS &amp; AUDITORIA DE DISCIPLINAS</span>
          </div>
          <div class="auth-heading-row">
            <h1 id="reportsViewHeading" class="pm-page-title" data-role="rep-title">Relatório Consolidado da Obra</h1>
            <span class="pm-obra-code-tag" data-role="rep-subtitle">—</span>
          </div>
          <p class="pm-page-subtitle">Consolidação de revisões vigentes, apontamentos em aberto, fluxo Kanban e cumprimento de entregas.</p>
        </div>

        <div class="pm-header-actions p2-no-print">
          <select class="pm-filter-select" data-role="rep-filter-discipline" aria-label="Filtrar por disciplina">
            <option value="">Todas as disciplinas</option>
          </select>
          <input type="date" class="date-input-tech" data-role="rep-filter-from" aria-label="Data inicial" />
          <input type="date" class="date-input-tech" data-role="rep-filter-to" aria-label="Data final" />
          <button type="button" class="btn-ghost-tech" data-action="rep-apply-filters">
            <span>Aplicar</span>
          </button>
          <button type="button" class="btn-ghost-tech" data-action="rep-export-csv" disabled>
            <span>↓</span>
            <span>Exportar CSV</span>
          </button>
          <button type="button" class="btn-primary-tech" data-action="rep-print" disabled>
            <span class="btn-dot"></span>
            <span>Imprimir / PDF</span>
          </button>
        </div>
      </section>

      <p class="auth-feedback" data-role="rep-error" hidden></p>

      <section class="report-kpi-grid" data-role="rep-kpis" aria-label="Indicadores Consolidados"></section>

      <section class="folders-section-card" aria-label="Detalhamento por Disciplina">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">CONSOLIDADO POR DISCIPLINA</span>
            <span class="folders-count-badge" data-role="rep-rows-badge">0 disciplina(s)</span>
            <label class="toggle-check-pill report-hide-zero-pill p2-no-print">
              <input type="checkbox" data-role="rep-hide-zero" />
              <span>Ocultar disciplinas sem movimentação</span>
            </label>
          </div>
          <span class="folders-summary-right">PRANCHAS • VIGÊNCIA • KANBAN • SLA</span>
        </div>

        <div class="table-responsive-wrap">
          <table class="corp-tech-table" data-role="rep-table">
            <thead>
              <tr>
                <th>Disciplina</th>
                <th class="corp-tech-th-right">Pranchas</th>
                <th class="corp-tech-th-right">Vigentes</th>
                <th class="corp-tech-th-right">Pendentes</th>
                <th class="corp-tech-th-right">Obsoletas</th>
                <th class="corp-tech-th-right">Apont. Abertos</th>
                <th class="corp-tech-th-center">Kanban (Aberto / Done)</th>
                <th class="corp-tech-th-center">Entregas (Real. / Atraso)</th>
                <th class="corp-tech-th-right">No Prazo</th>
              </tr>
            </thead>
            <tbody data-role="rep-tbody"></tbody>
          </table>
        </div>
      </section>
    </div>
  `

  const obraSelect = root.querySelector<HTMLSelectElement>('[data-role="rep-obra-select"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="rep-refresh"]')!
  const filterDisc = root.querySelector<HTMLSelectElement>('[data-role="rep-filter-discipline"]')!
  const filterFrom = root.querySelector<HTMLInputElement>('[data-role="rep-filter-from"]')!
  const filterTo = root.querySelector<HTMLInputElement>('[data-role="rep-filter-to"]')!
  const applyBtn = root.querySelector<HTMLButtonElement>('[data-action="rep-apply-filters"]')!
  const exportCsvBtn = root.querySelector<HTMLButtonElement>('[data-action="rep-export-csv"]')!
  const printBtn = root.querySelector<HTMLButtonElement>('[data-action="rep-print"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="rep-error"]')!
  const titleEl = root.querySelector<HTMLHeadingElement>('[data-role="rep-title"]')!
  const subtitleEl = root.querySelector<HTMLSpanElement>('[data-role="rep-subtitle"]')!
  const kpisEl = root.querySelector<HTMLElement>('[data-role="rep-kpis"]')!
  const rowsBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="rep-rows-badge"]')!
  const hideZeroChk = root.querySelector<HTMLInputElement>('[data-role="rep-hide-zero"]')!
  const tbody = root.querySelector<HTMLTableSectionElement>('[data-role="rep-tbody"]')!

  let activeObraId: string | null = null
  let obras: readonly ObraItem[] = []
  let disciplines: readonly DisciplineItem[] = []
  let currentReport: ObraReportOverviewResponse | null = null

  const setError = (msg: string | null): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
  }

  const renderObraSelector = (): void => {
    obraSelect.innerHTML =
      obras.length > 0
        ? obras
            .map(
              (o) =>
                `<option value="${esc(o.id)}"${o.id === activeObraId ? ' selected' : ''}>${esc(o.code)} — ${esc(o.name)}</option>`
            )
            .join('')
        : '<option value="">Nenhuma obra vinculada</option>'
    if (activeObraId && obras.some((o) => o.id === activeObraId)) {
      obraSelect.value = activeObraId
    }
  }

  const renderTableRows = (): void => {
    if (!currentReport) {
      rowsBadgeEl.textContent = '0 disciplina(s)'
      tbody.replaceChildren()
      return
    }

    const hideZeros = hideZeroChk.checked
    const visibleRows = currentReport.byDiscipline.filter((row) => {
      if (!hideZeros) return true
      return (
        row.documentsCount > 0 ||
        row.approvedRevisions > 0 ||
        row.pendingRevisions > 0 ||
        row.obsoleteRevisions > 0 ||
        row.openAnnotations > 0 ||
        row.openKanbanTasks > 0 ||
        row.doneKanbanTasks > 0 ||
        row.totalSchedules > 0
      )
    })

    rowsBadgeEl.textContent = `${visibleRows.length} disciplina(s)`

    if (visibleRows.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="9" class="report-empty-cell">
            Nenhuma disciplina corresponde aos filtros selecionados.
          </td>
        </tr>
      `
      return
    }

    const fragment = document.createDocumentFragment()
    for (const row of visibleRows) {
      const hasActivity =
        row.documentsCount > 0 ||
        row.approvedRevisions > 0 ||
        row.pendingRevisions > 0 ||
        row.obsoleteRevisions > 0 ||
        row.openAnnotations > 0 ||
        row.openKanbanTasks > 0 ||
        row.doneKanbanTasks > 0 ||
        row.totalSchedules > 0

      const tr = document.createElement('tr')
      if (hasActivity) {
        tr.className = 'row-active-disc'
      }

      const showExtraName = !isSameCodeAndName(row.disciplineCode, row.disciplineName)
      const discHtml = showExtraName
        ? `<span class="report-disc-code${hasActivity ? ' is-active' : ''}">${esc(row.disciplineCode)}</span><span class="report-disc-name"> · ${esc(row.disciplineName)}</span>`
        : `<span class="report-disc-code${hasActivity ? ' is-active' : ''}">${esc(row.disciplineCode)}</span>`

      const deliveriesHtml = `${row.deliveredSchedules}/${row.totalSchedules}${
        row.overdueSchedules > 0
          ? ` <span class="report-overdue-pill">${row.overdueSchedules} atraso</span>`
          : ''
      }`

      tr.innerHTML = `
        <td>${discHtml}</td>
        <td class="corp-tech-cell-mono corp-tech-th-right${row.documentsCount > 0 ? ' report-val-strong' : ' corp-tech-cell-secondary'}">${row.documentsCount}</td>
        <td class="corp-tech-cell-mono corp-tech-th-right${row.approvedRevisions > 0 ? ' report-val-green' : ' corp-tech-cell-secondary'}">${row.approvedRevisions}</td>
        <td class="corp-tech-cell-mono corp-tech-th-right corp-tech-cell-secondary">${row.pendingRevisions}</td>
        <td class="corp-tech-cell-mono corp-tech-th-right corp-tech-cell-secondary">${row.obsoleteRevisions}</td>
        <td class="corp-tech-cell-mono corp-tech-th-right${row.openAnnotations > 0 ? ' report-val-yellow' : ' corp-tech-cell-secondary'}">${row.openAnnotations}</td>
        <td class="corp-tech-cell-mono corp-tech-cell-center${row.openKanbanTasks > 0 || row.doneKanbanTasks > 0 ? ' report-val-strong' : ' corp-tech-cell-secondary'}">${row.openKanbanTasks} / ${row.doneKanbanTasks}</td>
        <td class="corp-tech-cell-mono corp-tech-cell-center corp-tech-cell-secondary">${deliveriesHtml}</td>
        <td class="corp-tech-cell-mono corp-tech-th-right${row.onTimeRatePercent !== null ? ' report-val-cyan' : ' report-val-muted'}">${row.onTimeRatePercent === null ? '—' : `${row.onTimeRatePercent}%`}</td>
      `
      fragment.appendChild(tr)
    }
    tbody.replaceChildren(fragment)
  }

  const renderReport = (): void => {
    if (!currentReport) {
      exportCsvBtn.disabled = true
      printBtn.disabled = true
      titleEl.textContent = 'Relatório Consolidado da Obra'
      subtitleEl.textContent = '—'
      kpisEl.replaceChildren()
      renderTableRows()
      return
    }

    exportCsvBtn.disabled = false
    printBtn.disabled = false

    const { obra, summary, generatedAt } = currentReport
    titleEl.textContent = `Relatório — ${obra.code} · ${obra.name}`
    subtitleEl.textContent = `Gerado em ${new Date(generatedAt).toLocaleString('pt-BR')}`

    const onTimeLabel =
      summary.onTimeRatePercent === null ? '—' : `${summary.onTimeRatePercent}%`
    const slaValueClass =
      summary.overdueSchedules > 0 ? 'report-kpi-number--danger' : 'report-kpi-number--cyan'

    kpisEl.innerHTML = `
      <article class="report-kpi-card report-kpi-card--highlight">
        <span class="report-kpi-title">Revisões Vigentes</span>
        <span class="report-kpi-number report-kpi-number--green">${summary.approvedRevisions}</span>
        <span class="report-kpi-sub">${summary.pendingRevisions} pendentes · ${summary.obsoleteRevisions} obsoletas</span>
      </article>

      <article class="report-kpi-card">
        <span class="report-kpi-title">Apontamentos Abertos</span>
        <span class="report-kpi-number report-kpi-number--yellow">${summary.openAnnotations}</span>
        <span class="report-kpi-sub">${summary.totalDocuments} pranchas cadastradas</span>
      </article>

      <article class="report-kpi-card">
        <span class="report-kpi-title">Kanban Obra ↔ Escritório</span>
        <span class="report-kpi-number">${summary.openKanbanTasks}</span>
        <span class="report-kpi-sub">em aberto · ${summary.doneKanbanTasks} concluídas</span>
      </article>

      <article class="report-kpi-card">
        <span class="report-kpi-title">Cumprimento de Prazos</span>
        <span class="report-kpi-number ${slaValueClass}">${onTimeLabel}</span>
        <span class="report-kpi-sub">${summary.deliveredSchedules}/${summary.totalSchedules} entregues · ${summary.overdueSchedules} em atraso</span>
      </article>
    `

    renderTableRows()
  }

  const refreshReport = async (): Promise<void> => {
    if (!activeObraId) return
    try {
      setError(null)
      currentReport = await fetchObraReportOverview(activeObraId, {
        disciplineId: filterDisc.value || undefined,
        from: filterFrom.value || undefined,
        to: filterTo.value || undefined
      })
      renderReport()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(getErr(err, 'Falha ao carregar relatório da obra.'))
    }
  }

  const handleExportCsv = (): void => {
    if (!currentReport) return
    const csv = buildReportCsv(currentReport)
    const fileName = `${currentReport.obra.code.toLowerCase()}-relatorio.csv`
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    options.onStatusMessage?.(`Relatório exportado: "${fileName}".`)
  }

  const handlePrint = (): void => {
    window.print()
  }

  const onObraSelectChange = (): void => {
    const nextObraId = obraSelect.value
    if (!nextObraId) return
    activeObraId = nextObraId
    options.onSelectObra?.(nextObraId)
  }

  const onRefreshClick = (): void => {
    void refreshReport().then(() => {
      options.onStatusMessage?.('Relatório consolidado atualizado.')
    })
  }

  const onApplyClick = (): void => {
    void refreshReport()
  }

  const onHideZeroChange = (): void => {
    renderTableRows()
  }

  obraSelect.addEventListener('change', onObraSelectChange)
  refreshBtn.addEventListener('click', onRefreshClick)
  applyBtn.addEventListener('click', onApplyClick)
  filterDisc.addEventListener('change', onApplyClick)
  hideZeroChk.addEventListener('change', onHideZeroChange)
  exportCsvBtn.addEventListener('click', handleExportCsv)
  printBtn.addEventListener('click', handlePrint)

  return {
    element: root,
    load: async (ctx) => {
      activeObraId = ctx.obraId
      obras = ctx.obras
      disciplines = ctx.disciplines
      renderObraSelector()
      const prevDisc = filterDisc.value
      filterDisc.innerHTML = [
        '<option value="">Todas as disciplinas</option>',
        ...disciplines.map((d) => {
          const label = isSameCodeAndName(d.code, d.name)
            ? d.code
            : `${d.code} — ${d.name}`
          return `<option value="${esc(d.id)}">${esc(label)}</option>`
        })
      ].join('')
      if (prevDisc && disciplines.some((d) => d.id === prevDisc)) {
        filterDisc.value = prevDisc
      }
      await refreshReport()
    },
    clear: () => {
      activeObraId = null
      obras = []
      currentReport = null
      renderObraSelector()
      renderReport()
    },
    dispose: () => {
      obraSelect.removeEventListener('change', onObraSelectChange)
      refreshBtn.removeEventListener('click', onRefreshClick)
      applyBtn.removeEventListener('click', onApplyClick)
      filterDisc.removeEventListener('change', onApplyClick)
      hideZeroChk.removeEventListener('change', onHideZeroChange)
      exportCsvBtn.removeEventListener('click', handleExportCsv)
      printBtn.removeEventListener('click', handlePrint)
      root.remove()
    }
  }
}
