-- Permite status em português (ativa, pausada, concluida) mantendo compatibilidade com valores legados

ALTER TABLE obras DROP CONSTRAINT IF EXISTS obras_status_check;

ALTER TABLE obras
  ADD CONSTRAINT obras_status_check
  CHECK (status IN ('active', 'paused', 'completed', 'archived', 'ativa', 'pausada', 'concluida'));
