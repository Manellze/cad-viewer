import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { query, withTransaction } from '../db/pool.js'
import {
  requireAuth,
  requireAuthUser,
  requireRole
} from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import { notificationService } from '../services/notificationService.js'
import { isUserRole, isUuid, type UserRole } from '../types/domain.js'
import { badRequest, conflict, notFound } from '../utils/httpError.js'

interface AdminCreateUserBody {
  authMode?: 'google_invite' | 'password'
  name?: string
  email?: string
  password?: string
  role?: UserRole
  isActive?: boolean
  initialObraIds?: string[]
}

interface AdminUpdateUserBody {
  name?: string
  role?: UserRole
  isActive?: boolean
  password?: string
}

interface UserObraPermissionInput {
  obraId: string
  roleOverride?: UserRole | null
  allowedFolders?: string[] | null
}

interface PutUserObrasBody {
  permissions?: UserObraPermissionInput[]
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/admin/obras — lista todas as obras com contadores de pastas, membros e documentos
  app.get(
    '/api/admin/obras',
    { preHandler: [requireAuth, requireRole('admin')] },
    async () => {
      const res = await query<{
        id: string
        code: string
        name: string
        location: string | null
        status: string
        responsible_engineer: string | null
        document_types: string[]
        created_at: string
        folders_count: string
        members_count: string
        documents_count: string
        approved_count: string
      }>(
        `SELECT o.id, o.code, o.name, o.location, o.status,
                o.responsible_engineer, o.document_types, o.created_at,
                (SELECT COUNT(*)::text FROM obra_folders f WHERE f.obra_id = o.id) AS folders_count,
                (SELECT COUNT(*)::text FROM obra_memberships m WHERE m.obra_id = o.id) AS members_count,
                (SELECT COUNT(*)::text FROM documents d WHERE d.obra_id = o.id) AS documents_count,
                (SELECT COUNT(*)::text
                 FROM revisions r
                 JOIN documents d ON d.id = r.document_id
                 WHERE d.obra_id = o.id AND r.status = 'approved') AS approved_count
         FROM obras o
         ORDER BY o.created_at DESC`
      )

      return {
        obras: res.rows.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          location: r.location,
          status: r.status,
          responsible_engineer: r.responsible_engineer,
          document_types: r.document_types ?? [],
          created_at: r.created_at,
          foldersCount: Number(r.folders_count),
          membersCount: Number(r.members_count),
          documentsCount: Number(r.documents_count),
          approvedCount: Number(r.approved_count)
        }))
      }
    }
  )

  // GET /api/admin/users — lista todos os usuários com contagem de obras vinculadas
  app.get(
    '/api/admin/users',
    { preHandler: [requireAuth, requireRole('admin')] },
    async () => {
      const res = await query<{
        id: string
        name: string
        email: string
        role: UserRole
        is_active: boolean
        invite_status: 'CONVITE_PENDENTE' | 'ATIVO' | 'INATIVO'
        avatar_url: string | null
        created_at: string
        memberships_count: string
      }>(
        `SELECT u.id, u.name, u.email, u.role, u.is_active, u.invite_status, u.avatar_url, u.created_at,
                COUNT(m.id)::text AS memberships_count
         FROM users u
         LEFT JOIN obra_memberships m ON m.user_id = u.id
         GROUP BY u.id
         ORDER BY u.created_at DESC, u.name ASC`
      )

      return {
        users: res.rows.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          is_active: u.is_active,
          invite_status: u.invite_status,
          avatar_url: u.avatar_url,
          created_at: u.created_at,
          membershipsCount: Number(u.memberships_count)
        }))
      }
    }
  )

  // POST /api/admin/users — convida usuário via Google Auth ou cria usuário com senha inicial
  app.post<{ Body: AdminCreateUserBody }>(
    '/api/admin/users',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request, reply) => {
      const actor = requireAuthUser(request)
      const authMode = request.body?.authMode === 'google_invite' ? 'google_invite' : 'password'
      const rawName = request.body?.name?.trim() ?? ''
      const email = request.body?.email?.trim().toLowerCase() ?? ''
      const password = request.body?.password ?? ''
      const role = request.body?.role
      const isActive = request.body?.isActive ?? true
      const rawObraIds = Array.isArray(request.body?.initialObraIds)
        ? request.body.initialObraIds.filter((id): id is string => typeof id === 'string' && isUuid(id))
        : []

      if (!email || !email.includes('@')) {
        throw badRequest('Informe um e-mail válido.')
      }
      if (!isUserRole(role)) {
        throw badRequest('Papel (role) inválido.')
      }

      const name = authMode === 'google_invite' ? rawName || email.split('@')[0] || 'Usuário Convidado' : rawName
      if (authMode === 'password') {
        if (!name) {
          throw badRequest('Informe o nome completo do usuário.')
        }
        if (password.length < 6) {
          throw badRequest('A senha deve ter ao menos 6 caracteres.')
        }
      }

      const inviteStatus =
        authMode === 'google_invite'
          ? 'CONVITE_PENDENTE'
          : isActive
            ? 'ATIVO'
            : 'INATIVO'
      const effectiveActive = authMode === 'google_invite' ? true : isActive
      const passwordHash = await bcrypt.hash(
        authMode === 'google_invite' ? crypto.randomBytes(32).toString('hex') : password,
        10
      )

      try {
        const created = await withTransaction(async (client) => {
          const res = await client.query<{
            id: string
            name: string
            email: string
            role: UserRole
            is_active: boolean
            invite_status: 'CONVITE_PENDENTE' | 'ATIVO' | 'INATIVO'
            avatar_url: string | null
            created_at: string
          }>(
            `INSERT INTO users (name, email, password_hash, role, is_active, invite_status)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, name, email, role, is_active, invite_status, avatar_url, created_at`,
            [name, email, passwordHash, role, effectiveActive, inviteStatus]
          )
          const userRow = res.rows[0]

          if (rawObraIds.length > 0 && role !== 'admin') {
            for (const obraId of rawObraIds) {
              await client.query(
                `INSERT INTO obra_memberships (obra_id, user_id, role_override, allowed_folders)
                 VALUES ($1, $2, NULL, NULL)
                 ON CONFLICT (obra_id, user_id) DO NOTHING`,
                [obraId, userRow.id]
              )
            }
          }

          return userRow
        })

        let emailDelivery: {
          delivered: boolean
          status: 'sent' | 'failed' | 'skipped'
          mode: 'smtp' | 'log'
          errorMessage?: string | null
        } | null = null

        if (authMode === 'google_invite') {
          let obraLabels: string[] = []
          if (rawObraIds.length > 0 && role !== 'admin') {
            const obrasRes = await query<{ code: string; name: string }>(
              'SELECT code, name FROM obras WHERE id = ANY($1::uuid[]) ORDER BY code ASC',
              [rawObraIds]
            )
            obraLabels = obrasRes.rows.map((o) => `${o.code} — ${o.name}`)
          }
          emailDelivery = await notificationService.notifyUserInvited({
            recipientEmail: created.email,
            recipientName: created.name,
            invitedByName: actor.name,
            role: created.role,
            obraLabels
          })
        }

        await recordAuditLog({
          actorId: actor.id,
          action: authMode === 'google_invite' ? 'USER_INVITED_GOOGLE' : 'USER_CREATED',
          metadata: {
            targetUserId: created.id,
            email: created.email,
            role: created.role,
            authMode,
            inviteStatus: created.invite_status,
            initialObraIds: rawObraIds,
            emailDeliveryStatus: emailDelivery?.status ?? null,
            emailDeliveryError: emailDelivery?.errorMessage ?? null
          }
        })
        return reply.code(201).send({
          user: {
            ...created,
            membershipsCount: role === 'admin' ? 0 : rawObraIds.length
          },
          ...(emailDelivery ? { emailDelivery } : {})
        })
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw conflict(`Já existe um usuário cadastrado com o e-mail "${email}".`)
        }
        throw err
      }
    }
  )

  // PATCH /api/admin/users/:userId — edita nome, papel, status ativo/inativo ou redefine senha
  app.patch<{ Params: { userId: string }; Body: AdminUpdateUserBody }>(
    '/api/admin/users/:userId',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { userId } = request.params
      if (!isUuid(userId)) {
        throw badRequest('userId inválido.')
      }

      const existingRes = await query<{
        id: string
        name: string
        email: string
        role: UserRole
        is_active: boolean
        invite_status: 'CONVITE_PENDENTE' | 'ATIVO' | 'INATIVO'
      }>('SELECT id, name, email, role, is_active, invite_status FROM users WHERE id = $1', [userId])
      const existing = existingRes.rows[0]
      if (!existing) {
        throw notFound('Usuário não encontrado.')
      }

      const name = request.body?.name !== undefined ? request.body.name.trim() : existing.name
      const role = request.body?.role !== undefined ? request.body.role : existing.role
      const isActive =
        request.body?.isActive !== undefined ? Boolean(request.body.isActive) : existing.is_active
      const newPassword = request.body?.password
      const nextInviteStatus = !isActive
        ? 'INATIVO'
        : existing.invite_status === 'INATIVO'
          ? 'ATIVO'
          : existing.invite_status

      if (!name) {
        throw badRequest('O nome do usuário não pode ser vazio.')
      }
      if (!isUserRole(role)) {
        throw badRequest('Papel (role) inválido.')
      }
      if (newPassword !== undefined && newPassword.length > 0 && newPassword.length < 6) {
        throw badRequest('A nova senha deve ter ao menos 6 caracteres.')
      }
      if (existing.id === actor.id && !isActive) {
        throw badRequest('Não é permitido desativar a própria conta administradora ativa.')
      }

      let res
      if (newPassword && newPassword.length >= 6) {
        const hash = await bcrypt.hash(newPassword, 10)
        res = await query(
          `UPDATE users
           SET name = $1, role = $2, is_active = $3, invite_status = $4, password_hash = $5
           WHERE id = $6
           RETURNING id, name, email, role, is_active, invite_status, avatar_url, created_at`,
          [name, role, isActive, nextInviteStatus, hash, userId]
        )
      } else {
        res = await query(
          `UPDATE users
           SET name = $1, role = $2, is_active = $3, invite_status = $4
           WHERE id = $5
           RETURNING id, name, email, role, is_active, invite_status, avatar_url, created_at`,
          [name, role, isActive, nextInviteStatus, userId]
        )
      }

      await recordAuditLog({
        actorId: actor.id,
        action: 'USER_UPDATED',
        metadata: {
          targetUserId: userId,
          previousRole: existing.role,
          newRole: role,
          previousActive: existing.is_active,
          newActive: isActive,
          passwordReset: Boolean(newPassword && newPassword.length >= 6)
        }
      })

      return { user: res.rows[0] }
    }
  )

  // DELETE /api/users/:userId (e alias /api/admin/users/:userId) — exclusão segura e auditada de usuário
  const handleDeleteUser = async (
    request: { params: { userId: string } } & Parameters<typeof requireAuthUser>[0]
  ) => {
    const actor = requireAuthUser(request)
    const { userId } = request.params
    if (!isUuid(userId)) {
      throw badRequest('userId inválido.')
    }
    if (userId === actor.id) {
      throw badRequest('Você não pode excluir sua própria conta de administrador.')
    }

    const deleted = await withTransaction(async (client) => {
      const existingRes = await client.query<{
        id: string
        name: string
        email: string
        role: UserRole
      }>('SELECT id, name, email, role FROM users WHERE id = $1 FOR UPDATE', [userId])

      const target = existingRes.rows[0]
      if (!target) {
        throw notFound('Usuário não encontrado.')
      }

      // Remove vínculos explícitos de acesso e referências em alçadas antes da exclusão
      await client.query('DELETE FROM obra_memberships WHERE user_id = $1', [userId])
      await client.query(
        'UPDATE obra_folders SET verifier_user_id = NULL WHERE verifier_user_id = $1',
        [userId]
      )
      await client.query(
        'UPDATE obra_folders SET approver_user_id = NULL WHERE approver_user_id = $1',
        [userId]
      )

      // Demais vínculos históricos (revisions, annotations, plot_emissions, kanban, schedules)
      // usam ON DELETE SET NULL / CASCADE; audit_logs permanece imutável (append-only)
      await client.query('DELETE FROM users WHERE id = $1', [userId])

      await recordAuditLog(
        {
          actorId: actor.id,
          action: 'USER_DELETED',
          metadata: {
            deletedUserId: target.id,
            name: target.name,
            email: target.email,
            role: target.role,
            deletedByAdminId: actor.id
          }
        },
        client
      )

      return target
    })

    return {
      deleted: true,
      user: deleted
    }
  }

  app.delete<{ Params: { userId: string } }>(
    '/api/users/:userId',
    { preHandler: [requireAuth, requireRole('admin')] },
    handleDeleteUser
  )

  app.delete<{ Params: { userId: string } }>(
    '/api/admin/users/:userId',
    { preHandler: [requireAuth, requireRole('admin')] },
    handleDeleteUser
  )

  // GET /api/admin/users/:userId/obras — matriz de acesso do usuário a todas as obras e pastas
  app.get<{ Params: { userId: string } }>(
    '/api/admin/users/:userId/obras',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const { userId } = request.params
      if (!isUuid(userId)) {
        throw badRequest('userId inválido.')
      }

      const userRes = await query<{
        id: string
        name: string
        email: string
        role: UserRole
        is_active: boolean
      }>('SELECT id, name, email, role, is_active FROM users WHERE id = $1', [userId])
      const targetUser = userRes.rows[0]
      if (!targetUser) {
        throw notFound('Usuário não encontrado.')
      }

      const [obrasRes, membershipsRes, foldersRes] = await Promise.all([
        query<{ id: string; code: string; name: string; location: string | null; status: string }>(
          'SELECT id, code, name, location, status FROM obras ORDER BY created_at DESC'
        ),
        query<{
          obra_id: string
          role_override: UserRole | null
          allowed_folders: string[] | null
        }>(
          'SELECT obra_id, role_override, allowed_folders FROM obra_memberships WHERE user_id = $1',
          [userId]
        ),
        query<{ id: string; obra_id: string; name: string; discipline_id: string | null }>(
          'SELECT id, obra_id, name, discipline_id FROM obra_folders ORDER BY sort_order ASC, name ASC'
        )
      ])

      const membershipByObra = new Map(membershipsRes.rows.map((m) => [m.obra_id, m]))
      const foldersByObra = new Map<
        string,
        Array<{ id: string; name: string; disciplineId: string | null }>
      >()
      for (const f of foldersRes.rows) {
        const list = foldersByObra.get(f.obra_id) ?? []
        list.push({ id: f.id, name: f.name, disciplineId: f.discipline_id })
        foldersByObra.set(f.obra_id, list)
      }

      return {
        user: targetUser,
        obras: obrasRes.rows.map((o) => {
          const m = membershipByObra.get(o.id)
          return {
            obraId: o.id,
            code: o.code,
            name: o.name,
            location: o.location,
            status: o.status,
            hasAccess: Boolean(m),
            roleOverride: m?.role_override ?? null,
            allowedFolders:
              m && Array.isArray(m.allowed_folders)
                ? m.allowed_folders.map((v) => String(v))
                : null,
            folders: foldersByObra.get(o.id) ?? []
          }
        })
      }
    }
  )

  // PUT /api/admin/users/:userId/obras — sincroniza obra_memberships do usuário em transação atômica
  app.put<{ Params: { userId: string }; Body: PutUserObrasBody }>(
    '/api/admin/users/:userId/obras',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { userId } = request.params
      const permissions = request.body?.permissions

      if (!isUuid(userId)) {
        throw badRequest('userId inválido.')
      }
      if (!Array.isArray(permissions)) {
        throw badRequest('O campo "permissions" deve ser um array.')
      }

      const userExists = await query<{ id: string; email: string }>(
        'SELECT id, email FROM users WHERE id = $1',
        [userId]
      )
      if (userExists.rowCount === 0) {
        throw notFound('Usuário não encontrado.')
      }

      const sanitized: Array<{
        obraId: string
        roleOverride: UserRole | null
        allowedFolders: string[] | null
      }> = []

      for (const p of permissions) {
        if (!isUuid(p.obraId)) {
          throw badRequest(`obraId inválido na lista de permissões: ${String(p.obraId)}`)
        }
        const roleOverride = p.roleOverride ?? null
        if (roleOverride !== null && !isUserRole(roleOverride)) {
          throw badRequest(`roleOverride inválido: ${String(roleOverride)}`)
        }
        const allowedFolders =
          p.allowedFolders === null || p.allowedFolders === undefined
            ? null
            : Array.isArray(p.allowedFolders)
              ? Array.from(new Set(p.allowedFolders.map((v) => String(v).trim()).filter(Boolean)))
              : null
        sanitized.push({ obraId: p.obraId, roleOverride, allowedFolders })
      }

      await withTransaction(async (client) => {
        const keepObraIds = sanitized.map((s) => s.obraId)
        if (keepObraIds.length > 0) {
          await client.query(
            'DELETE FROM obra_memberships WHERE user_id = $1 AND NOT (obra_id = ANY($2::uuid[]))',
            [userId, keepObraIds]
          )
        } else {
          await client.query('DELETE FROM obra_memberships WHERE user_id = $1', [userId])
        }

        for (const item of sanitized) {
          await client.query(
            `INSERT INTO obra_memberships (obra_id, user_id, role_override, disciplines_allowed, allowed_folders)
             VALUES ($1, $2, $3, '[]'::jsonb, $4::jsonb)
             ON CONFLICT (obra_id, user_id)
             DO UPDATE SET
               role_override = EXCLUDED.role_override,
               allowed_folders = EXCLUDED.allowed_folders`,
            [
              item.obraId,
              userId,
              item.roleOverride,
              item.allowedFolders === null ? null : JSON.stringify(item.allowedFolders)
            ]
          )
        }

        await recordAuditLog(
          {
            actorId: actor.id,
            action: 'USER_OBRA_PERMISSIONS_UPDATED',
            metadata: {
              targetUserId: userId,
              targetUserEmail: userExists.rows[0].email,
              grantedObrasCount: sanitized.length,
              permissions: sanitized
            }
          },
          client
        )
      })

      return { ok: true, grantedObrasCount: sanitized.length }
    }
  )

  // GET /api/admin/obras/:obraId/approval-rules — consulta alçadas por pasta (1 etapa vs 2 etapas)
  app.get<{ Params: { obraId: string } }>(
    '/api/admin/obras/:obraId/approval-rules',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const { obraId } = request.params
      if (!isUuid(obraId)) throw badRequest('obraId inválido.')

      const res = await query<{
        id: string
        name: string
        is_hidden: boolean
        approval_mode: 'one_step' | 'two_step'
        verifier_user_id: string | null
        approver_user_id: string | null
      }>(
        `SELECT id, name, is_hidden, approval_mode, verifier_user_id, approver_user_id
         FROM obra_folders
         WHERE obra_id = $1
         ORDER BY sort_order ASC, name ASC`,
        [obraId]
      )
      return {
        rules: res.rows.map((r) => ({
          folderId: r.id,
          folderName: r.name,
          isHidden: r.is_hidden,
          approvalMode: r.approval_mode,
          verifierUserId: r.verifier_user_id,
          approverUserId: r.approver_user_id
        }))
      }
    }
  )

  // PUT /api/admin/obras/:obraId/approval-rules — aplica verificador/aprovador/modo a todas as pastas da obra
  // e garante vínculo em obra_memberships (permitindo reutilizar o mesmo verificador/aprovador em várias obras)
  app.put<{
    Params: { obraId: string }
    Body: {
      approvalMode?: 'one_step' | 'two_step'
      verifierUserId?: string | null
      approverUserId?: string | null
    }
  }>(
    '/api/admin/obras/:obraId/approval-rules',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { obraId } = request.params
      if (!isUuid(obraId)) throw badRequest('obraId inválido.')

      const approvalMode = request.body?.approvalMode === 'one_step' ? 'one_step' : 'two_step'
      const verifierUserId = request.body?.verifierUserId || null
      const approverUserId = request.body?.approverUserId || null

      if (verifierUserId && !isUuid(verifierUserId)) throw badRequest('verifierUserId inválido.')
      if (approverUserId && !isUuid(approverUserId)) throw badRequest('approverUserId inválido.')

      const updatedCount = await withTransaction(async (client) => {
        const obraRes = await client.query<{ id: string }>('SELECT id FROM obras WHERE id = $1', [obraId])
        if (obraRes.rowCount === 0) throw notFound('Obra não encontrada.')

        const upd = await client.query(
          `UPDATE obra_folders
           SET approval_mode = $1,
               verifier_user_id = $2,
               approver_user_id = $3
           WHERE obra_id = $4`,
          [approvalMode, verifierUserId, approverUserId, obraId]
        )

        // Garante vínculo na obra para verificador e aprovador atribuídos (reutilizáveis em várias obras)
        if (verifierUserId) {
          await client.query(
            `INSERT INTO obra_memberships (obra_id, user_id, role_override, disciplines_allowed, allowed_folders)
             VALUES ($1, $2, NULL, '[]'::jsonb, NULL)
             ON CONFLICT (obra_id, user_id) DO NOTHING`,
            [obraId, verifierUserId]
          )
        }
        if (approverUserId) {
          await client.query(
            `INSERT INTO obra_memberships (obra_id, user_id, role_override, disciplines_allowed, allowed_folders)
             VALUES ($1, $2, NULL, '[]'::jsonb, NULL)
             ON CONFLICT (obra_id, user_id) DO NOTHING`,
            [obraId, approverUserId]
          )
        }

        await recordAuditLog(
          {
            actorId: actor.id,
            action: 'OBRA_APPROVAL_RULES_UPDATED',
            obraId,
            metadata: {
              approvalMode,
              verifierUserId,
              approverUserId,
              foldersUpdated: upd.rowCount ?? 0
            }
          },
          client
        )

        return upd.rowCount ?? 0
      })

      return { ok: true, foldersUpdated: updatedCount }
    }
  )

  // DELETE /api/admin/distribution/:id — remove destinatário de lista de distribuição
  app.delete<{ Params: { id: string } }>(
    '/api/admin/distribution/:id',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const { id } = request.params
      if (!isUuid(id)) throw badRequest('id inválido.')

      const del = await query<{ obra_id: string; recipient_email: string }>(
        'DELETE FROM distribution_lists WHERE id = $1 RETURNING obra_id, recipient_email',
        [id]
      )
      if (del.rowCount === 0) throw notFound('Destinatário não encontrado.')

      await recordAuditLog({
        actorId: actor.id,
        action: 'DISTRIBUTION_RECIPIENT_REMOVED',
        obraId: del.rows[0].obra_id,
        metadata: { distributionId: id, recipientEmail: del.rows[0].recipient_email }
      })
      return { ok: true }
    }
  )

  // GET /api/admin/smtp/status — status público de SMTP (sem senhas) + últimos envios de email_logs
  app.get(
    '/api/admin/smtp/status',
    { preHandler: [requireAuth, requireRole('admin')] },
    async () => {
      const smtp = notificationService.getSmtpPublicStatus()
      const logsRes = await query<{
        id: string
        event_type: string
        recipient_email: string
        subject: string
        status: 'sent' | 'failed' | 'skipped'
        error_message: string | null
        created_at: string
      }>(
        `SELECT id, event_type, recipient_email, subject, status, error_message, created_at
         FROM email_logs
         ORDER BY created_at DESC
         LIMIT 25`
      )
      return { smtp, logs: logsRes.rows }
    }
  )

  // POST /api/admin/smtp/test — dispara e-mail de teste para validar SMTP com o e-mail do administrador
  app.post<{ Body: { recipientEmail?: string } }>(
    '/api/admin/smtp/test',
    { preHandler: [requireAuth, requireRole('admin')] },
    async (request) => {
      const actor = requireAuthUser(request)
      const recipientEmail = request.body?.recipientEmail?.trim() || actor.email
      if (!recipientEmail || !recipientEmail.includes('@')) {
        throw badRequest('Informe um e-mail de destino válido para o teste SMTP.')
      }

      const result = await notificationService.sendSmtpTestEmail(recipientEmail, actor.id)
      return {
        recipientEmail,
        status: result.status,
        mode: result.mode,
        delivered: result.delivered,
        errorMessage: result.errorMessage ?? null
      }
    }
  )
}
