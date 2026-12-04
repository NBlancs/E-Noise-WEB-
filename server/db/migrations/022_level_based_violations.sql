ALTER TABLE incidents DROP CONSTRAINT incidents_category_check;

ALTER TABLE incidents ADD CONSTRAINT incidents_category_check
  CHECK (category IS NULL OR category IN (
    'Loud Conversation', 'Mobile Phone Noise', 'Music', 'Impact Noise', 'Ambient Baseline', 'General Noise'
  ));

-- Record the policy used to start an undecided streak so a live settings
-- change cannot count time accumulated under the previous policy.
ALTER TABLE sensor_status ADD COLUMN monitoring_rule TEXT;
