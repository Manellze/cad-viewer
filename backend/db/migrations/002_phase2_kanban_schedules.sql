-- Migration 002: Phase 2 — Kanban Canteiro <-> Escritório & Programação de Entregas

-- 1. Colunas do Kanban por obra
CREATE TABLE IF NOT EXISTS kanban_columns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras (id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_kanban_columns_obra_slug UNIQUE (obra_id, slug),
  CONSTRAINT uq_kanban_columns_obra_pos UNIQUE (obra_id, position)
);

CREATE INDEX IF NOT EXISTS idx_kanban_columns_obra ON kanban_columns (obra_id, position);

-- 2. Tarefas do Kanban conectando canteiro e escritório
CREATE TABLE IF NOT EXISTS kanban_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras (id) ON DELETE CASCADE,
  column_id UUID NOT NULL REFERENCES kanban_columns (id) ON DELETE RESTRICT,
  discipline_id UUID REFERENCES disciplines (id) ON DELETE SET NULL,
  document_id UUID REFERENCES documents (id) ON DELETE SET NULL,
  revision_id UUID REFERENCES revisions (id) ON DELETE SET NULL,
  annotation_id UUID REFERENCES annotations (id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  origin TEXT NOT NULL DEFAULT 'canteiro' CHECK (origin IN ('canteiro', 'escritorio')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  assignee_id UUID REFERENCES users (id) ON DELETE SET NULL,
  created_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  due_date DATE,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kanban_tasks_obra_col ON kanban_tasks (obra_id, column_id, position);
CREATE INDEX IF NOT EXISTS idx_kanban_tasks_column ON kanban_tasks (column_id);
CREATE INDEX IF NOT EXISTS idx_kanban_tasks_discipline ON kanban_tasks (obra_id, discipline_id);
CREATE INDEX IF NOT EXISTS idx_kanban_tasks_due_date ON kanban_tasks (due_date);

-- 3. Comentários em cartões do Kanban
CREATE TABLE IF NOT EXISTS kanban_task_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES kanban_tasks (id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kanban_task_comments_task ON kanban_task_comments (task_id, created_at ASC);

-- 4. Programação de entregas dos projetistas
CREATE TABLE IF NOT EXISTS deliverable_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  obra_id UUID NOT NULL REFERENCES obras (id) ON DELETE CASCADE,
  discipline_id UUID NOT NULL REFERENCES disciplines (id) ON DELETE RESTRICT,
  document_id UUID REFERENCES documents (id) ON DELETE SET NULL,
  revision_id UUID REFERENCES revisions (id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  designer_id UUID REFERENCES users (id) ON DELETE SET NULL,
  planned_date DATE NOT NULL,
  actual_date DATE,
  status TEXT NOT NULL DEFAULT 'planned' CHECK (
    status IN ('planned', 'in_progress', 'delivered', 'cancelled')
  ),
  notes TEXT,
  created_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deliverable_schedules_obra_planned
  ON deliverable_schedules (obra_id, planned_date ASC);
CREATE INDEX IF NOT EXISTS idx_deliverable_schedules_obra_disc
  ON deliverable_schedules (obra_id, discipline_id);
CREATE INDEX IF NOT EXISTS idx_deliverable_schedules_designer
  ON deliverable_schedules (designer_id);
