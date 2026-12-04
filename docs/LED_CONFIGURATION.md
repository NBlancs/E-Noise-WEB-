# ESP32 LED configuration

Firmware 1.3.0 updates the five green, three yellow, and two red LEDs from each completed reading window. It adjusts the same unadjusted, one-decimal `db_level` value it sends over MQTT. The backend applies the software gain and offset to that raw value once for incident processing and dashboard reporting. The backend remains the authority for critical-bulb blinking.

## MQTT and startup

| Topic under `enoise/<node>/` | Direction | Content |
|---|---|---|
| `config` | Backend to node, retained QoS 1 | Warning threshold, critical threshold, gain, offset, green floor, red step, and numeric `config_version` |
| `config-ack` | Node to backend, non-retained | The numeric `config_version` the node is using |
| `telemetry` | Node to backend | Raw `db_level` and the active `config_version` alongside existing firmware and sequence fields |
| `led` | Backend to node, non-retained QoS 1 | Critical authorization on changes, the first reading after reconnect, and a heartbeat on the first reading at least ten seconds after the previous command |

The six configuration values are canonical decimal strings so the firmware can parse them to the same double values the backend uses. Defaults are 68 and 75 dB (est.), gain 1, offset 0, green floor 50, and red step 5. The node keeps a validated, versioned blob in Preferences/NVS scoped to its node ID. If it finds no valid saved record it uses the defaults and reports version 0. Older revisions and same-version conflicts are rejected. Repeated copies of the same revision skip the flash write. A failed NVS write leaves the new configuration active in RAM until reboot and is logged on Serial.

Run `npm run db:migrate` under `server/` before starting the updated backend. Migration 021 gives the configuration a persistent global revision. Threshold, adjustment, band, and node-ID changes advance the revision. The backend publishes the configuration on connection, relevant API edits, and retries if telemetry still reports a different version. Compare the table's `led_config_version` and `sensor_status.applied_led_config_version` in its API response. The broker ACL must allow the node to subscribe to `config` and publish to `config-ack` for its node ID.

Firmware 1.6.2 and later follow ordinary LED counts from a complete `led` command. The API sends these counts while the device reports an older configuration revision and switches to critical-only commands as soon as telemetry confirms the new revision. A critical-only command selects local rendering with the applied configuration. When readings return below critical, the blinking indicator clears with the current reading. If MQTT disconnects, the critical bulb stops when the ESP32 detects the loss. The ordinary LEDs hold their previous state until the 30-second disconnect or heartbeat timeout, whichever comes first. After reconnecting the bar waits for a fresh command.

If restoring an older database backup drops the global revision below one already saved on a node, the node keeps the newer saved revision. The restored deployment needs a revision higher than the saved one before sending a replacement.

## Automated verification

Compile the portable firmware test with a C++17 compiler, then compare it against the backend from the repository root.

```powershell
$ledTest = Join-Path $env:TEMP 'enoise-led-bar-test.exe'
c++ -std=c++17 firmware/tests/led_bar_test.cpp -o $ledTest
node tools/test-led-parity.mjs $ledTest
```

With the server and simulator dependencies installed, run the MQTT integration test against a dedicated local `TEST_DATABASE_URL`. Like the backend test suite, this test resets that database's schema.

```powershell
node --test tools/simulator/tests/led-config.test.js
```
