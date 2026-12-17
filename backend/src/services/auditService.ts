import type { Queryable } from '../db/pool.js'
import { pool } from '../db/pool.js'

export interface AuditLogInput {
  actorId?: string | null
  action: string
  obraId?: string | null
  documentId?: string | null
  revisionId?: string | null
  metadata?: Record<string, unknown>
}

/**
 * Inserts an immutable append-only audit entry.
 * Accepts an optional transaction `client` so audit records commit atomically with business state.
 */
export async function recordAuditLog(
  input: AuditLogInput,
  db: Queryable = pool
): Promise<string> {
  const result = await db.query<{ id: string }>(
    `INSERT INTO audit_logs (actor_id, action, obra_id, document_id, revision_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING id`,
    [
      input.actorId ?? null,
      input.action,
      input.obraId ?? null,
      input.documentId ?? null,
      input.revisionId ?? null,
      JSON.stringify(input.metadata ?? {})
    ]
  )
  return result.rows[0].id
}
