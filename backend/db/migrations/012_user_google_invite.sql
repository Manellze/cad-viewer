-- 012_user_google_invite.sql
-- Suporte a convite de usuários via Google Auth (CONVITE_PENDENTE -> ATIVO no 1º login)
-- e armazenamento de avatar_url do Google.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS invite_status TEXT NOT NULL DEFAULT 'ATIVO'
    CHECK (invite_status IN ('CONVITE_PENDENTE', 'ATIVO', 'INATIVO'));

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS avatar_url TEXT;

UPDATE users
SET invite_status = CASE WHEN is_active THEN 'ATIVO' ELSE 'INATIVO' END
WHERE invite_status IS NULL OR invite_status NOT IN ('CONVITE_PENDENTE', 'ATIVO', 'INATIVO');
