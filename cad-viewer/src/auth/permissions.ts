/**
 * permissions.ts — Helper centralizado de RBAC no frontend (`can(action, context)`).
 *
 * Reflete a matriz oficial de papéis e vínculos por obra/disciplina retornada por
 * `GET /api/auth/me`. Serve apenas para adaptar a UI (ocultar/desabilitar ações
 * com tooltip explicativo); toda validação definitiva ocorre no backend.
 */

import type {
  AuthMeResponse,
  ObraMembershipSummary,
  PlatformUser,
  PlatformUserRole
} from '../api/revisionsApi'

export type PermissionAction =
  | 'manage_users'
  | 'manage_obras'
  | 'manage_disciplines'
  | 'manage_distribution'
  | 'view_audit_logs'
  | 'create_document'
  | 'upload_revision'
  | 'submit_revision'
  | 'approve_step_first'
  | 'approve_step_final'
  | 'reject_revision'
  | 'emit_plot'
  | 'write_annotation'
  | 'write_kanban'
  | 'write_schedule'
  | 'use_budget_ai'

export interface PermissionContext {
  obraId?: string | null
  disciplineId?: string | null
}

const ACTION_ROLES: Record<PermissionAction, readonly PlatformUserRole[]> = {
  manage_users: ['admin'],
  manage_obras: ['admin'],
  manage_disciplines: ['admin'],
  manage_distribution: ['admin'],
  view_audit_logs: ['admin', 'aprovador'],
  create_document: ['admin', 'projetista'],
  upload_revision: ['admin', 'projetista'],
  submit_revision: ['admin', 'projetista'],
  approve_step_first: ['admin', 'verificador'],
  approve_step_final: ['admin', 'aprovador'],
  reject_revision: ['admin', 'verificador', 'aprovador'],
  emit_plot: ['admin', 'aprovador'],
  write_annotation: ['admin', 'projetista', 'verificador', 'aprovador', 'obra'],
  write_kanban: ['admin', 'projetista', 'verificador', 'aprovador', 'obra'],
  write_schedule: ['admin', 'projetista', 'verificador', 'aprovador'],
  use_budget_ai: ['admin', 'orcamento']
}

const ACTION_DENIED_HINTS: Record<PermissionAction, string> = {
  manage_users: 'Restrito ao perfil Administrador.',
  manage_obras: 'Apenas Administradores podem cadastrar obras.',
  manage_disciplines: 'Apenas Administradores podem cadastrar disciplinas.',
  manage_distribution: 'Apenas Administradores gerenciam listas de distribuição.',
  view_audit_logs: 'Restrito a Administradores e Aprovadores.',
  create_document: 'Apenas Administradores e Projetistas podem criar pranchas.',
  upload_revision: 'Apenas Administradores e Projetistas podem enviar revisões.',
  submit_revision: 'Apenas Administradores e Projetistas podem submeter revisões.',
  approve_step_first: 'Restrito a Verificadores e Administradores.',
  approve_step_final: 'Restrito a Aprovadores e Administradores.',
  reject_revision: 'Restrito a Verificadores, Aprovadores e Administradores.',
  emit_plot: 'Apenas Aprovadores e Administradores podem emitir plotagens oficiais.',
  write_annotation: 'Seu perfil possui acesso somente leitura para apontamentos.',
  write_kanban: 'Seu perfil não tem permissão para criar ou mover tarefas no Kanban.',
  write_schedule: 'Seu perfil não pode editar a programação de entregas de projetistas.',
  use_budget_ai: 'Módulo de estruturação de orçamento IA restrito aos perfis Orçamento e Admin.'
}

let currentAuth: AuthMeResponse | null = null

export function setPermissionSession(auth: AuthMeResponse | null): void {
  currentAuth = auth
}

export function getPermissionUser(): PlatformUser | null {
  return currentAuth?.user ?? null
}

export function getMembershipForObra(obraId?: string | null): ObraMembershipSummary | null {
  if (!currentAuth || !obraId) return null
  return currentAuth.memberships.find((m) => m.obraId === obraId) ?? null
}

export function getEffectiveRole(obraId?: string | null): PlatformUserRole | null {
  if (!currentAuth) return null
  if (currentAuth.user.role === 'admin') return 'admin'
  const membership = getMembershipForObra(obraId)
  if (membership) return membership.effectiveRole
  return currentAuth.user.role
}

export function can(action: PermissionAction, context?: PermissionContext): boolean {
  if (!currentAuth) return false
  const user = currentAuth.user
  if (user.role === 'admin') return true

  const effectiveRole = getEffectiveRole(context?.obraId)
  if (!effectiveRole) return false

  const allowedRoles = ACTION_ROLES[action]
  if (!allowedRoles.includes(effectiveRole)) {
    return false
  }

  if (context?.obraId && context?.disciplineId) {
    const membership = getMembershipForObra(context.obraId)
    if (
      membership &&
      membership.disciplinesAllowed.length > 0 &&
      !membership.disciplinesAllowed.includes(context.disciplineId)
    ) {
      return false
    }
  }

  return true
}

export function getPermissionDeniedReason(action: PermissionAction): string {
  return ACTION_DENIED_HINTS[action]
}
