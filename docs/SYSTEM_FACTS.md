# System facts (exact values, with their source)

For: whoever writes the paper. Every value below is what the code on branch
`defense-fixes` does, with the file and line where it is set. "Default" means
the value used when the environment variable is not set; production can
override it (Render settings). Line numbers are for this branch; if code
moves, search for the quoted name.

Anything not checked on real hardware is marked **TODO (hardware)**.

---

## 1. Noise levels, incidents and strikes

| Fact | Value | Source |
|---|---|---|
| Unit shown in the UI | "dB (est.)": uncalibrated estimate | `capstone/src/utils/formatting.js:4` (`DB_UNIT`; `DB_CALIBRATED = false`) |
| Default warning threshold (new tables) | 68 dB (est.) | `server/src/config/thresholdDefaults.js:13`, env `DEFAULT_WARNING_THRESHOLD` |
| Default critical threshold (new tables) | 75 dB (est.) | `server/src/config/thresholdDefaults.js:14`, env `DEFAULT_CRITICAL_THRESHOLD` |
| Threshold rule | warning must be lower than critical; both 0–150 | API: `server/src/services/tablesService.js:147`, `server/src/services/thresholdsService.js:31`; database: `server/db/migrations/002_tables.sql:14` (`thresholds_ordered`); UI: `capstone/src/utils/validation.js:19` |
| Thresholds are per table | yes, editable on the Thresholds and Table Configuration pages | `tables.warning_threshold`, `tables.critical_threshold` (`002_tables.sql:6-7`) |
| Default confirmation time | 10 s | `server/src/services/tablesService.js:172`; database default `002_tables.sql:9` |
| Confirmation time range | 1–3600 s, whole seconds | API: `tablesService.js:142`, `thresholdsService.js:29`; database: `019_defense_fixes.sql:20` (`tables_confirmation_min`, new and edited rows); UI: `capstone/src/utils/validation.js:25` |
| When an incident is recorded | when a table stays at or above its critical threshold for its confirmation time. The sound label never decides this. | `server/src/services/telemetryService.js:162-163` |
| Dip tolerance inside a loud streak | up to 2 s below critical | `telemetryService.js:17` |
| Reading gap that discards an unrecorded streak | more than 5 s without a reading | `telemetryService.js:20` |
| Automatic violation | Sustained validated readings at or above critical confirm a violation on an active table. The classifier can supply a sound category. Inconclusive sound is recorded as General Noise. | server/src/services/telemetryService.js, server/src/utils/violationRules.js |
| Usable label | A majority of complete YAMNet windows must support a category, with minimum score 0.5 by default and at least a 0.10 lead over the next category in voting windows. | ml-service/category_mapping.py |
| Late labels | The same violation can receive sound metadata while the streak is active and for up to 15 seconds after it ends. | server/src/utils/violationRules.js, server/src/services/telemetryService.js |
| Strike (violation) | A confirmed incident for an assigned occupant can create a strike subject to the per-category cooldown (and optional daily cap if enabled). | server/src/services/violationsService.js |
| Who gets the strike | the occupant assigned to the table when the streak started; nobody assigned = no strike | `incidentsService.js` (`createIncident`, `occupantAt`) |
| Critical bulb (11th LED) | only for a CONFIRMED incident while the noise is still going, and only while the node is online | `telemetryService.js:199-231` (`decide`), `telemetryService.js:253`, `server/src/services/tablesService.js:113` |
| Reconnect cooldown | A gap after a confirmed event pauses detection for 120 s by default. A streak ended by verified quiet allows a fresh incident. | `VIOLATION_COOLDOWN_SECONDS`, `telemetryService.js` |
| Daily strike cap | Optional cross-category cap per occupant per rolling 24 h (default `0` = disabled) | `env.js:90` (`MAX_STRIKES_PER_DAY`), `violationsService.js:10`, `violationsService.js:42`, `violationsModel.js:33` (`countRecent`) |
| Strike cooldown | 2 h per occupant per violation category (a same-category violation within 2 h adds no strike; different categories are not blocked by each other). | `env.js:91` (`STRIKE_COOLDOWN_HOURS`), `violationsService.js:46`, `violationsModel.js:46` (`hasRecentInCategory`) |
| Ban rule | 3 strikes within the last 30 days → banned for 7 days, released from the table, strike count restarts at 0 | `server/src/data/constants.js:19` (3), `env.js:47` (30 days), `violationsService.js:7` (7 days), `violationsService.js:52-54`, `server/src/models/occupantsModel.js:64-72` |

