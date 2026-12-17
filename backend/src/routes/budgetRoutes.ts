import type { FastifyInstance } from 'fastify'
import {
  assertObraRole,
  authenticate,
  requireAuthUser,
  requireGlobalRoles
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import {
  structureBudgetFromQuantities,
  type BudgetQuantityInput
} from '../services/budgetAiService.js'
import { isUuid } from '../types/domain.js'
import { badRequest } from '../utils/httpError.js'

interface StructureBudgetBody {
  obraId?: string | null
  documentId?: string | null
  revisionId?: string | null
  fileName?: string
  quantities?: BudgetQuantityInput[]
}

interface ExportBudgetAuditBody {
  obraId?: string | null
  documentId?: string | null
  revisionId?: string | null
  fileName?: string
  exportFormat?: 'csv' | 'json' | 'budget_stage'
  itemCount?: number
  reviewedCount?: number
}

export async function budgetRoutes(app: FastifyInstance): Promise<void> {
  // POST /api/budget/structure — gera estrutura preliminar de orçamento para revisão humana
  app.post(
    '/api/budget/structure',
    { preHandler: [authenticate, requireGlobalRoles(['admin', 'orcamento'])] },
    async (request) => {
    const user = requireAuthUser(request)
    const body = (request.body ?? {}) as StructureBudgetBody
    if (!Array.isArray(body.quantities) || body.quantities.length === 0) {
      throw badRequest('Envie ao menos um grupo de quantitativo IFC para estruturar o orçamento.')
    }

    const sanitized: BudgetQuantityInput[] = body.quantities.slice(0, 200).map((q) => ({
      ifcClass: String(q.ifcClass ?? 'IFC'),
      storey: String(q.storey ?? 'Sem pavimento'),
      count: Math.max(0, Math.round(Number(q.count) || 0)),
      totalAreaM2:
        typeof q.totalAreaM2 === 'number' && Number.isFinite(q.totalAreaM2)
          ? q.totalAreaM2
          : null,
      totalVolumeM3:
        typeof q.totalVolumeM3 === 'number' && Number.isFinite(q.totalVolumeM3)
          ? q.totalVolumeM3
          : null,
      totalLengthM:
        typeof q.totalLengthM === 'number' && Number.isFinite(q.totalLengthM)
          ? q.totalLengthM
          : null
    }))

    let validatedObraId: string | null = null
    if (body.obraId) {
      if (!isUuid(body.obraId)) throw badRequest('obraId inválido.')
      await assertObraRole(user, body.obraId, ['admin', 'orcamento'])
      validatedObraId = body.obraId
    }
    const validatedDocId = body.documentId ? (isUuid(body.documentId) ? body.documentId : null) : null
    const validatedRevId = body.revisionId ? (isUuid(body.revisionId) ? body.revisionId : null) : null

    const result = await structureBudgetFromQuantities(sanitized, {
      fileName: body.fileName
    })

    if (validatedObraId) {
      await recordAuditLog({
        actorId: user.id,
        action: 'BUDGET_AI_STRUCTURED',
        obraId: validatedObraId,
        documentId: validatedDocId,
        revisionId: validatedRevId,
        metadata: {
          mode: result.mode,
          modelUsed: result.modelUsed,
          fileName: body.fileName ?? null,
          inputGroups: sanitized.length,
          generatedItems: result.items.length
        }
      })
    }

    return result
  })

  // POST /api/budget/export-audit — registra confirmação humana / exportação do orçamento revisado
  app.post(
    '/api/budget/export-audit',
    { preHandler: [authenticate, requireGlobalRoles(['admin', 'orcamento'])] },
    async (request) => {
    const user = requireAuthUser(request)
    const body = (request.body ?? {}) as ExportBudgetAuditBody
    if (body.obraId) {
      if (!isUuid(body.obraId)) throw badRequest('obraId inválido.')
      await assertObraRole(user, body.obraId, ['admin', 'orcamento'])
      const validatedDocId = body.documentId ? (isUuid(body.documentId) ? body.documentId : null) : null
      const validatedRevId = body.revisionId ? (isUuid(body.revisionId) ? body.revisionId : null) : null
      await recordAuditLog({
        actorId: user.id,
        action: 'BUDGET_REVIEW_CONFIRMED',
        obraId: body.obraId,
        documentId: validatedDocId,
        revisionId: validatedRevId,
        metadata: {
          fileName: body.fileName ?? null,
          exportFormat: body.exportFormat ?? 'csv',
          itemCount: Number(body.itemCount) || 0,
          reviewedCount: Number(body.reviewedCount) || 0
        }
      })
    }
    return { ok: true }
  })

  // POST /api/budget/executive — levantamento executivo por Ambiente (ex.: Quarto 01) ou Etapa completa da obra
  app.post(
    '/api/budget/executive',
    { preHandler: [authenticate, requireGlobalRoles(['admin', 'orcamento'])] },
    async (request) => {
      const user = requireAuthUser(request)
      const body = (request.body ?? {}) as {
        obraId?: string | null
        mode?: 'room' | 'stage'
        roomName?: string
        areaM2?: number
        perimeterM?: number
        ceilingHeightM?: number
        doorsCount?: number
        windowsCount?: number
        stageName?: string
        builtAreaM2?: number
      }

      if (body.obraId) {
        if (!isUuid(body.obraId)) throw badRequest('obraId inválido.')
        await assertObraRole(user, body.obraId, ['admin', 'orcamento'])
      }

      const mode = body.mode === 'stage' ? 'stage' : 'room'
      const round2 = (n: number) => Math.round(n * 100) / 100
      const items: Array<{
        id: string
        stage: string
        serviceName: string
        discipline: string
        unit: string
        quantity: number
        notes: string
        reviewAlerts: string[]
        approvedByHuman: boolean
      }> = []

      if (mode === 'room') {
        const room = (body.roomName?.trim() || 'Quarto 01')
        const area = Math.max(1, Number(body.areaM2) || 12)
        const perim = Math.max(4, Number(body.perimeterM) || round2(Math.sqrt(area) * 4))
        const height = Math.max(2.2, Number(body.ceilingHeightM) || 2.8)
        const doors = Math.max(0, Math.round(Number(body.doorsCount) ?? 1))
        const windows = Math.max(0, Math.round(Number(body.windowsCount) ?? 1))
        const openingsArea = doors * 1.68 + windows * 1.8
        const wallNetArea = Math.max(1, round2(perim * height - openingsArea))

        items.push(
          {
            id: 'exec-1',
            stage: 'Revestimentos',
            serviceName: `Contrapiso regularizado (e=3cm) — ${room}`,
            discipline: 'ARQ',
            unit: 'm²',
            quantity: round2(area),
            notes: 'Argamassa traço 1:4 com sarrafeamento.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'exec-2',
            stage: 'Piso / Acabamento',
            serviceName: `Piso cerâmico / porcelanato + argamassa AC-II — ${room}`,
            discipline: 'ARQ',
            unit: 'm²',
            quantity: round2(area * 1.1),
            notes: 'Inclui 10% de perda técnica de corte.',
            reviewAlerts: ['Validar especificação de paginação de revestimentos.'],
            approvedByHuman: false
          },
          {
            id: 'exec-3',
            stage: 'Piso / Acabamento',
            serviceName: `Rodapé h=10cm — ${room}`,
            discipline: 'ARQ',
            unit: 'm',
            quantity: round2(Math.max(1, perim - doors * 0.8)),
            notes: 'Descontado vão de porta.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'exec-4',
            stage: 'Revestimentos',
            serviceName: `Chapisco e reboco interno em paredes — ${room}`,
            discipline: 'ARQ',
            unit: 'm²',
            quantity: wallNetArea,
            notes: `Área líquida de paredes (pé-direito ${height}m).`,
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'exec-5',
            stage: 'Pintura',
            serviceName: `Massa corrida + pintura látex PVA (2 demãos) paredes e teto — ${room}`,
            discipline: 'ARQ',
            unit: 'm²',
            quantity: round2(wallNetArea + area),
            notes: 'Considera paredes descontando vãos + forro/teto.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'exec-6',
            stage: 'Esquadrias',
            serviceName: `Conjunto porta madeira completa (batente, folha, ferragens) — ${room}`,
            discipline: 'ARQ',
            unit: 'un',
            quantity: doors,
            notes: 'Conferir sentido de abertura e largura nominal.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'exec-7',
            stage: 'Esquadrias',
            serviceName: `Janela alumínio/vidro completo — ${room}`,
            discipline: 'ARQ',
            unit: 'un',
            quantity: windows,
            notes: 'Validar linha de perfil e peitoril.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'exec-8',
            stage: 'Instalações',
            serviceName: `Pontos elétricos (tomadas + iluminação + interruptor) — ${room}`,
            discipline: 'ELE',
            unit: 'pt',
            quantity: Math.max(4, Math.ceil(perim / 3.5) + 2),
            notes: 'Estimativa NBR 5410 para conferência no projeto elétrico.',
            reviewAlerts: ['Confirmar pontos de ar-condicionado e dados/TV.'],
            approvedByHuman: false
          }
        )
      } else {
        const builtArea = Math.max(10, Number(body.builtAreaM2) || 120)
        const stageFilter = body.stageName?.trim() || 'Todas as Etapas'
        const allStageItems = [
          {
            id: 'stg-1',
            stage: 'Fundação',
            serviceName: 'Escavação, lastro de concreto magro e blocos/sapatas',
            discipline: 'EST',
            unit: 'm³',
            quantity: round2(builtArea * 0.14),
            notes: 'Índice preliminar por m² construído — validar com projeto de fundação.',
            reviewAlerts: ['Conferir sondagem SPT e cota de arrasamento.'],
            approvedByHuman: false
          },
          {
            id: 'stg-2',
            stage: 'Estrutura',
            serviceName: 'Concreto armado (pilares, vigas e lajes — fôrma + aço + concreto)',
            discipline: 'EST',
            unit: 'm³',
            quantity: round2(builtArea * 0.22),
            notes: 'Taxa estimada de 0,22 m³/m² de área construída.',
            reviewAlerts: ['Validar Fck e resumo de aço do projeto estrutural.'],
            approvedByHuman: false
          },
          {
            id: 'stg-3',
            stage: 'Alvenaria',
            serviceName: 'Alvenaria de vedação em bloco cerâmico/concreto 14cm',
            discipline: 'ARQ',
            unit: 'm²',
            quantity: round2(builtArea * 2.1),
            notes: 'Inclui vergas e contravergas.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'stg-4',
            stage: 'Instalações',
            serviceName: 'Instalações elétricas, hidráulicas e esgoto (pontos + prumadas)',
            discipline: 'MEP',
            unit: 'm²',
            quantity: round2(builtArea),
            notes: 'Conferir quantitativo de tubos, cabos e quadros nos projetos específicos.',
            reviewAlerts: ['Separar materiais de água fria, esgoto e elétrica na composição final.'],
            approvedByHuman: false
          },
          {
            id: 'stg-5',
            stage: 'Revestimentos',
            serviceName: 'Chapisco, emboço/reboco, contrapiso e impermeabilização de áreas molhadas',
            discipline: 'ARQ',
            unit: 'm²',
            quantity: round2(builtArea * 3.4),
            notes: 'Paredes internas/externas + pisos.',
            reviewAlerts: [],
            approvedByHuman: false
          },
          {
            id: 'stg-6',
            stage: 'Pintura / Piso / Acabamento',
            serviceName: 'Revestimento cerâmico/porcelanato, pintura geral, esquadrias e louças/metais',
            discipline: 'ARQ',
            unit: 'm²',
            quantity: round2(builtArea),
            notes: 'Validar memorial descritivo e padrão de acabamento do cliente.',
            reviewAlerts: [],
            approvedByHuman: false
          }
        ]
        items.push(
          ...(stageFilter === 'Todas as Etapas'
            ? allStageItems
            : allStageItems.filter((i) => i.stage.toLowerCase().includes(stageFilter.toLowerCase())))
        )
      }

      if (body.obraId) {
        await recordAuditLog({
          actorId: user.id,
          action: 'BUDGET_EXECUTIVE_GENERATED',
          obraId: body.obraId,
          metadata: { mode, roomName: body.roomName ?? null, stageName: body.stageName ?? null, itemCount: items.length }
        })
      }

      return {
        mode,
        notice:
          'Levantamento executivo preliminar gerado para revisão humana. Edite quantidades/serviços e confirme antes de exportar.',
        generatedAt: new Date().toISOString(),
        items
      }
    }
  )
}
