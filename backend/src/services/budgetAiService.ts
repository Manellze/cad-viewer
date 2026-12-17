import { config } from '../config/env.js'

export interface BudgetQuantityInput {
  ifcClass: string
  storey: string
  count: number
  totalAreaM2: number | null
  totalVolumeM3: number | null
  totalLengthM: number | null
  sampleNames?: string[]
}

export interface StructuredBudgetItem {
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

export interface BudgetStructureResult {
  mode: 'ai_external' | 'heuristic_fallback'
  notice: string
  modelUsed: string
  generatedAt: string
  items: StructuredBudgetItem[]
}

interface HeuristicMapping {
  serviceName: string
  discipline: string
  preferredMetric: 'area' | 'volume' | 'length' | 'count'
  fallbackUnit: string
  defaultNote: string
}

const IFC_BUDGET_RULES: Record<string, HeuristicMapping> = {
  IFCWALL: {
    serviceName: 'Alvenaria / Vedação vertical',
    discipline: 'ARQ',
    preferredMetric: 'area',
    fallbackUnit: 'm²',
    defaultNote: 'Conferir espessura de bloco, revestimento e desconto de vãos.'
  },
  IFCWALLSTANDARDCASE: {
    serviceName: 'Alvenaria / Parede padrão',
    discipline: 'ARQ',
    preferredMetric: 'area',
    fallbackUnit: 'm²',
    defaultNote: 'Verificar composição (bloco cerâmico, concreto ou drywall) e descontos de aberturas.'
  },
  IFCSLAB: {
    serviceName: 'Laje / Piso estrutural',
    discipline: 'EST',
    preferredMetric: 'area',
    fallbackUnit: 'm²',
    defaultNote: 'Validar espessura, Fck do concreto e taxa de aço para composição de custo.'
  },
  IFCBEAM: {
    serviceName: 'Vigas estruturais',
    discipline: 'EST',
    preferredMetric: 'volume',
    fallbackUnit: 'm³',
    defaultNote: 'Conferir volume de concreto, fôrma e armação conforme detalhamento estrutural.'
  },
  IFCCOLUMN: {
    serviceName: 'Pilares estruturais',
    discipline: 'EST',
    preferredMetric: 'volume',
    fallbackUnit: 'm³',
    defaultNote: 'Validar seção transversal, pé-direito e classe de concreto.'
  },
  IFCFOOTING: {
    serviceName: 'Fundações / Sapatas',
    discipline: 'EST',
    preferredMetric: 'volume',
    fallbackUnit: 'm³',
    defaultNote: 'Conferir sondagem, escavação, lastro e concreto magro.'
  },
  IFCDOOR: {
    serviceName: 'Esquadrias — Portas',
    discipline: 'ARQ',
    preferredMetric: 'count',
    fallbackUnit: 'un',
    defaultNote: 'Confirmar folha, batente, ferragens e dimensões por tipologia.'
  },
  IFCWINDOW: {
    serviceName: 'Esquadrias — Janelas',
    discipline: 'ARQ',
    preferredMetric: 'count',
    fallbackUnit: 'un',
    defaultNote: 'Verificar material (alumínio/PVC), vidro e dimensões de vão.'
  },
  IFCROOF: {
    serviceName: 'Cobertura / Telhamento',
    discipline: 'ARQ',
    preferredMetric: 'area',
    fallbackUnit: 'm²',
    defaultNote: 'Confirmar inclinação, estrutura de apoio e impermeabilização.'
  },
  IFCSTAIR: {
    serviceName: 'Escadas / Circulação vertical',
    discipline: 'EST',
    preferredMetric: 'count',
    fallbackUnit: 'un',
    defaultNote: 'Validar número de degraus, guarda-corpo e acabamento.'
  },
  IFCRAILING: {
    serviceName: 'Guarda-corpo / Corrimão',
    discipline: 'ARQ',
    preferredMetric: 'length',
    fallbackUnit: 'm',
    defaultNote: 'Conferir altura normativa (NBR 14718) e fixação.'
  },
  IFCSPACE: {
    serviceName: 'Revestimento de piso / Acabamento de ambiente',
    discipline: 'ARQ',
    preferredMetric: 'area',
    fallbackUnit: 'm²',
    defaultNote: 'Validar memorial descritivo de pisos e rodapés por ambiente.'
  },
  IFCPIPE: {
    serviceName: 'Tubulação hidráulica',
    discipline: 'HID',
    preferredMetric: 'length',
    fallbackUnit: 'm',
    defaultNote: 'Confirmar diâmetro nominal, conexões e suportes.'
  },
  IFCFLOWSEGMENT: {
    serviceName: 'Trechos de instalações (dutos/tubos/eletrodutos)',
    discipline: 'MEP',
    preferredMetric: 'length',
    fallbackUnit: 'm',
    defaultNote: 'Separar por sistema (hidráulica, elétrica, HVAC) na revisão de orçamento.'
  }
}

function roundQty(val: number): number {
  return Math.round(val * 100) / 100
}

function buildHeuristicBudgetItems(quantities: BudgetQuantityInput[]): StructuredBudgetItem[] {
  return quantities.map((q, index) => {
    const upperClass = q.ifcClass.trim().toUpperCase()
    const rule = IFC_BUDGET_RULES[upperClass]
    const alerts: string[] = []

    let unit = rule?.fallbackUnit ?? 'un'
    let quantity = q.count
    let confidence: 'alta' | 'media' | 'revisar' = 'media'

    if (rule) {
      if (rule.preferredMetric === 'area') {
        if (typeof q.totalAreaM2 === 'number' && q.totalAreaM2 > 0) {
          unit = 'm²'
          quantity = roundQty(q.totalAreaM2)
          confidence = 'alta'
        } else if (typeof q.totalVolumeM3 === 'number' && q.totalVolumeM3 > 0) {
          unit = 'm³'
          quantity = roundQty(q.totalVolumeM3)
          confidence = 'media'
          alerts.push('Área não informada no IFC; utilizado volume disponível para revisão.')
        } else {
          unit = 'un'
          quantity = q.count
          confidence = 'revisar'
          alerts.push('Propriedades de área/volume ausentes no IFC; quantificado por unidade para conferência manual.')
        }
      } else if (rule.preferredMetric === 'volume') {
        if (typeof q.totalVolumeM3 === 'number' && q.totalVolumeM3 > 0) {
          unit = 'm³'
          quantity = roundQty(q.totalVolumeM3)
          confidence = 'alta'
        } else if (typeof q.totalAreaM2 === 'number' && q.totalAreaM2 > 0) {
          unit = 'm²'
          quantity = roundQty(q.totalAreaM2)
          confidence = 'media'
          alerts.push('Volume ausente no IFC; exibida área estimada para conferência.')
        } else {
          unit = 'un'
          quantity = q.count
          confidence = 'revisar'
          alerts.push('Volume estrutural ausente no IFC; validar cubagem no projeto executivo.')
        }
      } else if (rule.preferredMetric === 'length') {
        if (typeof q.totalLengthM === 'number' && q.totalLengthM > 0) {
          unit = 'm'
          quantity = roundQty(q.totalLengthM)
          confidence = 'alta'
        } else {
          unit = 'un'
          quantity = q.count
          confidence = 'revisar'
          alerts.push('Comprimento linear ausente no IFC; conferência necessária.')
        }
      } else {
        unit = 'un'
        quantity = q.count
        confidence = 'alta'
      }
    } else {
      if (typeof q.totalAreaM2 === 'number' && q.totalAreaM2 > 0) {
        unit = 'm²'
        quantity = roundQty(q.totalAreaM2)
      } else if (typeof q.totalVolumeM3 === 'number' && q.totalVolumeM3 > 0) {
        unit = 'm³'
        quantity = roundQty(q.totalVolumeM3)
      } else {
        unit = 'un'
        quantity = q.count
      }
      confidence = 'revisar'
      alerts.push(`Classe ${upperClass} sem mapeamento SINAPI/TCPO padrão; validar composição e disciplina.`)
    }

    if (q.storey === 'Sem pavimento') {
      alerts.push('Elemento sem pavimento (IfcBuildingStorey) associado no modelo IFC.')
    }

    const baseService = rule?.serviceName ?? `Elemento BIM (${q.ifcClass})`
    const serviceName =
      q.storey && q.storey !== 'Todos' && q.storey !== 'Sem pavimento'
        ? `${baseService} — ${q.storey}`
        : baseService

    return {
      id: `bgt-${index + 1}-${upperClass.toLowerCase()}`,
      serviceName,
      discipline: rule?.discipline ?? 'GERAL',
      unit,
      quantity,
      ifcClass: q.ifcClass,
      storey: q.storey || 'Sem pavimento',
      elementCount: q.count,
      notes: rule?.defaultNote ?? 'Conferir especificação técnica e critério de medição.',
      reviewAlerts: alerts,
      confidence,
      approvedByHuman: false
    }
  })
}

/**
 * Consolida quantitativos IFC em estrutura preliminar de orçamento.
 * Se `AI_API_URL` e `AI_API_KEY` estiverem configurados, consulta o serviço externo
 * (OpenAI-compatible `/chat/completions`); caso contrário ou em caso de indisponibilidade,
 * aplica fallback determinístico sem falhar.
 */
export async function structureBudgetFromQuantities(
  quantities: BudgetQuantityInput[],
  context?: { fileName?: string; obraCode?: string }
): Promise<BudgetStructureResult> {
  const fallbackItems = buildHeuristicBudgetItems(quantities)
  const nowIso = new Date().toISOString()

  if (!config.ai.apiUrl || !config.ai.apiKey) {
    return {
      mode: 'heuristic_fallback',
      notice:
        'Serviço de IA externo não configurado neste ambiente (AI_API_URL / AI_API_KEY). Estruturação preliminar gerada pelo motor de regras técnicas — revise e edite os itens antes de exportar.',
      modelUsed: 'regras-tecnicas-local-v1',
      generatedAt: nowIso,
      items: fallbackItems
    }
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)

    const systemPrompt =
      'Você é um engenheiro de custos e orçamento de obras (BIM 5D). Receba quantitativos extraídos de um modelo IFC e responda APENAS com um JSON válido no formato {"items":[{"serviceName":string,"discipline":string,"unit":string,"quantity":number,"ifcClass":string,"storey":string,"elementCount":number,"notes":string,"reviewAlerts":string[],"confidence":"alta"|"media"|"revisar"}]}. Use português do Brasil e alerte sempre que faltar área/volume ou houver incerteza.'

    const response = await fetch(config.ai.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.ai.apiKey}`
      },
      body: JSON.stringify({
        model: config.ai.model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: JSON.stringify({
              fileName: context?.fileName ?? 'modelo.ifc',
              obraCode: context?.obraCode ?? null,
              quantities
            })
          }
        ]
      }),
      signal: controller.signal
    })
    clearTimeout(timeout)

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} do provedor de IA`)
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = data.choices?.[0]?.message?.content
    if (!content) {
      throw new Error('Resposta vazia do provedor de IA')
    }