## 2. LED band mapping (11 LEDs: 5 green, 3 yellow, 2 red, 1 critical)

Computed by the server from each reading and sent to the node; the node never
decides its LEDs. Source: `server/src/utils/ledLogic.js:22-41`, quiet floor
50 dB (`env.js:93`, `LED_GREEN_FLOOR_DB`), second red at critical + 5 dB
(`env.js:94`, `LED_RED_STEP_DB`). The floor is never closer than 10 dB to the
warning threshold (`ledLogic.js:29`).

With the default thresholds (warning 68, critical 75), in dB (est.):

| Reading | Green | Yellow | Red | Critical bulb |
|---|---|---|---|---|
| below 53.6 | 1 | 0 | 0 | off |
| 53.6 to below 57.2 | 2 | 0 | 0 | off |
| 57.2 to below 60.8 | 3 | 0 | 0 | off |
| 60.8 to below 64.4 | 4 | 0 | 0 | off |
| 64.4 to below 68 | 5 | 0 | 0 | off |
| 68 to below 70.33 (warning) | 5 | 1 | 0 | off |
| 70.33 to below 72.67 | 5 | 2 | 0 | off |
| 72.67 to below 75 | 5 | 3 | 0 | off |
| 75 to below 80 (critical) | 5 | 3 | 1 | off |
| 80 and above | 5 | 3 | 2 | off |
| at/above critical, confirmed live violation | as above | as above | as above | **blinking** (400 ms, firmware) |

At least 1 green LED is always on while the node reports (`ledLogic.js:32`).
The UI shows the level as QUIET / ELEVATED / LOUD
(`capstone/src/utils/formatting.js`, `levelLabel`).

## 3. Sound classification (ML)

| Fact | Value | Source |
|---|---|---|
| Model | Google YAMNet (521 AudioSet classes), pretrained, not fine-tuned | `ml-service/category_mapping.py:39`, `ml-service/finetune_stub.py` (a stub: no labelled dataset) |
| Number of categories | 5 | `server/src/data/constants.js:4`, `ml-service/category_mapping.py:18` |
| Category names | Loud Conversation, Mobile Phone Noise, Music, Impact Noise, Ambient Baseline | same |
| Incident categories | Any of the five sound categories or General Noise. General Noise is not an ML output. | server/db/migrations/022_level_based_violations.sql |
| Mapping | explicit class lists plus two index ranges (Singing 24–31, Music 132–276); everything else is Ambient Baseline. Hand-authored, not validated on Studify recordings. | `ml-service/category_mapping.py:1-16`, `:93-106` |
| Decision inside the service | The service compares category scores in each complete window, then requires a clear majority and sufficient mean score. Ambiguous clips are Unclassified. | ml-service/app.py, ml-service/category_mapping.py |
| When a clip is requested | After a fresh critical reading, at the existing per-table request interval and with at most one request in flight. Classification samples up to three returned clips per streak. | server/src/services/telemetryService.js, server/src/config/env.js |
| Clip length and format | Firmware 1.7.0 captures about two seconds of 16-bit mono PCM WAV near 16 kHz and reports actual timing in the 60-byte WAV header. The service also accepts earlier WAVs. | firmware/enoise_node/audio_adc.ino, ml-service/app.py |
| How it is sent | node → authenticated MQTT/TLS connection on `enoise/<node>/audio` (binary, streamed) → API → HTTPS POST `/classify` with `X-API-Key` → ML service | `audio_adc.ino`, `server/src/services/mlClient.js` |
| Accepted only if | it arrives within 10 s of the API's own request | `telemetryService.js:25`, `telemetryService.js:277-284` |
| Timeouts | classify 15 s; health check 5 s, every 30 s | `mlClient.js:60`, `mlClient.js:38`, `server/src/server.js:77` |
| Is audio stored? | The node captures only after a request and frees the RAM buffer (`audio_adc.ino`). The API forwards it in memory, and the ML service decodes it in memory. In production only the label (category, confidence, top class) is stored. | [YAMNet capture](YAMNET_CAPTURE.md) |
| ML down or slow | Sustained critical readings still create a confirmed General Noise violation. | server/src/services/telemetryService.js |

