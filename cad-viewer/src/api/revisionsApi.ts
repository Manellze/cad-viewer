import {
  API_BASE_URL,
  apiRequestBlob,
  apiRequestJson,
  setAuthToken
} from './client'

export type PlatformUserRole =
  | 'admin'
  | 'projetista'
  | 'verificador'
  | 'aprovador'
  | 'obra'
  | 'orcamento'
  | 'leitor'

export type RevisionStatus = 'draft' | 'in_review' | 'approved' | 'rejected' | 'obsolete'
export type AnnotationStatus = 'open' | 'in_progress' | 'resolved'

export interface PlatformUser {
  id: string
  name: string
  email: string
  role: PlatformUserRole
}

export interface ObraMembershipSummary {
  obraId: string
  obraCode: string
  obraName: string
  effectiveRole: PlatformUserRole
  disciplinesAllowed: string[]
}

export interface AuthMeResponse {
  user: PlatformUser
  memberships: ObraMembershipSummary[]
}

export interface LoginResponse {
  authenticated?: boolean
  token?: string
  user: PlatformUser
}

export interface ObraItem {
  id: string
  code: string
  name: string
  location: string | null
  status: string
  responsible_engineer?: string | null
  documents_count?: number
  approved_count?: number
  in_review_count?: number
  open_annotations_count?: number
  created_at: string
}

export interface DisciplineItem {
  id: string
  code: string
  name: string
  created_at: string
}

export interface ObraMemberItem {
  id: string
  name: string
  email: string
  effectiveRole: PlatformUserRole
}

export interface DocumentItem {
  id: string
  obra_id: string
  discipline_id: string
  discipline_code: string
  discipline_name?: string
  code: string
  title: string
  qr_token: string
  current_revision_id: string | null
  current_rev_label?: string | null
  current_rev_status?: RevisionStatus | null
  created_at: string
}

export interface RevisionItem {
  id: string
  document_id: string
  rev_label: string
  seq_number: number
  status: RevisionStatus
  file_key?: string
  file_name: string
  file_size_bytes: string | number
  file_sha256: string
  qr_token: string
  uploaded_by: string
  uploaded_by_name?: string | null
  uploaded_at: string
  approved_at: string | null
  approved_by_name?: string | null
  rejection_reason?: string | null
  open_annotations_count?: number
}

export interface QrCheckResponse {
  valid: boolean
  status: string
  isCurrent: boolean
  isObsolete: boolean
  message?: string
  obra: {
    id: string
    code: string
    name: string
  }
  document: {
    id: string
    code: string
    title: string
    disciplineCode: string
  }
  checkedRevision?: {
    id: string
    revLabel: string
    status: RevisionStatus
    fileName: string
    fileSha256: string
    approvedAt: string | null
  }
  currentRevision: {
    id: string
    revLabel: string | null
    status: RevisionStatus | null
    approvedAt: string | null
  } | null
}

export interface AnnotationMentionItem {
  userId: string
  name: string
  email: string
  notifiedAt: string | null
  readAt: string | null
}

export interface AnnotationItem {
  id: string
  revision_id: string
  author_id: string
  author_name: string
  body: string
  anchor_x: number | null
  anchor_y: number | null
  layer_name: string | null
  status: AnnotationStatus
  created_at: string
  updated_at: string
  mentions: AnnotationMentionItem[]
}

export interface ActiveRevisionContext {
  obraId: string
  obraCode: string
  obraName: string
  disciplineId: string
  disciplineCode: string
  documentId: string
  documentCode: string
  documentTitle: string
  revisionId: string
  revLabel: string
  status: RevisionStatus
  fileName: string
  fileSha256: string
  qrToken: string
  currentRevisionId: string | null
  currentRevLabel: string | null
}

export function formatRevisionStatusLabel(status: RevisionStatus): string {
  switch (status) {
    case 'approved':
      return 'Vigente'
    case 'obsolete':
      return 'Obsoleta'
    case 'in_review':
      return 'Em análise'
    case 'rejected':
      return 'Rejeitada'
    case 'draft':
    default:
      return 'Rascunho'
  }
}

export function buildQrVerifyUrl(qrToken: string): string {
  return `${API_BASE_URL}/api/qr/${encodeURIComponent(qrToken)}`
}

