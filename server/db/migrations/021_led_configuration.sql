CREATE SEQUENCE led_config_version MAXVALUE 4294967295;

ALTER TABLE tables
  ADD COLUMN led_config_version BIGINT NOT NULL DEFAULT nextval('led_config_version'),
  ADD COLUMN led_green_floor DOUBLE PRECISION NOT NULL DEFAULT 50 CHECK (led_green_floor BETWEEN 0 AND 150),
  ADD COLUMN led_red_step DOUBLE PRECISION NOT NULL DEFAULT 5 CHECK (led_red_step BETWEEN 0 AND 50);

-- Globally increasing revisions also cover assigning a node ID to a different table.
CREATE FUNCTION revise_led_configuration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.sensor_node_id, NEW.warning_threshold, NEW.critical_threshold,
         NEW.calibration_gain, NEW.calibration_offset_db, NEW.led_green_floor, NEW.led_red_step)
     IS DISTINCT FROM
     ROW(OLD.sensor_node_id, OLD.warning_threshold, OLD.critical_threshold,
         OLD.calibration_gain, OLD.calibration_offset_db, OLD.led_green_floor, OLD.led_red_step)
  THEN
    NEW.led_config_version := nextval('led_config_version');
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER revise_led_configuration BEFORE UPDATE ON tables
  FOR EACH ROW EXECUTE FUNCTION revise_led_configuration();

ALTER TABLE sensor_status ADD COLUMN applied_led_config_version BIGINT
  CHECK (applied_led_config_version BETWEEN 0 AND 4294967295);
