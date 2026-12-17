import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { OAuth2Client } from 'google-auth-library'
import jwt, { type SignOptions } from 'jsonwebtoken'
import { config } from '../config/env.js'
import { query } from '../db/pool.js'
import { AUTH_COOKIE_NAME, authenticate, requireAuthUser } from '../middleware/auth.js'
import { recordAuditLog } from '../services/auditService.js'
import type { UserRole } from '../types/domain.js'
import { badRequest, unauthorized } from '../utils/httpError.js'

const googleOAuthClient = new OAuth2Client()
const VALID_GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com'])
const AUTH_RATE_LIMIT = { max: 20, timeWindow: '1 minute' } as const

function parseJwtMaxAgeSeconds(expiresIn: string): number {
  const trimmed = expiresIn.trim().toLowerCase()
  const match = /^(\d+)\s*([smhd])?$/.exec(trimmed)
  if (!match) return 8 * 60 * 60
  const val = Number.parseInt(match[1], 10)
  const unit = match[2] ?? 's'
  if (!Number.isFinite(val) || val <= 0) return 8 * 60 * 60
  if (unit === 'd') return val * 86400
  if (unit === 'h') return val * 3600
  if (unit === 'm') return val * 60
  return val
}

interface LoginBody {
  email?: string
  password?: string
}

interface GoogleLoginBody {
  idToken?: string
}

interface DevAdminLoginBody {
  email?: string
}

interface LocalLoginBody {
  identifier?: string
  email?: string
  password?: string
}

