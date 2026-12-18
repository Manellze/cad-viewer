import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { config } from '../config/env.js'
import { query, withTransaction } from '../db/pool.js'
import {
  authenticate,
  requireAuth,
  requireAuthUser,
  requireGlobalRoles,
  requireRole,
  resolveObraAccess
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import { deleteStoredCadFile } from '../services/storageService.js'
import { isUserRole, isUuid, type UserRole } from '../types/domain.js'
import { badRequest, conflict, forbidden, notFound } from '../utils/httpError.js'

const VALID_OBRA_STATUSES = new Set(['ativa', 'pausada', 'concluida', 'active'])

export const DEFAULT_OBRA_FOLDERS: readonly string[] = [
  'AMBIENTACAO',
  'APROVADOS',
  'ARQUITETURA',
  'ATP',
  'BIM',
  'CLIENTE',
  'COTA TOPOGRAFIA - DEFINICAO SR. ADRIELSON NOV-2021',
  'DECORADO',
  'DESMEMBRAMENTO',
  'DRENAGEM',
  'ELEVADOR',
  'EMISSARIO DE ESGOTO',
  'ESGOTO',
  'ESTRUTURAL',
  'FORMA',
  'FUNDACAO',
  'IMPERMEABILIZACAO',
  'INCENDIO',
  'LEVANTAMENTO PLANIMETRICO',
  'LUMINOTECNICO',
  'MODULACAO',
  'PAGINACAO DE REVESTIMENTOS',
  'PARA CEF - APRESENTACAO',
  'PARA SEMA',
  'PAVIMENTACAO',
  'PELE DE VIDRO',
  'REDE DE AGUA',
  'SONDAGEM',
  'SPDA',
  'TERRAPLANAGEM',
  'TOPOGRAFIA'
]

function folderNameToDisciplineCode(folderName: string): string {
  const upper = folderName.toUpperCase()
  if (upper === 'ARQUITETURA') return 'ARQ'
  if (upper === 'ESTRUTURAL') return 'EST'
  if (upper === 'ELEVADOR') return 'ELV'
  if (upper === 'ESGOTO' || upper === 'REDE DE AGUA') return 'HID'
  const clean = upper.replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return clean.slice(0, 20) || 'GERAL'
}

async function ensureDefaultObraFolders(client: PoolClient, obraId: string): Promise<void> {
  const existingRes = await client.query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM obra_folders WHERE obra_id = $1',
    [obraId]
  )
  if (Number(existingRes.rows[0].count) > 0) {
    return
  }

  for (let idx = 0; idx < DEFAULT_OBRA_FOLDERS.length; idx += 1) {
    const folderName = DEFAULT_OBRA_FOLDERS[idx]
    const discCode = folderNameToDisciplineCode(folderName)
    const discRes = await client.query<{ id: string }>(
      `INSERT INTO disciplines (code, name)
       VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code
       RETURNING id`,
      [discCode, folderName]
    )
    const disciplineId = discRes.rows[0]?.id ?? null

    await client.query(
      `INSERT INTO obra_folders (obra_id, name, discipline_id, sort_order)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (obra_id, name) DO NOTHING`,
      [obraId, folderName, disciplineId, idx]
    )
  }
}

interface CreateObraBody {
  code?: string
  name?: string
  location?: string
  status?: string
  responsibleEngineer?: string | null
  documentTypes?: string[]
}

interface UpdateObraBody {
  code?: string
  name?: string
  location?: string | null
  status?: string
  responsibleEngineer?: string | null
  documentTypes?: string[]
}

interface CreateFolderBody {
  name?: string
}

interface UpdateFolderBody {
  isHidden?: boolean
  approvalMode?: 'one_step' | 'two_step'
  verifierUserId?: string | null
  approverUserId?: string | null
}

interface UpsertMembershipBody {
  userId?: string
  roleOverride?: UserRole | null
  disciplinesAllowed?: string[]
}

interface CreateDisciplineBody {
  code?: string
  name?: string
}

