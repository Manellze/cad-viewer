import { apiRequestJson } from './client'
import type { PlatformUserRole } from './revisionsApi'

export interface AdminUserItem {
  id: string
  name: string
  email: string
  role: PlatformUserRole
  is_active: boolean
  created_at: string
  membershipsCount: number
}

export interface AdminMembershipItem {
  id: string
  obra_id: string
  user_id: string
  user_name: string
  user_email: string
  user_role: PlatformUserRole
  user_is_active: boolean
  role_override: PlatformUserRole | null
  disciplines_allowed: string[]
  created_at: string
}

export async function listAdminUsers(): Promise<AdminUserItem[]> {
  const data = await apiRequestJson<{ users: AdminUserItem[] }>('/api/users')
  return data.users
}

export async function createAdminUser(payload: {
  name: string
  email: string
  password: string
  role: PlatformUserRole
  isActive?: boolean
}): Promise<AdminUserItem> {
  const data = await apiRequestJson<{ user: AdminUserItem }>('/api/users', {
    method: 'POST',
    body: payload
  })
  return data.user
}

export async function updateAdminUser(
  userId: string,
  payload: {
    name?: string
    role?: PlatformUserRole
    isActive?: boolean
    password?: string
  }
): Promise<AdminUserItem> {
  const data = await apiRequestJson<{ user: AdminUserItem }>(
    `/api/users/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      body: payload
    }
  )
  return data.user
}

export async function listObraMemberships(obraId: string): Promise<AdminMembershipItem[]> {
  const data = await apiRequestJson<{ memberships: AdminMembershipItem[] }>(
    `/api/obras/${encodeURIComponent(obraId)}/memberships`
  )
  return data.memberships
}

export async function upsertObraMembership(
  obraId: string,
  payload: {
    userId: string
    roleOverride: PlatformUserRole | null
    disciplinesAllowed: string[]
  }
): Promise<void> {
  await apiRequestJson(`/api/obras/${encodeURIComponent(obraId)}/memberships`, {
    method: 'POST',
    body: payload
  })
}

export async function deleteObraMembership(obraId: string, userId: string): Promise<void> {
  await apiRequestJson(
    `/api/obras/${encodeURIComponent(obraId)}/memberships/${encodeURIComponent(userId)}`,
    {
      method: 'DELETE'
    }
  )
}
