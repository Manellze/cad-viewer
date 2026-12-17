import type { FastifyInstance } from 'fastify'
import { query, withTransaction } from '../db/pool.js'
import { authenticate, requireAuthUser, resolveObraAccess } from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import {
  deleteStoredCadFile,
  openCadFileStream,
  sanitizeFilenameForHeader,
  saveMarkupFileImmutable
} from '../services/storageService.js'
import { badRequest, forbidden, notFound } from '../utils/httpError.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isUuid(value: string): boolean {
  return UUID_RE.test(value)
}

type MarkupKind = 'pin' | 'line' | 'arrow' | 'callout'

interface MarkupInputItem {
  id?: string
  kind: MarkupKind
  label?: string
  color?: string
  x1: number
  y1: number
  x2?: number | null
  y2?: number | null
  strokeWidth?: number
}

const VALID_KINDS = new Set<MarkupKind>(['pin', 'line', 'arrow', 'callout'])

function clamp01(value: unknown, fieldName: string): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) {
    throw badRequest(`Coordenada ${fieldName} inválida.`)
  }
  return Math.max(0, Math.min(1, n))
}

function ensureCanEditMarkups(effectiveRole: string): void {
  if (effectiveRole === 'leitor') {
    throw forbidden('Perfil Leitor possui apenas acesso de visualização às marcações.')
  }
}

