/**
 * viewerLauncher.ts — Helpers para abrir os visualizadores técnicos
 * (CAD @mlightcad, PDF, BIM/IFC e Comparativo) em uma aba dedicada `/viewer`.
 */

export interface OpenViewerTabParams {
  documentId: string
  revisionId: string
  annotationId?: string | null
  anchorX?: number | null
  anchorY?: number | null
  layerName?: string | null
}

export interface OpenCompareTabParams {
  obraId?: string | null
  documentId?: string | null
  baseRevisionId?: string | null
  targetRevisionId?: string | null
}

export function isViewerRoute(): boolean {
  return window.location.pathname.startsWith('/viewer')
}

export function buildViewerRevisionUrl(params: OpenViewerTabParams): string {
  const qs = new URLSearchParams()
  qs.set('documentId', params.documentId)
  qs.set('revisionId', params.revisionId)
  if (params.annotationId) qs.set('annotationId', params.annotationId)
  if (typeof params.anchorX === 'number' && Number.isFinite(params.anchorX)) {
    qs.set('anchorX', String(params.anchorX))
  }
  if (typeof params.anchorY === 'number' && Number.isFinite(params.anchorY)) {
    qs.set('anchorY', String(params.anchorY))
  }
  if (params.layerName) qs.set('layerName', params.layerName)
  return `/viewer?${qs.toString()}`
}

export function buildViewerCompareUrl(params: OpenCompareTabParams = {}): string {
  const qs = new URLSearchParams()
  qs.set('compare', '1')
  if (params.obraId) qs.set('obraId', params.obraId)
  if (params.documentId) qs.set('documentId', params.documentId)
  if (params.baseRevisionId) qs.set('base', params.baseRevisionId)
  if (params.targetRevisionId) qs.set('target', params.targetRevisionId)
  return `/viewer?${qs.toString()}`
}

export function openRevisionInViewerTab(params: OpenViewerTabParams): void {
  const url = buildViewerRevisionUrl(params)
  // Observação: window.open(..., 'noopener,noreferrer') sempre retorna null por especificação HTML;
  // nunca redirecionar window.location na aba atual para manter a tela de Gestão intacta.
  window.open(url, '_blank', 'noopener,noreferrer')
}

export function openCompareInViewerTab(params: OpenCompareTabParams = {}): void {
  const url = buildViewerCompareUrl(params)
  window.open(url, '_blank', 'noopener,noreferrer')
}
