-- Migração 006: Governança de Obras/Pastas, Alçadas por Pasta e Google Auth

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS google_sub TEXT UNIQUE;

ALTER TABLE obras
  ADD COLUMN IF NOT EXISTS responsible_engineer TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS document_types JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE obra_folders
  ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'two_step',
  ADD COLUMN IF NOT EXISTS verifier_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approver_user_id UUID REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE obra_folders DROP CONSTRAINT IF EXISTS obra_folders_approval_mode_check;
ALTER TABLE obra_folders
  ADD CONSTRAINT obra_folders_approval_mode_check
  CHECK (approval_mode IN ('one_step', 'two_step'));
