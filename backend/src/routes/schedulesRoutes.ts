import type { FastifyInstance } from 'fastify'
import { query, withTransaction } from '../db/pool.js'
import {
  assertObraRole,
  authenticate,
  requireAuthUser,
  resolveObraAccess
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import { isUuid } from '../types/domain.js'
import { badRequest, notFound } from '../utils/httpError.js'

const VALID_SCHEDULE_STATUSES = new Set(['planned', 'in_progress', 'delivered', 'cancelled'])
const WRITE_ROLES = ['admin', 'projetista', 'verificador', 'aprovador'] as const

interface SchedulesQuery {
  discipline_id?: string
  designer_id?: string
  status?: string
}

interface CreateScheduleBody {
  disciplineId?: string
  documentId?: string | null
  revisionId?: string | null
  title?: string
  designerId?: string | null
  plannedDate?: string
  notes?: string | null
}

interface UpdateScheduleBody {
  disciplineId?: string
  documentId?: string | null
  revisionId?: string | null
  title?: string
  designerId?: string | null
  plannedDate?: string
  actualDate?: string | null
  status?: string
  notes?: string | null
}

function parseRequiredDate(raw: string | undefined, field: string): string {
  const trimmed = raw?.trim() ?? ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw badRequest(`Campo "${field}" deve estar no formato YYYY-MM-DD.`)
  }
  return trimmed
}

function parseOptionalDate(raw: string | null | undefined, field: string): string | null {
  if (!raw || !raw.trim()) return null
  return parseRequiredDate(raw, field)
}

