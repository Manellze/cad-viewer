-- Migration 001: Initial schema for AC CAD Platform (Fase 1 - MVP Multiusuário)
-- Mirrors db/schema.sql for incremental migration tracking.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (
    role IN ('admin', 'projetista', 'verificador', 'aprovador', 'obra', 'orcamento', 'leitor')
  ),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_active ON users (is_active);

CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires_at ON revoked_tokens (expires_at);

CREATE TABLE IF NOT EXISTS obras (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  location TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_obras_status ON obras (status);

CREATE TABLE IF NOT EXISTS disciplines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS obra_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras (id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_override TEXT CHECK (
    role_override IS NULL OR role_override IN (
      'admin', 'projetista', 'verificador', 'aprovador', 'obra', 'orcamento', 'leitor'
    )
  ),
  disciplines_allowed JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_obra_memberships_obra_user UNIQUE (obra_id, user_id),
  CONSTRAINT chk_obra_memberships_disciplines_array CHECK (jsonb_typeof(disciplines_allowed) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_obra_memberships_user ON obra_memberships (user_id);
CREATE INDEX IF NOT EXISTS idx_obra_memberships_obra ON obra_memberships (obra_id);

CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras (id) ON DELETE CASCADE,
  discipline_id UUID NOT NULL REFERENCES disciplines (id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  qr_token TEXT NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(16), 'hex'),
  current_revision_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_documents_obra_code UNIQUE (obra_id, code)
);

CREATE INDEX IF NOT EXISTS idx_documents_obra ON documents (obra_id);
CREATE INDEX IF NOT EXISTS idx_documents_discipline ON documents (discipline_id);
CREATE INDEX IF NOT EXISTS idx_documents_current_rev ON documents (current_revision_id);

CREATE TABLE IF NOT EXISTS revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  rev_label TEXT NOT NULL,
  seq_number INTEGER NOT NULL CHECK (seq_number >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'in_review', 'approved', 'rejected', 'obsolete')
  ),
  file_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
  file_sha256 TEXT NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  qr_token TEXT NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(16), 'hex'),
  uploaded_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  CONSTRAINT uq_revisions_doc_label UNIQUE (document_id, rev_label),
  CONSTRAINT uq_revisions_doc_seq UNIQUE (document_id, seq_number)
);

CREATE INDEX IF NOT EXISTS idx_revisions_document ON revisions (document_id);
CREATE INDEX IF NOT EXISTS idx_revisions_status ON revisions (status);
CREATE INDEX IF NOT EXISTS idx_revisions_uploaded_by ON revisions (uploaded_by);

CREATE UNIQUE INDEX IF NOT EXISTS uq_revisions_one_approved_per_document
  ON revisions (document_id)
  WHERE status = 'approved';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_documents_current_revision'
  ) THEN
    ALTER TABLE documents
      ADD CONSTRAINT fk_documents_current_revision
      FOREIGN KEY (current_revision_id)
      REFERENCES revisions (id)
      ON DELETE SET NULL
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS approval_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID REFERENCES documents (id) ON DELETE CASCADE,
  discipline_id UUID REFERENCES disciplines (id) ON DELETE CASCADE,
  step_order INTEGER NOT NULL CHECK (step_order > 0),
  required_role TEXT NOT NULL CHECK (
    required_role IN ('admin', 'projetista', 'verificador', 'aprovador', 'obra', 'orcamento', 'leitor')
  ),
  CONSTRAINT chk_approval_steps_target CHECK (
    (document_id IS NOT NULL AND discipline_id IS NULL)
    OR (document_id IS NULL AND discipline_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_steps_doc_order
  ON approval_steps (document_id, step_order)
  WHERE document_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_steps_disc_order
  ON approval_steps (discipline_id, step_order)
  WHERE discipline_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS revision_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id UUID NOT NULL REFERENCES revisions (id) ON DELETE CASCADE,
  step_order INTEGER NOT NULL CHECK (step_order > 0),
  required_role TEXT NOT NULL CHECK (
    required_role IN ('admin', 'projetista', 'verificador', 'aprovador', 'obra', 'orcamento', 'leitor')
  ),
  actor_id UUID REFERENCES users (id) ON DELETE SET NULL,
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'approved', 'rejected')),
  comment TEXT,
  decided_at TIMESTAMPTZ,
  CONSTRAINT uq_revision_approvals_rev_step UNIQUE (revision_id, step_order)
);

CREATE INDEX IF NOT EXISTS idx_revision_approvals_revision ON revision_approvals (revision_id);
CREATE INDEX IF NOT EXISTS idx_revision_approvals_pending ON revision_approvals (decision, required_role);

CREATE TABLE IF NOT EXISTS annotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id UUID NOT NULL REFERENCES revisions (id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  body TEXT NOT NULL,
  anchor_x DOUBLE PRECISION,
  anchor_y DOUBLE PRECISION,
  layer_name TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_annotations_revision ON annotations (revision_id);
CREATE INDEX IF NOT EXISTS idx_annotations_status ON annotations (status);
CREATE INDEX IF NOT EXISTS idx_annotations_author ON annotations (author_id);

CREATE TABLE IF NOT EXISTS annotation_mentions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  annotation_id UUID NOT NULL REFERENCES annotations (id) ON DELETE CASCADE,
  mentioned_user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  notified_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  CONSTRAINT uq_annotation_mentions_pair UNIQUE (annotation_id, mentioned_user_id)
);

CREATE INDEX IF NOT EXISTS idx_annotation_mentions_user ON annotation_mentions (mentioned_user_id, read_at);

CREATE TABLE IF NOT EXISTS distribution_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras (id) ON DELETE CASCADE,
  discipline_id UUID REFERENCES disciplines (id) ON DELETE SET NULL,
  recipient_name TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  role_label TEXT,
  notify_on_obsolete BOOLEAN NOT NULL DEFAULT TRUE,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS idx_distribution_lists_obra ON distribution_lists (obra_id, active);
CREATE INDEX IF NOT EXISTS idx_distribution_lists_obsolete
  ON distribution_lists (obra_id, discipline_id)
  WHERE active = TRUE AND notify_on_obsolete = TRUE;

CREATE TABLE IF NOT EXISTS plot_emissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id UUID NOT NULL REFERENCES revisions (id) ON DELETE CASCADE,
  issued_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  copies_count INTEGER NOT NULL DEFAULT 1 CHECK (copies_count > 0),
  notes TEXT,
  qr_payload_url TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_plot_emissions_revision ON plot_emissions (revision_id);
CREATE INDEX IF NOT EXISTS idx_plot_emissions_issued_at ON plot_emissions (issued_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID REFERENCES users (id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  obra_id UUID REFERENCES obras (id) ON DELETE SET NULL,
  document_id UUID REFERENCES documents (id) ON DELETE SET NULL,
  revision_id UUID REFERENCES revisions (id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_obra ON audit_logs (obra_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_document ON audit_logs (document_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_revision ON audit_logs (revision_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_audit_logs_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only and cannot be modified or deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_logs_mutation();