function issueUserSession(
  user: { id: string; name: string; email: string; role: UserRole },
  reply: { setCookie: (name: string, val: string, opts: Record<string, unknown>) => unknown }
): {
  authenticated: true
  token?: string
  user: { id: string; name: string; email: string; role: UserRole }
} {
  const jti = crypto.randomUUID()
  const signOptions: SignOptions = {
    algorithm: 'HS256',
    expiresIn: config.jwtExpiresIn as SignOptions['expiresIn'],
    jwtid: jti
  }

  const token = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role
    },
    config.jwtSecret,
    signOptions
  )

  const maxAgeSeconds = parseJwtMaxAgeSeconds(config.jwtExpiresIn)

  reply.setCookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: maxAgeSeconds
  })

  // Em produção o JWT permanece exclusivamente no cookie HttpOnly (não é exposto no JSON)
  return {
    authenticated: true,
    ...(config.nodeEnv !== 'production' ? { token } : {}),
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role
    }
  }
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/auth/config — informa ao frontend se Google Auth e/ou Admin DEV estão ativos
  app.get('/api/auth/config', async () => ({
    googleClientId: config.googleClientId,
    devMode: config.nodeEnv !== 'production',
    sessionDuration: config.jwtExpiresIn
  }))

  // POST /api/auth/google — autenticação oficial via Google OAuth (ID Token validado via JWKS)
  app.post<{ Body: GoogleLoginBody }>(
    '/api/auth/google',
    { config: { rateLimit: AUTH_RATE_LIMIT } },
    async (request, reply) => {
      if (!config.googleClientId) {
        throw unauthorized(
          'Autenticação Google não configurada no servidor (GOOGLE_CLIENT_ID ausente).'
        )
      }

      const idToken = request.body?.idToken?.trim() ?? ''
      if (!idToken) {
        throw badRequest('Token Google OAuth ("idToken") é obrigatório.')
      }

      let payload:
        | {
            sub?: string
            email?: string
            email_verified?: boolean
            name?: string
            picture?: string
            aud?: string | string[]
            iss?: string
          }
        | undefined
      try {
        const ticket = await googleOAuthClient.verifyIdToken({
          idToken,
          audience: config.googleClientId
        })
        payload = ticket.getPayload()
      } catch {
        throw unauthorized('Token do Google inválido ou expirado. Tente entrar novamente.')
      }

      if (!payload) {
        throw unauthorized('Payload do token Google inválido.')
      }

      if (!payload.iss || !VALID_GOOGLE_ISSUERS.has(payload.iss)) {
        throw unauthorized('Emissor do token Google não autorizado.')
      }

      const audMatches = Array.isArray(payload.aud)
        ? payload.aud.includes(config.googleClientId)
        : payload.aud === config.googleClientId
      if (!audMatches) {
        throw unauthorized('Token do Google não corresponde ao cliente configurado.')
      }

      if (payload.email_verified !== true) {
        throw unauthorized('A conta Google precisa ter um e-mail verificado para acessar.')
      }

      const email = payload.email?.trim().toLowerCase() ?? ''
      const sub = payload.sub?.trim() ?? ''
      const displayName = payload.name?.trim() || email.split('@')[0] || 'Usuário Google'
      const avatarUrl = payload.picture?.trim() || null
      if (!email || !sub) {
        throw unauthorized('Conta Google sem e-mail válido.')
      }

    const existingRes = await query<{
      id: string
      name: string
      email: string
      role: UserRole
      is_active: boolean
      invite_status: 'CONVITE_PENDENTE' | 'ATIVO' | 'INATIVO'
    }>(
      `SELECT id, name, email, role, is_active, invite_status
       FROM users
       WHERE google_sub = $1 OR LOWER(email) = $2
       LIMIT 1`,
      [sub, email]
    )

    const existingUser = existingRes.rows[0]
    if (!existingUser) {
      throw unauthorized('E-mail não autorizado. Solicite um convite ao administrador do sistema.')
    }

    if (!existingUser.is_active || existingUser.invite_status === 'INATIVO') {
      throw unauthorized('Sua conta está inativa. Solicite ativação ao administrador.')
    }

    const wasPendingInvite = existingUser.invite_status === 'CONVITE_PENDENTE'
    const emailPrefix = email.split('@')[0] || ''
    const shouldAutoFillName =
      wasPendingInvite &&
      (!existingUser.name.trim() || existingUser.name.trim().toLowerCase() === emailPrefix)
    const resolvedName = shouldAutoFillName ? displayName : existingUser.name

    await query(
      `UPDATE users
       SET google_sub = COALESCE(google_sub, $1),
           avatar_url = COALESCE($2, avatar_url),
           invite_status = 'ATIVO',
           name = $3
       WHERE id = $4`,
      [sub, avatarUrl, resolvedName, existingUser.id]
    )

    const user = {
      id: existingUser.id,
      name: resolvedName,
      email: existingUser.email,
      role: existingUser.role,
      is_active: existingUser.is_active
    }

    await recordAuditLog({
      actorId: user.id,
      action: wasPendingInvite ? 'USER_INVITE_ACCEPTED_GOOGLE' : 'AUTH_LOGIN_GOOGLE',
      metadata: {
        ip: request.ip,
        email: user.email,
        activatedFromInvite: wasPendingInvite
      }
    })

    return issueUserSession(user, reply)
    }
  )

  // GET /api/auth/dev-users — lista usuários ativos para seletor rápido em DEV (sem expor hashes)
  app.get('/api/auth/dev-users', async () => {
    if (config.nodeEnv === 'production') {
      throw unauthorized('Endpoint DEV desabilitado em produção.')
    }
    const res = await query<{ id: string; name: string; email: string; role: UserRole }>(
      `SELECT id, name, email, role
       FROM users
       WHERE is_active = TRUE
       ORDER BY
         CASE role
           WHEN 'admin' THEN 1
           WHEN 'projetista' THEN 2
           WHEN 'verificador' THEN 3
           WHEN 'aprovador' THEN 4
           WHEN 'obra' THEN 5
           WHEN 'orcamento' THEN 6
           ELSE 7
         END,
         name ASC`
    )
    return { users: res.rows }
  })

  // POST /api/auth/local-login — login local por e-mail/usuário + senha (exclusivo para DEV)
  app.post<{ Body: LocalLoginBody }>(
    '/api/auth/local-login',
    { config: { rateLimit: AUTH_RATE_LIMIT } },
    async (request, reply) => {
    if (config.nodeEnv === 'production') {
      throw unauthorized('Login por senha local desabilitado em produção. Utilize Google Auth.')
    }

    const rawIdentifier = (request.body?.identifier ?? request.body?.email ?? '').trim().toLowerCase()
    const password = request.body?.password ?? ''
    if (!rawIdentifier || !password) {
      throw badRequest('Informe o e-mail/usuário e a senha para entrar.')
    }

    const res = await query<{
      id: string
      name: string
      email: string
      password_hash: string
      role: UserRole
      is_active: boolean
    }>(
      `SELECT id, name, email, password_hash, role, is_active
       FROM users
       WHERE LOWER(email) = $1
          OR LOWER(split_part(email, '@', 1)) = $1
          OR LOWER(name) = $1
       ORDER BY (LOWER(email) = $1) DESC
       LIMIT 1`,
      [rawIdentifier]
    )

    const user = res.rows[0]
    if (!user) {
      throw unauthorized('E-mail/usuário ou senha inválidos.')
    }
    if (!user.is_active) {
      throw unauthorized('Usuário inativo. Solicite ativação ao administrador.')
    }

    const validPassword = await bcrypt.compare(password, user.password_hash)
    if (!validPassword) {
      throw unauthorized('E-mail/usuário ou senha inválidos.')
    }

    await recordAuditLog({
      actorId: user.id,
      action: 'AUTH_LOGIN_LOCAL_DEV',
      metadata: { ip: request.ip, email: user.email, role: user.role }
    })

    return issueUserSession(
      { id: user.id, name: user.name, email: user.email, role: user.role },
      reply
    )
    }
  )

  // POST /api/auth/dev-admin-login — acesso rápido exclusivo para ambiente local/DEV
  app.post<{ Body: DevAdminLoginBody }>('/api/auth/dev-admin-login', async (request, reply) => {
    if (config.nodeEnv === 'production') {
      throw unauthorized('Login DEV desabilitado em produção. Utilize Google Auth.')
    }

    const requestedEmail = request.body?.email?.trim().toLowerCase() || 'admin@local'
    const res = await query<{
      id: string
      name: string
      email: string
      role: UserRole
      is_active: boolean
    }>(
      `SELECT id, name, email, role, is_active
       FROM users
       WHERE LOWER(email) = $1
       LIMIT 1`,
      [requestedEmail]
    )

    const user = res.rows[0]
    if (!user || !user.is_active) {
      throw unauthorized(`Usuário DEV "${requestedEmail}" não encontrado ou inativo.`)
    }

    await recordAuditLog({
      actorId: user.id,
      action: 'AUTH_LOGIN_DEV',
      metadata: { ip: request.ip, email: user.email, role: user.role }
    })

    return issueUserSession(user, reply)
  })

  app.post<{ Body: LoginBody }>(
    '/api/auth/login',
    { config: { rateLimit: AUTH_RATE_LIMIT } },
    async (request, reply) => {
      if (config.nodeEnv === 'production') {
        throw unauthorized('Em produção, utilize exclusivamente o login com Google Auth.')
      }
      const email = request.body?.email?.trim().toLowerCase() ?? ''
      const password = request.body?.password ?? ''

      if (!email || !password) {
        throw badRequest('Informe e-mail e senha para entrar.')
      }

      const res = await query<{
        id: string
        name: string
        email: string
        password_hash: string
        role: UserRole
        is_active: boolean
      }>(
        `SELECT id, name, email, password_hash, role, is_active
         FROM users
         WHERE LOWER(email) = $1`,
        [email]
      )

      const user = res.rows[0]
      if (!user || !user.is_active) {
        throw unauthorized('Credenciais inválidas ou usuário inativo.')
      }

      const passwordMatches = await bcrypt.compare(password, user.password_hash)
      if (!passwordMatches) {
        throw unauthorized('Credenciais inválidas ou usuário inativo.')
      }

      await recordAuditLog({
        actorId: user.id,
        action: 'AUTH_LOGIN',
        metadata: { ip: request.ip, email: user.email }
      })

      return issueUserSession(
        { id: user.id, name: user.name, email: user.email, role: user.role },
        reply
      )
    }
  )

  app.post(
    '/api/auth/logout',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireAuthUser(request)
      const expiresAt = user.exp
        ? new Date(user.exp * 1000)
        : new Date(Date.now() + 8 * 60 * 60 * 1000)

      await query(
        `INSERT INTO revoked_tokens (jti, expires_at)
         VALUES ($1, $2)
         ON CONFLICT (jti) DO NOTHING`,
        [user.jti, expiresAt.toISOString()]
      )

      await recordAuditLog({
        actorId: user.id,
        action: 'AUTH_LOGOUT',
        metadata: { jti: user.jti }
      })

      reply.clearCookie(AUTH_COOKIE_NAME, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: config.cookieSecure
      })
      return { ok: true, message: 'Logout realizado com sucesso.' }
    }
  )

  app.get(
    '/api/auth/me',
    { preHandler: [authenticate] },
    async (request) => {
      const user = requireAuthUser(request)
      const membershipsRes = await query<{
        obra_id: string
        obra_code: string
        obra_name: string
        role_override: UserRole | null
        disciplines_allowed: string[]
      }>(
        `SELECT m.obra_id, o.code AS obra_code, o.name AS obra_name,
                m.role_override, m.disciplines_allowed
         FROM obra_memberships m
         JOIN obras o ON o.id = m.obra_id
         WHERE m.user_id = $1
         ORDER BY o.code ASC`,
        [user.id]
      )

      return {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role
        },
        memberships: membershipsRes.rows.map((row) => ({
          obraId: row.obra_id,
          obraCode: row.obra_code,
          obraName: row.obra_name,
          effectiveRole: row.role_override ?? user.role,
          disciplinesAllowed: row.disciplines_allowed
        }))
      }
    }
  )
}
