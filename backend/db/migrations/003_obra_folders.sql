-- Fase 4+: Pastas padrão por obra (31 pastas de engenharia/gestão)

CREATE TABLE IF NOT EXISTS obra_folders (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id       UUID NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  discipline_id UUID REFERENCES disciplines(id) ON DELETE SET NULL,
  sort_order    INT NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (obra_id, name)
);

CREATE INDEX IF NOT EXISTS idx_obra_folders_obra_id
  ON obra_folders (obra_id, sort_order, name);
