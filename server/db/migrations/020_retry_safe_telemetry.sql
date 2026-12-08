-- Separate keys keep retries idempotent without merging historical rows or
-- treating a manually logged incident as an automatic one.
ALTER TABLE incidents ADD COLUMN automatic_streak_started_at TIMESTAMPTZ;
CREATE UNIQUE INDEX incidents_automatic_streak_key
  ON incidents (table_id, automatic_streak_started_at)
  WHERE automatic_streak_started_at IS NOT NULL;

ALTER TABLE noise_readings ADD COLUMN persistence_key UUID;
CREATE UNIQUE INDEX noise_readings_persistence_key
  ON noise_readings (persistence_key) WHERE persistence_key IS NOT NULL;
