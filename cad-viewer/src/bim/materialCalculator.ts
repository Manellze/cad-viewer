/**
 * materialCalculator.ts — Motor de cálculo de consumo de materiais de engenharia civil
 * para Levantamento por Clique no 3D (Pintura, Massa Corrida, Alvenaria, Reboco/Chapisco,
 * Revestimento/Piso, Concreto e Rodapé/Linear).
 */

export type MaterialServiceType =
  | 'paint'
  | 'putty'
  | 'masonry'
  | 'plaster'
  | 'tile'
  | 'concrete'
  | 'linear'

export type MaterialBaseMeasure = 'area' | 'volume' | 'length'

export interface MaterialMeasuresInput {
  areaM2: number
  volumeM3: number
  lengthM: number
}

export interface PaintParams {
  coats: number // padrão: 2 demãos
  yieldM2PerLiter: number // padrão: 10 m²/L
  wastePercent: number // padrão: 10%
}

export interface PuttyParams {
  coats: number // padrão: 2 demãos
  kgPerM2PerCoat: number // padrão: 0.60 kg/m² por demão
  wastePercent: number // padrão: 10%
  bucketKg: number // padrão: 25 kg
}

export interface MasonryParams {
  blocksPerM2: number // padrão: 12.5 un/m² (bloco 19x39) ou 25 (tijolo)
  mortarKgPerM2: number // padrão: 14 kg/m²
  wastePercent: number // padrão: 10%
}

export interface PlasterParams {
  thicknessCm: number // padrão: 2.0 cm
  wastePercent: number // padrão: 15%
  cementKgPerM3: number // padrão: 260 kg/m³ (traço 1:2:8 / 1:6)
}

export interface TileParams {
  m2PerBox: number // padrão: 2.20 m²/cx
  wastePercent: number // padrão: 10%
  adhesiveKgPerM2: number // padrão: 5.0 kg/m² (argamassa colante AC-II/III)
  groutKgPerM2: number // padrão: 0.40 kg/m² (rejunte)
}

export interface ConcreteParams {
  wastePercent: number // padrão: 5%
  cementKgPerM3: number // padrão: 350 kg/m³ (estimativa Fck 25 MPa virado em obra)
}

export interface LinearParams {
  wastePercent: number // padrão: 10%
  pieceLengthM: number // padrão: 2.40 m por barra/peça
}

export interface MaterialCalcParams {
  paint: PaintParams
  putty: PuttyParams
  masonry: MasonryParams
  plaster: PlasterParams
  tile: TileParams
  concrete: ConcreteParams
  linear: LinearParams
}

export interface MaterialCategoryMeta {
  id: MaterialServiceType
  label: string
  shortLabel: string
  discipline: string
  baseMeasure: MaterialBaseMeasure
}

export const MATERIAL_CATEGORIES: readonly MaterialCategoryMeta[] = [
  { id: 'paint', label: 'Pintura (Tinta)', shortLabel: 'Pintura', discipline: 'ARQ', baseMeasure: 'area' },
  { id: 'putty', label: 'Massa Corrida', shortLabel: 'Massa', discipline: 'ARQ', baseMeasure: 'area' },
  { id: 'masonry', label: 'Alvenaria (Blocos)', shortLabel: 'Alvenaria', discipline: 'ARQ', baseMeasure: 'area' },
  { id: 'plaster', label: 'Reboco / Chapisco', shortLabel: 'Reboco', discipline: 'ARQ', baseMeasure: 'area' },
  { id: 'tile', label: 'Revestimento / Piso', shortLabel: 'Piso', discipline: 'ARQ', baseMeasure: 'area' },
  { id: 'concrete', label: 'Concreto (Laje/Viga/Pilar)', shortLabel: 'Concreto', discipline: 'EST', baseMeasure: 'volume' },
  { id: 'linear', label: 'Rodapé / Linear', shortLabel: 'Linear', discipline: 'ARQ', baseMeasure: 'length' }
] as const