export async function loginPlatform(email: string, password: string): Promise<LoginResponse> {
  const data = await apiRequestJson<LoginResponse>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
    skipAuth: true
  })
  setAuthToken(data.token ?? 'http-only-session')
  return data
}

export async function logoutPlatform(): Promise<void> {
  try {
    await apiRequestJson('/api/auth/logout', { method: 'POST' })
  } finally {
    setAuthToken(null)
  }
}

export async function fetchAuthMe(options?: {
  suppressUnauthorizedEvent?: boolean
}): Promise<AuthMeResponse> {
  const me = await apiRequestJson<AuthMeResponse>('/api/auth/me', {
    suppressUnauthorizedEvent: options?.suppressUnauthorizedEvent
  })
  setAuthToken('http-only-session')
  return me
}

export async function loginLocalDev(
  identifier: string,
  password: string
): Promise<LoginResponse> {
  const data = await apiRequestJson<LoginResponse>('/api/auth/local-login', {
    method: 'POST',
    body: { identifier, password },
    skipAuth: true,
    suppressUnauthorizedEvent: true
  })
  setAuthToken(data.token ?? 'http-only-session')
  return data
}

export async function fetchDevQuickUsers(): Promise<PlatformUser[]> {
  const data = await apiRequestJson<{ users: PlatformUser[] }>('/api/auth/dev-users', {
    skipAuth: true,
    suppressUnauthorizedEvent: true
  })
  return data.users
}

export async function listObras(): Promise<ObraItem[]> {
  const data = await apiRequestJson<{ obras: ObraItem[] }>('/api/obras')
  return data.obras
}

export async function listDisciplines(): Promise<DisciplineItem[]> {
  const data = await apiRequestJson<{ disciplines: DisciplineItem[] }>('/api/disciplines')
  return data.disciplines
}

export async function listObraMembers(obraId: string): Promise<ObraMemberItem[]> {
  const data = await apiRequestJson<{ members: ObraMemberItem[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/members`
  )
  return data.members
}

export interface DocumentWithRevisionsItem extends DocumentItem {
  revisions: RevisionItem[]
}

export interface PaginatedDocumentsResponse {
  documents: DocumentWithRevisionsItem[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
}

export async function listDocuments(
  obraId: string,
  disciplineId?: string
): Promise<DocumentItem[]> {
  const query = disciplineId ? `?disciplineId=${encodeURIComponent(disciplineId)}` : ''
  const data = await apiRequestJson<{ documents: DocumentItem[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/documents${query}`
  )
  return data.documents
}

export async function listDocumentsPage(
  obraId: string,
  options: {
    disciplineId?: string
    limit?: number
    offset?: number
  } = {}
): Promise<PaginatedDocumentsResponse> {
  const qs = new URLSearchParams()
  qs.set('includeRevisions', '1')
  if (options.disciplineId) qs.set('disciplineId', options.disciplineId)
  if (options.limit) qs.set('limit', String(options.limit))
  if (options.offset !== undefined) qs.set('offset', String(options.offset))
  return apiRequestJson<PaginatedDocumentsResponse>(
    `/api/obras/${encodeURIComponent(obraId)}/documents?${qs.toString()}`
  )
}

export async function fetchDocumentWithRevisions(
  docId: string
): Promise<{ document: DocumentItem; revisions: RevisionItem[] }> {
  return apiRequestJson<{ document: DocumentItem; revisions: RevisionItem[] }>(
    `/api/documents/${encodeURIComponent(docId)}`
  )
}

const inFlightDownloads = new Map<string, Promise<File>>()

export interface DownloadRevisionOptions {
  timeoutMs?: number
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void
}

export async function downloadRevisionAsFile(
  revisionId: string,
  fallbackFileName: string,
  options: DownloadRevisionOptions = {}
): Promise<File> {
  const key = `file:${revisionId}`
  const existing = inFlightDownloads.get(key)
  if (existing && !options.onProgress) return existing

  const task = (async () => {
    const { blob, response } = await apiRequestBlob(
      `/api/revisions/${encodeURIComponent(revisionId)}/file?mode=view`,
      {
        timeoutMs: options.timeoutMs ?? 30_000,
        onProgress: options.onProgress
      }
    )
    const disposition = response.headers.get('content-disposition') ?? ''
    const match = disposition.match(/filename="([^"]+)"/i)
    const fileName = match?.[1]?.trim() || fallbackFileName || 'revisao.dxf'
    return new File([blob], fileName, {
      type: blob.type || 'application/octet-stream'
    })
  })().finally(() => {
    if (inFlightDownloads.get(key) === task) {
      inFlightDownloads.delete(key)
    }
  })

  if (!existing) {
    inFlightDownloads.set(key, task)
  }
  return task
}

