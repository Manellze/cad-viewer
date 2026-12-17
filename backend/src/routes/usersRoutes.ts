import bcrypt from 'bcryptjs'
import type { FastifyInstance } from 'fastify'
import { query } from '../db/pool.js'
import {
  requireAuth,
  requireAuthUser,
  requireRole
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import { isUserRole, isUuid, type UserRole } from '../types/domain.js'
import { badRequest, conflict, notFound } from '../utils/httpError.js'

interface CreateUserBody {
  name?: string
  email?: string
  password?: string
  role?: UserRole
  isActive?: boolean
}

interface UpdateUserBody {
  name?: string
  role?: UserRole
  isActive?: boolean
  password?: string
}

export async function usersRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/users — lista todos os usuários (apenas admin)
  app.get(
    '/api/users',
    { preHandler: [requireAuth, requireRole('admin')] },
    async () => {
      const res = await query<{
        id: string
        name: string
        email: string
        role: UserRole
        is_active: boolean
        created_at: string
        memberships_count: string
      }>(
        `SELECT u.id, u.name, u.email, u.role, u.is_active, u.created_at,
                COUNT(m.id)::text AS memberships_count
         FROM users u
         LEFT JOIN obra_memberships m ON m.user_id = u.id
         GROUP BY u.id
         ORDER BY u.created_at DESC, u.name ASC`
      )
      return {
        users: res.rows.map((u) => ({
          ...u,
          membershipsCount: Number(u.memberships_count)
        }))
      }
    }
  )

  // POST /api/users — cria usuário (apenas admin)
  app.post<{ Body: CreateUserBody }>(
    '/api/users',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request, reply) => {
      const actor = requireAuthUser(request)
      const name = request.body?.name?.trim() ?? ''
      const email = request.body?.email?.trim().toLowerCase() ?? ''
      const password = request.body?.password ?? ''
      const role = request.body?.role
      const isActive = request.body?.isActive ?? true

      if (!name || !email || !email.includes('@')) {
        throw badRequest('Informe "name" e um "email" válido.')
      }
      if (password.length < 6) {
        throw badRequest('A senha deve ter ao menos 6 caracteres.')
      }
      if (!isUserRole(role)) {
        throw badRequest('Papel ("role") inválido.')
      }

      const passwordHash = await bcrypt.hash(password, 10)
      try {
        const res = await query<{
          id: string
          name: string
          email: string
          role: UserRole
          is_active: boolean
          created_at: string
        }>(
          `INSERT INTO users (name, email, password_hash, role, is_active)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, name, email, role, is_active, created_at`,
          [name, email, passwordHash, role, isActive]
        )
        const created = res.rows[0]
        await recordAuditLog({
          actorId: actor.id,
          action: 'USER_CREATED',
          metadata: {
            targetUserId: created.id,
            email: created.email,
            role: created.role,
            isActive: created.is_active
          }
        })
        return reply.code(201).send({ user: created })
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`Já existe um usuário cadastrado com o e-mail "${email}".`)
        }
        throw err
      }
    }
  )

  // PATCH /api/users/:id — atualiza nome, role, isActive ou senha (apenas admin)
  app.patch<{ Params: { id: string }; Body: UpdateUserBody }>(
    '/api/users/:id',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { id } = request.params
      if (!isUuid(id)) {
        throw badRequest('id de usuário inválido.')
      }

      const existingRes = await query<{
        id: string
        name: string
        email: string
        role: UserRole
        is_active: boolean
      }>('SELECT id, name, email, role, is_active FROM users WHERE id = $1', [id])
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Usuário não encontrado.')
      }

      const name = request.body?.name !== undefined ? request.body.name.trim() : existing.name
      const role = request.body?.role !== undefined ? request.body.role : existing.role
      const isActive =
        request.body?.isActive !== undefined ? Boolean(request.body.isActive) : existing.is_active
      const newPassword = request.body?.password

      if (!name) {
        throw badRequest('O nome do usuário não pode ser vazio.')
      }
      if (!isUserRole(role)) {
        throw badRequest('Papel ("role") inválido.')
      }
      if (newPassword !== undefined && newPassword.length > 0 && newPassword.length < 6) {
        throw badRequest('A nova senha deve ter ao menos 6 caracteres.')
      }
      if (existing.id === actor.id && !isActive) {
        throw badRequest('Não é permitido desativar a própria conta administradora ativa.')
      }

      let res
      if (newPassword && newPassword.length >= 6) {
        const hash = await bcrypt.hash(newPassword, 10)
        res = await query(
          `UPDATE users
           SET name = $1, role = $2, is_active = $3, password_hash = $4
           WHERE id = $5
           RETURNING id, name, email, role, is_active, created_at`,
          [name, role, isActive, hash, id]
        )
      } else {
        res = await query(
          `UPDATE users
           SET name = $1, role = $2, is_active = $3
           WHERE id = $4
           RETURNING id, name, email, role, is_active, created_at`,
          [name, role, isActive, id]
        )
      }

      await recordAuditLog({
        actorId: actor.id,
        action: 'USER_UPDATED',
        metadata: {
          targetUserId: id,
          previousRole: existing.role,
          newRole: role,
          previousActive: existing.is_active,
          newActive: isActive
        }
      })

      return { user: res.rows[0] }
    }
  )

  // GET /api/obras/:obraId/memberships — lista vínculos da obra (apenas admin)
  app.get<{ Params: { obraId: string } }>(
    '/api/obras/:obraId/memberships',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const { obraId } = request.params
      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }

      const res = await query<{
        id: string
        obra_id: string
        user_id: string
        user_name: string
        user_email: string
        user_role: UserRole
        user_is_active: boolean
        role_override: UserRole | null
        disciplines_allowed: string[]
        created_at: string
      }>(
        `SELECT m.id, m.obra_id, m.user_id,
                u.name AS user_name, u.email AS user_email, u.role AS user_role, u.is_active AS user_is_active,
                m.role_override, m.disciplines_allowed, m.created_at
         FROM obra_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.obra_id = $1
         ORDER BY u.name ASC`,
        [obraId]
      )

      return { memberships: res.rows }
    }
  )

  // DELETE /api/obras/:obraId/memberships/:userId — remove vínculo do usuário na obra (apenas admin)
  app.delete<{ Params: { obraId: string; userId: string } }>(
    '/api/obras/:obraId/memberships/:userId',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { obraId, userId } = request.params
      if (!isUuid(obraId) || !isUuid(userId)) {
        throw badRequest('obraId e userId devem ser UUIDs válidos.')
      }

      const del = await query(
        'DELETE FROM obra_memberships WHERE obra_id = $1 AND user_id = $2 RETURNING id',
        [obraId, userId]
      )
      if (del.rowCount === 0) {
        throw notFound('Vínculo de usuário nesta obra não encontrado.')
      }

      await recordAuditLog({
        actorId: actor.id,
        action: 'MEMBERSHIP_UPDATED',
        obraId,
        metadata: { userId, removed: true }
      })

      return { ok: true }
    }
  )
}
