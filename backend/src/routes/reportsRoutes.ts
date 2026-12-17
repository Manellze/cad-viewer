import type { FastifyInstance } from 'fastify'
import { query } from '../db/pool.js'
import {
  authenticate,
  requireAuthUser,
  resolveObraAccess
} from '../middleware/auth.js'
import { isUuid } from '../types/domain.js'
import { badRequest, notFound } from '../utils/httpError.js'

interface ReportOverviewQuery {
  discipline_id?: string
  from?: string
  to?: string
}

function parseOptionalDateFilter(raw: string | undefined, field: string): string | null {
  if (!raw || !raw.trim()) return null
  const trimmed = raw.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw badRequest(`Filtro "${field}" inválido (use YYYY-MM-DD).`)
  }
  return trimmed
}

export async function reportsRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { obraId: string }; Querystring: ReportOverviewQuery }>(
    '/api/obras/:obraId/reports/overview',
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

      const fromDate = parseOptionalDateFilter(q.from, 'from')
      const toDate = parseOptionalDateFilter(q.to, 'to')

      const access = await resolveObraAccess(user, obraId, q.discipline_id)

      const obraRes = await query<{ id: string; code: string; name: string; location: string | null }>(
        'SELECT id, code, name, location FROM obras WHERE id = $1',
        [obraId]
      )
      const obra = obraRes.rows[0]
      if (!obra) {
        throw notFound('Obra não encontrada.')
      }

      const discFilterParams: unknown[] = []
      const discConditions: string[] = []
      if (q.discipline_id) {
        discFilterParams.push(q.discipline_id)
        discConditions.push(`id = $${discFilterParams.length}`)
      } else if (access.disciplinesAllowed.length > 0) {
        discFilterParams.push(access.disciplinesAllowed)
        discConditions.push(`id = ANY($${discFilterParams.length}::uuid[])`)
      }
      const discWhere = discConditions.length > 0 ? `WHERE ${discConditions.join(' AND ')}` : ''
      const disciplinesRes = await query<{ id: string; code: string; name: string }>(
        `SELECT id, code, name FROM disciplines ${discWhere} ORDER BY code ASC`,
        discFilterParams
      )

      const [revRes, annRes, kanbanRes, schedRes] = await Promise.all([
        query<{
          discipline_id: string
          documents_count: string
          approved_count: string
          pending_count: string
          obsolete_count: string
        }>(
          `SELECT d.discipline_id,
                  COUNT(DISTINCT d.id)::text AS documents_count,
                  COUNT(r.id) FILTER (WHERE r.status = 'approved')::text AS approved_count,
                  COUNT(r.id) FILTER (WHERE r.status IN ('draft', 'in_review'))::text AS pending_count,
                  COUNT(r.id) FILTER (WHERE r.status = 'obsolete')::text AS obsolete_count
           FROM documents d
           LEFT JOIN revisions r
             ON r.document_id = d.id
            AND ($2::date IS NULL OR r.uploaded_at::date >= $2::date)
            AND ($3::date IS NULL OR r.uploaded_at::date <= $3::date)
           WHERE d.obra_id = $1
           GROUP BY d.discipline_id`,
          [obraId, fromDate, toDate]
        ),
        query<{ discipline_id: string; open_annotations: string }>(
          `SELECT d.discipline_id,
                  COUNT(a.id) FILTER (WHERE a.status IN ('open', 'in_progress'))::text AS open_annotations
           FROM annotations a
           JOIN revisions r ON r.id = a.revision_id
           JOIN documents d ON d.id = r.document_id
           WHERE d.obra_id = $1
             AND ($2::date IS NULL OR a.created_at::date >= $2::date)
             AND ($3::date IS NULL OR a.created_at::date <= $3::date)
           GROUP BY d.discipline_id`,
          [obraId, fromDate, toDate]
        ),
        query<{
          discipline_id: string | null
          open_tasks: string
          done_tasks: string
        }>(
          `SELECT t.discipline_id,
                  COUNT(t.id) FILTER (WHERE c.slug <> 'concluido')::text AS open_tasks,
                  COUNT(t.id) FILTER (WHERE c.slug = 'concluido')::text AS done_tasks
           FROM kanban_tasks t
           JOIN kanban_columns c ON c.id = t.column_id
           WHERE t.obra_id = $1
             AND ($2::date IS NULL OR t.created_at::date >= $2::date)
             AND ($3::date IS NULL OR t.created_at::date <= $3::date)
           GROUP BY t.discipline_id`,
          [obraId, fromDate, toDate]
        ),
        query<{
          discipline_id: string
          total_schedules: string
          delivered_schedules: string
          on_time_schedules: string
          overdue_schedules: string
        }>(
          `SELECT s.discipline_id,
                  COUNT(s.id) FILTER (WHERE s.status <> 'cancelled')::text AS total_schedules,
                  COUNT(s.id) FILTER (WHERE s.status = 'delivered')::text AS delivered_schedules,
                  COUNT(s.id) FILTER (WHERE s.status = 'delivered' AND s.actual_date <= s.planned_date)::text AS on_time_schedules,
                  COUNT(s.id) FILTER (WHERE s.status NOT IN ('delivered', 'cancelled') AND s.planned_date < CURRENT_DATE)::text AS overdue_schedules
           FROM deliverable_schedules s
           WHERE s.obra_id = $1
             AND ($2::date IS NULL OR s.planned_date >= $2::date)
             AND ($3::date IS NULL OR s.planned_date <= $3::date)
           GROUP BY s.discipline_id`,
          [obraId, fromDate, toDate]
        )
      ])

      const revByDisc = new Map(revRes.rows.map((r) => [r.discipline_id, r]))
      const annByDisc = new Map(annRes.rows.map((r) => [r.discipline_id, Number(r.open_annotations)]))
      const kanbanByDisc = new Map(
        kanbanRes.rows
          .filter((r) => r.discipline_id !== null)
          .map((r) => [
            r.discipline_id as string,
            { open: Number(r.open_tasks), done: Number(r.done_tasks) }
          ])
      )
      const unassignedKanban = kanbanRes.rows.find((r) => r.discipline_id === null)
      const schedByDisc = new Map(schedRes.rows.map((r) => [r.discipline_id, r]))

      const byDiscipline = disciplinesRes.rows.map((disc) => {
        const rev = revByDisc.get(disc.id)
        const kb = kanbanByDisc.get(disc.id) ?? { open: 0, done: 0 }
        const sc = schedByDisc.get(disc.id)

        const totalSchedules = Number(sc?.total_schedules ?? 0)
        const deliveredSchedules = Number(sc?.delivered_schedules ?? 0)
        const onTimeSchedules = Number(sc?.on_time_schedules ?? 0)
        const overdueSchedules = Number(sc?.overdue_schedules ?? 0)

        return {
          disciplineId: disc.id,
          disciplineCode: disc.code,
          disciplineName: disc.name,
          documentsCount: Number(rev?.documents_count ?? 0),
          approvedRevisions: Number(rev?.approved_count ?? 0),
          pendingRevisions: Number(rev?.pending_count ?? 0),
          obsoleteRevisions: Number(rev?.obsolete_count ?? 0),
          openAnnotations: annByDisc.get(disc.id) ?? 0,
          openKanbanTasks: kb.open,
          doneKanbanTasks: kb.done,
          totalSchedules,
          deliveredSchedules,
          overdueSchedules,
          onTimeRatePercent:
            deliveredSchedules > 0 ? Math.round((onTimeSchedules / deliveredSchedules) * 100) : null
        }
      })

      const totalDelivered = byDiscipline.reduce((sum, d) => sum + d.deliveredSchedules, 0)
      const totalOnTime = Array.from(schedByDisc.values())
        .filter((s) => byDiscipline.some((d) => d.disciplineId === s.discipline_id))
        .reduce((sum, s) => sum + Number(s.on_time_schedules), 0)

      const summary = {
        totalDocuments: byDiscipline.reduce((sum, d) => sum + d.documentsCount, 0),
        approvedRevisions: byDiscipline.reduce((sum, d) => sum + d.approvedRevisions, 0),
        pendingRevisions: byDiscipline.reduce((sum, d) => sum + d.pendingRevisions, 0),
        obsoleteRevisions: byDiscipline.reduce((sum, d) => sum + d.obsoleteRevisions, 0),
        openAnnotations: byDiscipline.reduce((sum, d) => sum + d.openAnnotations, 0),
        openKanbanTasks:
          byDiscipline.reduce((sum, d) => sum + d.openKanbanTasks, 0) +
          (!q.discipline_id && unassignedKanban ? Number(unassignedKanban.open_tasks) : 0),
        doneKanbanTasks:
          byDiscipline.reduce((sum, d) => sum + d.doneKanbanTasks, 0) +
          (!q.discipline_id && unassignedKanban ? Number(unassignedKanban.done_tasks) : 0),
        totalSchedules: byDiscipline.reduce((sum, d) => sum + d.totalSchedules, 0),
        deliveredSchedules: totalDelivered,
        overdueSchedules: byDiscipline.reduce((sum, d) => sum + d.overdueSchedules, 0),
        onTimeRatePercent:
          totalDelivered > 0 ? Math.round((totalOnTime / totalDelivered) * 100) : null
      }

      return {
        obra,
        filters: {
          disciplineId: q.discipline_id ?? null,
          from: fromDate,
          to: toDate
        },
        generatedAt: new Date().toISOString(),
        summary,
        byDiscipline
      }
    }
  )
}
