export const USER_ROLES = [
  'admin',
  'projetista',
  'verificador',
  'aprovador',
  'obra',
  'orcamento',
  'leitor'
] as const

export type UserRole = (typeof USER_ROLES)[number]

export const REVISION_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'rejected',
  'obsolete'
] as const

export type RevisionStatus = (typeof REVISION_STATUSES)[number]

export const APPROVAL_DECISIONS = ['pending', 'approved', 'rejected'] as const
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

export const ANNOTATION_STATUSES = ['open', 'in_progress', 'resolved'] as const
export type AnnotationStatus = (typeof ANNOTATION_STATUSES)[number]

export interface AuthenticatedUser {
  id: string
  name: string
  email: string
  role: UserRole
  jti: string
  exp?: number
}

export interface ObraAccessContext {
  obraId: string
  effectiveRole: UserRole
  disciplinesAllowed: string[] // empty array = all disciplines allowed for this obra
  allowedFolders: string[] | null // null = all folders allowed; array = restricted folder IDs/names
}

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value)
}

export function isAnnotationStatus(value: unknown): value is AnnotationStatus {
  return typeof value === 'string' && (ANNOTATION_STATUSES as readonly string[]).includes(value)
}

export function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
}