    const parsed = JSON.parse(content) as { items?: Array<Partial<StructuredBudgetItem>> }
    if (!Array.isArray(parsed.items) || parsed.items.length === 0) {
      throw new Error('Formato de itens inválido retornado pela IA')
    }

    const normalized: StructuredBudgetItem[] = parsed.items.map((item, idx) => ({
      id: `ai-${idx + 1}`,
      serviceName: String(item.serviceName ?? `Item ${idx + 1}`),
      discipline: String(item.discipline ?? 'GERAL'),
      unit: String(item.unit ?? 'un'),
      quantity: Number.isFinite(Number(item.quantity)) ? roundQty(Number(item.quantity)) : 0,
      ifcClass: String(item.ifcClass ?? quantities[idx]?.ifcClass ?? 'IFC'),
      storey: String(item.storey ?? quantities[idx]?.storey ?? 'Sem pavimento'),
      elementCount: Number.isFinite(Number(item.elementCount))
        ? Number(item.elementCount)
        : (quantities[idx]?.count ?? 0),
      notes: String(item.notes ?? ''),
      reviewAlerts: Array.isArray(item.reviewAlerts)
        ? item.reviewAlerts.map((a) => String(a))
        : [],
      confidence:
        item.confidence === 'alta' || item.confidence === 'media' || item.confidence === 'revisar'
          ? item.confidence
          : 'revisar',
      approvedByHuman: false
    }))

    return {
      mode: 'ai_external',
      notice: `Estrutura preliminar sugerida pela IA (${config.ai.model}). Revise e confirme manualmente cada item antes de exportar ou encaminhar ao orçamento.`,
      modelUsed: config.ai.model,
      generatedAt: nowIso,
      items: normalized
    }
  } catch (err) {
    console.warn('[BudgetAI] Falha no provedor de IA externo; aplicando fallback local:', err)
    return {
      mode: 'heuristic_fallback',
      notice:
        'Provedor de IA indisponível no momento. Estruturação preliminar gerada via motor de regras técnicas para revisão humana.',
      modelUsed: 'regras-tecnicas-fallback-v1',
      generatedAt: nowIso,
      items: fallbackItems
    }
  }
}
