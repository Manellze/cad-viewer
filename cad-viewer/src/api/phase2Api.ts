import { apiRequestJson } from './client'

export type KanbanOrigin = 'canteiro' | 'escritorio'
export type KanbanPriority = 'low' | 'medium' | 'high' | 'urgent'
export type ScheduleStatus = 'planned' | 'in_progress' | 'delivered' | 'cancelled'

export interface KanbanColumnItem {
  id: string
  obra_id: string
  slug: string
  title: string
  position: number
}

export interface KanbanCommentItem {
  id: string
  task_id: string
  author_id: string
  author_name: string
  body: string
  created_at: string
}

export interface KanbanTaskItem {
  id: string
  obra_id: string
  column_id: string
  discipline_id: string | null
  discipline_code: string | null
  document_id: string | null
  document_code: string | null
  document_title: string | null
  revision_id: string | null
  rev_label: string | null
  revision_status: string | null
  annotation_id: string | null
  annotation_anchor_x?: number | null
  annotation_anchor_y?: number | null
  annotation_layer_name?: string | null
  annotation_status?: string | null
  title: string
  description: string | null
  origin: KanbanOrigin
  priority: KanbanPriority
  assignee_id: string | null
  assignee_name: string | null
  created_by: string
  created_by_name: string
  due_date: string | null
  position: number
  created_at: string
  updated_at: string
  comments: KanbanCommentItem[]
}

export interface KanbanBoardResponse {
  columns: KanbanColumnItem[]
  tasks: KanbanTaskItem[]
}

export interface DeliverableScheduleItem {
  id: string
  obra_id: string
  discipline_id: string
  discipline_code: string
  discipline_name: string
  document_id: string | null
  document_code: string | null
  document_title: string | null
  revision_id: string | null
  rev_label: string | null
  revision_status: string | null
  title: string
  designer_id: string | null
  designer_name: string | null
  planned_date: string
  actual_date: string | null
  status: ScheduleStatus
  notes: string | null
  is_overdue: boolean
  created_at: string
  updated_at: string
}

export interface DisciplineReportRow {
  disciplineId: string
  disciplineCode: string
  disciplineName: string
  documentsCount: number
  approvedRevisions: number
  pendingRevisions: number
  obsoleteRevisions: number
  openAnnotations: number
  openKanbanTasks: number
  doneKanbanTasks: number
  totalSchedules: number
  deliveredSchedules: number
  overdueSchedules: number
  onTimeRatePercent: number | null
}

export interface ObraReportOverviewResponse {
  obra: {
    id: string
    code: string
    name: string
    location: string | null
  }
  filters: {
    disciplineId: string | null
    from: string | null
    to: string | null
  }
  generatedAt: string
  summary: {
    totalDocuments: number
    approvedRevisions: number
    pendingRevisions: number
    obsoleteRevisions: number
    openAnnotations: number
    openKanbanTasks: number
    doneKanbanTasks: number
    totalSchedules: number
    deliveredSchedules: number
    overdueSchedules: number
    onTimeRatePercent: number | null
  }
  byDiscipline: DisciplineReportRow[]
}

export async function fetchKanbanBoard(
  obraId: string,
  filters: { disciplineId?: string; origin?: string; priority?: string } = {}
): Promise<KanbanBoardResponse> {
  const params = new URLSearchParams()
  if (filters.disciplineId) params.set('discipline_id', filters.disciplineId)
  if (filters.origin) params.set('origin', filters.origin)
  if (filters.priority) params.set('priority', filters.priority)
  const qs = params.toString() ? `?${params.toString()}` : ''
  return apiRequestJson<KanbanBoardResponse>(`/api/obras/${encodeURIComponent(obraId)}/kanban${qs}`)
}

export async function createKanbanTask(
  obraId: string,
  payload: {
    columnId?: string
    disciplineId?: string | null
    documentId?: string | null
    revisionId?: string | null
    title: string
    description?: string | null
    origin: KanbanOrigin
    priority: KanbanPriority
    assigneeId?: string | null
    dueDate?: string | null
  }
): Promise<{ task: KanbanTaskItem }> {
  return apiRequestJson(`/api/obras/${encodeURIComponent(obraId)}/kanban/tasks`, {
    method: 'POST',
    body: payload
  })
}

export async function updateKanbanTask(
  taskId: string,
  payload: {
    disciplineId?: string | null
    documentId?: string | null
    revisionId?: string | null
    title?: string
    description?: string | null
    origin?: KanbanOrigin
    priority?: KanbanPriority
    assigneeId?: string | null
    dueDate?: string | null
  }
): Promise<{ task: KanbanTaskItem }> {
  return apiRequestJson(`/api/kanban/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: payload
  })
}

export async function moveKanbanTask(
  taskId: string,
  columnId: string
): Promise<{ task: KanbanTaskItem }> {
  return apiRequestJson(`/api/kanban/tasks/${encodeURIComponent(taskId)}/move`, {
    method: 'PATCH',
    body: { columnId }
  })
}

export async function addKanbanComment(
  taskId: string,
  body: string
): Promise<{ comment: KanbanCommentItem }> {
  return apiRequestJson(`/api/kanban/tasks/${encodeURIComponent(taskId)}/comments`, {
    method: 'POST',
    body: { body }
  })
}

export async function fetchDeliverableSchedules(
  obraId: string,
  filters: { disciplineId?: string; designerId?: string; status?: string } = {}
): Promise<DeliverableScheduleItem[]> {
  const params = new URLSearchParams()
  if (filters.disciplineId) params.set('discipline_id', filters.disciplineId)
  if (filters.designerId) params.set('designer_id', filters.designerId)
  if (filters.status) params.set('status', filters.status)
  const qs = params.toString() ? `?${params.toString()}` : ''
  const res = await apiRequestJson<{ schedules: DeliverableScheduleItem[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/schedules${qs}`
  )
  return res.schedules
}

export async function createDeliverableSchedule(
  obraId: string,
  payload: {
    disciplineId: string
    documentId?: string | null
    revisionId?: string | null
    title: string
    designerId?: string | null
    plannedDate: string
    notes?: string | null
  }
): Promise<{ schedule: DeliverableScheduleItem }> {
  return apiRequestJson(`/api/obras/${encodeURIComponent(obraId)}/schedules`, {
    method: 'POST',
    body: payload
  })
}

export async function updateDeliverableSchedule(
  scheduleId: string,
  payload: {
    disciplineId?: string
    documentId?: string | null
    revisionId?: string | null
    title?: string
    designerId?: string | null
    plannedDate?: string
    actualDate?: string | null
    status?: ScheduleStatus
    notes?: string | null
  }
): Promise<{ schedule: DeliverableScheduleItem }> {
  return apiRequestJson(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
    method: 'PATCH',
    body: payload
  })
}

export async function fetchObraReportOverview(
  obraId: string,
  filters: { disciplineId?: string; from?: string; to?: string } = {}
): Promise<ObraReportOverviewResponse> {
  const params = new URLSearchParams()
  if (filters.disciplineId) params.set('discipline_id', filters.disciplineId)
  if (filters.from) params.set('from', filters.from)
  if (filters.to) params.set('to', filters.to)
  const qs = params.toString() ? `?${params.toString()}` : ''
  return apiRequestJson<ObraReportOverviewResponse>(
    `/api/obras/${encodeURIComponent(obraId)}/reports/overview${qs}`
  )
}
