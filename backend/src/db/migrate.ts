import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closePool, pool, withTransaction } from './pool.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.resolve(__dirname, '../../db/migrations')

async function ensureMigrationsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
}

export async function runMigrations(): Promise<string[]> {
  await ensureMigrationsTable()

  const files = (await fs.readdir(MIGRATIONS_DIR))
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b))

  const existing = await pool.query<{ version: string }>('SELECT version FROM schema_migrations')
  const appliedSet = new Set(existing.rows.map((row) => row.version))
  const newlyApplied: string[] = []

  for (const file of files) {
    if (appliedSet.has(file)) {
      continue
    }
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8')
    await withTransaction(async (client) => {
      await client.query(sql)
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file])
    })
    newlyApplied.push(file)
  }

  return newlyApplied
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  runMigrations()
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `[db:migrate] Migrações aplicadas: ${applied.join(', ')}`
          : '[db:migrate] Banco já está atualizado.'
      )
    })
    .catch((err) => {
      console.error('[db:migrate] Erro ao aplicar migrações:', err)
      process.exitCode = 1
    })
    .finally(async () => {
      await closePool()
    })
}
