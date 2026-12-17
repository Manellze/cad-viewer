import 'dotenv/config'
import path from 'node:path'

export interface AppConfig {
  port: number
  host: string
  nodeEnv: string
  appBaseUrl: string
  corsOrigin: string
  databaseUrl: string
  jwtSecret: string
  jwtExpiresIn: string
  googleClientId: string
  cookieSecure: boolean
  storageDir: string
  maxUploadBytes: number
  smtp: {
    host: string
    port: number
    secure: boolean
    user: string
    pass: string
    from: string
  }
  ai: {
    apiUrl: string
    apiKey: string
    model: string
  }
  dwgConverter: {
    cmd: string
    odaPath: string
    dwg2dxfBin: string
  }
}

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback
  return value.toLowerCase() === 'true' || value === '1'
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV ?? 'development'
  const databaseUrl =
    process.env.DATABASE_URL ??
    'postgresql://accad:accad_dev_password@localhost:5433/accad_platform'
  const jwtSecret =
    process.env.JWT_SECRET ??
    (nodeEnv === 'production'
      ? ''
      : 'dev-only-insecure-secret-change-in-production-32chars')

  if (!jwtSecret || jwtSecret.length < 16) {
    throw new Error('JWT_SECRET must be set with at least 16 characters.')
  }

  const maxUploadMb = parseIntEnv(process.env.MAX_UPLOAD_MB, 500)

  const smtpPort = parseIntEnv(process.env.SMTP_PORT, 587)
  const smtpSecure = parseBoolEnv(process.env.SMTP_SECURE, smtpPort === 465)

  return {
    port: parseIntEnv(process.env.PORT, 3001),
    host: process.env.HOST ?? '0.0.0.0',
    nodeEnv,
    appBaseUrl: (process.env.APP_BASE_URL ?? process.env.APP_URL ?? 'http://localhost:3001').replace(/\/+$/, ''),
    corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
    databaseUrl,
    jwtSecret,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '8h',
    googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() ?? '',
    cookieSecure: parseBoolEnv(process.env.COOKIE_SECURE, nodeEnv === 'production'),
    storageDir: path.resolve(process.cwd(), process.env.STORAGE_DIR ?? './storage'),
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    smtp: {
      host: process.env.SMTP_HOST?.trim() ?? '',
      port: smtpPort,
      secure: smtpSecure,
      user: process.env.SMTP_USER?.trim() ?? '',
      pass: process.env.SMTP_PASS ?? '',
      from:
        process.env.SMTP_FROM?.trim() ||
        process.env.MAIL_FROM?.trim() ||
        'AC Gestão de Projetos <no-reply@accad.local>'
    },
    ai: {
      apiUrl: process.env.AI_API_URL?.trim() ?? '',
      apiKey: process.env.AI_API_KEY?.trim() ?? '',
      model: process.env.AI_MODEL?.trim() ?? 'gpt-4o-mini'
    },
    dwgConverter: {
      cmd: process.env.DWG_CONVERTER_CMD?.trim() ?? '',
      odaPath: process.env.ODA_CONVERTER_PATH?.trim() ?? '',
      dwg2dxfBin: process.env.DWG2DXF_BIN?.trim() ?? ''
    }
  }
}

export const config: AppConfig = loadConfig()
