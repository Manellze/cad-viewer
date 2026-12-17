/**
 * resetProduction.ts — Script seguro de limpeza de dados de teste para produção na VPS.
 *
 * O que remove:
 *  - Todas as obras fictícias, pastas, vínculos, documentos, revisões, aprovações,
 *    apontamentos, menções, listas de distribuição, plotagens, tarefas Kanban,
 *    entregas programadas, marcações em planta, rascunhos, logs de e-mail/auditoria e tokens revogados.
 *  - Todos os usuários fictícios (*@local e *@accad.local).
 *  - Todos os arquivos de upload e cache (.dxf-cache) dentro de STORAGE_DIR (preservando .gitkeep).
 *
 * O que preserva:
 *  - Schema completo, schema_migrations, disciplinas padrão (ARQ, EST, ELE, HID) e approval_steps.
 *  - O usuário Administrador real definido via ADMIN_EMAIL / ADMIN_NAME / ADMIN_PASSWORD
 *    (ou mantém o admin real existente caso ADMIN_EMAIL não seja informado).
 *
 * Uso obrigatório com confirmação explícita:
 *   npm run db:reset:prod -- --confirm-production-reset
 */

import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config/env.js'
import { closePool, withTransaction } from '../db/pool.js'

const CONFIRM_FLAG = '--confirm-production-reset'

function sanitizeDbUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`
  } catch {
    return '[DATABASE_URL configurada]'
  }
}

async function cleanStorageDirectory(storageDir: string): Promise<number> {
  await fsp.mkdir(storageDir, { recursive: true })
  const entries = await fsp.readdir(storageDir, { withFileTypes: true })
  let removed = 0
  for (const entry of entries) {
    if (entry.name === '.gitkeep') continue
    const fullPath = path.join(storageDir, entry.name)
    await fsp.rm(fullPath, { recursive: true, force: true })
    removed += 1
  }
  const gitkeepPath = path.join(storageDir, '.gitkeep')
  await fsp.writeFile(
    gitkeepPath,
    '# Keeps the empty storage directory tracked in Git for VPS deployments\n',
    'utf8'
  )
  return removed
}

async function main(): Promise<void> {
  if (!process.argv.includes(CONFIRM_FLAG)) {
    console.error(
      `[db:reset:prod] Operação bloqueada por segurança.\n` +
        `Alvo conectado: ${sanitizeDbUrl(config.databaseUrl)}\n` +
        `Storage alvo:   ${config.storageDir}\n\n` +
        `Para confirmar a limpeza definitiva dos dados de teste, execute:\n` +
        `  npm run db:reset:prod -- ${CONFIRM_FLAG}`
    )
    process.exitCode = 1
    return
  }

  console.log(`[db:reset:prod] Conectado em: ${sanitizeDbUrl(config.databaseUrl)}`)
  console.log(`[db:reset:prod] Limpando tabelas transacionais e dados fictícios...`)

  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase() ?? ''
  const adminName = process.env.ADMIN_NAME?.trim() || 'Administrador AC Engenharia'
  const adminPassword = process.env.ADMIN_PASSWORD?.trim() ?? ''

  await withTransaction(async (client) => {
    const tablesToClear = [
      'plan_markup_drafts',
      'plan_markups',
      'plan_markup_documents',
      'kanban_task_comments',
      'kanban_tasks',
      'kanban_columns',
      'deliverable_schedules',
      'annotation_mentions',
      'annotations',
      'plot_emissions',
      'revision_approvals',
      'revisions',
      'documents',
      'distribution_lists',
      'obra_folders',
      'obra_memberships',
      'obras',
      'email_logs',
      'audit_logs',
      'revoked_tokens'
    ]

    for (const table of tablesToClear) {
      const existsRes = await client.query<{ reg: string | null }>(
        'SELECT to_regclass($1)::text AS reg',
        [`public.${table}`]
      )
      if (existsRes.rows[0]?.reg) {
        await client.query(`TRUNCATE TABLE ${table} RESTART IDENTITY CASCADE`)
      }
    }

    if (adminEmail) {
      // Remove todos os usuários exceto o ADMIN_EMAIL configurado
      await client.query('DELETE FROM users WHERE LOWER(email) <> $1', [adminEmail])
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
      // Sem ADMIN_EMAIL: remove usuários fictícios de teste preservando apenas o primeiro admin restante
      await client.query(
        `DELETE FROM users
         WHERE LOWER(email) LIKE '%@local'
            OR LOWER(email) LIKE '%@accad.local'`
      )
    }
  })

  const removedEntries = await cleanStorageDirectory(config.storageDir)
  console.log(
    `[db:reset:prod] Concluído com sucesso! Storage limpo (${removedEntries} item(ns) removido(s); .gitkeep preservado).`
  )
}

main()
  .catch((err) => {
    console.error('[db:reset:prod] Erro durante limpeza de produção:', err)
    process.exitCode = 1
  })
  .finally(async () => {
    await closePool()
  })
