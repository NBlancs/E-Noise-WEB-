-- 019: late sound labels, confirmation time of at least 1 s, client session
-- revocation. Only ADDS columns and a constraint: no existing row is changed,
-- so the code from before this migration keeps working with it (run it
-- before deploying the new code).

-- Late labels ---------------------------------------------------------------
-- An incident is recorded from the dB level and confirmation_seconds alone.
-- If it had no usable sound label at that moment (UNVERIFIED), labels that
-- arrive later are still applied to it: while the loud streak lasts and up
-- to 15 s after it ends (label_until). NULL = nothing is waiting.
ALTER TABLE sensor_status ADD COLUMN IF NOT EXISTS label_incident_id INTEGER
  REFERENCES incidents (id) ON DELETE SET NULL;
ALTER TABLE sensor_status ADD COLUMN IF NOT EXISTS label_until TIMESTAMPTZ;

-- Confirmation time ---------------------------------------------------------
-- 0 s would turn the first loud reading into an incident. NOT VALID: existing
-- rows are not checked (or changed); every new or edited row must be >= 1.
ALTER TABLE tables DROP CONSTRAINT IF EXISTS tables_confirmation_min;
ALTER TABLE tables ADD CONSTRAINT tables_confirmation_min
  CHECK (confirmation_seconds >= 1) NOT VALID;

-- Client sessions -------------------------------------------------------------
-- Same idea as admins.token_version (migration 016): every client JWT carries
-- this number; changing the password increases it, which signs out every
-- other session of that account. Tokens issued before this migration count
-- as version 0, so nobody is signed out by the migration itself.
ALTER TABLE occupants ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
