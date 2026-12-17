import type { FastifyReply, FastifyRequest } from 'fastify'
import jwt, { type JwtPayload } from 'jsonwebtoken'
import { config } from '../config/env.js'
import { query } from '../db/pool.js'
import { recordAuditLog } from '../services/auditService.js'
import {
  isUserRole,
  type AuthenticatedUser,
  type ObraAccessContext,
  type UserRole
} from '../types/domain.js'
import { forbidden, unauthorized } from '../utils/httpError.js'

export const AUTH_COOKIE_NAME = 'accad_token'

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser
  }
}

interface TokenPayload extends JwtPayload {
  sub: string
  email: string
  name: string
  role: UserRole
  jti: string
}

function extractToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim()
    if (token) return token
  }
  const cookieToken = request.cookies?.[AUTH_COOKIE_NAME]
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return cookieToken.trim()
  }
  return null
}

export async function authenticate(
  request: FastifyRequest,
  _reply: FastifyReply
): Promise<void> {
  const token = extractToken(request)
  if (!token) {
    throw unauthorized('Token de autenticação ausente.')
  }

  let decoded: TokenPayload
  try {
    decoded = jwt.verify(token, config.jwtSecret, {
      algorithms: ['HS256']
    }) as TokenPayload
  } catch {
    throw unauthorized('Token inválido ou expirado.')
  }

  if (!decoded.sub || !decoded.jti || !isUserRole(decoded.role)) {
    throw unauthorized('Payload de token inválido.')
  }

  // Verifica revogação (logout) e status ativo do usuário no banco
  const [revokedRes, userRes] = await Promise.all([
    query<{ jti: string }>('SELECT jti FROM revoked_tokens WHERE jti = $1', [decoded.jti]),
    query<{ id: string; name: string; email: string; role: UserRole; is_active: boolean }>(
      'SELECT id, name, email, role, is_active FROM users WHERE id = $1',
      [decoded.sub]
    )
  ])

  if (revokedRes.rowCount && revokedRes.rowCount > 0) {
    throw unauthorized('Sessão encerrada. Faça login novamente.')
  }

  const dbUser = userRes.rows[0]
  if (!dbUser || !dbUser.is_active) {
    throw unauthorized('Usuário inativo ou inexistente.')
  }

  request.authUser = {
    id: dbUser.id,
    name: dbUser.name,
    email: dbUser.email,
    role: dbUser.role,
    jti: decoded.jti,
    exp: decoded.exp
  }
}

export function requireAuthUser(request: FastifyRequest): AuthenticatedUser {
  if (!request.authUser) {
    throw unauthorized()
  }
  return request.authUser
}

export const requireAuth = authenticate

export function requireGlobalRoles(roles: readonly UserRole[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const user = requireAuthUser(request)
    if (!roles.includes(user.role)) {
      await recordAuditLog({
        actorId: user.id,
        action: 'ACCESS_DENIED',
        metadata: {
          method: request.method,
          url: request.url,
          userRole: user.role,
          requiredRoles: roles
        }
      }).catch(() => {})
      throw forbidden(`Acesso negado: operação restrita aos papéis ${roles.join(', ')}.`)
    }
  }
}

export function requireRole(...roles: UserRole[]) {
  return requireGlobalRoles(roles)
}

export function requireObraAccess(options: {
  checkDiscipline?: boolean
  allowedRoles?: readonly UserRole[]
} = {}) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const user = requireAuthUser(request)
    const params = (request.params ?? {}) as Record<string, string | undefined>
    const q = (request.query ?? {}) as Record<string, string | undefined>
    const body = (request.body ?? {}) as Record<string, unknown>
    const obraId = params.obraId ?? q.obra_id ?? (typeof body.obraId === 'string' ? body.obraId : undefined)
    if (!obraId) {
      throw forbidden('Identificador da obra ausente para verificação de permissão.')
    }
    const disciplineId = options.checkDiscipline
      ? (params.disciplineId ?? q.discipline_id ?? (typeof body.disciplineId === 'string' ? body.disciplineId : undefined))
      : undefined
    if (options.allowedRoles && options.allowedRoles.length > 0) {
      await assertObraRole(user, obraId, options.allowedRoles, disciplineId)
    } else {
      await resolveObraAccess(user, obraId, disciplineId)
    }
  }
}

/**
 * Validates that `user` belongs to `obraId` (and optionally has access to `disciplineId`),
 * returning the effective role (considering `role_override`) and allowed disciplines.
 */
