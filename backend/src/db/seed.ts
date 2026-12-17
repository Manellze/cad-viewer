import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../config/env.js'
import type { UserRole } from '../types/domain.js'
import { closePool, withTransaction } from './pool.js'

const DEV_SEED_USERS: ReadonlyArray<{ name: string; email: string; role: UserRole }> = [
  { name: 'Administrador Geral', email: 'admin@accad.local', role: 'admin' },
  { name: 'Ana Projetista', email: 'projetista@accad.local', role: 'projetista' },
  { name: 'Bruno Verificador', email: 'verificador@accad.local', role: 'verificador' },
  { name: 'Carla Aprovadora', email: 'aprovador@accad.local', role: 'aprovador' },
  { name: 'Diego Eng. Obra', email: 'obra@accad.local', role: 'obra' },
  { name: 'Elena Orçamento', email: 'orcamento@accad.local', role: 'orcamento' },
  { name: 'Fábio Leitor', email: 'leitor@accad.local', role: 'leitor' },
  // Contas de teste simplificadas por perfil (somente ambiente local/dev)
  { name: 'Admin Local', email: 'admin@local', role: 'admin' },
  { name: 'Projetista Local', email: 'projetista@local', role: 'projetista' },
  { name: 'Verificador Local', email: 'verificador@local', role: 'verificador' },
  { name: 'Aprovador Local', email: 'aprovador@local', role: 'aprovador' },
  { name: 'Obra Local', email: 'obra@local', role: 'obra' },
  { name: 'Orçamento Local', email: 'orcamento@local', role: 'orcamento' },
  { name: 'Leitor Local', email: 'leitor@local', role: 'leitor' }
]

const SEED_DISCIPLINES = [
  { code: 'ARQ', name: 'Arquitetura' },
  { code: 'EST', name: 'Estruturas' },
  { code: 'ELE', name: 'Elétrica' },
  { code: 'HID', name: 'Hidrossanitário' }
] as const

export async function runSeed(): Promise<void> {
  const isProd = config.nodeEnv === 'production'
  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase() ?? ''
  const adminName = process.env.ADMIN_NAME?.trim() || 'Administrador AC Engenharia'
  const adminPassword = process.env.ADMIN_PASSWORD?.trim() ?? ''

  if (isProd && !adminEmail) {
    throw new Error(
      'Em NODE_ENV=production, defina ADMIN_EMAIL no .env para criar o usuário administrador inicial.'
    )
  }

  await withTransaction(async (client) => {
    if (isProd || adminEmail) {
      // Produção (ou seed explícito de admin real): cria apenas o Administrador inicial
      const rawPass = adminPassword || crypto.randomBytes(32).toString('hex')
      const adminHash = await bcrypt.hash(rawPass, 10)
      await client.query(
        `INSERT INTO users (name, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, 'admin', TRUE)
         ON CONFLICT (email) DO UPDATE
           SET name = EXCLUDED.name,
               role = 'admin',
               is_active = TRUE,
               password_hash = CASE
                 WHEN $4::boolean THEN EXCLUDED.password_hash
                 ELSE users.password_hash
               END`,
        [adminName, adminEmail, adminHash, Boolean(adminPassword)]
      )
    } else {
      // Desenvolvimento local sem ADMIN_EMAIL: cria perfis de teste locais
      const defaultPasswordHash = await bcrypt.hash('Accad@123', 10)
      for (const u of DEV_SEED_USERS) {
        await client.query(
          `INSERT INTO users (name, email, password_hash, role, is_active)
           VALUES ($1, $2, $3, $4, TRUE)
           ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name`,
          [u.name, u.email, defaultPasswordHash, u.role]
        )
      }
    }

    for (const d of SEED_DISCIPLINES) {
      const res = await client.query<{ id: string }>(
        `INSERT INTO disciplines (code, name)
         VALUES ($1, $2)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [d.code, d.name]
      )
      const discId = res.rows[0].id

      // Alçada padrão por disciplina: 1) verificador -> 2) aprovador
      await client.query(
        `INSERT INTO approval_steps (discipline_id, step_order, required_role)
         VALUES ($1, 1, 'verificador')
         ON CONFLICT (discipline_id, step_order) WHERE discipline_id IS NOT NULL DO NOTHING`,
        [discId]
      )
      await client.query(
        `INSERT INTO approval_steps (discipline_id, step_order, required_role)
         VALUES ($1, 2, 'aprovador')
         ON CONFLICT (discipline_id, step_order) WHERE discipline_id IS NOT NULL DO NOTHING`,
        [discId]
      )
    }

    // Nenhuma obra fictícia é criada automaticamente no seed:
    // o administrador cadastra as obras reais manualmente em Administração -> Obras.
  })
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  runSeed()
    .then(() => {
      if (config.nodeEnv === 'production' || process.env.ADMIN_EMAIL?.trim()) {
        console.log(
          `[db:seed] Seed de produção concluído (Admin: ${process.env.ADMIN_EMAIL?.trim().toLowerCase()} + disciplinas padrão).`
        )
      } else {
        console.log('[db:seed] Dados iniciais de desenvolvimento aplicados (senha padrão: Accad@123).')
      }
    })
    .catch((err) => {
      console.error('[db:seed] Erro ao executar seed:', err)
      process.exitCode = 1
    })
    .finally(async () => {
      await closePool()
    })
}