## 4. Timing and storage

| Fact | Value | Source |
|---|---|---|
| Reading interval (node) | 1 reading per second (RMS of that second) | `enoise_node.ino:92` |
| Sampling inside the node | 4 kHz level target (250 µs interval), 150 Hz first-order high-pass, 2,000 samples minimum. The audio-enabled build takes every eighth ADC conversion from a nominal 32 kHz stream. | `firmware/enoise_node/level_measurement.h`, `firmware/enoise_node/audio_adc.ino` |
| Value range sent by the node | clamped to 30–100 dB (est.) | `firmware/enoise_node/level_measurement.h` |
| Storage interval | one `noise_readings` row per table per 10 s (average, peak, number of readings); every reading still goes through the incident rule | `server/src/services/readingWindows.js:16` |
| Offline timeout | 30 s without a reading (or the node's MQTT Last Will) | `env.js:39` (`SENSOR_STALE_SECONDS`) |
| Offline check interval | every 5 s, so a dead node shows offline 30–35 s after its last reading | `server/src/server.js:49` |
| Offline admin alert | shown on every admin page while a node is offline | `capstone/src/components/layout/AppLayout.jsx:76` |
| Card dims ("No data for Xs") | after 5 s without a reading | `capstone/src/constants.js:25` |
| Retention: readings | 7 days, deleted once a day | `env.js:55` (`NOISE_READINGS_RETENTION_DAYS`), `server.js:102`, `server/src/services/retentionService.js:14` |
| Retention: violations | 30 days, deleted once a day | `env.js:47` (`VIOLATION_RETENTION_DAYS`), `server.js:84`, `retentionService.js:28` |
| Retention: personal links | after 30 days the occupant is removed from incidents and released seat records are deleted (incidents themselves are kept) | `retentionService.js:30-31` |
| Reading time | the server's arrival time (the node needs no clock for readings) | `server/src/mqtt/mqttClient.js` (`receivedAt`) |

## 5. Exports

| Fact | Value | Source |
|---|---|---|
| Formats | CSV and JSON (`?format=csv` default, `?format=json`) | `server/src/services/exportService.js:46` |
| Data sets | readings, incidents, violations, tables | `exportService.js:13-32`, `server/src/routes/exportRoutes.js` |
| Incident export columns | id, table_id, table_number, occupant_id, occupant_name, category, db_level, peak_db, confidence, top_class, filter_reason, duration_seconds, bulb_triggered, status, notes, occurred_at | `exportService.js:20-25` |
| Filters | date range (`from`/`to` or `range`) and table | `exportService.js` (`buildExport`) |
| Who can export | admins only | `exportRoutes.js` (`requireAuth`) |

## 6. Accounts

| Fact | Value | Source |
|---|---|---|
| Storage | two separate tables: `admins` and `occupants` (a client = an occupant with a login) | `server/db/migrations/001_admins.sql`, `003_occupants.sql`, `011_client_accounts.sql` |
| Same email for admin and client | allowed: one admin account and one client account, each with its own password, verification link and sessions. The role comes from the account record, never from the email. | uniqueness per table: `001_admins.sql:5`, `011_client_accounts.sql:8`; tested in `server/tests/accounts-and-defense.test.js` |
| First screen of the website | client login at `/`; admin login at `/admin/login` | `capstone/src/utils/routes.js:9`, `:13` |
| Client registration collects | full name, email, optional contact number, consent to the privacy notice (time stored) | `server/src/services/clientService.js:33-36`, `server/src/models/clientsModel.js:33-34` |
| Client flow | register → email link `/client/set-password?token=...` (24 h, single use) → set password → sign in | `clientService.js:20`, `server/src/utils/passwords.js:12` |
| Admin registration collects | full name, email, password, invite code | `server/src/services/authService.js:19-26` |
| Invite code | `ADMIN_SIGNUP_CODE`, compared in constant time; empty = admin registration disabled | `authService.js:19-22`, `server/src/utils/tokens.js` (`safeEqual`) |
| Admin flow | register with invite code → email link `/admin/verify-email?token=...` (24 h) → sign in. Fallback without email: `npm run admin:create` | `authService.js:14`, `server/scripts/create-admin.js` |
| Password rules | at least 8 characters, at most 72 bytes | `server/src/utils/validate.js:32-35` |
| Password hashing | bcrypt, cost 10 | `server/src/utils/passwords.js:9` |
| Email/setup tokens | 32 random bytes (64 hex characters), 24 h | `tokens.js:7`, `passwords.js:12` |
| Session token (JWT) | HS256; claims: account id, role (`admin`/`client`), token version; admins 1 day, clients 7 days | `tokens.js:17-19`, `env.js:126`, `env.js:128` |
| Password change | in Profile, for both roles: current password + new password + confirm, then a 6-digit code emailed to the account (expires in 10 min, 5 wrong tries, works once). Signs out every other session of that account; the current one gets a new token. | `passwordRecoveryService.js:109`, `passwordRecoveryService.js:126`, `server/src/middleware/auth.js:44`, `server/src/utils/verifyAdminToken.js:20` |
| Forgot password | "Forgot password?" on both sign-in pages emails a one-time reset link (1 hour) to accounts that can sign in; same answer for any email. Only a SHA-256 hash of the token is stored. Resetting signs out every session. | `passwordRecoveryService.js:52`, `passwordRecoveryService.js:84`, migration `023_password_reset_and_change_code.sql` |
| Role checks | admin routes reject client tokens (403), client routes reject admin tokens (403); the website also redirects a typed URL of the other role | `server/src/middleware/auth.js`, `capstone/src/utils/routes.js` (`redirectForWrongRole`) |
| Rate limits (per IP, in memory) | sign-in 10 per 15 min; registration 10 per hour; emails 5 per hour; password set/change 10 per 15 min; `/health/db` 20 per minute | `server/src/middleware/rateLimits.js:19-46`; applied in `server/src/routes/authRoutes.js:8-14`, `clientRoutes.js:9-19` |

## 7. Mobile website (no zoom)

| Behaviour | Status | Source |
|---|---|---|
| Tapping a form field zooms the page | **No** (every input, select and textarea is 16px; iOS only zooms into fields smaller than 16px) | `capstone/src/styles.css:225` |
| Double-tap zoom | **No** (`touch-action: manipulation`) | `styles.css:80` |
| Pinch zoom | **No** on Android Chrome (`maximum-scale=1, user-scalable=no`); **still possible on iOS Safari**, which ignores `user-scalable=no` | `capstone/index.html:8` |
| Sideways scrolling of the page | **No**; wide tables scroll inside their own box | `styles.css:86`, `styles.css:248` |
| Checked widths | 360, 390 and 430 px (headless Chrome, scripted check) | not in the repo; TODO: confirm on a real iPhone and Android phone (DEFENSE_CHECKLIST.md section 5) |

## 8. Firmware pin map (ESP32 NodeMCU-32S, firmware 1.4.0)

Source: `firmware/enoise_node/enoise_node.ino:110-117`. The physical board
orientation and wiring are **TODO (hardware): confirm on the bench**
(docs/HARDWARE_GUIDE.md marks them unverified).

| Function | GPIO | Source line |
|---|---|---|
| MAX4466 OUT (microphone, ADC1) | 34 | `:110` |
| Green LEDs 1–5 | 4, 5, 18, 19, 21 | `:114` |
| Yellow LEDs 1–3 | 22, 23, 32 | `:115` |
| Red LEDs 1–2 | 25, 26 | `:116` |
| Critical LED | 27 | `:117` |
| MAX4466 VCC / GND | 3V3 / GND | wiring comment `:30-33`, docs/HARDWARE_GUIDE.md |

Other firmware facts: LEDs off after 30 s without an MQTT connection
(`:97`) and after 30 s without an LED command (`:96`); LED commands older
than 15 s are ignored (`:98`); NTP servers pool.ntp.org, time.google.com,
time.cloudflare.com, asked again every 30 s until the clock is set (`:99`,
`:285`); watchdog restart after 30 s stuck (`:100`); payload
`{"db_level":61.3,"fw":"1.4.0"}` (`:456`). **TODO (hardware): firmware 1.4.0
is compiled only, not tested on a real node.**

## 9. Database tables (for the ERD)

From `server/db/migrations/001`–`019`, as they exist after migration 019
(listed from a freshly migrated database). PK = `id SERIAL` unless noted.

| Table | Columns | Created in |
|---|---|---|
| `admins` | id, full_name, email (unique), password_hash, is_verified, status (UNVERIFIED/VERIFIED/DISABLED), verification_token, verification_token_expires_at, created_at, updated_at, token_version | 001, 016 |
| `tables` | id, table_number (unique), sensor_node_id (unique, `^[A-Za-z0-9_-]{1,100}$`), description, warning_threshold, critical_threshold, confirmation_seconds, status (AVAILABLE/OCCUPIED/OFFLINE/PAUSED), created_at, updated_at, calibration_offset_db, calibration_gain | 002, 012, 017, 018, 019 |
| `occupants` | id, full_name, status (ACTIVE/BANNED), ban_started_at, ban_until, created_at, updated_at, email (unique, case-insensitive), password_hash, email_verified, is_active, verification_token, verification_token_expires_at, contact, strikes_since, consented_at, ban_strikes_since, token_version | 003, 011, 012, 013, 015, 019 |
| `table_assignments` | id, table_id → tables, occupant_id → occupants, assigned_at, released_at (one open seat per table and per occupant) | 004 |
| `noise_readings` | id, table_id → tables, db_level, classification, confidence, recorded_at, created_at, peak_db, samples | 005, 014, 018 |
| `incidents` | id, table_id → tables, occupant_id → occupants, category, db_level, confidence, duration_seconds, bulb_triggered, status (MONITORING/CONFIRMED/DISMISSED/IGNORED/UNVERIFIED), notes, occurred_at, created_at, filter_reason, top_class, peak_db | 006, 014 |
| `violations` | id, occupant_id → occupants, incident_id → incidents (unique), table_id → tables, violation_number, created_at | 007 |
| `sensor_status` | id, table_id → tables (unique), is_online, last_seen, updated_at, current_db, classification, confidence, led_critical, monitoring_since, active_incident_id → incidents, last_audio_requested_at, last_loud_at, streak_labels (JSON), cooldown_until, peak_db, raw_db, firmware_version, label_incident_id → incidents, label_until | 008, 009, 010, 014, 018, 019 |
| `schema_migrations` | filename (PK), applied_at | `server/db/migrate.js` |

Relationships (foreign keys):

| From | To | On delete |
|---|---|---|
| incidents.table_id | tables | cascade |
| incidents.occupant_id | occupants | set null |
| noise_readings.table_id | tables | cascade |
| sensor_status.table_id | tables | cascade |
| sensor_status.active_incident_id | incidents | set null |
| sensor_status.label_incident_id | incidents | set null |
| table_assignments.table_id | tables | cascade |
| table_assignments.occupant_id | occupants | cascade |
| violations.occupant_id | occupants | cascade |
| violations.incident_id | incidents | cascade |
| violations.table_id | tables | cascade |

`admins` has no foreign keys (admins are not linked to tables or incidents).
