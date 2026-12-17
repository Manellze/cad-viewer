import { apiRequestBlob, apiRequestJson } from './client'

export type PlanMarkupKind = 'pin' | 'line' | 'arrow' | 'callout'

export interface PlanMarkupDocItem {
  id: string
  obraId: string
  title: string
  fileName: string
  mimeType: string
  fileSizeBytes: number
  pageCount: number
  createdBy: string | null
  createdByName: string | null
  createdAt: string
  updatedAt: string
  markupsCount: number
}

export interface PlanMarkupItem {
  id: string
  pageNumber: number
  kind: PlanMarkupKind
  label: string
  color: string
  x1: number
  y1: number
  x2: number | null
  y2: number | null
  strokeWidth: number
}

export async function listObraMarkupDocs(obraId: string): Promise<PlanMarkupDocItem[]> {
  const res = await apiRequestJson<{ documents: PlanMarkupDocItem[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/markup-docs`
  )
  return res.documents
}

export async function uploadObraMarkupDoc(
  obraId: string,
  payload: { file: File; title?: string; pageCount?: number }
): Promise<PlanMarkupDocItem> {
  const form = new FormData()
  if (payload.title) form.append('title', payload.title)
  if (payload.pageCount && payload.pageCount >= 1) {
    form.append('pageCount', String(payload.pageCount))
  }
  form.append('file', payload.file, payload.file.name)

  const res = await apiRequestJson<{ document: PlanMarkupDocItem }>(
    `/api/obras/${encodeURIComponent(obraId)}/markup-docs`,
    {
      method: 'POST',
      body: form
    }
  )
  return res.document
}

export async function downloadMarkupDocFile(docId: string, fallbackName: string): Promise<File> {
  const { blob } = await apiRequestBlob(
    `/api/markup-docs/${encodeURIComponent(docId)}/file`
  )
  return new File([blob], fallbackName, { type: blob.type })
}

export async function deleteMarkupDoc(docId: string): Promise<void> {
  await apiRequestJson(`/api/markup-docs/${encodeURIComponent(docId)}`, {
    method: 'DELETE'
  })
}

export async function listDocMarkups(docId: string, pageNumber?: number): Promise<PlanMarkupItem[]> {
  const qs = pageNumber ? `?page=${pageNumber}` : ''
  const res = await apiRequestJson<{ markups: PlanMarkupItem[] }>(
    `/api/markup-docs/${encodeURIComponent(docId)}/markups${qs}`
  )
  return res.markups
}

export async function saveDocPageMarkups(
  docId: string,
  pageNumber: number,
  markups: readonly PlanMarkupItem[]
): Promise<{ markups: PlanMarkupItem[]; updatedAt: string }> {
  const res = await apiRequestJson<{
    pageNumber: number
    updatedAt?: string
    markups: PlanMarkupItem[]
  }>(`/api/markup-docs/${encodeURIComponent(docId)}/markups`, {
    method: 'PUT',
    body: {
      pageNumber,
      markups: markups.map((m) => ({
        kind: m.kind,
        label: m.label,
        color: m.color,
        x1: m.x1,
        y1: m.y1,
        x2: m.x2,
        y2: m.y2,
        strokeWidth: m.strokeWidth
      }))
    }
  })
  return {
    markups: res.markups,
    updatedAt: res.updatedAt ?? new Date().toISOString()
  }
}

export interface PlanMarkupDraftPayload {
  pageNumber: number
  markups: PlanMarkupItem[]
  updatedAt: string
}

export async function getDocPageDraft(
  docId: string,
  pageNumber: number
): Promise<PlanMarkupDraftPayload | null> {
  const res = await apiRequestJson<{ draft: PlanMarkupDraftPayload | null }>(
    `/api/markup-docs/${encodeURIComponent(docId)}/draft?page=${pageNumber}`
  )
  return res.draft
}

export async function saveDocPageDraft(
  docId: string,
  pageNumber: number,
  markups: readonly PlanMarkupItem[]
): Promise<{ saved: boolean; updatedAt: string }> {
  return apiRequestJson<{ saved: boolean; updatedAt: string }>(
    `/api/markup-docs/${encodeURIComponent(docId)}/draft`,
    {
      method: 'PUT',
      body: {
        pageNumber,
        markups: markups.map((m) => ({
          id: m.id,
          kind: m.kind,
          label: m.label,
          color: m.color,
          x1: m.x1,
          y1: m.y1,
          x2: m.x2,
          y2: m.y2,
          strokeWidth: m.strokeWidth
        }))
      }
    }
  )
}

export async function discardDocPageDraft(docId: string, pageNumber: number): Promise<void> {
  await apiRequestJson(
    `/api/markup-docs/${encodeURIComponent(docId)}/draft?page=${pageNumber}`,
    { method: 'DELETE' }
  )
}
