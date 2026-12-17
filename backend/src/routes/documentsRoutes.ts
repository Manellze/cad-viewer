import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { query, withTransaction } from '../db/pool.js'
import {
  assertObraRole,
  authenticate,
  requireAuthUser,
  resolveObraAccess
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import {
  convertAdHocDwgBufferToDxf,
  resolveRevisionAsAsciiDxf
} from '../services/dwgToDxfService.js'
import {
  openCadFileStream,
  sanitizeFilenameForHeader,
  saveCadFileImmutable,
  validateFileMagicBytes
} from '../services/storageService.js'
import { isUserRole, isUuid, type UserRole } from '../types/domain.js'
import { badRequest, conflict, forbidden, HttpError, notFound } from '../utils/httpError.js'

const MAX_CONCURRENT_ADHOC_DWG = 2
const MAX_ADHOC_DWG_BYTES = 100 * 1024 * 1024
let activeAdHocDwgConversions = 0

interface CreateDocumentBody {
  disciplineId?: string
  code?: string
  title?: string
  approvalSteps?: Array<{ stepOrder: number; requiredRole: UserRole }>
}

function formatRevLabel(seqNumber: number): string {
  return `R${String(seqNumber).padStart(2, '0')}`
}

export async function documentsRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Params: { obraId: string }
    Querystring: {
      disciplineId?: string
      limit?: string
      offset?: string
      includeRevisions?: string
    }
  }>(
    '/api/obras/:obraId/documents',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      const { disciplineId } = request.query
      const includeRevisions = request.query.includeRevisions === '1' || request.query.includeRevisions === 'true'
      const rawLimit = Number.parseInt(request.query.limit ?? '', 10)
      const rawOffset = Number.parseInt(request.query.offset ?? '', 10)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 100
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0

      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }
      if (disciplineId && !isUuid(disciplineId)) {
        throw badRequest('disciplineId inválido.')
      }

      const access = await resolveObraAccess(user, obraId, disciplineId)

      const params: unknown[] = [obraId]
      const conditions: string[] = ['d.obra_id = $1']

      if (disciplineId) {
        params.push(disciplineId)
        conditions.push(`d.discipline_id = $${params.length}`)
      } else if (access.disciplinesAllowed.length > 0) {
        params.push(access.disciplinesAllowed)
        conditions.push(`d.discipline_id = ANY($${params.length}::uuid[])`)
      }

      const whereSql = conditions.join(' AND ')
      const countRes = await query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM documents d WHERE ${whereSql}`,
        params
      )
      const total = countRes.rows[0]?.total ?? 0

      const pageParams = [...params, limit, offset]
      const res = await query<{ id: string } & Record<string, unknown>>(
        `SELECT d.id, d.obra_id, d.discipline_id, disc.code AS discipline_code, disc.name AS discipline_name,
                d.code, d.title, d.qr_token, d.current_revision_id, d.created_at,
                cr.rev_label AS current_rev_label, cr.status AS current_rev_status
         FROM documents d
         JOIN disciplines disc ON disc.id = d.discipline_id
         LEFT JOIN revisions cr ON cr.id = d.current_revision_id
         WHERE ${whereSql}
         ORDER BY d.code ASC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        pageParams
      )

      if (!includeRevisions || res.rows.length === 0) {
        return {
          documents: res.rows,
          total,
          limit,
          offset,
          hasMore: offset + res.rows.length < total
        }
      }

      // Carrega revisões leves de todos os documentos da página em 1 única consulta (elimina N+1)
      const docIds = res.rows.map((d) => d.id)
      const revsRes = await query<{ document_id: string } & Record<string, unknown>>(
        `SELECT r.id, r.document_id, r.rev_label, r.seq_number, r.status, r.file_name,
                r.file_size_bytes, r.file_sha256, r.qr_token, r.uploaded_by,
                u.name AS uploaded_by_name,
                r.uploaded_at, r.approved_at,
                (SELECT COUNT(*)::int FROM annotations a WHERE a.revision_id = r.id AND a.status <> 'resolved') AS open_annotations_count,
                (SELECT au.name
                 FROM revision_approvals ra
                 JOIN users au ON au.id = ra.actor_id
                 WHERE ra.revision_id = r.id AND ra.decision = 'approved'
                 ORDER BY ra.step_order DESC, ra.decided_at DESC NULLS LAST
                 LIMIT 1) AS approved_by_name,
                (SELECT ra.comment
                 FROM revision_approvals ra
                 WHERE ra.revision_id = r.id AND ra.decision = 'rejected'
                 ORDER BY ra.decided_at DESC NULLS LAST
                 LIMIT 1) AS rejection_reason
         FROM revisions r
         LEFT JOIN users u ON u.id = r.uploaded_by
         WHERE r.document_id = ANY($1::uuid[])
         ORDER BY r.document_id, r.seq_number DESC`,
        [docIds]
      )

      const revsByDoc = new Map<string, Array<Record<string, unknown>>>()
      for (const row of revsRes.rows) {
        const list = revsByDoc.get(row.document_id) ?? []
        list.push(row)
        revsByDoc.set(row.document_id, list)
      }

      const documentsWithRevs = res.rows.map((d) => ({
        ...d,
        revisions: revsByDoc.get(d.id) ?? []
      }))

      return {
        documents: documentsWithRevs,
        total,
        limit,
        offset,
        hasMore: offset + res.rows.length < total
      }
    }
  )

  app.post<{ Params: { obraId: string }; Body: CreateDocumentBody }>(
    '/api/obras/:obraId/documents',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      const disciplineId = request.body?.disciplineId
      const code = request.body?.code?.trim().toUpperCase() ?? ''
      const title = request.body?.title?.trim() ?? ''
      const approvalSteps = request.body?.approvalSteps

      if (!isUuid(obraId) || !isUuid(disciplineId)) {
        throw badRequest('obraId e disciplineId devem ser UUIDs válidos.')
      }
      if (!code || !title) {
        throw badRequest('Os campos "code" e "title" são obrigatórios.')
      }

      await assertObraRole(user, obraId, ['admin', 'projetista'], disciplineId)

      if (approvalSteps) {
        for (const step of approvalSteps) {
          if (
            !Number.isInteger(step.stepOrder) ||
            step.stepOrder <= 0 ||
            !isUserRole(step.requiredRole)
          ) {
            throw badRequest('approvalSteps contém etapa ou papel inválido.')
          }
        }
      }

      try {
        const created = await withTransaction(async (client) => {
          const docRes = await client.query<{
            id: string
            obra_id: string
            discipline_id: string
            code: string
            title: string
            qr_token: string
            current_revision_id: string | null
            created_at: string
          }>(
            `INSERT INTO documents (obra_id, discipline_id, code, title)
             VALUES ($1, $2, $3, $4)
             RETURNING id, obra_id, discipline_id, code, title, qr_token, current_revision_id, created_at`,
            [obraId, disciplineId, code, title]
          )
          const doc = docRes.rows[0]

          if (approvalSteps && approvalSteps.length > 0) {
            for (const step of approvalSteps) {
              await client.query(
                `INSERT INTO approval_steps (document_id, step_order, required_role)
                 VALUES ($1, $2, $3)`,
                [doc.id, step.stepOrder, step.requiredRole]
              )
            }
          }

          await recordAuditLog(
            {
              actorId: user.id,
              action: 'DOCUMENT_CREATED',
              obraId,
              documentId: doc.id,
              metadata: { code: doc.code, title: doc.title, disciplineId }
            },
            client
          )

          return doc
        })

        return reply.code(201).send({ document: created })
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`Já existe um documento com o código "${code}" nesta obra.`)
        }
        throw err
      }
    }
  )

  app.get<{ Params: { docId: string } }>(
    '/api/documents/:docId',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) {
        throw badRequest('docId inválido.')
      }

      const docRes = await query<{
        id: string
        obra_id: string
        discipline_id: string
        discipline_code: string
        code: string
        title: string
        qr_token: string
        current_revision_id: string | null
        created_at: string
      }>(
        `SELECT d.id, d.obra_id, d.discipline_id, disc.code AS discipline_code,
                d.code, d.title, d.qr_token, d.current_revision_id, d.created_at
         FROM documents d
         JOIN disciplines disc ON disc.id = d.discipline_id
         WHERE d.id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) {
        throw notFound('Documento não encontrado.')
      }

      await resolveObraAccess(user, doc.obra_id, doc.discipline_id)

      const revRes = await query(
        `SELECT r.id, r.document_id, r.rev_label, r.seq_number, r.status, r.file_name,
                r.file_size_bytes, r.file_sha256, r.qr_token, r.uploaded_by,
                u.name AS uploaded_by_name,
                r.uploaded_at, r.approved_at,
                (SELECT COUNT(*)::int FROM annotations a WHERE a.revision_id = r.id AND a.status <> 'resolved') AS open_annotations_count,
                (SELECT au.name
                 FROM revision_approvals ra
                 JOIN users au ON au.id = ra.actor_id
                 WHERE ra.revision_id = r.id AND ra.decision = 'approved'
                 ORDER BY ra.step_order DESC, ra.decided_at DESC NULLS LAST
                 LIMIT 1) AS approved_by_name,
                (SELECT ra.comment
                 FROM revision_approvals ra
                 WHERE ra.revision_id = r.id AND ra.decision = 'rejected'
                 ORDER BY ra.decided_at DESC NULLS LAST
                 LIMIT 1) AS rejection_reason
         FROM revisions r
         LEFT JOIN users u ON u.id = r.uploaded_by
         WHERE r.document_id = $1
         ORDER BY r.seq_number DESC`,
        [docId]
      )

      return { document: doc, revisions: revRes.rows }
    }
  )

  app.post<{ Params: { docId: string } }>(
    '/api/documents/:docId/revisions',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) {
        throw badRequest('docId inválido.')
      }

      const docRes = await query<{
        id: string
        obra_id: string
        discipline_id: string
        code: string
      }>('SELECT id, obra_id, discipline_id, code FROM documents WHERE id = $1', [docId])
      const doc = docRes.rows[0]
      if (!doc) {
        throw notFound('Documento não encontrado.')
      }

      await assertObraRole(user, doc.obra_id, ['admin', 'projetista'], doc.discipline_id)

      const filePart = await request.file()
      if (!filePart) {
        throw badRequest('Envie o arquivo (.dwg, .dxf, .pdf ou .ifc) em multipart/form-data.')
      }

      const stored = await saveCadFileImmutable(filePart.file, filePart.filename)

      const revLabelField = filePart.fields?.rev_label ?? filePart.fields?.revLabel
      const requestedLabel =
        revLabelField && 'value' in revLabelField && typeof revLabelField.value === 'string'
          ? revLabelField.value.trim().toUpperCase()
          : ''

      const addressedField =
        filePart.fields?.addressed_annotation_ids ?? filePart.fields?.addressedAnnotationIds
      const addressedAnnotationIds =
        addressedField && 'value' in addressedField && typeof addressedField.value === 'string'
          ? addressedField.value
              .split(',')
              .map((s) => s.trim())
              .filter((s) => isUuid(s))
          : []

      const revision = await withTransaction(async (client) => {
        // Lock document row to serialize sequential revision numbering
        await client.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [docId])

        const seqRes = await client.query<{ next_seq: number }>(
          'SELECT COALESCE(MAX(seq_number) + 1, 0)::int AS next_seq FROM revisions WHERE document_id = $1',
          [docId]
        )
        const seqNumber = seqRes.rows[0].next_seq
        const revLabel = requestedLabel || formatRevLabel(seqNumber)

        const insertRes = await client.query<{
          id: string
          document_id: string
          rev_label: string
          seq_number: number
          status: string
          file_key: string
          file_name: string
          file_size_bytes: string
          file_sha256: string
          qr_token: string
          uploaded_by: string
          uploaded_at: string
          approved_at: string | null
        }>(
          `INSERT INTO revisions
             (document_id, rev_label, seq_number, status, file_key, file_name, file_size_bytes, file_sha256, uploaded_by)
           VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8)
           RETURNING id, document_id, rev_label, seq_number, status, file_key, file_name,
                     file_size_bytes, file_sha256, qr_token, uploaded_by, uploaded_at, approved_at`,
          [
            docId,
            revLabel,
            seqNumber,
            stored.fileKey,
            stored.fileName,
            stored.fileSizeBytes,
            stored.fileSha256,
            user.id
          ]
        )
        const rev = insertRes.rows[0]

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'REVISION_UPLOADED',
            obraId: doc.obra_id,
            documentId: doc.id,
            revisionId: rev.id,
            metadata: {
              revLabel: rev.rev_label,
              fileName: rev.file_name,
              fileSizeBytes: Number(rev.file_size_bytes),
              fileSha256: rev.file_sha256,
              addressedAnnotationIds
            }
          },
          client
        )

        // Se a nova revisão trata apontamento(s) anterior(es) deste documento, marca-os como resolvidos
        // e sincroniza o cartão Kanban vinculado para a coluna concluído
        if (addressedAnnotationIds.length > 0) {
          const validAnns = await client.query<{ id: string }>(
            `SELECT a.id
             FROM annotations a
             JOIN revisions r_old ON r_old.id = a.revision_id
             WHERE a.id = ANY($1::uuid[]) AND r_old.document_id = $2`,
            [addressedAnnotationIds, doc.id]
          )
          const validIds = validAnns.rows.map((row) => row.id)
          if (validIds.length > 0) {
            await client.query(
              `UPDATE annotations SET status = 'resolved', updated_at = NOW() WHERE id = ANY($1::uuid[])`,
              [validIds]
            )
            const doneColRes = await client.query<{ id: string }>(
              `SELECT id FROM kanban_columns WHERE obra_id = $1 AND slug = 'concluido' LIMIT 1`,
              [doc.obra_id]
            )
            const doneColId = doneColRes.rows[0]?.id
            if (doneColId) {
              await client.query(
                `UPDATE kanban_tasks SET column_id = $1, updated_at = NOW() WHERE annotation_id = ANY($2::uuid[])`,
                [doneColId, validIds]
              )
            }
            await recordAuditLog(
              {
                actorId: user.id,
                action: 'ANNOTATIONS_ADDRESSED_BY_REVISION',
                obraId: doc.obra_id,
                documentId: doc.id,
                revisionId: rev.id,
                metadata: {
                  revLabel: rev.rev_label,
                  addressedAnnotationIds: validIds
                }
              },
              client
            )
          }
        }

        return rev
      })

      // Pré-aquece o cache DWG -> DXF em segundo plano (sem bloquear a resposta HTTP do upload)
      if (
        revision.file_name.toLowerCase().endsWith('.dwg') &&
        Number(revision.file_size_bytes) <= 25 * 1024 * 1024
      ) {
        void resolveRevisionAsAsciiDxf({
          revisionId: revision.id,
          fileKey: revision.file_key,
          fileName: revision.file_name,
          fileSha256: revision.file_sha256,
          fileSizeBytes: Number(revision.file_size_bytes) || 0
        }).catch(() => {})
      }

      return reply.code(201).send({ revision })
    }
  )

  // DELETE /api/revisions/:revId — permite ao projetista excluir rascunho próprio (ou admin) antes de enviar
  app.delete<{ Params: { revId: string } }>(
    '/api/revisions/:revId',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }

      const revRes = await query<{
        id: string
        document_id: string
        rev_label: string
        status: string
        uploaded_by: string
        obra_id: string
        discipline_id: string
      }>(
        `SELECT r.id, r.document_id, r.rev_label, r.status, r.uploaded_by, d.obra_id, d.discipline_id
         FROM revisions r
         JOIN documents d ON d.id = r.document_id
         WHERE r.id = $1`,
        [revId]
      )
      const rev = revRes.rows[0]
      if (!rev) {
        throw notFound('Revisão não encontrada.')
      }

      const access = await assertObraRole(
        user,
        rev.obra_id,
        ['admin', 'projetista'],
        rev.discipline_id
      )

      if (rev.status !== 'draft') {
        throw conflict('Apenas revisões em Rascunho (draft) podem ser excluídas antes do envio.')
      }
      if (access.effectiveRole !== 'admin' && rev.uploaded_by !== user.id) {
        throw conflict('Projetistas só podem excluir rascunhos enviados por eles mesmos.')
      }

      await withTransaction(async (client) => {
        await client.query('DELETE FROM revisions WHERE id = $1', [rev.id])
        await recordAuditLog(
          {
            actorId: user.id,
            action: 'REVISION_DRAFT_DELETED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            metadata: { deletedRevisionId: rev.id, revLabel: rev.rev_label }
          },
          client
        )
      })

      return { ok: true, deletedRevisionId: rev.id }
    }
  )

  const handleDownloadRevision = async (
    request: {
      params: { revId: string }
      query: { mode?: string }
      headers?: Record<string, string | string[] | undefined>
      authUser?: import('../types/domain.js').AuthenticatedUser
    },
    reply: import('fastify').FastifyReply
  ) => {
    const user = requireAuthUser(request as import('fastify').FastifyRequest)
    const { revId } = request.params
    if (!isUuid(revId)) {
      throw badRequest('revId inválido.')
    }

    const revRes = await query<{
      id: string
      document_id: string
      obra_id: string
      discipline_id: string
      rev_label: string
      status: string
      file_key: string
      file_name: string
      file_sha256: string
    }>(
      `SELECT r.id, r.document_id, d.obra_id, d.discipline_id,
              r.rev_label, r.status, r.file_key, r.file_name, r.file_sha256
       FROM revisions r
       JOIN documents d ON d.id = r.document_id
       WHERE r.id = $1`,
      [revId]
    )
    const rev = revRes.rows[0]
    if (!rev) {
      throw notFound('Revisão não encontrada.')
    }

    const access = await resolveObraAccess(user, rev.obra_id, rev.discipline_id)
    if (
      (access.effectiveRole === 'obra' || access.effectiveRole === 'leitor') &&
      (rev.status === 'draft' || rev.status === 'rejected')
    ) {
      throw forbidden('Perfil de campo/leitor só pode acessar revisões liberadas ou em circulação.')
    }

    const etag = `"${rev.file_sha256}"`
    const rawIfNoneMatch = request.headers?.['if-none-match']
    const ifNoneMatch = Array.isArray(rawIfNoneMatch) ? rawIfNoneMatch[0] : rawIfNoneMatch
    reply.header('ETag', etag)
    reply.header('Cache-Control', 'private, max-age=3600, must-revalidate')
    if (ifNoneMatch && ifNoneMatch.trim() === etag) {
      return reply.code(304).send()
    }

    const { stream, sizeBytes } = await openCadFileStream(rev.file_key)
    const isInline = request.query.mode === 'view'

    void recordAuditLog({
      actorId: user.id,
      action: isInline ? 'REVISION_VIEWED' : 'REVISION_DOWNLOADED',
      obraId: rev.obra_id,
      documentId: rev.document_id,
      revisionId: rev.id,
      metadata: {
        revLabel: rev.rev_label,
        status: rev.status,
        fileName: rev.file_name,
        fileSha256: rev.file_sha256
      }
    }).catch(() => {})

    const safeHeaderFileName = sanitizeFilenameForHeader(rev.file_name, 'desenho')
    reply.header('Content-Type', 'application/octet-stream')
    reply.header('Content-Length', String(sizeBytes))
    reply.header('X-File-SHA256', rev.file_sha256)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
    reply.header(
      'Content-Disposition',
      `${isInline ? 'inline' : 'attachment'}; filename="${safeHeaderFileName}"`
    )
    return reply.send(stream)
  }

  app.get<{ Params: { revId: string }; Querystring: { mode?: string } }>(
    '/api/revisions/:revId/download',
    { preHandler: [authenticate] },
    handleDownloadRevision
  )

  app.get<{ Params: { revId: string }; Querystring: { mode?: string } }>(
    '/api/revisions/:revId/file',
    { preHandler: [authenticate] },
    handleDownloadRevision
  )

  // GET /api/revisions/:revId/dxf — converte automaticamente .dwg -> DXF ASCII (com cache por revisão)
  app.get<{ Params: { revId: string } }>(
    '/api/revisions/:revId/dxf',
    {
      preHandler: [authenticate],
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } }
    },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }

      const revRes = await query<{
        id: string
        document_id: string
        obra_id: string
        discipline_id: string
        rev_label: string
        file_key: string
        file_name: string
        file_size_bytes: string
        file_sha256: string
      }>(
        `SELECT r.id, r.document_id, d.obra_id, d.discipline_id,
                r.rev_label, r.file_key, r.file_name, r.file_size_bytes, r.file_sha256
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

      const dxfEtag = `"dxf-v2-${rev.file_sha256}-${rev.file_size_bytes}"`
      reply.header('ETag', dxfEtag)
      reply.header('Cache-Control', 'private, no-cache')
      if (request.headers['if-none-match']?.trim() === dxfEtag) {
        return reply.code(304).send()
      }

      const t0 = performance.now()
      const converted = await resolveRevisionAsAsciiDxf({
        revisionId: rev.id,
        fileKey: rev.file_key,
        fileName: rev.file_name,
        fileSha256: rev.file_sha256,
        fileSizeBytes: Number(rev.file_size_bytes) || 0
      })
      const convertMs = Math.round(performance.now() - t0)

      const dxfName = sanitizeFilenameForHeader(rev.file_name.replace(/\.dwg$/i, '.dxf'), 'desenho.dxf')
      reply.header('Content-Type', 'application/dxf; charset=utf-8')
      reply.header('Content-Length', String(converted.sizeBytes))
      reply.header('X-DWG-Converter', converted.converter)
      reply.header('X-DWG-Cache', converted.cached ? 'hit' : 'miss')
      reply.header('X-Convert-Ms', String(convertMs))
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
      reply.header('Content-Disposition', `inline; filename="${dxfName}"`)
      return reply.send(fs.createReadStream(converted.dxfPath))
    }
  )

  // POST /api/compare/convert-dwg — converte arquivo .dwg avulso em DXF ASCII para comparativo local
  app.post(
    '/api/compare/convert-dwg',
    {
      preHandler: [authenticate],
      config: { rateLimit: { max: 6, timeWindow: '1 minute' } }
    },
    async (request, reply) => {
      requireAuthUser(request)
      if (activeAdHocDwgConversions >= MAX_CONCURRENT_ADHOC_DWG) {
        throw new HttpError(
          429,
          'TOO_MANY_CONVERSIONS',
          'Muitas conversões DWG simultâneas em andamento. Aguarde alguns segundos e tente novamente.'
        )
      }
      const filePart = await request.file()
      if (!filePart) {
        throw badRequest('Envie o arquivo .dwg em multipart/form-data.')
      }
      if (!filePart.filename.toLowerCase().endsWith('.dwg')) {
        throw badRequest('Apenas arquivos .dwg podem ser convertidos nesta rota.')
      }
      const chunks: Buffer[] = []
      let totalSize = 0
      for await (const chunk of filePart.file) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalSize += buf.length
        if (totalSize > MAX_ADHOC_DWG_BYTES) {
          throw badRequest('Arquivo DWG avulso excede o limite de 100 MB para conversão instantânea.')
        }
        chunks.push(buf)
      }
      if (totalSize === 0) {
        throw badRequest('O arquivo DWG enviado está vazio.')
      }
      const dwgBuffer = Buffer.concat(chunks)
      validateFileMagicBytes('.dwg', dwgBuffer)

      activeAdHocDwgConversions += 1
      let converted
      try {
        converted = await convertAdHocDwgBufferToDxf(dwgBuffer)
      } finally {
        activeAdHocDwgConversions = Math.max(0, activeAdHocDwgConversions - 1)
      }

      const dxfName = sanitizeFilenameForHeader(
        filePart.filename.replace(/\.dwg$/i, '.dxf'),
        'comparativo.dxf'
      )

      reply.header('Content-Type', 'application/dxf; charset=utf-8')
      reply.header('Content-Length', String(converted.sizeBytes))
      reply.header('X-DWG-Converter', converted.converter)
      reply.header('X-DWG-Cache', converted.cached ? 'hit' : 'miss')
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
      reply.header('Content-Disposition', `inline; filename="${dxfName}"`)
      return reply.send(fs.createReadStream(converted.dxfPath))
    }
  )

  app.post<{
    Body: {
      baseRevisionId?: string
      targetRevisionId?: string
      format?: string
      summary?: Record<string, unknown>
    }
  }>(
    '/api/revisions/compare-audit',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { baseRevisionId, targetRevisionId, format, summary } = request.body ?? {}

      if (!isUuid(baseRevisionId) || !isUuid(targetRevisionId)) {
        throw badRequest('baseRevisionId e targetRevisionId devem ser UUIDs válidos.')
      }

      const revRes = await query<{
        id: string
        document_id: string
        obra_id: string
        discipline_id: string
        rev_label: string
      }>(
        `SELECT r.id, r.document_id, d.obra_id, d.discipline_id, r.rev_label
         FROM revisions r
         JOIN documents d ON d.id = r.document_id
         WHERE r.id = ANY($1::uuid[])`,
        [[baseRevisionId, targetRevisionId]]
      )

      const baseRev = revRes.rows.find((r) => r.id === baseRevisionId)
      const targetRev = revRes.rows.find((r) => r.id === targetRevisionId)
      if (!baseRev || !targetRev) {
        throw notFound('Uma ou ambas as revisões informadas não foram encontradas.')
      }

      await resolveObraAccess(user, baseRev.obra_id, baseRev.discipline_id)
      await resolveObraAccess(user, targetRev.obra_id, targetRev.discipline_id)
      if (baseRev.obra_id !== targetRev.obra_id) {
        throw forbidden('Não é permitido comparar revisões pertencentes a obras diferentes.')
      }

      const auditId = await recordAuditLog({
        actorId: user.id,
        action: 'REVISION_COMPARED',
        obraId: baseRev.obra_id,
        documentId: baseRev.document_id,
        revisionId: targetRev.id,
        metadata: {
          baseRevisionId: baseRev.id,
          baseRevLabel: baseRev.rev_label,
          targetRevisionId: targetRev.id,
          targetRevLabel: targetRev.rev_label,
          format: format ?? 'unknown',
          summary: summary ?? {}
        }
      })

      return reply.code(201).send({ ok: true, auditId })
    }
  )
}
