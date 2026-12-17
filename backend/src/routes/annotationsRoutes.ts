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
import { isAnnotationStatus, isUuid, type AnnotationStatus } from '../types/domain.js'
import { badRequest, notFound } from '../utils/httpError.js'

interface CreateAnnotationBody {
  body?: string
  anchorX?: number | null
  anchorY?: number | null
  layerName?: string | null
  mentionedUserIds?: string[]
  createKanbanTask?: boolean
  create_kanban_task?: boolean
  priority?: 'low' | 'medium' | 'high' | 'urgent'
}

interface UpdateAnnotationStatusBody {
  status?: AnnotationStatus
  comment?: string
}

interface MyAnnotationsQuery {
  status?: string
  obra_id?: string
  scope?: string
}

const DEFAULT_KANBAN_COLUMNS = [
  { slug: 'demandas_obra', title: 'Demandas do Canteiro', position: 0 },
  { slug: 'em_projeto', title: 'Em Projeto (Escritório)', position: 1 },
  { slug: 'em_verificacao', title: 'Em Verificação', position: 2 },
  { slug: 'concluido', title: 'Concluído / Liberado', position: 3 }
] as const

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent'])

function extractMentionTokens(body: string): string[] {
  const matches = body.match(/@([a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+|[a-zA-Z0-9._-]+)/g) ?? []
  return Array.from(new Set(matches.map((m) => m.slice(1).toLowerCase())))
}

function statusToKanbanSlug(status: AnnotationStatus): string {
  if (status === 'open') return 'demandas_obra'
  if (status === 'resolved') return 'concluido'
  return 'em_projeto'
}

export async function annotationsRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/me/annotations — pendências das obras permitidas ao usuário (scope=all padrão | scope=mine)
  app.get<{ Querystring: MyAnnotationsQuery }>(
    '/api/me/annotations',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const statusFilter = request.query.status?.trim()
      const obraFilter = request.query.obra_id?.trim()
      const scope = request.query.scope?.trim() === 'mine' ? 'mine' : 'all'

      if (statusFilter && !isAnnotationStatus(statusFilter)) {
        throw badRequest('Filtro status inválido. Use: open, in_progress ou resolved.')
      }
      if (obraFilter && !isUuid(obraFilter)) {
        throw badRequest('Filtro obra_id inválido.')
      }

      const params: unknown[] = [user.id]
      const conditions: string[] = []

      if (scope === 'mine') {
        conditions.push(`(am_me.mentioned_user_id = $1 OR kt.assignee_id = $1 OR a.author_id = $1)`)
      } else if (user.role !== 'admin') {
        conditions.push(`(
          am_me.mentioned_user_id = $1
          OR kt.assignee_id = $1
          OR a.author_id = $1
          OR (
            m.id IS NOT NULL
            AND (
              m.allowed_folders IS NULL
              OR f.id::text = ANY(SELECT jsonb_array_elements_text(m.allowed_folders))
            )
            AND (
              jsonb_array_length(m.disciplines_allowed) = 0
              OR m.disciplines_allowed ? d.discipline_id::text
            )
          )
        )`)
      } else {
        conditions.push('TRUE')
      }

      if (statusFilter) {
        params.push(statusFilter)
        conditions.push(`a.status = $${params.length}`)
      }
      if (obraFilter) {
        params.push(obraFilter)
        conditions.push(`d.obra_id = $${params.length}`)
      }

      const rowsRes = await query<{
        id: string
        revision_id: string
        document_id: string
        obra_id: string
        obra_code: string
        obra_name: string
        discipline_id: string
        discipline_code: string
        discipline_name: string
        document_code: string
        document_title: string
        rev_label: string
        revision_status: string
        file_name: string
        author_id: string | null
        author_name: string
        body: string
        anchor_x: number | null
        anchor_y: number | null
        layer_name: string | null
        status: AnnotationStatus
        created_at: string
        updated_at: string
        read_at: string | null
        kanban_task_id: string | null
        priority: string | null
        kanban_column_title: string | null
        assignee_name: string | null
        mentioned_names: string[]
      }>(
        `SELECT DISTINCT ON (a.id)
                a.id, a.revision_id, r.document_id, d.obra_id,
                o.code AS obra_code, o.name AS obra_name,
                d.discipline_id, disc.code AS discipline_code, disc.name AS discipline_name,
                d.code AS document_code, d.title AS document_title,
                r.rev_label, r.status AS revision_status, r.file_name,
                a.author_id, COALESCE(au.name, 'Usuário removido') AS author_name,
                a.body, a.anchor_x, a.anchor_y, a.layer_name, a.status,
                a.created_at, a.updated_at,
                am_me.read_at,
                kt.id AS kanban_task_id,
                kt.priority,
                kc.title AS kanban_column_title,
                asg.name AS assignee_name,
                COALESCE(
                  (SELECT array_agg(mu.name ORDER BY mu.name)
                   FROM annotation_mentions am_all
                   JOIN users mu ON mu.id = am_all.mentioned_user_id
                   WHERE am_all.annotation_id = a.id),
                  ARRAY[]::text[]
                ) AS mentioned_names
         FROM annotations a
         JOIN revisions r ON r.id = a.revision_id
         JOIN documents d ON d.id = r.document_id
         JOIN obras o ON o.id = d.obra_id
         JOIN disciplines disc ON disc.id = d.discipline_id
         LEFT JOIN users au ON au.id = a.author_id
         LEFT JOIN obra_memberships m ON m.obra_id = d.obra_id AND m.user_id = $1
         LEFT JOIN obra_folders f ON f.obra_id = d.obra_id AND f.discipline_id = d.discipline_id
         LEFT JOIN annotation_mentions am_me
           ON am_me.annotation_id = a.id AND am_me.mentioned_user_id = $1
         LEFT JOIN kanban_tasks kt ON kt.annotation_id = a.id
         LEFT JOIN users asg ON asg.id = kt.assignee_id
         LEFT JOIN kanban_columns kc ON kc.id = kt.column_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY a.id, a.created_at DESC`,
        params
      )

      const sorted = rowsRes.rows.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )

      const openCountCondition =
        user.role === 'admin'
          ? `a.status IN ('open', 'in_progress')`
          : `a.status IN ('open', 'in_progress') AND (
               am_me.mentioned_user_id = $1
               OR kt.assignee_id = $1
               OR a.author_id = $1
               OR (
                 m.id IS NOT NULL
                 AND (
                   m.allowed_folders IS NULL
                   OR f.id::text = ANY(SELECT jsonb_array_elements_text(m.allowed_folders))
                 )
                 AND (
                   jsonb_array_length(m.disciplines_allowed) = 0
                   OR m.disciplines_allowed ? d.discipline_id::text
                 )
               )
             )`

      const countRes = await query<{ open_count: string }>(
        `SELECT COUNT(DISTINCT a.id)::text AS open_count
         FROM annotations a
         JOIN revisions r ON r.id = a.revision_id
         JOIN documents d ON d.id = r.document_id
         LEFT JOIN obra_memberships m ON m.obra_id = d.obra_id AND m.user_id = $1
         LEFT JOIN obra_folders f ON f.obra_id = d.obra_id AND f.discipline_id = d.discipline_id
         LEFT JOIN annotation_mentions am_me
           ON am_me.annotation_id = a.id AND am_me.mentioned_user_id = $1
         LEFT JOIN kanban_tasks kt ON kt.annotation_id = a.id
         WHERE ${openCountCondition}`,
        [user.id]
      )

      return {
        annotations: sorted,
        pendingCount: Number(countRes.rows[0]?.open_count ?? 0)
      }
    }
  )

  app.get<{ Params: { revId: string } }>(
    '/api/revisions/:revId/annotations',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }

      const revRes = await query<{ id: string; obra_id: string; discipline_id: string }>(
        `SELECT r.id, d.obra_id, d.discipline_id
         FROM revisions r
         JOIN documents d ON d.id = r.document_id
         WHERE r.id = $1`,
        [revId]
      )
      const rev = revRes.rows[0]
      if (!rev) {
        throw notFound('Revisão não encontrada.')
      }

      await resolveObraAccess(user, rev.obra_id, rev.discipline_id)

      const annRes = await query(
        `SELECT a.id, a.revision_id, a.author_id, u.name AS author_name,
                a.body, a.anchor_x, a.anchor_y, a.layer_name, a.status,
                a.created_at, a.updated_at,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'userId', mu.id,
                      'name', mu.name,
                      'email', mu.email,
                      'notifiedAt', am.notified_at,
                      'readAt', am.read_at
                    )
                  ) FILTER (WHERE am.id IS NOT NULL),
                  '[]'::jsonb
                ) AS mentions
         FROM annotations a
         JOIN users u ON u.id = a.author_id
         LEFT JOIN annotation_mentions am ON am.annotation_id = a.id
         LEFT JOIN users mu ON mu.id = am.mentioned_user_id
         WHERE a.revision_id = $1
         GROUP BY a.id, u.name
         ORDER BY a.created_at DESC`,
        [revId]
      )

      return { annotations: annRes.rows }
    }
  )

  app.post<{ Params: { revId: string }; Body: CreateAnnotationBody }>(
    '/api/revisions/:revId/annotations',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      const body = request.body?.body?.trim() ?? ''
      const anchorX = request.body?.anchorX ?? null
      const anchorY = request.body?.anchorY ?? null
      const layerName = request.body?.layerName?.trim() ?? null
      const explicitUserIds = request.body?.mentionedUserIds ?? []
      const shouldCreateKanban =
        request.body?.createKanbanTask ?? request.body?.create_kanban_task ?? true
      const requestedPriority = request.body?.priority ?? 'medium'

      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }
      if (!body) {
        throw badRequest('O texto do apontamento ("body") é obrigatório.')
      }
      if (!Array.isArray(explicitUserIds) || !explicitUserIds.every((id) => isUuid(id))) {
        throw badRequest('mentionedUserIds deve conter apenas UUIDs válidos.')
      }
      if (!VALID_PRIORITIES.has(requestedPriority)) {
        throw badRequest('priority inválido (use low, medium, high ou urgent).')
      }

      const revRes = await query<{
        id: string
        document_id: string
        rev_label: string
        obra_id: string
        discipline_id: string
        document_code: string
      }>(
        `SELECT r.id, r.document_id, r.rev_label, d.obra_id, d.discipline_id, d.code AS document_code
         FROM revisions r
         JOIN documents d ON d.id = r.document_id
         WHERE r.id = $1`,
        [revId]
      )
      const rev = revRes.rows[0]
      if (!rev) {
        throw notFound('Revisão não encontrada.')
      }

      await assertObraRole(
        user,
        rev.obra_id,
        ['admin', 'projetista', 'verificador', 'aprovador', 'obra'],
        rev.discipline_id
      )

      const mentionTokens = extractMentionTokens(body)

      const created = await withTransaction(async (client) => {
        const annRes = await client.query<{
          id: string
          revision_id: string
          author_id: string
          body: string
          anchor_x: number | null
          anchor_y: number | null
          layer_name: string | null
          status: AnnotationStatus
          created_at: string
          updated_at: string
        }>(
          `INSERT INTO annotations (revision_id, author_id, body, anchor_x, anchor_y, layer_name, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'open')
           RETURNING id, revision_id, author_id, body, anchor_x, anchor_y, layer_name, status, created_at, updated_at`,
          [revId, user.id, body, anchorX, anchorY, layerName]
        )
        const annotation = annRes.rows[0]

        // Resolve usuários mencionados restritos aos membros desta obra ou administradores
        const mentionedUsers: Array<{ id: string; name: string; email: string }> = []
        if (explicitUserIds.length > 0 || mentionTokens.length > 0) {
          const usersRes = await client.query<{ id: string; name: string; email: string }>(
            `SELECT u.id, u.name, u.email
             FROM users u
             WHERE u.is_active = TRUE
               AND (
                 u.role = 'admin'
                 OR EXISTS (
                   SELECT 1 FROM obra_memberships om
                   WHERE om.obra_id = $3 AND om.user_id = u.id
                 )
               )
               AND (
                 u.id = ANY($1::uuid[])
                 OR LOWER(u.email) = ANY($2::text[])
                 OR LOWER(split_part(u.email, '@', 1)) = ANY($2::text[])
                 OR LOWER(split_part(u.name, ' ', 1)) = ANY($2::text[])
               )`,
            [explicitUserIds, mentionTokens, rev.obra_id]
          )
          for (const mu of usersRes.rows) {
            mentionedUsers.push(mu)
            await client.query(
              `INSERT INTO annotation_mentions (annotation_id, mentioned_user_id)
               VALUES ($1, $2)
               ON CONFLICT (annotation_id, mentioned_user_id) DO NOTHING`,
              [annotation.id, mu.id]
            )
          }
        }

        let kanbanTask: { id: string; column_id: string; assignee_id: string | null; title: string } | null = null
        if (shouldCreateKanban) {
          const colCountRes = await client.query<{ count: string }>(
            'SELECT COUNT(*)::text AS count FROM kanban_columns WHERE obra_id = $1',
            [rev.obra_id]
          )
          if (Number(colCountRes.rows[0].count) === 0) {
            for (const col of DEFAULT_KANBAN_COLUMNS) {
              await client.query(
                `INSERT INTO kanban_columns (obra_id, slug, title, position)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (obra_id, slug) DO NOTHING`,
                [rev.obra_id, col.slug, col.title, col.position]
              )
            }
          }

          const firstColRes = await client.query<{ id: string }>(
            'SELECT id FROM kanban_columns WHERE obra_id = $1 ORDER BY position ASC LIMIT 1',
            [rev.obra_id]
          )
          const firstColId = firstColRes.rows[0]?.id
          if (firstColId) {
            const posRes = await client.query<{ next_pos: number }>(
              'SELECT COALESCE(MAX(position) + 1, 0)::int AS next_pos FROM kanban_tasks WHERE column_id = $1',
              [firstColId]
            )
            const firstMentionId = mentionedUsers[0]?.id ?? null
            const shortBody = body.length > 85 ? `${body.slice(0, 82)}...` : body
            const taskTitle = `[Apontamento] ${rev.document_code} ${rev.rev_label}: ${shortBody}`

            const taskRes = await client.query<{
              id: string
              column_id: string
              assignee_id: string | null
              title: string
            }>(
              `INSERT INTO kanban_tasks
                 (obra_id, column_id, discipline_id, document_id, revision_id, annotation_id,
                  title, description, origin, priority, assignee_id, created_by, position)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'canteiro', $9, $10, $11, $12)
               RETURNING id, column_id, assignee_id, title`,
              [
                rev.obra_id,
                firstColId,
                rev.discipline_id,
                rev.document_id,
                rev.id,
                annotation.id,
                taskTitle,
                body,
                requestedPriority,
                firstMentionId,
                user.id,
                posRes.rows[0].next_pos
              ]
            )
            kanbanTask = taskRes.rows[0]

            await recordAuditLog(
              {
                actorId: user.id,
                action: 'KANBAN_TASK_CREATED',
                obraId: rev.obra_id,
                documentId: rev.document_id,
                revisionId: rev.id,
                metadata: {
                  taskId: kanbanTask.id,
                  annotationId: annotation.id,
                  assigneeId: firstMentionId,
                  autoCreatedFromAnnotation: true
                }
              },
              client
            )
          }
        }

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'ANNOTATION_CREATED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            revisionId: rev.id,
            metadata: {
              annotationId: annotation.id,
              anchorX,
              anchorY,
              layerName,
              mentionedUserIds: mentionedUsers.map((u) => u.id),
              kanbanTaskId: kanbanTask?.id ?? null
            }
          },
          client
        )

        return { annotation, mentionedUsers, kanbanTask }
      })

      // Dispara notificações de @menção de forma assíncrona (sem bloquear a resposta HTTP)
      if (created.mentionedUsers.length > 0) {
        void (async () => {
          try {
            const metaRes = await query<{ obra_code: string; obra_name: string; folder_name: string }>(
              `SELECT o.code AS obra_code, o.name AS obra_name,
                      COALESCE(f.name, disc.name) AS folder_name
               FROM documents d
               JOIN obras o ON o.id = d.obra_id
               JOIN disciplines disc ON disc.id = d.discipline_id
               LEFT JOIN obra_folders f ON f.obra_id = d.obra_id AND f.discipline_id = d.discipline_id
               WHERE d.id = $1
               LIMIT 1`,
              [rev.document_id]
            )
            const meta = metaRes.rows[0]

            for (const mu of created.mentionedUsers) {
              const sent = await notificationService.notifyAnnotationMention({
                recipientEmail: mu.email,
                recipientName: mu.name,
                authorName: user.name,
                obraId: rev.obra_id,
                obraCode: meta?.obra_code,
                obraName: meta?.obra_name,
                folderName: meta?.folder_name,
                documentId: rev.document_id,
                documentCode: rev.document_code,
                revisionId: rev.id,
                revLabel: rev.rev_label,
                annotationId: created.annotation.id,
                annotationBody: body
              })
              if (sent) {
                await query(
                  `UPDATE annotation_mentions
                   SET notified_at = NOW()
                   WHERE annotation_id = $1 AND mentioned_user_id = $2`,
                  [created.annotation.id, mu.id]
                ).catch(() => {})
              }
            }
          } catch (err) {
            console.error('[notification] Erro assíncrono ao notificar @menção:', err)
          }
        })()
      }

      return reply.code(201).send({
        annotation: created.annotation,
        mentions: created.mentionedUsers,
        kanbanTask: created.kanbanTask
      })
    }
  )

  app.patch<{ Params: { id: string }; Body: UpdateAnnotationStatusBody }>(
    '/api/annotations/:id/status',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { id } = request.params
      const status = request.body?.status
      const comment = request.body?.comment?.trim() ?? ''

      if (!isUuid(id)) {
        throw badRequest('id do apontamento inválido.')
      }
      if (!isAnnotationStatus(status)) {
        throw badRequest('status inválido. Use: open, in_progress ou resolved.')
      }

      const existingRes = await query<{
        id: string
        revision_id: string
        document_id: string
        obra_id: string
        discipline_id: string
        status: AnnotationStatus
      }>(
        `SELECT a.id, a.revision_id, r.document_id, d.obra_id, d.discipline_id, a.status
         FROM annotations a
         JOIN revisions r ON r.id = a.revision_id
         JOIN documents d ON d.id = r.document_id
         WHERE a.id = $1`,
        [id]
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Apontamento não encontrado.')
      }

      await assertObraRole(
        user,
        existing.obra_id,
        ['admin', 'projetista', 'verificador', 'aprovador', 'obra'],
        existing.discipline_id
      )

      const updated = await withTransaction(async (client) => {
        const res = await client.query(
          `UPDATE annotations
           SET status = $1, updated_at = NOW()
           WHERE id = $2
           RETURNING id, revision_id, author_id, body, anchor_x, anchor_y, layer_name, status, created_at, updated_at`,
          [status, id]
        )

        // Marca menção como lida para o usuário atuante
        await client.query(
          `UPDATE annotation_mentions
           SET read_at = COALESCE(read_at, NOW())
           WHERE annotation_id = $1 AND mentioned_user_id = $2`,
          [id, user.id]
        )

        // Sincroniza status com cartão Kanban vinculado (se existir)
        const linkedTaskRes = await client.query<{ id: string; column_id: string; title: string }>(
          'SELECT id, column_id, title FROM kanban_tasks WHERE annotation_id = $1',
          [id]
        )
        const linkedTask = linkedTaskRes.rows[0]

        if (linkedTask) {
          const targetSlug = statusToKanbanSlug(status)
          const colRes = await client.query<{ id: string; slug: string; title: string }>(
            `SELECT id, slug, title
             FROM kanban_columns
             WHERE obra_id = $1
             ORDER BY (slug = $2) DESC, position ASC
             LIMIT 1`,
            [existing.obra_id, targetSlug]
          )
          const targetCol = colRes.rows[0]
          if (targetCol && targetCol.id !== linkedTask.column_id) {
            await client.query(
              `UPDATE kanban_tasks
               SET column_id = $1, updated_at = NOW()
               WHERE id = $2`,
              [targetCol.id, linkedTask.id]
            )
            await recordAuditLog(
              {
                actorId: user.id,
                action: 'KANBAN_TASK_MOVED',
                obraId: existing.obra_id,
                documentId: existing.document_id,
                revisionId: existing.revision_id,
                metadata: {
                  taskId: linkedTask.id,
                  annotationId: id,
                  syncedFromAnnotationStatus: status,
                  toColumnSlug: targetCol.slug,
                  toColumnTitle: targetCol.title
                }
              },
              client
            )
          }

          if (comment) {
            await client.query(
              `INSERT INTO kanban_task_comments (task_id, author_id, body)
               VALUES ($1, $2, $3)`,
              [linkedTask.id, user.id, `[Tratativa] ${comment}`]
            )
          }
        }

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'ANNOTATION_STATUS_UPDATED',
            obraId: existing.obra_id,
            documentId: existing.document_id,
            revisionId: existing.revision_id,
            metadata: {
              annotationId: id,
              previousStatus: existing.status,
              newStatus: status,
              ...(comment ? { responseComment: comment } : {}),
              syncedKanbanTaskId: linkedTask?.id ?? null
            }
          },
          client
        )

        return res.rows[0]
      })

      return { annotation: updated }
    }
  )
}