export async function downloadRevisionForCompareAsDxf(
  revisionId: string,
  fallbackFileName: string
): Promise<File> {
  const key = `dxf:${revisionId}`
  const existing = inFlightDownloads.get(key)
  if (existing) return existing

  const task = (async () => {
    const { blob } = await apiRequestBlob(
      `/api/revisions/${encodeURIComponent(revisionId)}/dxf?v=2`
    )
    const dxfName = (fallbackFileName || 'revisao.dwg').replace(/\.dwg$/i, '.dxf')
    return new File([blob], dxfName, {
      type: 'application/dxf'
    })
  })().finally(() => {
    inFlightDownloads.delete(key)
  })

  inFlightDownloads.set(key, task)
  return task
}

export async function convertLocalDwgToDxf(dwgFile: File): Promise<File> {
  const formData = new FormData()
  formData.append('file', dwgFile, dwgFile.name)
  const { blob } = await apiRequestBlob('/api/compare/convert-dwg', {
    method: 'POST',
    body: formData
  })
  const dxfName = dwgFile.name.replace(/\.dwg$/i, '.dxf')
  return new File([blob], dxfName, {
    type: 'application/dxf'
  })
}

export async function checkQrToken(token: string): Promise<QrCheckResponse> {
  return apiRequestJson<QrCheckResponse>(`/api/qr/${encodeURIComponent(token)}`, {
    skipAuth: false
  })
}

export async function listRevisionAnnotations(revisionId: string): Promise<AnnotationItem[]> {
  const data = await apiRequestJson<{ annotations: AnnotationItem[] }>(
    `/api/revisions/${encodeURIComponent(revisionId)}/annotations`
  )
  return data.annotations
}

export async function createRevisionAnnotation(
  revisionId: string,
  payload: {
    body: string
    anchorX?: number | null
    anchorY?: number | null
    layerName?: string | null
    mentionedUserIds?: string[]
  }
): Promise<{ annotation: AnnotationItem; mentions: Array<{ id: string; name: string; email: string }> }> {
  return apiRequestJson(`/api/revisions/${encodeURIComponent(revisionId)}/annotations`, {
    method: 'POST',
    body: payload
  })
}

export async function updateAnnotationStatus(
  annotationId: string,
  status: AnnotationStatus,
  comment?: string
): Promise<AnnotationItem> {
  const data = await apiRequestJson<{ annotation: AnnotationItem }>(
    `/api/annotations/${encodeURIComponent(annotationId)}/status`,
    {
      method: 'PATCH',
      body: comment && comment.trim() ? { status, comment: comment.trim() } : { status }
    }
  )
  return data.annotation
}

export interface MyAnnotationItem {
  id: string
  revision_id: string
  document_id: string
  obra_id: string
  obra_code: string
  obra_name: string
  discipline_id: string
  discipline_code: string
  discipline_name: string
  document_code: string
  document_title: string
  rev_label: string
  revision_status: RevisionStatus
  file_name: string
  author_id: string
  author_name: string
  body: string
  anchor_x: number | null
  anchor_y: number | null
  layer_name: string | null
  status: AnnotationStatus
  created_at: string
  updated_at: string
  read_at: string | null
  kanban_task_id: string | null
  priority: string | null
  kanban_column_title: string | null
  assignee_name?: string | null
  mentioned_names?: string[]
}

export async function fetchMyAnnotations(filters: {
  status?: AnnotationStatus | ''
  obraId?: string
  scope?: 'all' | 'mine'
} = {}): Promise<{ annotations: MyAnnotationItem[]; pendingCount: number }> {
  const params = new URLSearchParams()
  if (filters.status) params.set('status', filters.status)
  if (filters.obraId) params.set('obra_id', filters.obraId)
  if (filters.scope) params.set('scope', filters.scope)
  const qs = params.toString() ? `?${params.toString()}` : ''
  return apiRequestJson<{ annotations: MyAnnotationItem[]; pendingCount: number }>(
    `/api/me/annotations${qs}`
  )
}

