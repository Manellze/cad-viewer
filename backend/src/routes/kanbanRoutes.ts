import type { FastifyInstance } from 'fastify'
import { query, withTransaction } from '../db/pool.js'
import {
  assertObraRole,
  authenticate,
  requireAuthUser,
  resolveObraAccess
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import { notificationService } from '../services/notificationService.js'
import { isUuid } from '../types/domain.js'
import { badRequest, notFound } from '../utils/httpError.js'

const VALID_ORIGINS = new Set(['canteiro', 'escritorio'])
const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent'])
const WRITE_ROLES = ['admin', 'projetista', 'verificador', 'aprovador', 'obra'] as const

const DEFAULT_KANBAN_COLUMNS = [
  { slug: 'demandas_obra', title: 'Demandas do Canteiro', position: 0 },
  { slug: 'em_projeto', title: 'Em Projeto (Escritório)', position: 1 },
  { slug: 'em_verificacao', title: 'Em Verificação', position: 2 },
  { slug: 'concluido', title: 'Concluído / Liberado', position: 3 }
] as const

interface KanbanQuery {
  discipline_id?: string
  origin?: string
  priority?: string
}

interface CreateTaskBody {
  columnId?: string
  disciplineId?: string | null
  documentId?: string | null
  revisionId?: string | null
  annotationId?: string | null
  title?: string
  description?: string | null
  origin?: string
  priority?: string
  assigneeId?: string | null
  dueDate?: string | null
}

interface UpdateTaskBody {
  disciplineId?: string | null
  documentId?: string | null
  revisionId?: string | null
  annotationId?: string | null
  title?: string
  description?: string | null
  origin?: string
  priority?: string
  assigneeId?: string | null
  dueDate?: string | null
}

interface MoveTaskBody {
  columnId?: string
  position?: number
}

interface CreateCommentBody {
  body?: string
}

async function ensureDefaultColumns(obraId: string): Promise<void> {
  const existing = await query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM kanban_columns WHERE obra_id = $1',
    [obraId]
  )
  if (Number(existing.rows[0].count) > 0) {
    return
  }

  await withTransaction(async (client) => {
    for (const col of DEFAULT_KANBAN_COLUMNS) {
      await client.query(
        `INSERT INTO kanban_columns (obra_id, slug, title, position)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (obra_id, slug) DO NOTHING`,
        [obraId, col.slug, col.title, col.position]
      )
    }
  })
}

function normalizeOptionalDate(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null
  const trimmed = raw.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw badRequest('Data inválida. Use o formato YYYY-MM-DD.')
  }
  return trimmed
}