export interface MaterialConsumptionResult {
  service: MaterialServiceType
  serviceLabel: string
  discipline: string
  baseMeasure: MaterialBaseMeasure
  baseValue: number
  baseUnit: 'm²' | 'm³' | 'm'
  quantity: number
  unit: 'L' | 'kg' | 'un' | 'm³' | 'm²' | 'm'
  commercialLabel: string
  secondarySummary: string
  detailText: string
}

export interface MaterialTakeoffEntry {
  id: string
  expressID: number | null
  elementName: string
  ifcClass: string
  storey: string
  service: MaterialServiceType
  areaM2: number
  volumeM3: number
  lengthM: number
  measureSource: 'qto' | 'box3' | 'manual'
}

export function getMaterialCategoryMeta(service: MaterialServiceType): MaterialCategoryMeta {
  return MATERIAL_CATEGORIES.find((c) => c.id === service) ?? MATERIAL_CATEGORIES[0]
}

export function createDefaultMaterialParams(): MaterialCalcParams {
  return {
    paint: {
      coats: 2,
      yieldM2PerLiter: 10,
      wastePercent: 10
    },
    putty: {
      coats: 2,
      kgPerM2PerCoat: 0.6,
      wastePercent: 10,
      bucketKg: 25
    },
    masonry: {
      blocksPerM2: 12.5,
      mortarKgPerM2: 14,
      wastePercent: 10
    },
    plaster: {
      thicknessCm: 2.0,
      wastePercent: 15,
      cementKgPerM3: 260
    },
    tile: {
      m2PerBox: 2.2,
      wastePercent: 10,
      adhesiveKgPerM2: 5.0,
      groutKgPerM2: 0.4
    },
    concrete: {
      wastePercent: 5,
      cementKgPerM3: 350
    },
    linear: {
      wastePercent: 10,
      pieceLengthM: 2.4
    }
  }
}

export function formatPtNumber(val: number, decimals = 2): string {
  if (!Number.isFinite(val)) return decimals === 0 ? '0' : `0,${'0'.repeat(decimals)}`
  return val.toFixed(decimals).replace('.', ',')
}

/**
 * Sugere combinação comercial otimizada de Latas (18 L) e Galões (3,6 L).
 */
export function suggestPaintPackaging(litersNeeded: number): string {
  if (litersNeeded <= 0) return '0 galão'
  const CAN_18 = 18
  const GAL_36 = 3.6

  if (litersNeeded <= GAL_36 * 4) {
    const gals = Math.max(1, Math.ceil(litersNeeded / GAL_36))
    return `${gals} ${gals === 1 ? 'galão' : 'galões'} de 3,6 L (${formatPtNumber(gals * GAL_36, 1)} L)`
  }

  const fullCans = Math.floor(litersNeeded / CAN_18)
  const remainder = litersNeeded - fullCans * CAN_18
  if (remainder <= 0.01) {
    return `${fullCans} ${fullCans === 1 ? 'lata' : 'latas'} de 18 L (${formatPtNumber(fullCans * CAN_18, 1)} L)`
  }

  if (remainder > GAL_36 * 4) {
    const cans = fullCans + 1
    return `${cans} ${cans === 1 ? 'lata' : 'latas'} de 18 L (${formatPtNumber(cans * CAN_18, 1)} L)`
  }

  const gals = Math.ceil(remainder / GAL_36)
  const totalL = fullCans * CAN_18 + gals * GAL_36
  return `${fullCans} ${fullCans === 1 ? 'lata' : 'latas'} 18 L + ${gals} ${gals === 1 ? 'galão' : 'galões'} 3,6 L (${formatPtNumber(totalL, 1)} L)`
}

