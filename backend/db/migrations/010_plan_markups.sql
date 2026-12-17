-- 010_plan_markups.sql
-- Editor de Marcações em Imagem (.png, .jpg, .webp) e PDF por Obra

CREATE TABLE IF NOT EXISTS plan_markup_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_key TEXT NOT NULL,
  file_size_bytes BIGINT NOT NULL DEFAULT 0,
  file_sha256 TEXT NOT NULL DEFAULT '',
  page_count INTEGER NOT NULL DEFAULT 1,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_plan_markup_docs_obra
  ON plan_markup_documents (obra_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS plan_markups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  markup_doc_id UUID NOT NULL REFERENCES plan_markup_documents(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL DEFAULT 1 CHECK (page_number >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('pin', 'line', 'arrow', 'callout')),
  label TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#ef4444',
  x1 DOUBLE PRECISION NOT NULL CHECK (x1 >= 0 AND x1 <= 1),
  y1 DOUBLE PRECISION NOT NULL CHECK (y1 >= 0 AND y1 <= 1),
  x2 DOUBLE PRECISION CHECK (x2 IS NULL OR (x2 >= 0 AND x2 <= 1)),
  y2 DOUBLE PRECISION CHECK (y2 IS NULL OR (y2 >= 0 AND y2 <= 1)),
  stroke_width DOUBLE PRECISION NOT NULL DEFAULT 2.5 CHECK (stroke_width > 0 AND stroke_width <= 20),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_plan_markups_doc_page
  ON plan_markups (markup_doc_id, page_number, created_at ASC);
