-- 009_user_delete_safe_fks.sql
-- Permite exclusão segura de usuários preservando o histórico documental/auditoria:
--  1. Remove FK audit_logs.actor_id para manter audit_logs estritamente append-only (sem UPDATE via ON DELETE SET NULL)
--  2. Converte FKs históricas de autoria para NULLABLE + ON DELETE SET NULL

ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_actor_id_fkey;

ALTER TABLE revisions ALTER COLUMN uploaded_by DROP NOT NULL;
ALTER TABLE revisions DROP CONSTRAINT IF EXISTS revisions_uploaded_by_fkey;
ALTER TABLE revisions
  ADD CONSTRAINT revisions_uploaded_by_fkey
  FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE annotations ALTER COLUMN author_id DROP NOT NULL;
ALTER TABLE annotations DROP CONSTRAINT IF EXISTS annotations_author_id_fkey;
ALTER TABLE annotations
  ADD CONSTRAINT annotations_author_id_fkey
  FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE plot_emissions ALTER COLUMN issued_by DROP NOT NULL;
ALTER TABLE plot_emissions DROP CONSTRAINT IF EXISTS plot_emissions_issued_by_fkey;
ALTER TABLE plot_emissions
  ADD CONSTRAINT plot_emissions_issued_by_fkey
  FOREIGN KEY (issued_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE kanban_tasks ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE kanban_tasks DROP CONSTRAINT IF EXISTS kanban_tasks_created_by_fkey;
ALTER TABLE kanban_tasks
  ADD CONSTRAINT kanban_tasks_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE kanban_task_comments ALTER COLUMN author_id DROP NOT NULL;
ALTER TABLE kanban_task_comments DROP CONSTRAINT IF EXISTS kanban_task_comments_author_id_fkey;
ALTER TABLE kanban_task_comments
  ADD CONSTRAINT kanban_task_comments_author_id_fkey
  FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE deliverable_schedules ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE deliverable_schedules DROP CONSTRAINT IF EXISTS deliverable_schedules_created_by_fkey;
ALTER TABLE deliverable_schedules
  ADD CONSTRAINT deliverable_schedules_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
