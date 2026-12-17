import type { FastifyInstance } from 'fastify'
import { config } from '../config/env.js'
import { query, withTransaction } from '../db/pool.js'
import {
  assertObraRole,
  authenticate,
  requireAuthUser,
  resolveObraAccess
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import { isUuid, type RevisionStatus } from '../types/domain.js'
import { badRequest, notFound } from '../utils/httpError.js'

interface CreateDistributionBody {
  disciplineId?: string | null
  recipientName?: string
  recipientEmail?: string
  roleLabel?: string | null
  notifyOnObsolete?: boolean
  active?: boolean
}

interface PlotEmissionBody {
  copiesCount?: number
  notes?: string | null
}

export async function plotQrRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { obraId: string } }>(
    '/api/obras/:obraId/distribution',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }

      await resolveObraAccess(user, obraId)

      const res = await query(
        `SELECT dl.id, dl.obra_id, dl.discipline_id, disc.code AS discipline_code,
                dl.recipient_name, dl.recipient_email, dl.role_label,
                dl.notify_on_obsolete, dl.active
         FROM distribution_lists dl
         LEFT JOIN disciplines disc ON disc.id = dl.discipline_id
         WHERE dl.obra_id = $1
         ORDER BY dl.recipient_name ASC`,
        [obraId]
      )

      return { distribution: res.rows }
    }
  )

  app.post<{ Params: { obraId: string }; Body: CreateDistributionBody }>(
    '/api/obras/:obraId/distribution',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { obraId } = request.params
      const disciplineId = request.body?.disciplineId ?? null
      const recipientName = request.body?.recipientName?.trim() ?? ''
      const recipientEmail = request.body?.recipientEmail?.trim().toLowerCase() ?? ''
      const roleLabel = request.body?.roleLabel?.trim() ?? null
      const notifyOnObsolete = request.body?.notifyOnObsolete ?? true
      const active = request.body?.active ?? true

      if (!isUuid(obraId)) {
        throw badRequest('obraId inválido.')
      }
      if (disciplineId !== null && !isUuid(disciplineId)) {
        throw badRequest('disciplineId inválido.')
      }
      if (!recipientName || !recipientEmail || !recipientEmail.includes('@')) {
        throw badRequest('Informe recipientName e um recipientEmail válido.')
      }

      await assertObraRole(user, obraId, ['admin'])

      const res = await query<{ id: string }>(
        `INSERT INTO distribution_lists
           (obra_id, discipline_id, recipient_name, recipient_email, role_label, notify_on_obsolete, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, obra_id, discipline_id, recipient_name, recipient_email, role_label, notify_on_obsolete, active`,
        [obraId, disciplineId, recipientName, recipientEmail, roleLabel, notifyOnObsolete, active]
      )

      await recordAuditLog({
        actorId: user.id,
        action: 'DISTRIBUTION_RECIPIENT_ADDED',
        obraId,
        metadata: {
          distributionId: res.rows[0].id,
          recipientEmail,
          disciplineId,
          notifyOnObsolete
        }
      })

      return reply.code(201).send({ recipient: res.rows[0] })
    }
  )

  app.post<{ Params: { revId: string }; Body: PlotEmissionBody }>(
    '/api/revisions/:revId/plot',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      const copiesCount = request.body?.copiesCount ?? 1
      const notes = request.body?.notes?.trim() ?? null

      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }
      if (!Number.isInteger(copiesCount) || copiesCount <= 0) {
        throw badRequest('copiesCount deve ser um número inteiro maior que zero.')
      }

      const revRes = await query<{
        id: string
        document_id: string
        rev_label: string
        status: RevisionStatus
        qr_token: string
        obra_id: string
        discipline_id: string
      }>(
        `SELECT r.id, r.document_id, r.rev_label, r.status, r.qr_token, d.obra_id, d.discipline_id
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
        ['admin', 'aprovador'],
        rev.discipline_id
      )

      if (rev.status !== 'approved') {
        throw badRequest(
          `Plotagem e emissão de QR Code oficial são permitidas apenas para revisões Vigentes (status atual: ${rev.status}).`
        )
      }

      const qrPayloadUrl = `${config.appBaseUrl}/api/qr/${rev.qr_token}`

      const emission = await withTransaction(async (client) => {
        const ins = await client.query(
          `INSERT INTO plot_emissions (revision_id, issued_by, copies_count, notes, qr_payload_url)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, revision_id, issued_by, copies_count, notes, qr_payload_url, issued_at`,
          [rev.id, user.id, copiesCount, notes, qrPayloadUrl]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'PLOT_EMITTED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            revisionId: rev.id,
            metadata: {
              revLabel: rev.rev_label,
              revisionStatus: rev.status,
              copiesCount,
              qrPayloadUrl
            }
          },
          client
        )

        return ins.rows[0]
      })

      return reply.code(201).send({ emission })
    }
  )

  /**
   * Consulta pública (ou autenticada) de status via QR Code de prancha plotada.
   * Aceita tanto o qr_token da revisão quanto o qr_token do documento e registra QR_CHECKED.
   */
  app.get<{ Params: { token: string } }>(
    '/api/qr/:token',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request) => {
    const token = request.params.token?.trim() ?? ''
    if (!token || token.length < 8) {
      throw badRequest('Token QR inválido.')
    }

    // Autenticação opcional para registrar actor_id caso o usuário esteja logado
    let actorId: string | null = null
    try {
      await authenticate(request, {} as never)
      actorId = request.authUser?.id ?? null
    } catch {
      actorId = null
    }

    // 1. Tenta localizar pelo qr_token de uma revisão específica
    const revRes = await query<{
      revision_id: string
      rev_label: string
      rev_status: RevisionStatus
      approved_at: string | null
      file_name: string
      file_sha256: string
      document_id: string
      document_code: string
      document_title: string
      current_revision_id: string | null
      current_rev_label: string | null
      current_rev_status: RevisionStatus | null
      current_approved_at: string | null
      obra_id: string
      obra_code: string
      obra_name: string
      discipline_code: string
    }>(
      `SELECT r.id AS revision_id, r.rev_label, r.status AS rev_status, r.approved_at,
              r.file_name, r.file_sha256,
              d.id AS document_id, d.code AS document_code, d.title AS document_title,
              d.current_revision_id,
              cr.rev_label AS current_rev_label, cr.status AS current_rev_status, cr.approved_at AS current_approved_at,
              o.id AS obra_id, o.code AS obra_code, o.name AS obra_name,
              disc.code AS discipline_code
       FROM revisions r
       JOIN documents d ON d.id = r.document_id
       JOIN obras o ON o.id = d.obra_id
       JOIN disciplines disc ON disc.id = d.discipline_id
       LEFT JOIN revisions cr ON cr.id = d.current_revision_id
       WHERE r.qr_token = $1`,
      [token]
    )

    const revRow = revRes.rows[0]
    if (revRow) {
      const isCurrent =
        revRow.rev_status === 'approved' && revRow.current_revision_id === revRow.revision_id
      const isObsolete = revRow.rev_status === 'obsolete'
      const statusLabel = isCurrent
        ? 'VIGENTE'
        : isObsolete
          ? 'OBSOLETA'
          : revRow.rev_status.toUpperCase()

      await recordAuditLog({
        actorId,
        action: 'QR_CHECKED',
        obraId: revRow.obra_id,
        documentId: revRow.document_id,
        revisionId: revRow.revision_id,
        metadata: {
          tokenType: 'revision',
          checkedRevLabel: revRow.rev_label,
          checkedStatus: revRow.rev_status,
          isCurrent,
          currentRevLabel: revRow.current_rev_label,
          ip: request.ip
        }
      })

      return {
        valid: isCurrent,
        status: statusLabel,
        isCurrent,
        isObsolete,
        message: isCurrent
          ? `Revisão ${revRow.rev_label} está VIGENTE para execução em obra.`
          : isObsolete
            ? `ATENÇÃO: Revisão ${revRow.rev_label} está OBSOLETA. Utilize a revisão vigente ${revRow.current_rev_label ?? '—'}.`
            : `Revisão ${revRow.rev_label} está em status "${revRow.rev_status}" (não liberada como vigente).`,
        obra: {
          id: revRow.obra_id,
          code: revRow.obra_code,
          name: revRow.obra_name
        },
        document: {
          id: revRow.document_id,
          code: revRow.document_code,
          title: revRow.document_title,
          disciplineCode: revRow.discipline_code
        },
        checkedRevision: {
          id: revRow.revision_id,
          revLabel: revRow.rev_label,
          status: revRow.rev_status,
          fileName: revRow.file_name,
          fileSha256: revRow.file_sha256,
          approvedAt: revRow.approved_at
        },
        currentRevision: revRow.current_revision_id
          ? {
              id: revRow.current_revision_id,
              revLabel: revRow.current_rev_label,
              status: revRow.current_rev_status,
              approvedAt: revRow.current_approved_at
            }
          : null
      }
    }

    // 2. Fallback: qr_token do documento
    const docRes = await query<{
      document_id: string
      document_code: string
      document_title: string
      current_revision_id: string | null
      current_rev_label: string | null
      current_rev_status: RevisionStatus | null
      current_approved_at: string | null
      obra_id: string
      obra_code: string
      obra_name: string
      discipline_code: string
    }>(
      `SELECT d.id AS document_id, d.code AS document_code, d.title AS document_title,
              d.current_revision_id,
              cr.rev_label AS current_rev_label, cr.status AS current_rev_status, cr.approved_at AS current_approved_at,
              o.id AS obra_id, o.code AS obra_code, o.name AS obra_name,
              disc.code AS discipline_code
       FROM documents d
       JOIN obras o ON o.id = d.obra_id
       JOIN disciplines disc ON disc.id = d.discipline_id
       LEFT JOIN revisions cr ON cr.id = d.current_revision_id
       WHERE d.qr_token = $1`,
      [token]
    )

    const docRow = docRes.rows[0]
    if (!docRow) {
      throw notFound('QR Code não encontrado.')
    }

    await recordAuditLog({
      actorId,
      action: 'QR_CHECKED',
      obraId: docRow.obra_id,
      documentId: docRow.document_id,
      revisionId: docRow.current_revision_id,
      metadata: {
        tokenType: 'document',
        currentRevLabel: docRow.current_rev_label,
        ip: request.ip
      }
    })

    return {
      valid: docRow.current_revision_id !== null,
      status: docRow.current_revision_id ? 'VIGENTE' : 'SEM_REVISAO_VIGENTE',
      isCurrent: docRow.current_revision_id !== null,
      isObsolete: false,
      obra: {
        id: docRow.obra_id,
        code: docRow.obra_code,
        name: docRow.obra_name
      },
      document: {
        id: docRow.document_id,
        code: docRow.document_code,
        title: docRow.document_title,
        disciplineCode: docRow.discipline_code
      },
      currentRevision: docRow.current_revision_id
        ? {
            id: docRow.current_revision_id,
            revLabel: docRow.current_rev_label,
            status: docRow.current_rev_status,
            approvedAt: docRow.current_approved_at
          }
        : null
    }
    }
  )
}