export async function kanbanRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { obraId: string }; Querystring: KanbanQuery }>(
    '/api/obras/:obraId/kanban',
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
      if (q.origin && !VALID_ORIGINS.has(q.origin)) {
        throw badRequest('origin inválido (use canteiro ou escritorio).')
      }
      if (q.priority && !VALID_PRIORITIES.has(q.priority)) {
        throw badRequest('priority inválido (use low, medium, high ou urgent).')
      }

      const access = await resolveObraAccess(user, obraId, q.discipline_id)
      await ensureDefaultColumns(obraId)

      const columnsRes = await query(
        `SELECT id, obra_id, slug, title, position, created_at
         FROM kanban_columns
         WHERE obra_id = $1
         ORDER BY position ASC`,
        [obraId]
      )

      const params: unknown[] = [obraId]
      const conditions: string[] = ['t.obra_id = $1']

      if (q.discipline_id) {
        params.push(q.discipline_id)
        conditions.push(`t.discipline_id = $${params.length}`)
      } else if (access.disciplinesAllowed.length > 0) {
        params.push(access.disciplinesAllowed)
        conditions.push(
          `(t.discipline_id IS NULL OR t.discipline_id = ANY($${params.length}::uuid[]))`
        )
      }

      if (q.origin) {
        params.push(q.origin)
        conditions.push(`t.origin = $${params.length}`)
      }
      if (q.priority) {
        params.push(q.priority)
        conditions.push(`t.priority = $${params.length}`)
      }

      const tasksRes = await query<{ id: string }>(
        `SELECT t.id, t.obra_id, t.column_id, t.discipline_id, disc.code AS discipline_code,
                t.document_id, d.code AS document_code, d.title AS document_title,
                t.revision_id, r.rev_label, r.status AS revision_status,
                t.annotation_id,
                a.anchor_x AS annotation_anchor_x,
                a.anchor_y AS annotation_anchor_y,
                a.layer_name AS annotation_layer_name,
                a.status AS annotation_status,
                t.title, t.description, t.origin, t.priority,
                t.assignee_id, au.name AS assignee_name,
                t.created_by, cu.name AS created_by_name,
                TO_CHAR(t.due_date, 'YYYY-MM-DD') AS due_date,
                t.position, t.created_at, t.updated_at
         FROM kanban_tasks t
         LEFT JOIN disciplines disc ON disc.id = t.discipline_id
         LEFT JOIN documents d ON d.id = t.document_id
         LEFT JOIN revisions r ON r.id = t.revision_id
         LEFT JOIN annotations a ON a.id = t.annotation_id
         LEFT JOIN users au ON au.id = t.assignee_id
         JOIN users cu ON cu.id = t.created_by
         WHERE ${conditions.join(' AND ')}
         ORDER BY t.column_id ASC, t.position ASC, t.created_at DESC`,
        params
      )

      const taskIds = tasksRes.rows.map((row) => row.id)
      const commentsByTask: Record<string, unknown[]> = {}

      if (taskIds.length > 0) {
        const commentsRes = await query<{ task_id: string }>(
          `SELECT c.id, c.task_id, c.author_id, u.name AS author_name, c.body, c.created_at
           FROM kanban_task_comments c
           JOIN users u ON u.id = c.author_id
           WHERE c.task_id = ANY($1::uuid[])
           ORDER BY c.created_at ASC`,
          [taskIds]
        )
        for (const row of commentsRes.rows) {
          const list = commentsByTask[row.task_id] ?? []
          list.push(row)
          commentsByTask[row.task_id] = list
        }
      }

      return {
        columns: columnsRes.rows,
        tasks: tasksRes.rows.map((task) => ({
          ...task,
          comments: commentsByTask[task.id] ?? []
        }))
      }
    }
  )

  app.post<{ Params: { obraId: string }; Body: CreateTaskBody }>(
    '/api/obras/:obraId/kanban/tasks',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      const b = request.body ?? {}

      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }
      const title = b.title?.trim() ?? ''
      if (!title) {
        throw badRequest('O título da tarefa ("title") é obrigatório.')
      }

      const origin = b.origin ?? 'canteiro'
      const priority = b.priority ?? 'medium'
      if (!VALID_ORIGINS.has(origin)) {
        throw badRequest('origin inválido (use canteiro ou escritorio).')
      }
      if (!VALID_PRIORITIES.has(priority)) {
        throw badRequest('priority inválido (use low, medium, high ou urgent).')
      }

      const disciplineId = b.disciplineId ?? null
      const documentId = b.documentId ?? null
      const revisionId = b.revisionId ?? null
      const annotationId = b.annotationId ?? null
      const assigneeId = b.assigneeId ?? null

      for (const [label, val] of [
        ['disciplineId', disciplineId],
        ['documentId', documentId],
        ['revisionId', revisionId],
        ['annotationId', annotationId],
        ['assigneeId', assigneeId]
      ] as const) {
        if (val !== null && !isUuid(val)) {
          throw badRequest(`${label} inválido.`)
        }
      }

      const dueDate = normalizeOptionalDate(b.dueDate)

      await assertObraRole(user, obraId, WRITE_ROLES, disciplineId)
      await ensureDefaultColumns(obraId)

      let targetColumnId = b.columnId ?? null
      if (targetColumnId) {
        if (!isUuid(targetColumnId)) throw badRequest('columnId inválido.')
        const colCheck = await query(
          'SELECT id FROM kanban_columns WHERE id = $1 AND obra_id = $2',
          [targetColumnId, obraId]
        )
        if (colCheck.rowCount === 0) {
          throw badRequest('Coluna não pertence a esta obra.')
        }
      } else {
        const firstCol = await query<{ id: string }>(
          'SELECT id FROM kanban_columns WHERE obra_id = $1 ORDER BY position ASC LIMIT 1',
          [obraId]
        )
        targetColumnId = firstCol.rows[0].id
      }

      const task = await withTransaction(async (client) => {
        const posRes = await client.query<{ next_pos: number }>(
          'SELECT COALESCE(MAX(position) + 1, 0)::int AS next_pos FROM kanban_tasks WHERE column_id = $1',
          [targetColumnId]
        )
        const nextPos = posRes.rows[0].next_pos

        const ins = await client.query<{ id: string }>(
          `INSERT INTO kanban_tasks
             (obra_id, column_id, discipline_id, document_id, revision_id, annotation_id,
              title, description, origin, priority, assignee_id, created_by, due_date, position)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id, obra_id, column_id, discipline_id, document_id, revision_id, annotation_id,
                     title, description, origin, priority, assignee_id, created_by,
                     TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, position, created_at, updated_at`,
          [
            obraId,
            targetColumnId,
            disciplineId,
            documentId,
            revisionId,
            annotationId,
            title,
            b.description?.trim() ?? null,
            origin,
            priority,
            assigneeId,
            user.id,
            dueDate,
            nextPos
          ]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'KANBAN_TASK_CREATED',
            obraId,
            documentId,
            revisionId,
            metadata: {
              taskId: ins.rows[0].id,
              title,
              origin,
              priority,
              columnId: targetColumnId
            }
          },
          client
        )

        return ins.rows[0]
      })

      return reply.code(201).send({ task })
    }
  )

  app.patch<{ Params: { id: string }; Body: UpdateTaskBody }>(
    '/api/kanban/tasks/:id',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { id } = request.params
      const b = request.body ?? {}

      if (!isUuid(id)) {
        throw badRequest('id da tarefa inválido.')
      }

      const existingRes = await query<{
        id: string
        obra_id: string
        discipline_id: string | null
        document_id: string | null
        revision_id: string | null
        annotation_id: string | null
        title: string
        description: string | null
        origin: string
        priority: string
        assignee_id: string | null
        due_date: string | null
      }>(
        `SELECT id, obra_id, discipline_id, document_id, revision_id, annotation_id,
                title, description, origin, priority, assignee_id,
                TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date
         FROM kanban_tasks
         WHERE id = $1`,
        [id]
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Tarefa Kanban não encontrada.')
      }

      await assertObraRole(user, existing.obra_id, WRITE_ROLES, existing.discipline_id)

      const title = b.title !== undefined ? b.title.trim() : existing.title
      if (!title) {
        throw badRequest('O título da tarefa não pode ser vazio.')
      }
      const origin = b.origin ?? existing.origin
      const priority = b.priority ?? existing.priority
      if (!VALID_ORIGINS.has(origin)) throw badRequest('origin inválido.')
      if (!VALID_PRIORITIES.has(priority)) throw badRequest('priority inválido.')

      const disciplineId = b.disciplineId !== undefined ? b.disciplineId : existing.discipline_id
      const documentId = b.documentId !== undefined ? b.documentId : existing.document_id
      const revisionId = b.revisionId !== undefined ? b.revisionId : existing.revision_id
      const annotationId = b.annotationId !== undefined ? b.annotationId : existing.annotation_id
      const assigneeId = b.assigneeId !== undefined ? b.assigneeId : existing.assignee_id
      const description =
        b.description !== undefined ? (b.description?.trim() ?? null) : existing.description
      const dueDate =
        b.dueDate !== undefined ? normalizeOptionalDate(b.dueDate) : existing.due_date

      for (const [label, val] of [
        ['disciplineId', disciplineId],
        ['documentId', documentId],
        ['revisionId', revisionId],
        ['annotationId', annotationId],
        ['assigneeId', assigneeId]
      ] as const) {
        if (val !== null && !isUuid(val)) {
          throw badRequest(`${label} inválido.`)
        }
      }

      const updated = await withTransaction(async (client) => {
        const res = await client.query(
          `UPDATE kanban_tasks
           SET title = $1, description = $2, origin = $3, priority = $4,
               discipline_id = $5, document_id = $6, revision_id = $7,
               annotation_id = $8, assignee_id = $9, due_date = $10, updated_at = NOW()
           WHERE id = $11
           RETURNING id, obra_id, column_id, discipline_id, document_id, revision_id, annotation_id,
                     title, description, origin, priority, assignee_id, created_by,
                     TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, position, created_at, updated_at`,
          [
            title,
            description,
            origin,
            priority,
            disciplineId,
            documentId,
            revisionId,
            annotationId,
            assigneeId,
            dueDate,
            id
          ]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'KANBAN_TASK_UPDATED',
            obraId: existing.obra_id,
            documentId,
            revisionId,
            metadata: { taskId: id, title, origin, priority }
          },
          client
        )

        return res.rows[0]
      })

      return { task: updated }
    }
  )

  app.patch<{ Params: { id: string }; Body: MoveTaskBody }>(
    '/api/kanban/tasks/:id/move',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { id } = request.params
      const targetColumnId = request.body?.columnId
      const requestedPos = request.body?.position

      if (!isUuid(id) || !isUuid(targetColumnId)) {
        throw badRequest('id e columnId devem ser UUIDs válidos.')
      }

      const moved = await withTransaction(async (client) => {
        const taskRes = await client.query<{
          id: string
          obra_id: string
          column_id: string
          discipline_id: string | null
          document_id: string | null
          revision_id: string | null
          annotation_id: string | null
          title: string
        }>(
          `SELECT id, obra_id, column_id, discipline_id, document_id, revision_id, annotation_id, title
           FROM kanban_tasks
           WHERE id = $1
           FOR UPDATE`,
          [id]
        )
        const task = taskRes.rows[0]
        if (!task) {
          throw notFound('Tarefa Kanban não encontrada.')
        }

        await assertObraRole(user, task.obra_id, WRITE_ROLES, task.discipline_id)

        const colRes = await client.query<{ id: string; slug: string; title: string }>(
          'SELECT id, slug, title FROM kanban_columns WHERE id = $1 AND obra_id = $2',
          [targetColumnId, task.obra_id]
        )
        const targetCol = colRes.rows[0]
        if (!targetCol) {
          throw badRequest('Coluna de destino não pertence a esta obra.')
        }

        let position = 0
        if (typeof requestedPos === 'number' && Number.isInteger(requestedPos) && requestedPos >= 0) {
          position = requestedPos
        } else {
          const maxPos = await client.query<{ next_pos: number }>(
            'SELECT COALESCE(MAX(position) + 1, 0)::int AS next_pos FROM kanban_tasks WHERE column_id = $1 AND id <> $2',
            [targetColumnId, id]
          )
          position = maxPos.rows[0].next_pos
        }

        const upd = await client.query(
          `UPDATE kanban_tasks
           SET column_id = $1, position = $2, updated_at = NOW()
           WHERE id = $3
           RETURNING id, obra_id, column_id, discipline_id, document_id, revision_id,
                     title, origin, priority, position, updated_at`,
          [targetColumnId, position, id]
        )

        // Sincroniza status do apontamento vinculado ao mover o cartão no Kanban
        if (task.annotation_id) {
          const syncedStatus =
            targetCol.slug === 'demandas_obra'
              ? 'open'
              : targetCol.slug === 'concluido'
                ? 'resolved'
                : 'in_progress'
          await client.query(
            `UPDATE annotations
             SET status = $1, updated_at = NOW()
             WHERE id = $2`,
            [syncedStatus, task.annotation_id]
          )
          await recordAuditLog(
            {
              actorId: user.id,
              action: 'ANNOTATION_STATUS_UPDATED',
              obraId: task.obra_id,
              documentId: task.document_id,
              revisionId: task.revision_id,
              metadata: {
                annotationId: task.annotation_id,
                newStatus: syncedStatus,
                syncedFromKanbanMove: true,
                toColumnSlug: targetCol.slug
              }
            },
            client
          )
        }

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'KANBAN_TASK_MOVED',
            obraId: task.obra_id,
            documentId: task.document_id,
            revisionId: task.revision_id,
            metadata: {
              taskId: task.id,
              title: task.title,
              fromColumnId: task.column_id,
              toColumnId: targetCol.id,
              toColumnSlug: targetCol.slug,
              toColumnTitle: targetCol.title,
              position
            }
          },
          client
        )

        return upd.rows[0]
      })

      return { task: moved }
    }
  )

  app.post<{ Params: { id: string }; Body: CreateCommentBody }>(
    '/api/kanban/tasks/:id/comments',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { id } = request.params
      const body = request.body?.body?.trim() ?? ''

      if (!isUuid(id)) {
        throw badRequest('id da tarefa inválido.')
      }
      if (!body) {
        throw badRequest('O comentário ("body") é obrigatório.')
      }

      const taskRes = await query<{
        id: string
        title: string
        obra_id: string
        discipline_id: string | null
        document_id: string | null
        revision_id: string | null
      }>(
        'SELECT id, title, obra_id, discipline_id, document_id, revision_id FROM kanban_tasks WHERE id = $1',
        [id]
      )
      const task = taskRes.rows[0]
      if (!task) {
        throw notFound('Tarefa Kanban não encontrada.')
      }

      await resolveObraAccess(user, task.obra_id, task.discipline_id)

      const comment = await withTransaction(async (client) => {
        const ins = await client.query(
          `INSERT INTO kanban_task_comments (task_id, author_id, body)
           VALUES ($1, $2, $3)
           RETURNING id, task_id, author_id, body, created_at`,
          [id, user.id, body]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'KANBAN_TASK_COMMENTED',
            obraId: task.obra_id,
            documentId: task.document_id,
            revisionId: task.revision_id,
            metadata: {
              taskId: task.id,
              commentId: ins.rows[0].id
            }
          },
          client
        )

        return {
          ...ins.rows[0],
          author_name: user.name
        }
      })

      // Disparo assíncrono de notificação SMTP para @menções no comentário Kanban
      const mentionMatches = Array.from(body.matchAll(/@([a-zA-Z0-9._%+-]+(?:@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})?)/g))
        .map((m) => m[1]?.trim().toLowerCase() ?? '')
        .filter(Boolean)

      if (mentionMatches.length > 0) {
        void (async () => {
          try {
            const uniqueTokens = Array.from(new Set(mentionMatches))
            const usersRes = await query<{ id: string; name: string; email: string }>(
              `SELECT u.id, u.name, u.email
               FROM users u
               WHERE u.is_active = TRUE
                 AND u.id <> $1
                 AND (
                   u.role = 'admin'
                   OR EXISTS (
                     SELECT 1 FROM obra_memberships om
                     WHERE om.obra_id = $3 AND om.user_id = u.id
                   )
                 )
                 AND (
                   LOWER(u.email) = ANY($2::text[])
                   OR LOWER(split_part(u.email, '@', 1)) = ANY($2::text[])
                   OR LOWER(split_part(u.name, ' ', 1)) = ANY($2::text[])
                 )`,
              [user.id, uniqueTokens, task.obra_id]
            )
            if (usersRes.rows.length === 0) return

            const metaRes = await query<{
              obra_code: string
              obra_name: string
              discipline_name: string | null
              document_code: string | null
              rev_label: string | null
            }>(
              `SELECT o.code AS obra_code, o.name AS obra_name,
                      disc.name AS discipline_name,
                      d.code AS document_code,
                      r.rev_label
               FROM obras o
               LEFT JOIN disciplines disc ON disc.id = $2
               LEFT JOIN documents d ON d.id = $3
               LEFT JOIN revisions r ON r.id = $4
               WHERE o.id = $1
               LIMIT 1`,
              [task.obra_id, task.discipline_id, task.document_id, task.revision_id]
            )
            const meta = metaRes.rows[0]
            if (!meta) return

            for (const recipient of usersRes.rows) {
              await notificationService.notifyKanbanMention({
                recipientEmail: recipient.email,
                recipientName: recipient.name,
                authorName: user.name,
                obraId: task.obra_id,
                obraCode: meta.obra_code,
                obraName: meta.obra_name,
                disciplineName: meta.discipline_name,
                taskTitle: task.title,
                commentBody: body,
                documentId: task.document_id,
                documentCode: meta.document_code,
                revisionId: task.revision_id,
                revLabel: meta.rev_label
              })
            }
          } catch (err) {
            console.error('[notification] Erro ao notificar @menção no Kanban:', err)
          }
        })()
      }

      return reply.code(201).send({ comment })
    }
  )
}