export async function recordRevisionCompareAudit(payload: {
  baseRevisionId: string
  targetRevisionId: string
  format: string
  summary: Record<string, unknown>
}): Promise<void> {
  await apiRequestJson('/api/revisions/compare-audit', {
    method: 'POST',
    body: payload
  })
}


export interface ObraFolderItem {
  id: string
  obra_id: string
  name: string
  discipline_id: string | null
  sort_order: number
  isHidden?: boolean
  approvalMode?: 'one_step' | 'two_step'
  verifierUserId?: string | null
  approverUserId?: string | null
  documentCount: number
  approvedCount?: number
  inReviewCount?: number
  openAnnotationsCount?: number
  latestRevLabel?: string | null
  latestFileName?: string | null
  latestDocCode?: string | null
  latestUploadedAt?: string | null
  searchableFiles?: string
}

export async function createObra(payload: {
  code: string
  name: string
  location?: string | null
  status?: 'ativa' | 'pausada' | 'concluida'
  responsibleEngineer?: string | null
  documentTypes?: string[]
}): Promise<ObraItem> {
  const data = await apiRequestJson<{ obra: ObraItem }>('/api/obras', {
    method: 'POST',
    body: payload
  })
  return data.obra
}

export async function updateObra(
  obraId: string,
  payload: {
    code?: string
    name?: string
    location?: string | null
    status?: 'ativa' | 'pausada' | 'concluida'
    responsibleEngineer?: string | null
    documentTypes?: string[]
  }
): Promise<ObraItem> {
  const data = await apiRequestJson<{ obra: ObraItem }>(
    `/api/obras/${encodeURIComponent(obraId)}`,
    {
      method: 'PATCH',
      body: payload
    }
  )
  return data.obra
}