export async function obrasRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/obras', { preHandler: [authenticate] }, async (request) => {
    const user = requireAuthUser(request)

    if (user.role === 'admin') {
      const res = await query(
        `SELECT o.id, o.code, o.name, o.location, o.status, o.responsible_engineer, o.created_at,
                (SELECT COUNT(*)::int FROM documents d WHERE d.obra_id = o.id) AS documents_count,
                (SELECT COUNT(*)::int FROM revisions r JOIN documents d ON d.id = r.document_id WHERE d.obra_id = o.id AND r.status = 'approved') AS approved_count,
                (SELECT COUNT(*)::int FROM revisions r JOIN documents d ON d.id = r.document_id WHERE d.obra_id = o.id AND r.status = 'in_review') AS in_review_count,
                (SELECT COUNT(*)::int FROM annotations a JOIN revisions r ON r.id = a.revision_id JOIN documents d ON d.id = r.document_id WHERE d.obra_id = o.id AND a.status <> 'resolved') AS open_annotations_count
         FROM obras o
         ORDER BY o.created_at DESC`
      )
      return { obras: res.rows }
    }

    const res = await query(
      `SELECT o.id, o.code, o.name, o.location, o.status, o.responsible_engineer, o.created_at,
              COALESCE(m.role_override, $2) AS effective_role,
              m.disciplines_allowed,
              (SELECT COUNT(*)::int FROM documents d WHERE d.obra_id = o.id) AS documents_count,
              (SELECT COUNT(*)::int FROM revisions r JOIN documents d ON d.id = r.document_id WHERE d.obra_id = o.id AND r.status = 'approved') AS approved_count,
              (SELECT COUNT(*)::int FROM revisions r JOIN documents d ON d.id = r.document_id WHERE d.obra_id = o.id AND r.status = 'in_review') AS in_review_count,
              (SELECT COUNT(*)::int FROM annotations a JOIN revisions r ON r.id = a.revision_id JOIN documents d ON d.id = r.document_id WHERE d.obra_id = o.id AND a.status <> 'resolved') AS open_annotations_count
       FROM obras o
       JOIN obra_memberships m ON m.obra_id = o.id
       WHERE m.user_id = $1
       ORDER BY o.created_at DESC`,
      [user.id, user.role]
    )
    return { obras: res.rows }
  })

  app.post<{ Body: CreateObraBody }>(
    '/api/obras',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const isLocalSetup = config.nodeEnv !== 'production'
      if (user.role !== 'admin') {
        if (!isLocalSetup) {
          throw forbidden('Acesso negado: apenas Administradores podem cadastrar obras.')
        }
        // No modo local de configuração inicial, permite se ainda não houver obras ou se for projetista/aprovador
        const existingObras = await query<{ count: string }>('SELECT COUNT(*)::text AS count FROM obras')
        const hasAnyObra = Number(existingObras.rows[0].count) > 0
        if (hasAnyObra && user.role !== 'projetista') {
          throw forbidden('Acesso negado: operação restrita ao perfil Administrador.')
        }
      }

      const name = request.body?.name?.trim() ?? ''
      const rawCode = request.body?.code?.trim().toUpperCase() ?? ''
      const autoSlug = name
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 12)
      const code = rawCode || (autoSlug ? `OBRA-${autoSlug}` : '')
      const location = request.body?.location?.trim() || null
      const rawStatus = request.body?.status?.trim().toLowerCase() || 'ativa'
      const status = VALID_OBRA_STATUSES.has(rawStatus) ? rawStatus : 'ativa'
      const responsibleEngineer = request.body?.responsibleEngineer?.trim() || null
      const documentTypes = Array.isArray(request.body?.documentTypes)
        ? request.body.documentTypes.map((t) => String(t).trim()).filter(Boolean)
        : []

      if (!name || !code) {
        throw badRequest('O campo "name" (Nome da Obra) é obrigatório.')
      }

      try {
        const result = await withTransaction(async (client) => {
          const res = await client.query<{
            id: string
            code: string
            name: string
            location: string | null
            status: string
            responsible_engineer: string | null
            document_types: string[]
            created_at: string
          }>(
            `INSERT INTO obras (code, name, location, status, responsible_engineer, document_types)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)
             RETURNING id, code, name, location, status, responsible_engineer, document_types, created_at`,
            [code, name, location, status, responsibleEngineer, JSON.stringify(documentTypes)]
          )

          const created = res.rows[0]

          // Associa automaticamente o criador na obra_memberships
          await client.query(
            `INSERT INTO obra_memberships (obra_id, user_id, role_override, disciplines_allowed)
             VALUES ($1, $2, NULL, '[]'::jsonb)
             ON CONFLICT (obra_id, user_id) DO NOTHING`,
            [created.id, user.id]
          )

          // Se o engenheiro responsável informado corresponder a um usuário cadastrado, vincula-o também
          if (responsibleEngineer) {
            const engUserRes = await client.query<{ id: string }>(
              `SELECT id
               FROM users
               WHERE is_active = TRUE
                 AND (LOWER(email) = LOWER($1) OR LOWER(name) = LOWER($1))
               LIMIT 1`,
              [responsibleEngineer]
            )
            const engUserId = engUserRes.rows[0]?.id
            if (engUserId && engUserId !== user.id) {
              await client.query(
                `INSERT INTO obra_memberships (obra_id, user_id, role_override, disciplines_allowed)
                 VALUES ($1, $2, NULL, '[]'::jsonb)
                 ON CONFLICT (obra_id, user_id) DO NOTHING`,
                [created.id, engUserId]
              )
            }
          }

          // Cria automaticamente todas as 31 pastas padrão do projeto
          await ensureDefaultObraFolders(client, created.id)

          const foldersRes = await client.query(
            `SELECT id, obra_id, name, discipline_id, sort_order
             FROM obra_folders
             WHERE obra_id = $1
             ORDER BY sort_order ASC, name ASC`,
            [created.id]
          )

          await recordAuditLog(
            {
              actorId: user.id,
              action: 'OBRA_CREATED',
              obraId: created.id,
              metadata: {
                code: created.code,
                name: created.name,
                location: created.location,
                status: created.status,
                foldersCreated: foldersRes.rows.length
              }
            },
            client
          )

          return { obra: created, folders: foldersRes.rows }
        })

        return reply.code(201).send(result)
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`Já existe uma obra com o código "${code}".`)
        }
        throw err
      }
    }
  )

  app.patch<{ Params: { obraId: string }; Body: UpdateObraBody }>(
    '/api/obras/:obraId',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }

      const isLocalSetup = config.nodeEnv !== 'production'
      if (user.role !== 'admin' && !(isLocalSetup && user.role === 'projetista')) {
        throw forbidden('Acesso negado: apenas Administradores podem editar obras.')
      }

      const existingRes = await query<{
        id: string
        code: string
        name: string
        location: string | null
        status: string
        responsible_engineer: string | null
        document_types: string[]
      }>(
        'SELECT id, code, name, location, status, responsible_engineer, document_types FROM obras WHERE id = $1',
        [obraId]
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Obra não encontrada.')
      }

      const code =
        request.body?.code !== undefined
          ? request.body.code.trim().toUpperCase()
          : existing.code
      const name = request.body?.name !== undefined ? request.body.name.trim() : existing.name
      const location =
        request.body?.location !== undefined
          ? request.body.location?.trim() || null
          : existing.location
      const rawStatus = request.body?.status?.trim().toLowerCase()
      const status = rawStatus && VALID_OBRA_STATUSES.has(rawStatus) ? rawStatus : existing.status
      const responsibleEngineer =
        request.body?.responsibleEngineer !== undefined
          ? request.body.responsibleEngineer?.trim() || null
          : existing.responsible_engineer
      const documentTypes =
        request.body?.documentTypes !== undefined && Array.isArray(request.body.documentTypes)
          ? request.body.documentTypes.map((t) => String(t).trim()).filter(Boolean)
          : existing.document_types ?? []

      if (!code || !name) {
        throw badRequest('O código e o nome da obra não podem ser vazios.')
      }

      try {
        const upd = await query(
          `UPDATE obras
           SET code = $1, name = $2, location = $3, status = $4,
               responsible_engineer = $5, document_types = $6::jsonb
           WHERE id = $7
           RETURNING id, code, name, location, status, responsible_engineer, document_types, created_at`,
          [code, name, location, status, responsibleEngineer, JSON.stringify(documentTypes), obraId]
        )

        await recordAuditLog({
          actorId: user.id,
          action: 'OBRA_UPDATED',
          obraId,
          metadata: { code, name, location, status, responsibleEngineer }
        })

        return { obra: upd.rows[0] }
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`Já existe uma obra com o código "${code}".`)
        }
        throw err
      }
    }
  )

  app.delete<{ Params: { obraId: string }; Querystring: { force?: string } }>(
    '/api/obras/:obraId',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }

      const force = request.query?.force === 'true' || request.query?.force === '1'

      const { obra, fileKeys, approvedCount } = await withTransaction(async (client) => {
        const obraRes = await client.query<{ id: string; code: string; name: string }>(
          'SELECT id, code, name FROM obras WHERE id = $1 FOR UPDATE',
          [obraId]
        )
        const existingObra = obraRes.rows[0]
        if (!existingObra) {
          throw notFound('Obra não encontrada.')
        }

        const approvedRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM revisions r
           JOIN documents d ON d.id = r.document_id
           WHERE d.obra_id = $1 AND r.status = 'approved'`,
          [obraId]
        )
        const approvedDocsCount = Number(approvedRes.rows[0]?.count ?? 0)
        if (approvedDocsCount > 0 && !force) {
          throw conflict(
            `Esta obra possui ${approvedDocsCount} revisão(ões) Vigente(s). Confirme a exclusão definitiva com ?force=true.`
          )
        }

        const filesRes = await client.query<{ file_key: string }>(
          `SELECT DISTINCT r.file_key
           FROM revisions r
           JOIN documents d ON d.id = r.document_id
           WHERE d.obra_id = $1 AND r.file_key IS NOT NULL`,
          [obraId]
        )
        const keys = filesRes.rows.map((row) => row.file_key)

        // Exclui a obra em transação (CASCADE remove pastas, permissões, documentos, revisões, apontamentos, kanban e entregas;
        // audit_logs preserva histórico com ON DELETE SET NULL)
        await client.query('DELETE FROM obras WHERE id = $1', [obraId])

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'OBRA_DELETED',
            obraId: null,
            metadata: {
              deletedObraId: existingObra.id,
              obraCode: existingObra.code,
              obraName: existingObra.name,
              adminId: user.id,
              approvedCount: approvedDocsCount,
              forced: force,
              filesCount: keys.length
            }
          },
          client
        )

        return {
          obra: existingObra,
          fileKeys: keys,
          approvedCount: approvedDocsCount
        }
      })

      let deletedFilesCount = 0
      for (const fileKey of fileKeys) {
        try {
          const removed = await deleteStoredCadFile(fileKey)
          if (removed) deletedFilesCount += 1
        } catch (err) {
          request.log.warn(
            { err, fileKey, obraId },
            'Falha ao remover arquivo físico da obra excluída no STORAGE_DIR'
          )
        }
      }

      return {
        deleted: true,
        obraId: obra.id,
        code: obra.code,
        name: obra.name,
        approvedCount,
        deletedFilesCount
      }
    }
  )

  app.get<{ Params: { obraId: string } }>(
    '/api/obras/:obraId/folders',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }

      const access = await resolveObraAccess(user, obraId)

      await withTransaction(async (client) => {
        await ensureDefaultObraFolders(client, obraId)
      })

      const res = await query<{
        id: string
        obra_id: string
        name: string
        discipline_id: string | null
        sort_order: number
        is_hidden: boolean
        approval_mode: 'one_step' | 'two_step'
        verifier_user_id: string | null
        approver_user_id: string | null
        document_count: string
        approved_count: string
        in_review_count: string
        open_annotations_count: string
        latest_rev_label: string | null
        latest_file_name: string | null
        latest_doc_code: string | null
        latest_uploaded_at: string | null
        searchable_files: string | null
      }>(
        `SELECT f.id, f.obra_id, f.name, f.discipline_id, f.sort_order,
                f.is_hidden, f.approval_mode, f.verifier_user_id, f.approver_user_id,
                COUNT(DISTINCT d.id)::text AS document_count,
                COUNT(DISTINCT d.id) FILTER (WHERE cr.status = 'approved')::text AS approved_count,
                COUNT(DISTINCT r_rev.id)::text AS in_review_count,
                COUNT(DISTINCT a_open.id)::text AS open_annotations_count,
                (SELECT r_last.rev_label
                 FROM revisions r_last
                 JOIN documents d_last ON d_last.id = r_last.document_id
                 WHERE d_last.obra_id = f.obra_id AND d_last.discipline_id = f.discipline_id
                 ORDER BY r_last.uploaded_at DESC, r_last.seq_number DESC
                 LIMIT 1) AS latest_rev_label,
                (SELECT r_last.file_name
                 FROM revisions r_last
                 JOIN documents d_last ON d_last.id = r_last.document_id
                 WHERE d_last.obra_id = f.obra_id AND d_last.discipline_id = f.discipline_id
                 ORDER BY r_last.uploaded_at DESC, r_last.seq_number DESC
                 LIMIT 1) AS latest_file_name,
                (SELECT d_last.code
                 FROM revisions r_last
                 JOIN documents d_last ON d_last.id = r_last.document_id
                 WHERE d_last.obra_id = f.obra_id AND d_last.discipline_id = f.discipline_id
                 ORDER BY r_last.uploaded_at DESC, r_last.seq_number DESC
                 LIMIT 1) AS latest_doc_code,
                (SELECT r_last.uploaded_at
                 FROM revisions r_last
                 JOIN documents d_last ON d_last.id = r_last.document_id
                 WHERE d_last.obra_id = f.obra_id AND d_last.discipline_id = f.discipline_id
                 ORDER BY r_last.uploaded_at DESC, r_last.seq_number DESC
                 LIMIT 1) AS latest_uploaded_at,
                STRING_AGG(DISTINCT COALESCE(d.code, '') || ' ' || COALESCE(d.title, '') || ' ' || COALESCE(r_all.rev_label, '') || ' ' || COALESCE(r_all.file_name, ''), ' ') AS searchable_files
         FROM obra_folders f
         LEFT JOIN documents d
           ON d.obra_id = f.obra_id AND d.discipline_id = f.discipline_id
         LEFT JOIN revisions cr
           ON cr.id = d.current_revision_id
         LEFT JOIN revisions r_rev
           ON r_rev.document_id = d.id AND r_rev.status = 'in_review'
         LEFT JOIN revisions r_all
           ON r_all.document_id = d.id
         LEFT JOIN annotations a_open
           ON a_open.revision_id = r_all.id AND a_open.status IN ('open', 'in_progress')
         WHERE f.obra_id = $1
         GROUP BY f.id
         ORDER BY f.sort_order ASC, f.name ASC`,
        [obraId]
      )

      const filteredRows = res.rows.filter((r) => {
        if (user.role !== 'admin' && r.is_hidden) return false
        if (access.allowedFolders === null) return true
        return access.allowedFolders.includes(r.id) || access.allowedFolders.includes(r.name)
      })

      return {
        folders: filteredRows.map((r) => ({
          id: r.id,
          obra_id: r.obra_id,
          name: r.name,
          discipline_id: r.discipline_id,
          sort_order: r.sort_order,
          isHidden: r.is_hidden,
          approvalMode: r.approval_mode,
          verifierUserId: r.verifier_user_id,
          approverUserId: r.approver_user_id,
          documentCount: Number(r.document_count),
          approvedCount: Number(r.approved_count),
          inReviewCount: Number(r.in_review_count),
          openAnnotationsCount: Number(r.open_annotations_count),
          latestRevLabel: r.latest_rev_label ?? null,
          latestFileName: r.latest_file_name ?? null,
          latestDocCode: r.latest_doc_code ?? null,
          latestUploadedAt: r.latest_uploaded_at ?? null,
          searchableFiles: r.searchable_files ? r.searchable_files.slice(0, 2000) : ''
        }))
      }
    }
  )

  // POST /api/obras/:obraId/folders — admin cria pasta extra na obra
  app.post<{ Params: { obraId: string }; Body: CreateFolderBody }>(
    '/api/obras/:obraId/folders',
    { preHandler: [authenticate, requireGlobalRoles(['admin'])] },
    async (request, reply) => {
      const actor = requireAuthUser(request)
      const { obraId } = request.params
      const folderName = request.body?.name?.trim().toUpperCase() ?? ''
      if (!isUuid(obraId) || !folderName) {
        throw badRequest('obraId e nome da pasta são obrigatórios.')
      }

      try {
        const folder = await withTransaction(async (client) => {
          const discCode = folderNameToDisciplineCode(folderName)
          const discRes = await client.query<{ id: string }>(
            `INSERT INTO disciplines (code, name)
             VALUES ($1, $2)
             ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code
             RETURNING id`,
            [discCode, folderName]
          )
          const disciplineId = discRes.rows[0]?.id ?? null
          const maxRes = await client.query<{ next_order: number }>(
            'SELECT COALESCE(MAX(sort_order) + 1, 100)::int AS next_order FROM obra_folders WHERE obra_id = $1',
            [obraId]
          )
          const ins = await client.query(
            `INSERT INTO obra_folders (obra_id, name, discipline_id, sort_order)
             VALUES ($1, $2, $3, $4)
             RETURNING id, obra_id, name, discipline_id, sort_order, is_hidden, approval_mode`,
            [obraId, folderName, disciplineId, maxRes.rows[0].next_order]
          )
          await recordAuditLog(
            {
              actorId: actor.id,
              action: 'OBRA_FOLDER_CREATED',
              obraId,
              metadata: { folderName, disciplineId }
            },
            client
          )
          return ins.rows[0]
        })
        return reply.code(201).send({ folder })
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`A pasta "${folderName}" já existe nesta obra.`)
        }
        throw err
      }
    }
  )

  // PATCH /api/obras/:obraId/folders/:folderId — admin oculta/exibe pasta ou altera alçada
  app.patch<{ Params: { obraId: string; folderId: string }; Body: UpdateFolderBody }>(
    '/api/obras/:obraId/folders/:folderId',
    { preHandler: [authenticate, requireGlobalRoles(['admin'])] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { obraId, folderId } = request.params
      if (!isUuid(obraId) || !isUuid(folderId)) {
        throw badRequest('obraId e folderId devem ser UUIDs válidos.')
      }

      const existingRes = await query<{
        id: string
        is_hidden: boolean
        approval_mode: 'one_step' | 'two_step'
        verifier_user_id: string | null
        approver_user_id: string | null
      }>(
        'SELECT id, is_hidden, approval_mode, verifier_user_id, approver_user_id FROM obra_folders WHERE id = $1 AND obra_id = $2',
        [folderId, obraId]
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Pasta não encontrada nesta obra.')
      }

      const isHidden =
        request.body?.isHidden !== undefined ? Boolean(request.body.isHidden) : existing.is_hidden
      const approvalMode =
        request.body?.approvalMode === 'one_step' || request.body?.approvalMode === 'two_step'
          ? request.body.approvalMode
          : existing.approval_mode
      const verifierUserId =
        request.body?.verifierUserId !== undefined
          ? request.body.verifierUserId || null
          : existing.verifier_user_id
      const approverUserId =
        request.body?.approverUserId !== undefined
          ? request.body.approverUserId || null
          : existing.approver_user_id

      if (verifierUserId && !isUuid(verifierUserId)) {
        throw badRequest('verifierUserId inválido.')
      }
      if (approverUserId && !isUuid(approverUserId)) {
        throw badRequest('approverUserId inválido.')
      }

      const upd = await query(
        `UPDATE obra_folders
         SET is_hidden = $1, approval_mode = $2, verifier_user_id = $3, approver_user_id = $4
         WHERE id = $5
         RETURNING id, obra_id, name, discipline_id, sort_order, is_hidden, approval_mode, verifier_user_id, approver_user_id`,
        [isHidden, approvalMode, verifierUserId, approverUserId, folderId]
      )

      await recordAuditLog({
        actorId: actor.id,
        action: 'OBRA_FOLDER_UPDATED',
        obraId,
        metadata: { folderId, isHidden, approvalMode, verifierUserId, approverUserId }
      })

      return { folder: upd.rows[0] }
    }
  )

  app.post<{ Params: { obraId: string }; Body: UpsertMembershipBody }>(
    '/api/obras/:obraId/memberships',
    { preHandler: [authenticate, requireGlobalRoles(['admin'])] },
    async (request, reply) => {
      const actor = requireAuthUser(request)
      const { obraId } = request.params
      const userId = request.body?.userId
      const roleOverride = request.body?.roleOverride ?? null
      const disciplinesAllowed = request.body?.disciplinesAllowed ?? []

      if (!isUuid(obraId) || !isUuid(userId)) {
        throw badRequest('obraId e userId devem ser UUIDs válidos.')
      }
      if (roleOverride !== null && !isUserRole(roleOverride)) {
        throw badRequest('roleOverride inválido.')
      }
      if (!Array.isArray(disciplinesAllowed) || !disciplinesAllowed.every((id) => isUuid(id))) {
        throw badRequest('disciplinesAllowed deve ser uma lista de UUIDs de disciplinas.')
      }

      const obraExists = await query('SELECT id FROM obras WHERE id = $1', [obraId])
      if (obraExists.rowCount === 0) {
        throw notFound('Obra não encontrada.')
      }

      const res = await query(
        `INSERT INTO obra_memberships (obra_id, user_id, role_override, disciplines_allowed)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (obra_id, user_id)
         DO UPDATE SET role_override = EXCLUDED.role_override,
                       disciplines_allowed = EXCLUDED.disciplines_allowed
         RETURNING id, obra_id, user_id, role_override, disciplines_allowed, created_at`,
        [obraId, userId, roleOverride, JSON.stringify(disciplinesAllowed)]
      )

      await recordAuditLog({
        actorId: actor.id,
        action: 'MEMBERSHIP_UPDATED',
        obraId,
        metadata: { userId, roleOverride, disciplinesAllowed }
      })

      return reply.code(201).send({ membership: res.rows[0] })
    }
  )

  app.get<{ Params: { obraId: string } }>(
    '/api/obras/:obraId/members',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }

      await resolveObraAccess(user, obraId)

      const res = await query<{
        id: string
        name: string
        email: string
        effective_role: UserRole
      }>(
        `SELECT u.id, u.name, u.email, COALESCE(m.role_override, u.role) AS effective_role
         FROM obra_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.obra_id = $1 AND u.is_active = TRUE
         ORDER BY u.name ASC`,
        [obraId]
      )

      return {
        members: res.rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          effectiveRole: row.effective_role
        }))
      }
    }
  )

  app.get('/api/disciplines', { preHandler: [authenticate] }, async () => {
    const res = await query(
      `SELECT id, code, name, created_at
       FROM disciplines
       ORDER BY code ASC`
    )
    return { disciplines: res.rows }
  })

  app.post<{ Body: CreateDisciplineBody }>(
    '/api/disciplines',
    { preHandler: [authenticate, requireGlobalRoles(['admin'])] },
    async (request, reply) => {
      const actor = requireAuthUser(request)
      const code = request.body?.code?.trim().toUpperCase() ?? ''
      const name = request.body?.name?.trim() ?? ''

      if (!code || !name) {
        throw badRequest('Os campos "code" e "name" são obrigatórios.')
      }

      try {
        const res = await query<{ id: string; code: string; name: string; created_at: string }>(
          `INSERT INTO disciplines (code, name)
           VALUES ($1, $2)
           RETURNING id, code, name, created_at`,
          [code, name]
        )
        const discipline = res.rows[0]
        await recordAuditLog({
          actorId: actor.id,
          action: 'DISCIPLINE_CREATED',
          metadata: { disciplineId: discipline.id, code: discipline.code, name: discipline.name }
        })
        return reply.code(201).send({ discipline })
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`Já existe uma disciplina com o código "${code}".`)
        }
        throw err
      }
    }
  )
}
