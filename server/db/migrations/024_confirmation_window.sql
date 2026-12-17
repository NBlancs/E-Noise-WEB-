-- One [arrival time in milliseconds, peak dB] per loud second, per sensor.
ALTER TABLE sensor_status ADD COLUMN loud_samples JSONB NOT NULL DEFAULT '[]'::jsonb;
