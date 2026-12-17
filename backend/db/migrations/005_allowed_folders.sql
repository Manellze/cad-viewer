-- Adiciona controle granular de pastas permitidas por obra em obra_memberships
-- NULL = acesso a todas as pastas da obra; array JSONB = restrito às pastas especificadas

ALTER TABLE obra_memberships
  ADD COLUMN IF NOT EXISTS allowed_folders JSONB DEFAULT NULL;