export function computeMaterialConsumption(
  service: MaterialServiceType,
  measures: MaterialMeasuresInput,
  params: MaterialCalcParams
): MaterialConsumptionResult {
  const safeArea = Math.max(0, Number.isFinite(measures.areaM2) ? measures.areaM2 : 0)
  const safeVol = Math.max(0, Number.isFinite(measures.volumeM3) ? measures.volumeM3 : 0)
  const safeLen = Math.max(0, Number.isFinite(measures.lengthM) ? measures.lengthM : 0)

  if (service === 'paint') {
    const coats = Math.max(1, Math.round(params.paint.coats) || 2)
    const yieldVal = Math.max(0.5, params.paint.yieldM2PerLiter || 10)
    const waste = Math.max(0, params.paint.wastePercent || 0)
    const liters = Math.round(((safeArea * coats) / yieldVal) * (1 + waste / 100) * 100) / 100
    return {
      service,
      serviceLabel: 'Pintura (Tinta)',
      discipline: 'ARQ',
      baseMeasure: 'area',
      baseValue: safeArea,
      baseUnit: 'm²',
      quantity: liters,
      unit: 'L',
      commercialLabel: suggestPaintPackaging(liters),
      secondarySummary: '',
      detailText: `${coats} demãos · ${formatPtNumber(yieldVal, 1)} m²/L · +${formatPtNumber(waste, 0)}% perda`
    }
  }

  if (service === 'putty') {
    const coats = Math.max(1, Math.round(params.putty.coats) || 2)
    const kgRate = Math.max(0.05, params.putty.kgPerM2PerCoat || 0.6)
    const waste = Math.max(0, params.putty.wastePercent || 0)
    const bucketKg = Math.max(1, params.putty.bucketKg || 25)
    const totalKg = Math.round(safeArea * coats * kgRate * (1 + waste / 100) * 100) / 100
    const buckets = totalKg > 0 ? Math.ceil(totalKg / bucketKg) : 0
    return {
      service,
      serviceLabel: 'Massa Corrida',
      discipline: 'ARQ',
      baseMeasure: 'area',
      baseValue: safeArea,
      baseUnit: 'm²',
      quantity: totalKg,
      unit: 'kg',
      commercialLabel: `${buckets} ${buckets === 1 ? 'balde' : 'baldes'} de ${bucketKg} kg (${formatPtNumber(buckets * bucketKg, 0)} kg)`,
      secondarySummary: '',
      detailText: `${coats} demãos · ${formatPtNumber(kgRate, 2)} kg/m² · +${formatPtNumber(waste, 0)}% perda`
    }
  }

  if (service === 'masonry') {
    const blocksPerM2 = Math.max(1, params.masonry.blocksPerM2 || 12.5)
    const mortarKgM2 = Math.max(0, params.masonry.mortarKgPerM2 || 14)
    const waste = Math.max(0, params.masonry.wastePercent || 0)
    const factor = 1 + waste / 100
    const totalBlocks = safeArea > 0 ? Math.ceil(safeArea * blocksPerM2 * factor) : 0
    const mortarKg = Math.round(safeArea * mortarKgM2 * factor * 10) / 10
    const mortarBags20 = mortarKg > 0 ? Math.ceil(mortarKg / 20) : 0
    return {
      service,
      serviceLabel: 'Alvenaria (Blocos)',
      discipline: 'ARQ',
      baseMeasure: 'area',
      baseValue: safeArea,
      baseUnit: 'm²',
      quantity: totalBlocks,
      unit: 'un',
      commercialLabel: `${totalBlocks} un de blocos + ${formatPtNumber(mortarKg, 1)} kg argamassa`,
      secondarySummary: `Argamassa assent.: ~${mortarBags20} saco(s) de 20 kg`,
      detailText: `${formatPtNumber(blocksPerM2, 1)} bl/m² · ${formatPtNumber(mortarKgM2, 1)} kg/m² · +${formatPtNumber(waste, 0)}% perda`
    }
  }

  if (service === 'plaster') {
    const thicknessCm = Math.max(0.3, params.plaster.thicknessCm || 2.0)
    const waste = Math.max(0, params.plaster.wastePercent || 0)
    const cementKgM3 = Math.max(50, params.plaster.cementKgPerM3 || 260)
    const volumeM3 = Math.round(safeArea * (thicknessCm / 100) * (1 + waste / 100) * 1000) / 1000
    const cementBags50 = volumeM3 > 0 ? Math.ceil((volumeM3 * cementKgM3) / 50) : 0
    const sandM3 = Math.round(volumeM3 * 1.05 * 100) / 100
    return {
      service,
      serviceLabel: 'Reboco / Chapisco',
      discipline: 'ARQ',
      baseMeasure: 'area',
      baseValue: safeArea,
      baseUnit: 'm²',
      quantity: volumeM3,
      unit: 'm³',
      commercialLabel: `${cementBags50} ${cementBags50 === 1 ? 'saco' : 'sacos'} cimento (50 kg) + ${formatPtNumber(sandM3, 2)} m³ areia`,
      secondarySummary: `Volume argamassa: ${formatPtNumber(volumeM3, 3)} m³`,
      detailText: `Esp. ${formatPtNumber(thicknessCm, 1)} cm · +${formatPtNumber(waste, 0)}% perda · ${cementKgM3} kg cim./m³`
    }
  }

  if (service === 'tile') {
    const waste = Math.max(0, params.tile.wastePercent || 0)
    const m2PerBox = Math.max(0.1, params.tile.m2PerBox || 2.2)
    const adhesiveRate = Math.max(0, params.tile.adhesiveKgPerM2 || 5.0)
    const groutRate = Math.max(0, params.tile.groutKgPerM2 || 0.4)
    const areaWithWaste = Math.round(safeArea * (1 + waste / 100) * 100) / 100
    const boxes = areaWithWaste > 0 ? Math.ceil(areaWithWaste / m2PerBox) : 0
    const adhesiveKg = Math.round(areaWithWaste * adhesiveRate * 10) / 10
    const adhesiveBags20 = adhesiveKg > 0 ? Math.ceil(adhesiveKg / 20) : 0
    const groutKg = Math.round(areaWithWaste * groutRate * 100) / 100
    return {
      service,
      serviceLabel: 'Revestimento / Piso',
      discipline: 'ARQ',
      baseMeasure: 'area',
      baseValue: safeArea,
      baseUnit: 'm²',
      quantity: areaWithWaste,
      unit: 'm²',
      commercialLabel: `${boxes} ${boxes === 1 ? 'caixa' : 'caixas'} + ${adhesiveBags20} ${adhesiveBags20 === 1 ? 'saco' : 'sacos'} AC (20 kg) + ${formatPtNumber(groutKg, 2)} kg rejunte`,
      secondarySummary: `Cobertura caixas: ${formatPtNumber(boxes * m2PerBox, 2)} m² · Argamassa: ${formatPtNumber(adhesiveKg, 1)} kg`,
      detailText: `${formatPtNumber(m2PerBox, 2)} m²/cx · +${formatPtNumber(waste, 0)}% perda · AC ${formatPtNumber(adhesiveRate, 1)} kg/m²`
    }
  }

  if (service === 'concrete') {
    const waste = Math.max(0, params.concrete.wastePercent ?? 5)
    const cementKgM3 = Math.max(150, params.concrete.cementKgPerM3 || 350)
    const finalVolM3 = Math.round(safeVol * (1 + waste / 100) * 1000) / 1000
    const cementBags50 = finalVolM3 > 0 ? Math.ceil((finalVolM3 * cementKgM3) / 50) : 0
    const sandM3 = Math.round(finalVolM3 * 0.55 * 100) / 100
    const gravelM3 = Math.round(finalVolM3 * 0.8 * 100) / 100
    return {
      service,
      serviceLabel: 'Concreto (Laje/Viga/Pilar)',
      discipline: 'EST',
      baseMeasure: 'volume',
      baseValue: safeVol,
      baseUnit: 'm³',
      quantity: finalVolM3,
      unit: 'm³',
      commercialLabel: `Usinado: ${formatPtNumber(finalVolM3, 3)} m³ • Obra: ~${cementBags50} sacos cim. (50 kg)`,
      secondarySummary: `Se virado em obra: ~${formatPtNumber(sandM3, 2)} m³ areia + ${formatPtNumber(gravelM3, 2)} m³ brita`,
      detailText: `+${formatPtNumber(waste, 0)}% perda · Ref. ${cementKgM3} kg cimento/m³ (Fck ~25 MPa)`
    }
  }

  // Rodapé / Linear
  const waste = Math.max(0, params.linear.wastePercent || 0)
  const pieceLen = Math.max(0.1, params.linear.pieceLengthM || 2.4)
  const finalLenM = Math.round(safeLen * (1 + waste / 100) * 100) / 100
  const pieces = finalLenM > 0 ? Math.ceil(finalLenM / pieceLen) : 0
  return {
    service: 'linear',
    serviceLabel: 'Rodapé / Linear',
    discipline: 'ARQ',
    baseMeasure: 'length',
    baseValue: safeLen,
    baseUnit: 'm',
    quantity: finalLenM,
    unit: 'm',
    commercialLabel: `${pieces} ${pieces === 1 ? 'barra/peça' : 'barras/peças'} de ${formatPtNumber(pieceLen, 2)} m (${formatPtNumber(pieces * pieceLen, 2)} m)`,
    secondarySummary: '',
    detailText: `+${formatPtNumber(waste, 0)}% perda · Barra/peça ${formatPtNumber(pieceLen, 2)} m`
  }
}

