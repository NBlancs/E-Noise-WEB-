# Phase 8 integration checkpoint

The current implementation uses ESP32 firmware 1.6.0 and the permanent MAX4466. The November 10–24, 2026 field deployment at Studify Table 1 used the MAX9814. Its historical results stay separate from this checkpoint.

## Integration results

| Component or path | Evidence | Result |
|---|---|---|
| ESP32 firmware | Software-tested | Arduino-ESP32 core 3.3.12 compiled the audio-enabled normal and diagnostic builds and an audio-disabled build. |
| Raw telemetry and software adjustment | Virtual-device-tested | The browser and MQTT benchmark showed raw readings sent unchanged and a nonidentity gain/offset applied once by the backend. For example, raw 76.0 with gain 1.2 and offset −5 gave 86.2 dB (est.). |
| Ordinary LED bar | Software-tested | Backend and portable firmware matched 16,408 vectors across eight configurations. Portable tests exercised version checks, simulated configuration recovery, and LED failsafe logic. |
| Configuration and critical commands | Virtual-device-tested | Retained revisions, applied acknowledgments, live settings edits, reconnection, and critical-only commands passed. The 675-reading run matched 21 sequenced LED responses. Each node received an initial command and six periodic commands, about ten seconds apart. |
| Offline sweep and MQTT reconnection | Virtual-device-tested | The scenario runner observed Last Will offline state, reconnection, and offline state after about 30 seconds without telemetry. |
| Browser administrator and client paths | Virtual-device-tested | Chrome signed in as admin, displayed updated table values and both Not a violation and Unverified. Confirming the Unverified test incident created a violation visible in the test occupant's portal. |
| Real pretrained YAMNet through MQTT and the API | Synthetic-data-tested | A timed 1 kHz fixture from a virtual node had 16,000 PCM samples over 1.010 seconds, about 15,841.584 samples/s. The classifier checked the timing report and processed 16,160 mono float32 samples at 16 kHz. It logged five classes and returned Ambient Baseline for this test tone. The incident became Not a violation. |
| Audio format and privacy | Synthetic-data-tested | Tests verified decoding, normalized numeric range, fixed amplitude scaling, antialiasing, rejection of inconsistent metadata, threshold handling, five categories, Unclassified, and score-only diagnostics. The application forwards and decodes clips in memory and retains classification metadata. |
| HiveMQ Cloud | Software-tested | Certificate-verified MQTT TLS authentication succeeded in a clean session. Cloud topic ACLs and the full hosted telemetry path remain pending on an isolated cloud test target. |
| Neon | Software-tested | The configured endpoint was read over TLS. The read-only check found all 21 migration entries in order, both idempotency indexes, the LED revision sequence and trigger, and the applied-revision column. |
| Hosted API and frontend | Software-tested | The documented Render API health endpoint and Vercel landing page returned HTTP 200. These reachability checks establish service responses at the published endpoints. |
| Physical MAX4466 prototype | Pending | Windows and Arduino CLI listed COM5 and COM6, both Bluetooth serial links. USB serial, firmware upload, and on-device measurements require the actual board. |

## Regression and migration results

| Check | Evidence | Result |
|---|---|---|
| Backend | Software-tested | 185 passed on each of Node 22.21.1 and 24.15.0 against isolated PostgreSQL 18.6. |
| Frontend | Software-tested | 8 passed; Vite build and lint passed. Frontend tests and build also passed on Node 22.21.1. |
| ML service | Synthetic-data-tested | 33 passed, including inference using the locally cached original YAMNet v1 weights. |
| Firmware compile | Software-tested | Normal audio build 1,050,774 bytes flash and 49,388 bytes static RAM. Latency and level diagnostics build 1,051,746 bytes and 49,660 bytes. Level-only build 1,038,818 bytes and 49,204 bytes. |
| Native firmware | Synthetic-data-tested | Audio clock and WAV timing, clipping/headroom, centered RMS, and the one-second versus 250 ms fixtures passed. |
| Portable LED parity | Software-tested | 16,408 cases across eight configurations passed. |
| Virtual MQTT configuration and scenarios | Virtual-device-tested | Configuration integration 1/1. Selected scenario runner 5/5, including sustained conversation, unavailable ML, a 12-second classifier delay, and offline/reconnect. The scenario runner uses a shortened cooldown. The backend suite exercises the full 120 seconds. |
| Database migration | Software-tested | Clean 001–021 applied in filename order. Upgrade from 019 applied 020 then 021, backfilled the existing table revision and defaults, and preserved the row. A rerun on each database applied zero migrations. |
| Lint and formatting | Software-tested | Backend and frontend lint and Git whitespace checks passed. |

Option A was exercised with fixture labels and database records. Tests verified critical detection, recording at 10 seconds without waiting for ML, a two-second allowed dip, strict majority, ties, Not a violation, Unclassified and Unverified, late labels, manual confirmation and dismissal, critical-bulb authorization, and no automatic strike for Unverified. The backend suite verified the 120-second cooldown, one strike per rolling 24 hours, three violations in 30 days, and a seven-day restriction. The browser integration independently exercised a test occupant's manual-confirmation record.

