import type { FastifyInstance } from 'fastify'
import { query } from '../db/pool.js'
import {
  assertObraRole,
  authenticate,
  requireAuthUser,
  requireGlobalRoles
} from '../middleware/auth.js'
import { isUuid } from '../types/domain.js'
import { badRequest } from '../utils/httpError.js'

interface AuditLogsQuery {
  obra_id?: string
  document_id?: string
  revision_id?: string
  actor_id?: string
  action?: string
  from?: string
  to?: string
  limit?: string
  offset?: string
}

export async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: AuditLogsQuery }>(
    '/api/audit-logs',
    { preHandler: [authenticate, requireGlobalRoles(['admin', 'aprovador'])] },
    async (request) => {
      const user = requireAuthUser(request)
      const q = request.query

      const conditions: string[] = []
      const params: unknown[] = []

      if (q.obra_id) {
        if (!isUuid(q.obra_id)) throw badRequest('obra_id inválido.')
        await assertObraRole(user, q.obra_id, ['admin', 'aprovador'])
        params.push(q.obra_id)
        conditions.push(`al.obra_id = $${params.length}`)
      } else if (user.role !== 'admin') {
        // Aprovadores só visualizam logs das obras em que têm vínculo
        params.push(user.id)
        conditions.push(
          `al.obra_id IN (SELECT obra_id FROM obra_memberships WHERE user_id = $${params.length})`
        )
      }

      if (q.document_id) {
        if (!isUuid(q.document_id)) throw badRequest('document_id inválido.')
        params.push(q.document_id)
        conditions.push(`al.document_id = $${params.length}`)
      }

      if (q.revision_id) {
        if (!isUuid(q.revision_id)) throw badRequest('revision_id inválido.')
        params.push(q.revision_id)
        conditions.push(`al.revision_id = $${params.length}`)
      }

      if (q.actor_id) {
        if (!isUuid(q.actor_id)) throw badRequest('actor_id inválido.')
        params.push(q.actor_id)
        conditions.push(`al.actor_id = $${params.length}`)
      }

      if (q.action?.trim()) {
        params.push(q.action.trim())
        conditions.push(`al.action = $${params.length}`)
      }

      if (q.from) {
        const fromDate = new Date(q.from)
        if (Number.isNaN(fromDate.getTime())) throw badRequest('Parâmetro "from" inválido (use ISO-8601).')
        params.push(fromDate.toISOString())
        conditions.push(`al.created_at >= $${params.length}`)
      }

      if (q.to) {
        const toDate = new Date(q.to)
        if (Number.isNaN(toDate.getTime())) throw badRequest('Parâmetro "to" inválido (use ISO-8601).')
        params.push(toDate.toISOString())
        conditions.push(`al.created_at <= $${params.length}`)
      }

      const rawLimit = q.limit ? Number.parseInt(q.limit, 10) : 100
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100
      const rawOffset = q.offset ? Number.parseInt(q.offset, 10) : 0
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0

      params.push(limit, offset)
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

      const res = await query(
        `SELECT al.id, al.actor_id, u.name AS actor_name, u.email AS actor_email,
                al.action, al.obra_id, al.document_id, al.revision_id,
                al.metadata, al.created_at
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_id
         ${whereClause}
         ORDER BY al.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      )

      return {
        logs: res.rows,
        pagination: { limit, offset, count: res.rows.length }
      }
    }
  )
}
