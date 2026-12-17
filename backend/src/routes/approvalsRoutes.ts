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
import { notificationService } from '../services/notificationService.js'
import { isUuid, type RevisionStatus, type UserRole } from '../types/domain.js'
import { badRequest, conflict, forbidden, notFound } from '../utils/httpError.js'

interface DecisionBody {
  comment?: string
}

export async function approvalsRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { revId: string } }>(
    '/api/revisions/:revId/submit',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }

      const result = await withTransaction(async (client) => {
        const revRes = await client.query<{
          id: string
          document_id: string
          rev_label: string
          status: RevisionStatus
          obra_id: string
          discipline_id: string
        }>(
          `SELECT r.id, r.document_id, r.rev_label, r.status, d.obra_id, d.discipline_id
           FROM revisions r
           JOIN documents d ON d.id = r.document_id
           WHERE r.id = $1
           FOR UPDATE OF r`,
          [revId]
        )
        const rev = revRes.rows[0]
        if (!rev) {
          throw notFound('Revisão não encontrada.')
        }

        await assertObraRole(user, rev.obra_id, ['admin', 'projetista'], rev.discipline_id)

        if (rev.status !== 'draft' && rev.status !== 'rejected') {
          throw conflict(
            `Apenas revisões em "draft" ou "rejected" podem ser submetidas (status atual: ${rev.status}).`
          )
        }

        // Verifica se a pasta da obra configura 1 etapa (direta) ou 2 etapas (verificador -> aprovador)
        const folderRuleRes = await client.query<{ approval_mode: 'one_step' | 'two_step' }>(
          `SELECT approval_mode
           FROM obra_folders
           WHERE obra_id = $1 AND discipline_id = $2
           LIMIT 1`,
          [rev.obra_id, rev.discipline_id]
        )
        const folderApprovalMode = folderRuleRes.rows[0]?.approval_mode

        // Busca alçadas específicas do documento; se não houver, usa regra da pasta ou padrão da disciplina
        let stepsRes = await client.query<{ step_order: number; required_role: UserRole }>(
          `SELECT step_order, required_role
           FROM approval_steps
           WHERE document_id = $1
           ORDER BY step_order ASC`,
          [rev.document_id]
        )
        if (stepsRes.rowCount === 0 && !folderApprovalMode) {
          stepsRes = await client.query<{ step_order: number; required_role: UserRole }>(
            `SELECT step_order, required_role
             FROM approval_steps
             WHERE discipline_id = $1
             ORDER BY step_order ASC`,
            [rev.discipline_id]
          )
        }

        const steps =
          stepsRes.rows.length > 0
            ? stepsRes.rows
            : folderApprovalMode === 'one_step'
              ? [{ step_order: 1, required_role: 'aprovador' as UserRole }]
              : [
                  { step_order: 1, required_role: 'verificador' as UserRole },
                  { step_order: 2, required_role: 'aprovador' as UserRole }
                ]

        await client.query('DELETE FROM revision_approvals WHERE revision_id = $1', [rev.id])

        const insertedSteps = []
        for (const step of steps) {
          const ins = await client.query(
            `INSERT INTO revision_approvals (revision_id, step_order, required_role, decision)
             VALUES ($1, $2, $3, 'pending')
             RETURNING id, revision_id, step_order, required_role, decision`,
            [rev.id, step.step_order, step.required_role]
          )
          insertedSteps.push(ins.rows[0])
        }

        await client.query(`UPDATE revisions SET status = 'in_review' WHERE id = $1`, [rev.id])

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'REVISION_SUBMITTED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            revisionId: rev.id,
            metadata: {
              revLabel: rev.rev_label,
              stepsCount: insertedSteps.length
            }
          },
          client
        )

        return {
          revisionId: rev.id,
          status: 'in_review' as const,
          steps: insertedSteps,
          obraId: rev.obra_id,
          documentId: rev.document_id,
          disciplineId: rev.discipline_id,
          revLabel: rev.rev_label,
          firstRequiredRole: insertedSteps[0]?.required_role ?? 'aprovador'
        }
      })

      // Disparo assíncrono de notificação SMTP aos engenheiros responsáveis (sem bloquear a resposta HTTP)
      void (async () => {
        try {
          const metaRes = await query<{
            obra_code: string
            obra_name: string
            document_code: string
            document_title: string
            folder_name: string
            verifier_user_id: string | null
            approver_user_id: string | null
          }>(
            `SELECT o.code AS obra_code, o.name AS obra_name,
                    d.code AS document_code, d.title AS document_title,
                    COALESCE(f.name, disc.name) AS folder_name,
                    f.verifier_user_id, f.approver_user_id
             FROM documents d
             JOIN obras o ON o.id = d.obra_id
             JOIN disciplines disc ON disc.id = d.discipline_id
             LEFT JOIN obra_folders f ON f.obra_id = d.obra_id AND f.discipline_id = d.discipline_id
             WHERE d.id = $1
             LIMIT 1`,
            [result.documentId]
          )
          const meta = metaRes.rows[0]
          if (!meta) return

          const specificIds = [meta.verifier_user_id, meta.approver_user_id].filter(
            (id): id is string => Boolean(id) && id !== user.id
          )

          const recipientsRes = await query<{ id: string; name: string; email: string }>(
            `SELECT DISTINCT u.id, u.name, u.email
             FROM users u
             LEFT JOIN obra_memberships m ON m.user_id = u.id AND m.obra_id = $1
             WHERE u.is_active = TRUE
               AND u.id <> $2
               AND (
                 u.id = ANY($3::uuid[])
                 OR (m.id IS NOT NULL AND COALESCE(m.role_override, u.role) = $4)
               )`,
            [result.obraId, user.id, specificIds, result.firstRequiredRole]
          )

          if (recipientsRes.rows.length > 0) {
            await notificationService.notifyRevisionSubmitted({
              recipients: recipientsRes.rows.map((r) => ({ name: r.name, email: r.email })),
              submitterName: user.name,
              obraId: result.obraId,
              obraCode: meta.obra_code,
              obraName: meta.obra_name,
              folderName: meta.folder_name,
              documentId: result.documentId,
              documentCode: meta.document_code,
              documentTitle: meta.document_title,
              revisionId: result.revisionId,
              revLabel: result.revLabel
            })
          }
        } catch (err) {
          console.error('[notification] Erro assíncrono ao notificar envio para validação:', err)
        }
      })()

      return {
        revisionId: result.revisionId,
        status: result.status,
        steps: result.steps
      }
    }
  )

  app.get('/api/approvals/queue', { preHandler: [authenticate] }, async (request) => {
    const user = requireAuthUser(request)

    if (user.role === 'admin') {
      const res = await query(
        `WITH next_steps AS (
           SELECT revision_id, MIN(step_order) AS next_step_order
           FROM revision_approvals
           WHERE decision = 'pending'
           GROUP BY revision_id
         )
         SELECT ra.id AS approval_id, ra.revision_id, ra.step_order, ra.required_role,
                r.rev_label, r.file_name, r.uploaded_at,
                d.id AS document_id, d.code AS document_code, d.title AS document_title,
                o.id AS obra_id, o.code AS obra_code, o.name AS obra_name,
                disc.code AS discipline_code,
                (SELECT prev.id FROM revisions prev
                 WHERE prev.document_id = d.id AND prev.id <> r.id
                   AND prev.seq_number < r.seq_number
                 ORDER BY (prev.status = 'approved') DESC, prev.seq_number DESC LIMIT 1) AS previous_revision_id,
                (SELECT prev.rev_label FROM revisions prev
                 WHERE prev.document_id = d.id AND prev.id <> r.id
                   AND prev.seq_number < r.seq_number
                 ORDER BY (prev.status = 'approved') DESC, prev.seq_number DESC LIMIT 1) AS previous_rev_label
         FROM revision_approvals ra
         JOIN next_steps ns
           ON ns.revision_id = ra.revision_id AND ns.next_step_order = ra.step_order
         JOIN revisions r ON r.id = ra.revision_id
         JOIN documents d ON d.id = r.document_id
         JOIN obras o ON o.id = d.obra_id
         JOIN disciplines disc ON disc.id = d.discipline_id
         WHERE r.status = 'in_review'
         ORDER BY r.uploaded_at ASC`
      )
      return { queue: res.rows }
    }

    const res = await query(
      `WITH next_steps AS (
         SELECT revision_id, MIN(step_order) AS next_step_order
         FROM revision_approvals
         WHERE decision = 'pending'
         GROUP BY revision_id
       )
       SELECT ra.id AS approval_id, ra.revision_id, ra.step_order, ra.required_role,
              r.rev_label, r.file_name, r.uploaded_at,
              d.id AS document_id, d.code AS document_code, d.title AS document_title,
              o.id AS obra_id, o.code AS obra_code, o.name AS obra_name,
              disc.code AS discipline_code,
              (SELECT prev.id FROM revisions prev
               WHERE prev.document_id = d.id AND prev.id <> r.id
                 AND prev.seq_number < r.seq_number
               ORDER BY (prev.status = 'approved') DESC, prev.seq_number DESC LIMIT 1) AS previous_revision_id,
              (SELECT prev.rev_label FROM revisions prev
               WHERE prev.document_id = d.id AND prev.id <> r.id
                 AND prev.seq_number < r.seq_number
               ORDER BY (prev.status = 'approved') DESC, prev.seq_number DESC LIMIT 1) AS previous_rev_label
       FROM revision_approvals ra
       JOIN next_steps ns
         ON ns.revision_id = ra.revision_id AND ns.next_step_order = ra.step_order
       JOIN revisions r ON r.id = ra.revision_id
       JOIN documents d ON d.id = r.document_id
       JOIN obras o ON o.id = d.obra_id
       JOIN disciplines disc ON disc.id = d.discipline_id
       JOIN obra_memberships m
         ON m.obra_id = d.obra_id AND m.user_id = $1
       LEFT JOIN obra_folders f
         ON f.obra_id = d.obra_id AND f.discipline_id = d.discipline_id
       WHERE r.status = 'in_review'
         AND COALESCE(m.role_override, $2) = ra.required_role
         AND (
           (ra.required_role = 'verificador' AND (f.verifier_user_id IS NULL OR f.verifier_user_id = $1))
           OR (ra.required_role = 'aprovador' AND (f.approver_user_id IS NULL OR f.approver_user_id = $1))
           OR ra.required_role NOT IN ('verificador', 'aprovador')
         )
         AND (
           m.allowed_folders IS NULL
           OR f.id::text = ANY(SELECT jsonb_array_elements_text(m.allowed_folders))
         )
         AND (
           jsonb_array_length(m.disciplines_allowed) = 0
           OR m.disciplines_allowed ? d.discipline_id::text
         )
       ORDER BY r.uploaded_at ASC`,
      [user.id, user.role]
    )

    return { queue: res.rows }
  })

  app.post<{ Params: { revId: string }; Body: DecisionBody }>(
    '/api/revisions/:revId/approve',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      const comment = request.body?.comment?.trim() ?? null

      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }

      const txResult = await withTransaction(async (client) => {
        const revRes = await client.query<{
          id: string
          document_id: string
          rev_label: string
          status: RevisionStatus
          qr_token: string
          obra_id: string
          obra_code: string
          obra_name: string
          discipline_id: string
          document_code: string
          document_title: string
          current_revision_id: string | null
        }>(
          `SELECT r.id, r.document_id, r.rev_label, r.status, r.qr_token,
                  d.obra_id, o.code AS obra_code, o.name AS obra_name,
                  d.discipline_id, d.code AS document_code, d.title AS document_title,
                  d.current_revision_id
           FROM revisions r
           JOIN documents d ON d.id = r.document_id
           JOIN obras o ON o.id = d.obra_id
           WHERE r.id = $1
           FOR UPDATE OF r, d`,
          [revId]
        )

        const rev = revRes.rows[0]
        if (!rev) {
          throw notFound('Revisão não encontrada.')
        }

        if (rev.status !== 'in_review') {
          throw conflict(`A revisão não está em análise (status atual: ${rev.status}).`)
        }

        const access = await resolveObraAccess(user, rev.obra_id, rev.discipline_id)

        const stepRes = await client.query<{
          id: string
          step_order: number
          required_role: UserRole
        }>(
          `SELECT id, step_order, required_role
           FROM revision_approvals
           WHERE revision_id = $1 AND decision = 'pending'
           ORDER BY step_order ASC
           LIMIT 1
           FOR UPDATE`,
          [rev.id]
        )

        const currentStep = stepRes.rows[0]
        if (!currentStep) {
          throw conflict('Não há etapas pendentes de aprovação para esta revisão.')
        }

        if (access.effectiveRole !== 'admin' && access.effectiveRole !== currentStep.required_role) {
          throw forbidden(
            `Esta etapa (${currentStep.step_order}) exige o papel "${currentStep.required_role}" (seu papel efetivo: "${access.effectiveRole}").`
          )
        }

        // Valida se há verificador ou aprovador nominalmente atribuído à obra/pasta
        if (access.effectiveRole !== 'admin') {
          const folderAssignRes = await client.query<{
            verifier_user_id: string | null
            approver_user_id: string | null
          }>(
            `SELECT verifier_user_id, approver_user_id
             FROM obra_folders
             WHERE obra_id = $1 AND discipline_id = $2
             LIMIT 1`,
            [rev.obra_id, rev.discipline_id]
          )
          const folderAssign = folderAssignRes.rows[0]
          if (
            currentStep.required_role === 'verificador' &&
            folderAssign?.verifier_user_id &&
            folderAssign.verifier_user_id !== user.id
          ) {
            throw forbidden(
              'Esta pasta/obra possui outro Engenheiro Verificador atribuído para esta etapa.'
            )
          }
          if (
            currentStep.required_role === 'aprovador' &&
            folderAssign?.approver_user_id &&
            folderAssign.approver_user_id !== user.id
          ) {
            throw forbidden(
              'Esta pasta/obra possui outro Engenheiro Aprovador atribuído para esta etapa.'
            )
          }
        }

        await client.query(
          `UPDATE revision_approvals
           SET actor_id = $1, decision = 'approved', comment = $2, decided_at = NOW()
           WHERE id = $3`,
          [user.id, comment, currentStep.id]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'REVISION_STEP_APPROVED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            revisionId: rev.id,
            metadata: {
              revLabel: rev.rev_label,
              stepOrder: currentStep.step_order,
              requiredRole: currentStep.required_role,
              comment
            }
          },
          client
        )

        const remainingRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM revision_approvals
           WHERE revision_id = $1 AND decision = 'pending'`,
          [rev.id]
        )
        const remainingSteps = Number(remainingRes.rows[0].count)

        if (remainingSteps > 0) {
          return {
            revisionId: rev.id,
            status: 'in_review' as const,
            approvedStepOrder: currentStep.step_order,
            remainingSteps,
            promotedToCurrent: false,
            obsoletedRevision: null,
            obsoleteRecipients: [] as Array<{ name: string; email: string }>,
            context: rev
          }
        }

        // Última etapa concluída: marca revisão vigente anterior e revisões anteriores em aberto como obsolete
        let obsoletedRevision: { id: string; rev_label: string } | null = null
        const prevRes = await client.query<{ id: string; rev_label: string; status: RevisionStatus }>(
          `SELECT id, rev_label, status
           FROM revisions
           WHERE document_id = $1
             AND id <> $2
             AND (
               status = 'approved'
               OR (status IN ('in_review', 'draft') AND seq_number < (SELECT seq_number FROM revisions WHERE id = $2))
             )
           ORDER BY seq_number DESC
           FOR UPDATE`,
          [rev.document_id, rev.id]
        )

        if (prevRes.rows.length > 0) {
          const prevApproved = prevRes.rows.find((r) => r.status === 'approved') ?? prevRes.rows[0]
          obsoletedRevision = { id: prevApproved.id, rev_label: prevApproved.rev_label }
          const obsoleteIds = prevRes.rows.map((r) => r.id)

          await client.query(
            `UPDATE revisions
             SET status = 'obsolete'
             WHERE id = ANY($1::uuid[])`,
            [obsoleteIds]
          )

          for (const oldRev of prevRes.rows) {
            await recordAuditLog(
              {
                actorId: user.id,
                action: 'REVISION_OBSOLETED',
                obraId: rev.obra_id,
                documentId: rev.document_id,
                revisionId: oldRev.id,
                metadata: {
                  obsoleteRevLabel: oldRev.rev_label,
                  previousStatus: oldRev.status,
                  supersededByRevisionId: rev.id,
                  supersededByRevLabel: rev.rev_label
                }
              },
              client
            )
          }
        }

        await client.query(
          `UPDATE revisions
           SET status = 'approved', approved_at = NOW()
           WHERE id = $1`,
          [rev.id]
        )

        await client.query(
          `UPDATE documents
           SET current_revision_id = $1
           WHERE id = $2`,
          [rev.id, rev.document_id]
        )

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'REVISION_APPROVED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            revisionId: rev.id,
            metadata: {
              revLabel: rev.rev_label,
              previousRevisionId: obsoletedRevision?.id ?? null,
              previousRevLabel: obsoletedRevision?.rev_label ?? null
            }
          },
          client
        )

        const distRes = await client.query<{ recipient_name: string; recipient_email: string }>(
          `SELECT DISTINCT recipient_name, recipient_email
           FROM distribution_lists
           WHERE obra_id = $1
             AND active = TRUE
             AND (discipline_id IS NULL OR discipline_id = $2)`,
          [rev.obra_id, rev.discipline_id]
        )
        const obsoleteRecipients = distRes.rows.map((row) => ({
          name: row.recipient_name,
          email: row.recipient_email
        }))

        const authorRes = await client.query<{ name: string; email: string }>(
          `SELECT u.name, u.email
           FROM revisions r
           JOIN users u ON u.id = r.uploaded_by
           WHERE r.id = $1 AND u.is_active = TRUE`,
          [rev.id]
        )
        const revisionAuthor = authorRes.rows[0] ?? null

        return {
          revisionId: rev.id,
          status: 'approved' as const,
          approvedStepOrder: currentStep.step_order,
          remainingSteps: 0,
          promotedToCurrent: true,
          obsoletedRevision,
          obsoleteRecipients,
          revisionAuthor,
          context: rev
        }
      })

      if (txResult.promotedToCurrent) {
        // Disparo assíncrono de notificação SMTP (Lista de Distribuição + Autor da Revisão)
        void (async () => {
          try {
            const sentCount = await notificationService.notifyRevisionApproved({
              recipients: txResult.obsoleteRecipients,
              author: txResult.revisionAuthor,
              obraId: txResult.context.obra_id,
              obraCode: txResult.context.obra_code,
              obraName: txResult.context.obra_name,
              documentId: txResult.context.document_id,
              documentCode: txResult.context.document_code,
              documentTitle: txResult.context.document_title,
              revisionId: txResult.revisionId,
              obsoleteRevLabel: txResult.obsoletedRevision?.rev_label ?? null,
              newRevLabel: txResult.context.rev_label,
              qrVerifyUrl: `${config.appBaseUrl}/api/qr/${txResult.context.qr_token}`
            })

            if (txResult.obsoletedRevision) {
              await recordAuditLog({
                actorId: user.id,
                action: 'OBSOLETE_NOTIFICATIONS_DISPATCHED',
                obraId: txResult.context.obra_id,
                documentId: txResult.context.document_id,
                revisionId: txResult.obsoletedRevision.id,
                metadata: {
                  recipientsCount: txResult.obsoleteRecipients.length + (txResult.revisionAuthor ? 1 : 0),
                  notificationsSent: sentCount,
                  supersededByRevLabel: txResult.context.rev_label
                }
              }).catch(() => {})
            }
          } catch (err) {
            console.error('[notification] Erro assíncrono ao notificar aprovação/obsolescência:', err)
          }
        })()
      }

      return {
        revisionId: txResult.revisionId,
        status: txResult.status,
        approvedStepOrder: txResult.approvedStepOrder,
        remainingSteps: txResult.remainingSteps,
        promotedToCurrent: txResult.promotedToCurrent,
        obsoletedRevision: txResult.obsoletedRevision,
        notificationsSent: txResult.promotedToCurrent
          ? txResult.obsoleteRecipients.length + (txResult.revisionAuthor ? 1 : 0)
          : 0
      }
    }
  )

  app.post<{ Params: { revId: string }; Body: DecisionBody }>(
    '/api/revisions/:revId/reject',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const { revId } = request.params
      const comment = request.body?.comment?.trim() ?? ''

      if (!isUuid(revId)) {
        throw badRequest('revId inválido.')
      }
      if (!comment) {
        throw badRequest('Informe um comentário justificando a rejeição da revisão.')
      }

      const result = await withTransaction(async (client) => {
        const revRes = await client.query<{
          id: string
          document_id: string
          rev_label: string
          status: RevisionStatus
          obra_id: string
          discipline_id: string
        }>(
          `SELECT r.id, r.document_id, r.rev_label, r.status, d.obra_id, d.discipline_id
           FROM revisions r
           JOIN documents d ON d.id = r.document_id
           WHERE r.id = $1
           FOR UPDATE OF r`,
          [revId]
        )
        const rev = revRes.rows[0]
        if (!rev) {
          throw notFound('Revisão não encontrada.')
        }
        if (rev.status !== 'in_review') {
          throw conflict(`A revisão não está em análise (status atual: ${rev.status}).`)
        }

        const access = await resolveObraAccess(user, rev.obra_id, rev.discipline_id)

        const stepRes = await client.query<{
          id: string
          step_order: number
          required_role: UserRole
        }>(
          `SELECT id, step_order, required_role
           FROM revision_approvals
           WHERE revision_id = $1 AND decision = 'pending'
           ORDER BY step_order ASC
           LIMIT 1
           FOR UPDATE`,
          [rev.id]
        )
        const currentStep = stepRes.rows[0]
        if (!currentStep) {
          throw conflict('Não há etapa pendente para rejeitar.')
        }

        if (access.effectiveRole !== 'admin' && access.effectiveRole !== currentStep.required_role) {
          throw forbidden(
            `Esta etapa (${currentStep.step_order}) exige o papel "${currentStep.required_role}".`
          )
        }

        if (access.effectiveRole !== 'admin') {
          const folderAssignRes = await client.query<{
            verifier_user_id: string | null
            approver_user_id: string | null
          }>(
            `SELECT verifier_user_id, approver_user_id
             FROM obra_folders
             WHERE obra_id = $1 AND discipline_id = $2
             LIMIT 1`,
            [rev.obra_id, rev.discipline_id]
          )
          const folderAssign = folderAssignRes.rows[0]
          if (
            currentStep.required_role === 'verificador' &&
            folderAssign?.verifier_user_id &&
            folderAssign.verifier_user_id !== user.id
          ) {
            throw forbidden(
              'Esta pasta/obra possui outro Engenheiro Verificador atribuído para esta etapa.'
            )
          }
          if (
            currentStep.required_role === 'aprovador' &&
            folderAssign?.approver_user_id &&
            folderAssign.approver_user_id !== user.id
          ) {
            throw forbidden(
              'Esta pasta/obra possui outro Engenheiro Aprovador atribuído para esta etapa.'
            )
          }
        }

        await client.query(
          `UPDATE revision_approvals
           SET actor_id = $1, decision = 'rejected', comment = $2, decided_at = NOW()
           WHERE id = $3`,
          [user.id, comment, currentStep.id]
        )

        await client.query(`UPDATE revisions SET status = 'rejected' WHERE id = $1`, [rev.id])

        await recordAuditLog(
          {
            actorId: user.id,
            action: 'REVISION_REJECTED',
            obraId: rev.obra_id,
            documentId: rev.document_id,
            revisionId: rev.id,
            metadata: {
              revLabel: rev.rev_label,
              stepOrder: currentStep.step_order,
              comment
            }
          },
          client
        )

        return {
          revisionId: rev.id,
          status: 'rejected' as const,
          rejectedStepOrder: currentStep.step_order,
          comment,
          obraId: rev.obra_id,
          documentId: rev.document_id,
          revLabel: rev.rev_label
        }
      })

      // Disparo assíncrono de notificação SMTP de reprovação ao autor da revisão
      void (async () => {
        try {
          const metaRes = await query<{
            author_name: string
            author_email: string
            obra_code: string
            obra_name: string
            document_code: string
            document_title: string
            folder_name: string
          }>(
            `SELECT u.name AS author_name, u.email AS author_email,
                    o.code AS obra_code, o.name AS obra_name,
                    d.code AS document_code, d.title AS document_title,
                    COALESCE(f.name, disc.name) AS folder_name
             FROM revisions r
             JOIN users u ON u.id = r.uploaded_by
             JOIN documents d ON d.id = r.document_id
             JOIN obras o ON o.id = d.obra_id
             JOIN disciplines disc ON disc.id = d.discipline_id
             LEFT JOIN obra_folders f ON f.obra_id = d.obra_id AND f.discipline_id = d.discipline_id
             WHERE r.id = $1 AND u.is_active = TRUE
             LIMIT 1`,
            [result.revisionId]
          )
          const meta = metaRes.rows[0]
          if (!meta) return

          await notificationService.notifyRevisionRejected({
            authorEmail: meta.author_email,
            authorName: meta.author_name,
            reviewerName: user.name,
            reason: result.comment,
            obraId: result.obraId,
            obraCode: meta.obra_code,
            obraName: meta.obra_name,
            folderName: meta.folder_name,
            documentId: result.documentId,
            documentCode: meta.document_code,
            documentTitle: meta.document_title,
            revisionId: result.revisionId,
            revLabel: result.revLabel
          })
        } catch (err) {
          console.error('[notification] Erro assíncrono ao notificar reprovação:', err)
        }
      })()

      return {
        revisionId: result.revisionId,
        status: result.status,
        rejectedStepOrder: result.rejectedStepOrder,
        comment: result.comment
      }
    }
  )
}