export async function planMarkupsRoutes(app: FastifyInstance): Promise<void> {
  // Lista documentos de marcação (imagem / PDF) da obra
  app.get<{ Params: { obraId: string } }>(
    '/api/obras/:obraId/markup-docs',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) throw badRequest('obraId inválido.')

      await resolveObraAccess(user, obraId)

      const res = await query<{
        id: string
        obra_id: string
        title: string
        file_name: string
        mime_type: string
        file_size_bytes: string
        page_count: number
        created_by: string | null
        created_by_name: string | null
        created_at: string
        updated_at: string
        markups_count: string
      }>(
        `SELECT d.id, d.obra_id, d.title, d.file_name, d.mime_type, d.file_size_bytes,
                d.page_count, d.created_by, u.name AS created_by_name,
                d.created_at, d.updated_at,
                (SELECT COUNT(*) FROM plan_markups m WHERE m.markup_doc_id = d.id)::text AS markups_count
         FROM plan_markup_documents d
         LEFT JOIN users u ON u.id = d.created_by
         WHERE d.obra_id = $1
         ORDER BY d.updated_at DESC`,
        [obraId]
      )

      return {
        documents: res.rows.map((row) => ({
          id: row.id,
          obraId: row.obra_id,
          title: row.title,
          fileName: row.file_name,
          mimeType: row.mime_type,
          fileSizeBytes: Number(row.file_size_bytes),
          pageCount: row.page_count,
          createdBy: row.created_by,
          createdByName: row.created_by_name,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          markupsCount: Number(row.markups_count)
        }))
      }
    }
  )

  // Upload multipart de imagem (.png, .jpg, .webp) ou .pdf para o Editor de Marcações
  app.post<{ Params: { obraId: string } }>(
    '/api/obras/:obraId/markup-docs',
    { preHandler: authenticate },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) throw badRequest('obraId inválido.')

      const access = await resolveObraAccess(user, obraId)
      ensureCanEditMarkups(access.effectiveRole)

      const filePart = await request.file()
      if (!filePart) {
        throw badRequest('Envie um arquivo (.png, .jpg, .webp ou .pdf) no campo "file".')
      }

      const fields = filePart.fields as Record<string, { value?: unknown } | undefined>
      const rawTitle =
        typeof fields?.title?.value === 'string' ? fields.title.value.trim().slice(0, 240) : ''
      const rawPageCount =
        typeof fields?.pageCount?.value === 'string' ? Number.parseInt(fields.pageCount.value, 10) : 1
      const pageCount =
        Number.isFinite(rawPageCount) && rawPageCount >= 1 ? Math.min(rawPageCount, 500) : 1

      const stored = await saveMarkupFileImmutable(filePart.file, filePart.filename)
      const title = rawTitle || stored.fileName.replace(/\.[^.]+$/, '')

      const inserted = await query<{
        id: string
        obra_id: string
        title: string
        file_name: string
        mime_type: string
        file_size_bytes: string
        page_count: number
        created_by: string | null
        created_at: string
        updated_at: string
      }>(
        `INSERT INTO plan_markup_documents
           (obra_id, title, file_name, mime_type, file_key, file_size_bytes, file_sha256, page_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, obra_id, title, file_name, mime_type, file_size_bytes, page_count, created_by, created_at, updated_at`,
        [
          obraId,
          title,
          stored.fileName,
          stored.mimeType,
          stored.fileKey,
          stored.fileSizeBytes,
          stored.fileSha256,
          pageCount,
          user.id
        ]
      )

      const doc = inserted.rows[0]
      void recordAuditLog({
        actorId: user.id,
        action: 'MARKUP_DOC_CREATED',
        obraId,
        metadata: { markupDocId: doc.id, title: doc.title, fileName: doc.file_name }
      }).catch(() => {})

      return reply.code(201).send({
        document: {
          id: doc.id,
          obraId: doc.obra_id,
          title: doc.title,
          fileName: doc.file_name,
          mimeType: doc.mime_type,
          fileSizeBytes: Number(doc.file_size_bytes),
          pageCount: doc.page_count,
          createdBy: doc.created_by,
          createdByName: user.name,
          createdAt: doc.created_at,
          updatedAt: doc.updated_at,
          markupsCount: 0
        }
      })
    }
  )

  // Download / visualização do arquivo base (imagem ou PDF) com ETag/304
  app.get<{ Params: { docId: string } }>(
    '/api/markup-docs/:docId/file',
    { preHandler: authenticate },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{
        id: string
        obra_id: string
        file_key: string
        file_name: string
        mime_type: string
        file_sha256: string
      }>(
        `SELECT id, obra_id, file_key, file_name, mime_type, file_sha256
         FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')

      await resolveObraAccess(user, doc.obra_id)

      const etag = `"markup-${doc.file_sha256 || doc.id}"`
      const ifNoneMatch = request.headers['if-none-match']
      reply.header('ETag', etag)
      reply.header('Cache-Control', 'private, no-cache')
      if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === etag) {
        return reply.code(304).send()
      }

      const { stream, sizeBytes } = await openCadFileStream(doc.file_key)
      const safeHeaderFileName = sanitizeFilenameForHeader(doc.file_name, 'planta')
      reply.header('Content-Type', doc.mime_type || 'application/octet-stream')
      reply.header('Content-Length', String(sizeBytes))
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
      reply.header('Content-Disposition', `inline; filename="${safeHeaderFileName}"`)
      return reply.send(stream)
    }
  )

  // Excluir documento de marcação (admin ou criador)
  app.delete<{ Params: { docId: string } }>(
    '/api/markup-docs/:docId',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{
        id: string
        obra_id: string
        file_key: string
        title: string
        created_by: string | null
      }>(
        `SELECT id, obra_id, file_key, title, created_by FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')

      const access = await resolveObraAccess(user, doc.obra_id)
      ensureCanEditMarkups(access.effectiveRole)
      if (user.role !== 'admin' && doc.created_by !== user.id) {
        throw forbidden('Apenas o administrador ou o criador pode excluir este arquivo de marcação.')
      }

      await query(`DELETE FROM plan_markup_documents WHERE id = $1`, [docId])
      await deleteStoredCadFile(doc.file_key)

      void recordAuditLog({
        actorId: user.id,
        action: 'MARKUP_DOC_DELETED',
        obraId: doc.obra_id,
        metadata: { markupDocId: doc.id, title: doc.title }
      }).catch(() => {})

      return { deleted: true, id: docId }
    }
  )

  // Lista todas as marcações normalizadas (0..1) do documento
  app.get<{ Params: { docId: string }; Querystring: { page?: string } }>(
    '/api/markup-docs/:docId/markups',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{ id: string; obra_id: string }>(
        `SELECT id, obra_id FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')

      await resolveObraAccess(user, doc.obra_id)

      const pageNum = request.query.page ? Number.parseInt(request.query.page, 10) : null
      const params: unknown[] = [docId]
      const pageClause =
        pageNum && Number.isFinite(pageNum) && pageNum >= 1
          ? (params.push(pageNum), ' AND page_number = $2')
          : ''

      const res = await query<{
        id: string
        markup_doc_id: string
        page_number: number
        kind: MarkupKind
        label: string
        color: string
        x1: number
        y1: number
        x2: number | null
        y2: number | null
        stroke_width: number
        created_at: string
        updated_at: string
      }>(
        `SELECT id, markup_doc_id, page_number, kind, label, color,
                x1, y1, x2, y2, stroke_width, created_at, updated_at
         FROM plan_markups
         WHERE markup_doc_id = $1${pageClause}
         ORDER BY page_number ASC, created_at ASC`,
        params
      )

      return {
        markups: res.rows.map((m) => ({
          id: m.id,
          markupDocId: m.markup_doc_id,
          pageNumber: m.page_number,
          kind: m.kind,
          label: m.label,
          color: m.color,
          x1: m.x1,
          y1: m.y1,
          x2: m.x2,
          y2: m.y2,
          strokeWidth: m.stroke_width,
          createdAt: m.created_at,
          updatedAt: m.updated_at
        }))
      }
    }
  )

  // Salva/substitui atomicamente as marcações de uma página no PostgreSQL
  app.put<{
    Params: { docId: string }
    Body: { pageNumber?: number; markups?: MarkupInputItem[] }
  }>(
    '/api/markup-docs/:docId/markups',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{ id: string; obra_id: string; title: string }>(
        `SELECT id, obra_id, title FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')

      const access = await resolveObraAccess(user, doc.obra_id)
      ensureCanEditMarkups(access.effectiveRole)

      const pageNumber = Number.isInteger(request.body?.pageNumber) && (request.body?.pageNumber ?? 0) >= 1
        ? request.body.pageNumber!
        : 1
      const incoming = Array.isArray(request.body?.markups) ? request.body.markups : []
      if (incoming.length > 500) {
        throw badRequest('Limite máximo de 500 marcações por página excedido.')
      }

      const normalized = incoming.map((item) => {
        if (!item || !VALID_KINDS.has(item.kind)) {
          throw badRequest('Tipo de marcação inválido (use pin, line, arrow ou callout).')
        }
        const x1 = clamp01(item.x1, 'x1')
        const y1 = clamp01(item.y1, 'y1')
        const hasEnd = item.kind !== 'pin'
        const x2 = hasEnd ? clamp01(item.x2 ?? x1, 'x2') : null
        const y2 = hasEnd ? clamp01(item.y2 ?? y1, 'y2') : null
        const label = String(item.label ?? '').trim().slice(0, 160)
        const color =
          typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color.trim())
            ? item.color.trim()
            : '#ef4444'
        const rawWidth = Number(item.strokeWidth ?? 2.5)
        const strokeWidth = Number.isFinite(rawWidth) ? Math.max(1, Math.min(14, rawWidth)) : 2.5
        return { kind: item.kind, label, color, x1, y1, x2, y2, strokeWidth }
      })

      const saved = await withTransaction(async (client) => {
        await client.query(
          `DELETE FROM plan_markups WHERE markup_doc_id = $1 AND page_number = $2`,
          [docId, pageNumber]
        )

        const rows: Array<{
          id: string
          markup_doc_id: string
          page_number: number
          kind: MarkupKind
          label: string
          color: string
          x1: number
          y1: number
          x2: number | null
          y2: number | null
          stroke_width: number
          created_at: string
          updated_at: string
        }> = []

        for (const item of normalized) {
          const ins = await client.query<{
            id: string
            markup_doc_id: string
            page_number: number
            kind: MarkupKind
            label: string
            color: string
            x1: number
            y1: number
            x2: number | null
            y2: number | null
            stroke_width: number
            created_at: string
            updated_at: string
          }>(
            `INSERT INTO plan_markups
               (markup_doc_id, page_number, kind, label, color, x1, y1, x2, y2, stroke_width, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING id, markup_doc_id, page_number, kind, label, color, x1, y1, x2, y2, stroke_width, created_at, updated_at`,
            [
              docId,
              pageNumber,
              item.kind,
              item.label,
              item.color,
              item.x1,
              item.y1,
              item.x2,
              item.y2,
              item.strokeWidth,
              user.id
            ]
          )
          rows.push(ins.rows[0])
        }

        await client.query(
          `UPDATE plan_markup_documents SET updated_at = NOW(), page_count = GREATEST(page_count, $2) WHERE id = $1`,
          [docId, pageNumber]
        )

        // Limpa rascunho pendente do usuário ao consolidar definitivamente
        await client.query(
          `DELETE FROM plan_markup_drafts WHERE markup_doc_id = $1 AND user_id = $2 AND page_number = $3`,
          [docId, user.id, pageNumber]
        )

        return rows
      })

      void recordAuditLog({
        actorId: user.id,
        action: 'MARKUPS_SAVED',
        obraId: doc.obra_id,
        metadata: { markupDocId: doc.id, title: doc.title, pageNumber, count: saved.length }
      }).catch(() => {})

      return {
        pageNumber,
        updatedAt: new Date().toISOString(),
        markups: saved.map((m) => ({
          id: m.id,
          markupDocId: m.markup_doc_id,
          pageNumber: m.page_number,
          kind: m.kind,
          label: m.label,
          color: m.color,
          x1: m.x1,
          y1: m.y1,
          x2: m.x2,
          y2: m.y2,
          strokeWidth: m.stroke_width,
          createdAt: m.created_at,
          updatedAt: m.updated_at
        }))
      }
    }
  )

  // Consulta rascunho em andamento do usuário para o documento/página
  app.get<{ Params: { docId: string }; Querystring: { page?: string } }>(
    '/api/markup-docs/:docId/draft',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{ id: string; obra_id: string }>(
        `SELECT id, obra_id FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')
      await resolveObraAccess(user, doc.obra_id)

      const pageNumber = request.query.page ? Math.max(1, Number.parseInt(request.query.page, 10) || 1) : 1
      const draftRes = await query<{
        page_number: number
        payload_json: unknown
        updated_at: string
      }>(
        `SELECT page_number, payload_json, updated_at
         FROM plan_markup_drafts
         WHERE markup_doc_id = $1 AND user_id = $2 AND page_number = $3`,
        [docId, user.id, pageNumber]
      )
      const row = draftRes.rows[0]
      if (!row) {
        return { draft: null }
      }
      return {
        draft: {
          pageNumber: row.page_number,
          markups: Array.isArray(row.payload_json) ? row.payload_json : [],
          updatedAt: row.updated_at
        }
      }
    }
  )

  // Salva rascunho em andamento no PostgreSQL sem sobrescrever a versão consolidada
  app.put<{
    Params: { docId: string }
    Body: { pageNumber?: number; markups?: MarkupInputItem[] }
  }>(
    '/api/markup-docs/:docId/draft',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{ id: string; obra_id: string }>(
        `SELECT id, obra_id FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')

      const access = await resolveObraAccess(user, doc.obra_id)
      ensureCanEditMarkups(access.effectiveRole)

      const pageNumber =
        Number.isInteger(request.body?.pageNumber) && (request.body?.pageNumber ?? 0) >= 1
          ? request.body.pageNumber!
          : 1
      const incoming = Array.isArray(request.body?.markups) ? request.body.markups : []
      if (incoming.length > 500) {
        throw badRequest('Limite máximo de 500 marcações no rascunho excedido.')
      }

      const normalized = incoming.map((item) => {
        if (!item || !VALID_KINDS.has(item.kind)) {
          throw badRequest('Tipo de marcação inválido no rascunho.')
        }
        const x1 = clamp01(item.x1, 'x1')
        const y1 = clamp01(item.y1, 'y1')
        const hasEnd = item.kind !== 'pin'
        return {
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : undefined,
          pageNumber,
          kind: item.kind,
          label: String(item.label ?? '').trim().slice(0, 160),
          color:
            typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color.trim())
              ? item.color.trim()
              : '#ef4444',
          x1,
          y1,
          x2: hasEnd ? clamp01(item.x2 ?? x1, 'x2') : null,
          y2: hasEnd ? clamp01(item.y2 ?? y1, 'y2') : null,
          strokeWidth: Math.max(1, Math.min(14, Number(item.strokeWidth ?? 2.5) || 2.5))
        }
      })

      const upserted = await query<{ updated_at: string }>(
        `INSERT INTO plan_markup_drafts (markup_doc_id, user_id, page_number, payload_json, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (markup_doc_id, user_id, page_number)
         DO UPDATE SET payload_json = EXCLUDED.payload_json, updated_at = NOW()
         RETURNING updated_at`,
        [docId, user.id, pageNumber, JSON.stringify(normalized)]
      )

      return {
        saved: true,
        pageNumber,
        updatedAt: upserted.rows[0]?.updated_at ?? new Date().toISOString()
      }
    }
  )

  // Descarta rascunho em andamento do usuário para a página
  app.delete<{ Params: { docId: string }; Querystring: { page?: string } }>(
    '/api/markup-docs/:docId/draft',
    { preHandler: authenticate },
    async (request) => {
      const user = requireAuthUser(request)
      const { docId } = request.params
      if (!isUuid(docId)) throw badRequest('docId inválido.')

      const docRes = await query<{ id: string; obra_id: string }>(
        `SELECT id, obra_id FROM plan_markup_documents WHERE id = $1`,
        [docId]
      )
      const doc = docRes.rows[0]
      if (!doc) throw notFound('Documento de marcação não encontrado.')
      await resolveObraAccess(user, doc.obra_id)

      const pageNumber = request.query.page ? Math.max(1, Number.parseInt(request.query.page, 10) || 1) : 1
      await query(
        `DELETE FROM plan_markup_drafts WHERE markup_doc_id = $1 AND user_id = $2 AND page_number = $3`,
        [docId, user.id, pageNumber]
      )
      return { discarded: true, pageNumber }
    }
  )
}