export function buildTakeoffCsv(
  entries: readonly MaterialTakeoffEntry[],
  params: MaterialCalcParams
): string {
  const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`
  const header = [
    'Item',
    'Elemento',
    'Classe IFC',
    'Pavimento',
    'Categoria',
    'Área (m²)',
    'Volume (m³)',
    'Comp./Perím. (m)',
    'Origem',
    'Consumo Principal',
    'Unidade',
    'Sugestão Comercial / Insumos'
  ]
  const rows: string[][] = [header]

  entries.forEach((entry, idx) => {
    const calc = computeMaterialConsumption(
      entry.service,
      { areaM2: entry.areaM2, volumeM3: entry.volumeM3, lengthM: entry.lengthM },
      params
    )
    rows.push([
      String(idx + 1),
      entry.elementName,
      entry.ifcClass,
      entry.storey,
      calc.serviceLabel,
      entry.areaM2.toFixed(2),
      entry.volumeM3.toFixed(3),
      entry.lengthM.toFixed(2),
      entry.measureSource === 'qto' ? 'IFC Qto_*' : entry.measureSource === 'box3' ? 'Box3 3D' : 'Manual',
      calc.quantity.toFixed(calc.unit === 'un' ? 0 : calc.unit === 'm³' ? 3 : 2),
      calc.unit,
      [calc.commercialLabel, calc.secondarySummary].filter(Boolean).join(' | ')
    ])
  })

  for (const cat of MATERIAL_CATEGORIES) {
    const group = entries.filter((e) => e.service === cat.id)
    if (group.length === 0) continue
    const totalArea = group.reduce((s, i) => s + i.areaM2, 0)
    const totalVol = group.reduce((s, i) => s + i.volumeM3, 0)
    const totalLen = group.reduce((s, i) => s + i.lengthM, 0)
    const calc = computeMaterialConsumption(
      cat.id,
      { areaM2: totalArea, volumeM3: totalVol, lengthM: totalLen },
      params
    )
    rows.push([
      'TOTAL',
      `Consolidado (${group.length} elemento(s))`,
      '—',
      '—',
      calc.serviceLabel,
      totalArea.toFixed(2),
      totalVol.toFixed(3),
      totalLen.toFixed(2),
      'Soma',
      calc.quantity.toFixed(calc.unit === 'un' ? 0 : calc.unit === 'm³' ? 3 : 2),
      calc.unit,
      [calc.commercialLabel, calc.secondarySummary].filter(Boolean).join(' | ')
    ])
  }

  return '\uFEFF' + rows.map((r) => r.map(esc).join(';')).join('\r\n')
}