## Virtual latency

All durations are backend monotonic intervals in milliseconds. Earlier values come from the saved Phase 1 and Phase 2 trace logs. The Phase 8 legacy profile repeats the long Phase 2 pacing of waiting for both the LED reply and dashboard update, then delaying 150 ms. Both long legacy runs used local MQTT, PostgreSQL, and an authenticated WebSocket client. The Phase 8 local-bar run used three concurrent virtual nodes sending every 300 ms for about 68 seconds. Firmware normally sends one reading per second. It sends the ordinary LED update locally so the backend command sample contains only eligible critical changes or heartbeats.

| Virtual run | Readings | Matched LED replies | MQTT receive → LED median / P95 / max | Queue wait median / P95 / max | Dashboard snapshot median / P95 / max |
|---|---:|---:|---|---|---|
| Phase 1 short, legacy | 20 | 20 backend publishes¹ | 2.595 / 9.559 / 17.216 | 0.028 / 0.074 / 0.133 | 1.055 / 5.724 / 143.843 |
| Phase 2 short, legacy | 20 | 20 backend publishes¹ | 5.385 / 6.650 / 16.080 | 0.051 / 0.142 / 0.211 | 2.411 / 4.154 / 15.926 |
| Phase 2 longer, legacy | 250 | 250 | 14.620 / 17.367 / 26.766 | 0.025 / 0.108 / 0.216 | 2.358 / 4.862 / 30.153 |
| Phase 8, legacy | 250 | 250 | 14.394 / 16.242 / 17.535 | 0.027 / 0.090 / 0.395 | 2.125 / 3.466 / 19.611 |
| Phase 8, local-bar | 675 | 21 | 16.252 / 25.012 / 28.968 | 0.061 / 0.160 / 0.479 | 2.094 / 4.213 / 20.475 |

¹ The retained short-run logs document the backend publish count. The receive-side match count is unavailable for those two runs.

- **Virtual-device-tested, comparable legacy runs.** Phase 8 had a lower receive-to-publish P95 and maximum against the longer Phase 2 run. Queue maximum rose from 0.216 to 0.395 ms. The before-LED UPDATE remained the largest median operation at 13.216 ms in Phase 8, compared with 13.459 ms in the longer Phase 2 run. The 143.843 ms Phase 1 dashboard outlier did not recur. Phase 8 matched all 250 dashboard updates.
- **Virtual-device-tested, local-bar run.** All 675 readings persisted and produced 675 traced dashboard snapshots. Total observed table updates were 683, including status, configuration, and audio events. All 21 sequenced LED commands matched. Queue P95 was 0.158 ms across the first 225 readings and 0.146 ms across the last 225. The two loud nodes recorded one incident each, one Violation with one strike and one Unverified with zero strikes. The quiet node recorded none. No duplicate incident, persistence error, missing history sample, or missing final dashboard state appeared in this run.
- **Virtual-device-tested, additional timings.** For local-bar traffic the full backend task measured 16.304 / 20.492 / 51.294 ms (median / P95 / maximum), dashboard wait 1.353 / 4.661 / 10.331 ms, and WebSocket broadcast 0.118 / 0.290 / 3.697 ms. The 21 LED replies are a sparse subset of the traffic. Their backend timings do not measure ordinary LED latency or demonstrate physical performance.

To reproduce locally, use an isolated localhost `TEST_DATABASE_URL` with a database name containing `test`. Each benchmark run resets that database's schema. Use a separate trace path for both profiles.

```powershell
node tools/simulator/latency-benchmark.js legacy "$env:TEMP/enoise-legacy.log"
node tools/simulator/latency-benchmark.js local "$env:TEMP/enoise-local.log"
node tools/latency-report.mjs --backend "$env:TEMP/enoise-legacy.log"
node tools/latency-report.mjs --backend "$env:TEMP/enoise-local.log"
```

## Demonstration readiness and limitations

The local software rehearsal is ready. It uses a test table and test occupant to show live monitoring, LED state, incident timing, optional classification, Unverified review, and the resulting portal record. Hosting probes do not establish which revision is deployed. Cloud topic permissions and the hosted data path remain pending on an isolated target. The benchmark covers one and three virtual nodes and a short local soak. Longer production loading, external network delays, and outage recovery on the actual board remain open. [Final demonstration sequence](../DEMO_DAY_CHECKLIST.md#final-demonstration-sequence)

**Pending physical testing:** USB serial detection, actual MAX4466 sampling cadence, ADC clipping/headroom and RMS stability, physical LED response, power-loss NVS recovery, Wi-Fi and TLS reconnection, actual YAMNet audio capture and upload with monitoring active, real-sound classification trials, and phone sound-meter comparison. Values remain dB (est.). [Physical worksheet and blank trials](PHASE_7_MAX4466.md)
