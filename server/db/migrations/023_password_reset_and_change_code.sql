-- 023: "Forgot password" links and emailed codes for changing a password.
-- Admins (admins) and clients (occupants) each get:
--   password_reset_token_hash / password_reset_expires_at
--     SHA-256 of the one-time reset link token. The token itself is only in
--     the email, so a database copy can't be used to reset anyone's password.
--   password_code_hash / password_code_expires_at / password_code_attempts
--     HMAC of the 6-digit code needed to change a password while signed in,
--     when it expires, and how many wrong codes were tried.
ALTER TABLE admins ADD COLUMN IF NOT EXISTS password_reset_token_hash TEXT;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS password_reset_expires_at TIMESTAMPTZ;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS password_code_hash TEXT;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS password_code_expires_at TIMESTAMPTZ;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS password_code_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE occupants ADD COLUMN IF NOT EXISTS password_reset_token_hash TEXT;
ALTER TABLE occupants ADD COLUMN IF NOT EXISTS password_reset_expires_at TIMESTAMPTZ;
ALTER TABLE occupants ADD COLUMN IF NOT EXISTS password_code_hash TEXT;
ALTER TABLE occupants ADD COLUMN IF NOT EXISTS password_code_expires_at TIMESTAMPTZ;
ALTER TABLE occupants ADD COLUMN IF NOT EXISTS password_code_attempts INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS uq_admins_password_reset_token_hash
  ON admins (password_reset_token_hash) WHERE password_reset_token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_occupants_password_reset_token_hash
  ON occupants (password_reset_token_hash) WHERE password_reset_token_hash IS NOT NULL;