export async function schedulesRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { obraId: string }; Querystring: SchedulesQuery }>(
    '/api/obras/:obraId/schedules',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      const q = request.query

      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }
      if (q.discipline_id && !isUuid(q.discipline_id)) {
        throw badRequest('discipline_id inválido.')
      }
      if (q.designer_id && !isUuid(q.designer_id)) {
        throw badRequest('designer_id inválido.')
      }
      if (q.status && !VALID_SCHEDULE_STATUSES.has(q.status)) {
        throw badRequest('status inválido.')
      }

      const access = await resolveObraAccess(user, obraId, q.discipline_id)

      const params: unknown[] = [obraId]
      const conditions: string[] = ['s.obra_id = $1']

      if (q.discipline_id) {
        params.push(q.discipline_id)
        conditions.push(`s.discipline_id = $${params.length}`)
      } else if (access.disciplinesAllowed.length > 0) {
        params.push(access.disciplinesAllowed)
        conditions.push(`s.discipline_id = ANY($${params.length}::uuid[])`)
      }

      if (q.designer_id) {
        params.push(q.designer_id)
        conditions.push(`s.designer_id = $${params.length}`)
      }

      if (q.status) {
        params.push(q.status)
        conditions.push(`s.status = $${params.length}`)
      }

      const res = await query(
        `SELECT s.id, s.obra_id, s.discipline_id, disc.code AS discipline_code, disc.name AS discipline_name,
                s.document_id, d.code AS document_code, d.title AS document_title,
                s.revision_id, r.rev_label, r.status AS revision_status,
                s.title, s.designer_id, du.name AS designer_name,
                TO_CHAR(s.planned_date, 'YYYY-MM-DD') AS planned_date,
                TO_CHAR(s.actual_date, 'YYYY-MM-DD') AS actual_date,
                s.status, s.notes, s.created_by, s.created_at, s.updated_at,
                (s.status NOT IN ('delivered', 'cancelled') AND s.planned_date < CURRENT_DATE) AS is_overdue
         FROM deliverable_schedules s
         JOIN disciplines disc ON disc.id = s.discipline_id
         LEFT JOIN documents d ON d.id = s.document_id
         LEFT JOIN revisions r ON r.id = s.revision_id
         LEFT JOIN users du ON du.id = s.designer_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY s.planned_date ASC, s.created_at DESC`,
        params
      )

      return { schedules: res.rows }
    }
  )

  app.post<{ Params: { obraId: string }; Body: CreateScheduleBody }>(
    '/api/obras/:obraId/schedules',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      const b = request.body ?? {}

      if (!isUuid(obraId) || !isUuid(b.disciplineId)) {
        throw badRequest('obraId e disciplineId devem ser UUIDs válidos.')
      }

      const title = b.title?.trim() ?? ''
      if (!title) {
        throw badRequest('O título da entrega ("title") é obrigatório.')
      }

      const plannedDate = parseRequiredDate(b.plannedDate, 'plannedDate')
      const documentId = b.documentId ?? null
      const revisionId = b.revisionId ?? null
      const designerId = b.designerId ?? null

      for (const [label, val] of [
        ['documentId', documentId],
        ['revisionId', revisionId],
        ['designerId', designerId]
      ] as const) {
        if (val !== null && !isUuid(val)) {
          throw badRequest(`${label} inválido.`)
        }
      }

      await assertObraRole(user, obraId, WRITE_ROLES, b.disciplineId)

      const created = await withTransaction(async (client) => {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO deliverable_schedules
             (obra_id, discipline_id, document_id, revision_id, title, designer_id, planned_date, notes, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id, obra_id, discipline_id, document_id, revision_id, title, designer_id,
                     TO_CHAR(planned_date, 'YYYY-MM-DD') AS planned_date,
                     TO_CHAR(actual_date, 'YYYY-MM-DD') AS actual_date,
                     status, notes, created_by, created_at, updated_at,
                     (status NOT IN ('delivered', 'cancelled') AND planned_date < CURRENT_DATE) AS is_overdue`,
          [
            obraId,
            b.disciplineId,
            documentId,
            revisionId,
            title,
            designerId,
            plannedDate,
            b.notes?.trim() ?? null,
            user.id
          ]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'SCHEDULE_CREATED',
            obraId,
            documentId,
            revisionId,
            metadata: {
              scheduleId: ins.rows[0].id,
              title,
              disciplineId: b.disciplineId,
              designerId,
              plannedDate
            }
          },
          client
        )

        return ins.rows[0]
      })

      return reply.code(201).send({ schedule: created })
    }
  )

  app.patch<{ Params: { id: string }; Body: UpdateScheduleBody }>(
    '/api/schedules/:id',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { id } = request.params
      const b = request.body ?? {}

      if (!isUuid(id)) {
        throw badRequest('id da programação inválido.')
      }

      const existingRes = await query<{
        id: string
        obra_id: string
        discipline_id: string
        document_id: string | null
        revision_id: string | null
        title: string
        designer_id: string | null
        planned_date: string
        actual_date: string | null
        status: string
        notes: string | null
      }>(
        `SELECT id, obra_id, discipline_id, document_id, revision_id, title, designer_id,
                TO_CHAR(planned_date, 'YYYY-MM-DD') AS planned_date,
                TO_CHAR(actual_date, 'YYYY-MM-DD') AS actual_date,
                status, notes
         FROM deliverable_schedules
         WHERE id = $1`,
        [id]
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Item de programação não encontrado.')
      }

      await assertObraRole(user, existing.obra_id, WRITE_ROLES, existing.discipline_id)

      const nextStatus = b.status ?? existing.status
      if (!VALID_SCHEDULE_STATUSES.has(nextStatus)) {
        throw badRequest('status inválido.')
      }

      const disciplineId = b.disciplineId ?? existing.discipline_id
      const documentId = b.documentId !== undefined ? b.documentId : existing.document_id
      const revisionId = b.revisionId !== undefined ? b.revisionId : existing.revision_id
      const designerId = b.designerId !== undefined ? b.designerId : existing.designer_id
      const title = b.title !== undefined ? b.title.trim() : existing.title
      if (!title) throw badRequest('O título não pode ser vazio.')

      const plannedDate =
        b.plannedDate !== undefined
          ? parseRequiredDate(b.plannedDate, 'plannedDate')
          : existing.planned_date

      let actualDate =
        b.actualDate !== undefined
          ? parseOptionalDate(b.actualDate, 'actualDate')
          : existing.actual_date

      const becameDelivered = existing.status !== 'delivered' && nextStatus === 'delivered'
      if (becameDelivered && !actualDate) {
        actualDate = new Date().toISOString().slice(0, 10)
      }

      const notes = b.notes !== undefined ? (b.notes?.trim() ?? null) : existing.notes

      for (const [label, val] of [
        ['disciplineId', disciplineId],
        ['documentId', documentId],
        ['revisionId', revisionId],
        ['designerId', designerId]
      ] as const) {
        if (val !== null && !isUuid(val)) {
          throw badRequest(`${label} inválido.`)
        }
      }

      const updated = await withTransaction(async (client) => {
        const res = await client.query(
          `UPDATE deliverable_schedules
           SET discipline_id = $1, document_id = $2, revision_id = $3, title = $4,
               designer_id = $5, planned_date = $6, actual_date = $7,
               status = $8, notes = $9, updated_at = NOW()
           WHERE id = $10
           RETURNING id, obra_id, discipline_id, document_id, revision_id, title, designer_id,
                     TO_CHAR(planned_date, 'YYYY-MM-DD') AS planned_date,
                     TO_CHAR(actual_date, 'YYYY-MM-DD') AS actual_date,
                     status, notes, created_by, created_at, updated_at,
                     (status NOT IN ('delivered', 'cancelled') AND planned_date < CURRENT_DATE) AS is_overdue`,
          [
            disciplineId,
            documentId,
            revisionId,
            title,
            designerId,
            plannedDate,
            actualDate,
            nextStatus,
            notes,
            id
          ]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: becameDelivered ? 'SCHEDULE_COMPLETED' : 'SCHEDULE_UPDATED',
            obraId: existing.obra_id,
            documentId,
            revisionId,
            metadata: {
              scheduleId: id,
              previousStatus: existing.status,
              newStatus: nextStatus,
              plannedDate,
              actualDate
            }
          },
          client
        )

        return res.rows[0]
      })

      return { schedule: updated }
    }
  )
}
