-- 007_audit_logs_immutable_refs.sql
-- Mantém audit_logs estritamente append-only (sem UPDATE via ON DELETE SET NULL)
-- ao permitir exclusão segura e auditada de obras, documentos e revisões.

ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_obra_id_fkey;
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_document_id_fkey;
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_revision_id_fkey;
