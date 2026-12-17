import { apiRequestJson } from './client'
import type { PlatformUserRole } from './revisionsApi'

export interface AdminObraSummary {
  id: string
  code: string
  name: string
  location: string | null
  status: string
  responsible_engineer?: string | null
  document_types?: string[]
  created_at: string
  foldersCount: number
  membersCount: number
  documentsCount: number
  approvedCount: number
}

export interface AdminUserSummary {
  id: string
  name: string
  email: string
  role: PlatformUserRole
  is_active: boolean
  invite_status?: 'CONVITE_PENDENTE' | 'ATIVO' | 'INATIVO'
  avatar_url?: string | null
  created_at: string
  membershipsCount: number
}

export interface AdminObraFolderRef {
  id: string
  name: string
  disciplineId: string | null
}

export interface AdminUserObraPermissionRow {
  obraId: string
  code: string
  name: string
  location: string | null
  status: string
  hasAccess: boolean
  roleOverride: PlatformUserRole | null
  allowedFolders: string[] | null // null = todas as pastas
  folders: AdminObraFolderRef[]
}

export async function fetchAdminObras(): Promise<AdminObraSummary[]> {
  const data = await apiRequestJson<{ obras: AdminObraSummary[] }>('/api/admin/obras')
  return data.obras
}

export async function deleteAdminObra(
  obraId: string,
  force = false
): Promise<{
  deleted: boolean
  obraId: string
  code: string
  name: string
  approvedCount: number
  deletedFilesCount: number
}> {
  const qs = force ? '?force=true' : ''
  return apiRequestJson(
    `/api/obras/${encodeURIComponent(obraId)}${qs}`,
    { method: 'DELETE' }
  )
}

export async function fetchAdminUsers(): Promise<AdminUserSummary[]> {
  const data = await apiRequestJson<{ users: AdminUserSummary[] }>('/api/admin/users')
  return data.users
}

export interface AdminEmailDeliveryInfo {
  delivered: boolean
  status: 'sent' | 'failed' | 'skipped'
  mode: 'smtp' | 'log'
  errorMessage?: string | null
}

export async function createAdminUserApi(payload: {
  authMode?: 'google_invite' | 'password'
  name?: string
  email: string
  password?: string
  role: PlatformUserRole
  isActive?: boolean
  initialObraIds?: string[]
}): Promise<{ user: AdminUserSummary; emailDelivery?: AdminEmailDeliveryInfo }> {
  return apiRequestJson<{ user: AdminUserSummary; emailDelivery?: AdminEmailDeliveryInfo }>(
    '/api/admin/users',
    {
      method: 'POST',
      body: payload
    }
  )
}

export async function updateAdminUserApi(
  userId: string,
  payload: {
    name?: string
    role?: PlatformUserRole
    isActive?: boolean
    password?: string
  }
): Promise<AdminUserSummary> {
  const data = await apiRequestJson<{ user: AdminUserSummary }>(
    `/api/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      body: payload
    }
  )
  return data.user
}

export async function deleteAdminUserApi(userId: string): Promise<{
  deleted: boolean
  user: { id: string; name: string; email: string; role: PlatformUserRole }
}> {
  return apiRequestJson(`/api/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE'
  })
}

export async function fetchAdminUserObras(userId: string): Promise<{
  user: { id: string; name: string; email: string; role: PlatformUserRole; is_active: boolean }
  obras: AdminUserObraPermissionRow[]
}> {
  return apiRequestJson(`/api/admin/users/${encodeURIComponent(userId)}/obras`)
}

export async function saveAdminUserObras(
  userId: string,
  permissions: Array<{
    obraId: string
    roleOverride: PlatformUserRole | null
    allowedFolders: string[] | null
  }>
): Promise<{ ok: boolean; grantedObrasCount: number }> {
  return apiRequestJson(`/api/admin/users/${encodeURIComponent(userId)}/obras`, {
    method: 'PUT',
    body: { permissions }
  })
}


export interface AdminApprovalRuleRow {
  folderId: string
  folderName: string
  isHidden: boolean
  approvalMode: 'one_step' | 'two_step'
  verifierUserId: string | null
  approverUserId: string | null
}

export interface AdminDistributionRow {
  id: string
  obra_id: string
  discipline_id: string | null
  discipline_code: string | null
  recipient_name: string
  recipient_email: string
  role_label: string | null
  notify_on_obsolete: boolean
  active: boolean
}

export async function fetchAdminApprovalRules(obraId: string): Promise<AdminApprovalRuleRow[]> {
  const data = await apiRequestJson<{ rules: AdminApprovalRuleRow[] }>(
    `/api/admin/obras/${encodeURIComponent(obraId)}/approval-rules`
  )
  return data.rules
}

export async function applyObraApprovalRules(
  obraId: string,
  payload: {
    approvalMode: 'one_step' | 'two_step'
    verifierUserId: string | null
    approverUserId: string | null
  }
): Promise<{ ok: boolean; foldersUpdated: number }> {
  return apiRequestJson(`/api/admin/obras/${encodeURIComponent(obraId)}/approval-rules`, {
    method: 'PUT',
    body: payload
  })
}

export async function fetchObraDistributionList(obraId: string): Promise<AdminDistributionRow[]> {
  const data = await apiRequestJson<{ distribution: AdminDistributionRow[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/distribution`
  )
  return data.distribution
}

export async function addObraDistributionRecipient(
  obraId: string,
  payload: { recipientName: string; recipientEmail: string; roleLabel?: string | null; notifyOnObsolete?: boolean }
): Promise<void> {
  await apiRequestJson(`/api/obras/${encodeURIComponent(obraId)}/distribution`, {
    method: 'POST',
    body: payload
  })
}

export async function removeDistributionRecipient(id: string): Promise<void> {
  await apiRequestJson(`/api/admin/distribution/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  })
}

export async function fetchGlobalAuditLogs(filters: { obraId?: string; action?: string } = {}): Promise<
  Array<{
    id: string
    actor_name: string | null
    actor_email: string | null
    action: string
    obra_id: string | null
    metadata: Record<string, unknown>
    created_at: string
  }>
> {
  const qs = new URLSearchParams()
  if (filters.obraId) qs.set('obra_id', filters.obraId)
  if (filters.action) qs.set('action', filters.action)
  qs.set('limit', '80')
  const data = await apiRequestJson<{
    logs: Array<{
      id: string
      actor_name: string | null
      actor_email: string | null
      action: string
      obra_id: string | null
      metadata: Record<string, unknown>
      created_at: string
    }>
  }>(`/api/audit-logs?${qs.toString()}`)
  return data.logs
}

export interface AdminSmtpStatus {
  configured: boolean
  host: string | null
  port: number
  secure: boolean
  from: string
  hasAuth: boolean
  appBaseUrl: string
}

export interface AdminEmailLogRow {
  id: string
  event_type: string
  recipient_email: string
  subject: string
  status: 'sent' | 'failed' | 'skipped'
  error_message: string | null
  created_at: string
}

export async function fetchAdminSmtpStatus(): Promise<{
  smtp: AdminSmtpStatus
  logs: AdminEmailLogRow[]
}> {
  return apiRequestJson('/api/admin/smtp/status')
}

export async function sendAdminSmtpTest(recipientEmail?: string): Promise<{
  recipientEmail: string
  status: 'sent' | 'failed' | 'skipped'
  mode: 'smtp' | 'log'
  delivered: boolean
  errorMessage: string | null
}> {
  return apiRequestJson('/api/admin/smtp/test', {
    method: 'POST',
    body: recipientEmail ? { recipientEmail } : {}
  })
}
