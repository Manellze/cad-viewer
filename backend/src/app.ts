import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import Fastify, { type FastifyInstance } from 'fastify'
import { config } from './config/env.js'
import { query } from './db/pool.js'
import { adminRoutes } from './routes/adminRoutes.js'
import { annotationsRoutes } from './routes/annotationsRoutes.js'
import { approvalsRoutes } from './routes/approvalsRoutes.js'
import { auditRoutes } from './routes/auditRoutes.js'
import { authRoutes } from './routes/authRoutes.js'
import { budgetRoutes } from './routes/budgetRoutes.js'
import { documentsRoutes } from './routes/documentsRoutes.js'
import { kanbanRoutes } from './routes/kanbanRoutes.js'
import { obrasRoutes } from './routes/obrasRoutes.js'
import { planMarkupsRoutes } from './routes/planMarkupsRoutes.js'
import { plotQrRoutes } from './routes/plotQrRoutes.js'
import { reportsRoutes } from './routes/reportsRoutes.js'
import { schedulesRoutes } from './routes/schedulesRoutes.js'
import { usersRoutes } from './routes/usersRoutes.js'
import { HttpError } from './utils/httpError.js'

const DB_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (starting up)
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08006'  // connection_failure
])

function isDatabaseUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: string; message?: string; errors?: unknown[] }
  if (err.code && DB_UNAVAILABLE_CODES.has(err.code)) return true
  if (typeof err.message === 'string') {
    const msg = err.message.toLowerCase()
    if (
      msg.includes('connection terminated unexpectedly') ||
      msg.includes('the database system is starting up') ||
      msg.includes('timeout expired')
    ) {
      return true
    }
  }
  if (Array.isArray(err.errors)) {
    return err.errors.some((inner) => isDatabaseUnavailableError(inner))
  }
  return false
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.nodeEnv !== 'test',
    bodyLimit: config.maxUploadBytes
  })

  await app.register(cors, {
    origin: config.corsOrigin,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Disposition', 'X-File-SHA256']
  })

  await app.register(cookie)

  await app.register(multipart, {
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1
    }
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {})
      })
    }

    const pgCode = (error as { code?: string }).code
    if (pgCode === 'FST_REQ_FILE_TOO_LARGE' || pgCode === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      const limitMb = Math.round(config.maxUploadBytes / (1024 * 1024))
      return reply.code(413).send({
        error: 'FILE_TOO_LARGE',
        message: `Arquivo excede o limite máximo permitido no servidor (${limitMb} MB).`
      })
    }
    if (pgCode === '23505') {
      return reply.code(409).send({
        error: 'CONFLICT',
        message: 'Registro duplicado viola restrição de unicidade.'
      })
    }
    if (pgCode === '23503') {
      return reply.code(400).send({
        error: 'FOREIGN_KEY_VIOLATION',
        message: 'Referência inválida para registro relacionado.'
      })
    }
    if (pgCode === '22P02') {
      return reply.code(400).send({
        error: 'INVALID_SYNTAX',
        message: 'Formato de identificador ou parâmetro inválido.'
      })
    }

    if (isDatabaseUnavailableError(error)) {
      app.log.warn({ err: error }, 'PostgreSQL temporariamente indisponível')
      return reply.code(503).send({
        error: 'DATABASE_UNAVAILABLE',
        message:
          'Banco de dados temporariamente indisponível (reconectando após hibernação ou reinício). Tente novamente em alguns segundos.'
      })
    }

    app.log.error(error)
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Ocorreu um erro interno inesperado.'
    })
  })

  app.get('/api/health', async (_request, reply) => {
    try {
      await query('SELECT 1')
      return { status: 'ok', timestamp: new Date().toISOString() }
    } catch (err) {
      if (isDatabaseUnavailableError(err)) {
        return reply.code(503).send({
          status: 'degraded',
          error: 'DATABASE_UNAVAILABLE',
          message: 'PostgreSQL indisponível ou reiniciando.'
        })
      }
      throw err
    }
  })

  await app.register(authRoutes)
  await app.register(obrasRoutes)
  await app.register(documentsRoutes)
  await app.register(approvalsRoutes)
  await app.register(annotationsRoutes)
  await app.register(plotQrRoutes)
  await app.register(auditRoutes)
  await app.register(kanbanRoutes)
  await app.register(schedulesRoutes)
  await app.register(reportsRoutes)
  await app.register(budgetRoutes)
  await app.register(usersRoutes)
  await app.register(adminRoutes)
  await app.register(planMarkupsRoutes)

  return app
}