export async function listObraFolders(obraId: string): Promise<ObraFolderItem[]> {
  const data = await apiRequestJson<{ folders: ObraFolderItem[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/folders`
  )
  return data.folders
}

export async function createDiscipline(payload: {
  code: string
  name: string
}): Promise<DisciplineItem> {
  const data = await apiRequestJson<{ discipline: DisciplineItem }>('/api/disciplines', {
    method: 'POST',
    body: payload
  })
  return data.discipline
}

export async function createDocument(
  obraId: string,
  payload: {
    disciplineId: string
    code: string
    title: string
  }
): Promise<DocumentItem> {
  const data = await apiRequestJson<{ document: DocumentItem }>(
    `/api/obras/${encodeURIComponent(obraId)}/documents`,
    {
      method: 'POST',
      body: payload
    }
  )
  return data.document
}

export async function submitRevisionForReview(revisionId: string): Promise<RevisionItem> {
  const data = await apiRequestJson<{ revision: RevisionItem }>(
    `/api/revisions/${encodeURIComponent(revisionId)}/submit`,
    {
      method: 'POST',
      body: {}
    }
  )
  return data.revision
}

export async function uploadRevision(
  docId: string,
  params: {
    file: File
    revLabel?: string
    submitForReview?: boolean
    addressedAnnotationIds?: string[]
  }
): Promise<RevisionItem> {
  const formData = new FormData()
  if (params.revLabel && params.revLabel.trim()) {
    formData.append('rev_label', params.revLabel.trim().toUpperCase())
  }
  if (params.addressedAnnotationIds && params.addressedAnnotationIds.length > 0) {
    formData.append('addressed_annotation_ids', params.addressedAnnotationIds.join(','))
  }
  formData.append('file', params.file, params.file.name)

  const created = await apiRequestJson<{ revision: RevisionItem }>(
    `/api/documents/${encodeURIComponent(docId)}/revisions`,
    {
      method: 'POST',
      body: formData
    }
  )

  if (params.submitForReview) {
    return submitRevisionForReview(created.revision.id)
  }

  return created.revision
}


export async function approveRevision(
  revisionId: string,
  comment?: string
): Promise<{ status: RevisionStatus; message?: string }> {
  return apiRequestJson(`/api/revisions/${encodeURIComponent(revisionId)}/approve`, {
    method: 'POST',
    body: comment ? { comment } : {}
  })
}

export async function rejectRevision(
  revisionId: string,
  comment: string
): Promise<{ status: RevisionStatus }> {
  return apiRequestJson(`/api/revisions/${encodeURIComponent(revisionId)}/reject`, {
    method: 'POST',
    body: { comment }
  })
}

export async function emitRevisionPlot(
  revisionId: string,
  payload: { copiesCount?: number; notes?: string } = {}
): Promise<{
  emission: {
    id: string
    revision_id: string
    copies_count: number
    qr_payload_url: string
    issued_at: string
  }
}> {
  return apiRequestJson(`/api/revisions/${encodeURIComponent(revisionId)}/plot`, {
    method: 'POST',
    body: {
      copiesCount: payload.copiesCount ?? 1,
      notes: payload.notes ?? null
    }
  })
}

export interface AuditLogRow {
  id: string
  actor_id: string | null
  actor_name: string | null
  actor_email: string | null
  action: string
  obra_id: string | null
  document_id: string | null
  revision_id: string | null
  metadata: Record<string, unknown>
  created_at: string
}

export async function listAuditLogsForRevision(params: {
  obraId: string
  documentId?: string
  revisionId?: string
}): Promise<AuditLogRow[]> {
  const qs = new URLSearchParams()
  qs.set('obra_id', params.obraId)
  if (params.documentId) qs.set('document_id', params.documentId)
  if (params.revisionId) qs.set('revision_id', params.revisionId)
  qs.set('limit', '40')
  const data = await apiRequestJson<{ logs: AuditLogRow[] }>(`/api/audit-logs?${qs.toString()}`)
  return data.logs
}


export interface AuthConfigResponse {
  googleClientId: string
  devMode: boolean
  sessionDuration: string
}

export async function fetchAuthConfig(): Promise<AuthConfigResponse> {
  return apiRequestJson<AuthConfigResponse>('/api/auth/config', { skipAuth: true })
}

export async function loginWithGoogleToken(idToken: string): Promise<LoginResponse> {
  const data = await apiRequestJson<LoginResponse>('/api/auth/google', {
    method: 'POST',
    body: { idToken },
    skipAuth: true
  })
  setAuthToken(data.token ?? 'http-only-session')
  return data
}

export async function loginDevAdmin(email = 'admin@local'): Promise<LoginResponse> {
  const data = await apiRequestJson<LoginResponse>('/api/auth/dev-admin-login', {
    method: 'POST',
    body: { email },
    skipAuth: true
  })
  setAuthToken(data.token ?? 'http-only-session')
  return data
}

export async function deleteDraftRevision(revisionId: string): Promise<void> {
  await apiRequestJson(`/api/revisions/${encodeURIComponent(revisionId)}`, {
    method: 'DELETE'
  })
}

export async function createObraFolder(obraId: string, name: string): Promise<void> {
  await apiRequestJson(`/api/obras/${encodeURIComponent(obraId)}/folders`, {
    method: 'POST',
    body: { name }
  })
}

export async function updateObraFolder(
  obraId: string,
  folderId: string,
  payload: {
    isHidden?: boolean
    approvalMode?: 'one_step' | 'two_step'
    verifierUserId?: string | null
    approverUserId?: string | null
  }
): Promise<void> {
  await apiRequestJson(
    `/api/obras/${encodeURIComponent(obraId)}/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'PATCH',
      body: payload
    }
  )
}

export interface ApprovalQueueItem {
  approval_id: string
  revision_id: string
  step_order: number
  required_role: PlatformUserRole
  rev_label: string
  file_name: string
  uploaded_at: string
  document_id: string
  document_code: string
  document_title: string
  obra_id: string
  obra_code: string
  obra_name: string
  discipline_code: string
  previous_revision_id: string | null
  previous_rev_label: string | null
}

export async function fetchApprovalQueue(): Promise<ApprovalQueueItem[]> {
  const data = await apiRequestJson<{ queue: ApprovalQueueItem[] }>('/api/approvals/queue')
  return data.queue
}

export interface ExecutiveBudgetItem {
  id: string
  stage: string
  serviceName: string
  discipline: string
  unit: string
  quantity: number
  notes: string
  reviewAlerts: string[]
  approvedByHuman: boolean
}

export async function generateExecutiveBudget(payload: {
  obraId?: string | null
  mode: 'room' | 'stage'
  roomName?: string
  areaM2?: number
  perimeterM?: number
  ceilingHeightM?: number
  doorsCount?: number
  windowsCount?: number
  stageName?: string
  builtAreaM2?: number
}): Promise<{ mode: string; notice: string; generatedAt: string; items: ExecutiveBudgetItem[] }> {
  return apiRequestJson('/api/budget/executive', {
    method: 'POST',
    body: payload
  })
}
