/**
 * budgetAssistant.ts — Módulo de apoio de IA para estruturação de levantamento
 * de orçamento a partir de quantitativos IFC, com revisão humana obrigatória.
 */

import { apiRequestJson, getAuthToken } from '../api/client'
import type { IfcQuantityGroup } from '../bim/ifcParser'

export interface EditableBudgetItem {
  id: string
  serviceName: string
  discipline: string
  unit: string
  quantity: number
  ifcClass: string
  storey: string
  elementCount: number
  notes: string
  reviewAlerts: string[]
  confidence: 'alta' | 'media' | 'revisar'
  approvedByHuman: boolean
}

export interface BudgetStructureResponse {
  mode: 'ai_external' | 'heuristic_fallback' | 'local_offline'
  notice: string
  modelUsed: string
  generatedAt: string
  items: EditableBudgetItem[]
}

function roundQty(val: number): number {
  return Math.round(val * 100) / 100
}

function buildLocalOfflineFallback(groups: IfcQuantityGroup[]): BudgetStructureResponse {
  const items: EditableBudgetItem[] = groups.map((g, idx) => {
    let unit = 'un'
    let quantity = g.count
    const alerts: string[] = []
    if (typeof g.totalAreaM2 === 'number' && g.totalAreaM2 > 0) {
      unit = 'm²'
      quantity = roundQty(g.totalAreaM2)
    } else if (typeof g.totalVolumeM3 === 'number' && g.totalVolumeM3 > 0) {
      unit = 'm³'
      quantity = roundQty(g.totalVolumeM3)
    } else if (typeof g.totalLengthM === 'number' && g.totalLengthM > 0) {
      unit = 'm'
      quantity = roundQty(g.totalLengthM)
    } else {
      alerts.push('Propriedades quantitativas ausentes no IFC; quantificado em unidades (un).')
    }

    return {
      id: `local-bgt-${idx + 1}`,
      serviceName: `Levantamento ${g.ifcClass}${g.storey !== 'Sem pavimento' ? ` — ${g.storey}` : ''}`,
      discipline: g.ifcClass.includes('BEAM') || g.ifcClass.includes('COLUMN') || g.ifcClass.includes('SLAB') ? 'EST' : 'ARQ',
      unit,
      quantity,
      ifcClass: g.ifcClass,
      storey: g.storey,
      elementCount: g.count,
      notes: 'Revisar critério de medição e composição de custo unitário.',
      reviewAlerts: alerts,
      confidence: alerts.length > 0 ? 'revisar' : 'media',
      approvedByHuman: false
    }
  })

  return {
    mode: 'local_offline',
    notice:
      'Modo local (sem sessão autenticada na API). Estruturação preliminar gerada localmente para revisão humana.',
    modelUsed: 'regras-locais-navegador',
    generatedAt: new Date().toISOString(),
    items
  }
}

export async function requestBudgetStructuring(params: {
  groups: IfcQuantityGroup[]
  fileName: string
  obraId?: string | null
  documentId?: string | null
  revisionId?: string | null
}): Promise<BudgetStructureResponse> {
  if (!getAuthToken()) {
    return buildLocalOfflineFallback(params.groups)
  }

  try {
    return await apiRequestJson<BudgetStructureResponse>('/api/budget/structure', {
      method: 'POST',
      body: {
        obraId: params.obraId ?? null,
        documentId: params.documentId ?? null,
        revisionId: params.revisionId ?? null,
        fileName: params.fileName,
        quantities: params.groups.map((g) => ({
          ifcClass: g.ifcClass,
          storey: g.storey,
          count: g.count,
          totalAreaM2: g.totalAreaM2,
          totalVolumeM3: g.totalVolumeM3,
          totalLengthM: g.totalLengthM,
          sampleNames: g.sampleNames
        }))
      }
    })
  } catch (err) {
    console.warn('[BudgetAssistant] API indisponível, aplicando fallback local:', err)
    const fallback = buildLocalOfflineFallback(params.groups)
    fallback.notice =
      'Serviço de IA/API temporariamente indisponível. Estrutura preliminar gerada localmente para revisão humana.'
    return fallback
  }
}

export async function recordBudgetReviewAudit(params: {
  obraId: string | null
  fileName: string
  exportFormat: 'csv' | 'json' | 'budget_stage'
  itemCount: number
  reviewedCount: number
}): Promise<void> {
  if (!getAuthToken() || !params.obraId) return
  try {
    await apiRequestJson('/api/budget/export-audit', {
      method: 'POST',
      body: params
    })
  } catch (err) {
    console.warn('[BudgetAssistant] Falha ao registrar auditoria de orçamento:', err)
  }
}

function escapeCsvCell(val: string | number | boolean): string {
  const s = String(val ?? '')
  if (/[;"\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export function exportBudgetItemsToCsv(items: EditableBudgetItem[], baseFileName: string): string {
  const header = [
    'Revisado',
    'Servico/Item',
    'Disciplina',
    'Unidade',
    'Quantidade',
    'Classe IFC',
    'Pavimento',
    'Qtd Elementos',
    'Confianca',
    'Observacoes',
    'Alertas de Conferencia'
  ]
  const rows = items.map((item) =>
    [
      item.approvedByHuman ? 'SIM' : 'PENDENTE',
      item.serviceName,
      item.discipline,
      item.unit,
      item.quantity,
      item.ifcClass,
      item.storey,
      item.elementCount,
      item.confidence,
      item.notes,
      item.reviewAlerts.join(' | ')
    ]
      .map(escapeCsvCell)
      .join(';')
  )
  const csv = '\uFEFF' + [header.join(';'), ...rows].join('\r\n')
  const downloadName = `${baseFileName.replace(/\.ifc$/i, '')}_orcamento_revisado.csv`
  triggerDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }), downloadName)
  return downloadName
}

export function exportBudgetItemsToJson(items: EditableBudgetItem[], baseFileName: string): string {
  const payload = {
    sourceFile: baseFileName,
    exportedAt: new Date().toISOString(),
    reviewedCount: items.filter((i) => i.approvedByHuman).length,
    totalItems: items.length,
    items
  }
  const downloadName = `${baseFileName.replace(/\.ifc$/i, '')}_orcamento_revisado.json`
  triggerDownload(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
    downloadName
  )
  return downloadName
}

function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