export async function resolveObraAccess(
  user: AuthenticatedUser,
  obraId: string,
  disciplineId?: string | null
): Promise<ObraAccessContext> {
  if (user.role === 'admin') {
    return {
      obraId,
      effectiveRole: 'admin',
      disciplinesAllowed: [],
      allowedFolders: null
    }
  }

  const res = await query<{
    role_override: UserRole | null
    disciplines_allowed: string[]
    allowed_folders: string[] | null
  }>(
    `SELECT role_override, disciplines_allowed, allowed_folders
     FROM obra_memberships
     WHERE obra_id = $1 AND user_id = $2`,
    [obraId, user.id]
  )

  const membership = res.rows[0]
  if (!membership) {
    await recordAuditLog({
      actorId: user.id,
      action: 'ACCESS_DENIED',
      obraId,
      metadata: { reason: 'no_obra_membership' }
    }).catch(() => {})
    throw forbidden('Usuário não possui vínculo ativo nesta obra.')
  }

  const allowedDisciplines = Array.isArray(membership.disciplines_allowed)
    ? membership.disciplines_allowed.map((d) => String(d))
    : []

  const allowedFolders = Array.isArray(membership.allowed_folders)
    ? membership.allowed_folders.map((f) => String(f))
    : null

  // Se allowed_folders foi definido (não-nulo), resolve os discipline_ids das pastas autorizadas
  let effectiveDisciplinesAllowed = allowedDisciplines
  if (allowedFolders !== null) {
    if (allowedFolders.length === 0) {
      if (disciplineId) {
        await recordAuditLog({
          actorId: user.id,
          action: 'ACCESS_DENIED',
          obraId,
          metadata: { reason: 'no_allowed_folders', disciplineId }
        }).catch(() => {})
        throw forbidden('Usuário não possui permissão para nenhuma pasta desta obra.')
      }
      effectiveDisciplinesAllowed = ['00000000-0000-0000-0000-000000000000']
    } else {
      const folderDiscRes = await query<{ discipline_id: string | null }>(
        `SELECT discipline_id
         FROM obra_folders
         WHERE obra_id = $1
           AND (id::text = ANY($2::text[]) OR name = ANY($2::text[]))`,
        [obraId, allowedFolders]
      )
      const folderDiscIds = folderDiscRes.rows
        .map((r) => r.discipline_id)
        .filter((d): d is string => Boolean(d))

      if (effectiveDisciplinesAllowed.length > 0) {
        effectiveDisciplinesAllowed = effectiveDisciplinesAllowed.filter((d) =>
          folderDiscIds.includes(d)
        )
      } else {
        effectiveDisciplinesAllowed = folderDiscIds
      }

      if (effectiveDisciplinesAllowed.length === 0) {
        effectiveDisciplinesAllowed = ['00000000-0000-0000-0000-000000000000']
      }
    }
  }

  if (
    disciplineId &&
    effectiveDisciplinesAllowed.length > 0 &&
    !effectiveDisciplinesAllowed.includes(disciplineId)
  ) {
    await recordAuditLog({
      actorId: user.id,
      action: 'ACCESS_DENIED',
      obraId,
      metadata: { reason: 'folder_or_discipline_not_allowed', disciplineId }
    }).catch(() => {})
    throw forbidden('Usuário não possui permissão para esta pasta/disciplina nesta obra.')
  }

  return {
    obraId,
    effectiveRole: membership.role_override ?? user.role,
    disciplinesAllowed: effectiveDisciplinesAllowed,
    allowedFolders
  }
}

export async function assertObraRole(
  user: AuthenticatedUser,
  obraId: string,
  allowedRoles: readonly UserRole[],
  disciplineId?: string | null
): Promise<ObraAccessContext> {
  const access = await resolveObraAccess(user, obraId, disciplineId)
  if (!allowedRoles.includes(access.effectiveRole)) {
    await recordAuditLog({
      actorId: user.id,
      action: 'ACCESS_DENIED',
      obraId,
      metadata: {
        effectiveRole: access.effectiveRole,
        requiredRoles: allowedRoles,
        disciplineId: disciplineId ?? null
      }
    }).catch(() => {})
    throw forbidden(
      `Acesso negado: papel "${access.effectiveRole}" não autorizado para esta operação (permitido: ${allowedRoles.join(', ')}).`
    )
  }
  return access
}
