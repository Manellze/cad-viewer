-- 011_markup_drafts.sql
-- Rascunhos em andamento do Editor de Marcações (separados das marcações consolidadas)

CREATE TABLE IF NOT EXISTS plan_markup_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  markup_doc_id UUID NOT NULL REFERENCES plan_markup_documents(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL DEFAULT 1 CHECK (page_number >= 1),
  payload_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (markup_doc_id, user_id, page_number)
);

CREATE INDEX IF NOT EXISTS idx_plan_markup_drafts_lookup
  ON plan_markup_drafts (markup_doc_id, user_id, page_number);
