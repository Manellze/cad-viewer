import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg'
import { config } from '../config/env.js'

export type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000
})

// Impede crash do processo Node.js quando o SO hiberna ou o PostgreSQL reinicia
// e derruba conexões ociosas no pool.
pool.on('error', (err) => {
  console.error(
    '[pg-pool] Conexão ociosa interrompida (hibernação/reinício do banco); reconexão automática no próximo uso:',
    err.message
  )
})

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly unknown[]
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params ? [...params] : undefined)
}

/**
 * Executes `fn` inside an atomic PostgreSQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // Ignore secondary rollback error and rethrow original cause.
    }
    throw error
  } finally {
    client.release()
  }
}

export async function closePool(): Promise<void> {
  await pool.end()
}
