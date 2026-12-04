# Phase 7 MAX4466 verification

**Physical status pending.** Windows and Arduino CLI enumerated only Bluetooth ports COM5 and COM6 during this checkpoint. No connected ESP32/MAX4466 was available for measurements. The physical tables and [50-trial log](PHASE_7_CLASSIFICATION_TRIALS.csv) are blank. The results in the automated section use fixtures or virtual devices.

Phase 8 reproduced the serial-port limitation. Its browser, cloud connectivity, and virtual latency tests add software evidence. Continue using this worksheet for on-device measurements. [Phase 8 integration results](PHASE_8_INTEGRATION.md)

The November 10–24, 2026 field deployment at Studify Table 1 used the MAX9814. Keep those data in the historical deployment record. This worksheet is for the subsequent fixed-gain MAX4466 prototype. Use **dB (est.)** for the project's level and thresholds.

## Set up an isolated bench

1. Use MAX4466 firmware 1.6.0, a dedicated bench node ID, a private TLS broker, a separate local API and database, and test accounts and table assignments. Check that the node's Wi-Fi, MQTT credentials, and root CA point to the bench. Keep the lab detached from production occupants and policies. Record setup settings below.
2. With power removed, connect VCC to 3.3 V, OUT to GPIO34 (ADC1), and set a common ground. Check the labels on the actual module. Measure supply and idle OUT with a meter. Inspect OUT on a scope at the loudest planned stimulus, set a gain with headroom, then mark and keep the trimmer fixed. [Hardware guide](HARDWARE_GUIDE.md) · [Sound-level bench guide](CALIBRATION.md)
3. Compile with `-DENOISE_LATENCY=1 -DENOISE_LEVEL_DIAGNOSTICS=1`; monitor serial at 115200. Use `cal on` for standalone level checks and `cal off` for MQTT, LED, and classifier checks. For timing comparisons repeat with identical serial settings in each condition and note any logging overhead. Start the local ML service with `AUDIO_INPUT_DIAGNOSTICS=1` and keep the existing backend `MIN_CONFIDENCE` for all initial classifier trials.
4. Use an unoccupied space or obtain consent from every person whose voice may be captured. Use a short agreed script, stimulus IDs, and test accounts. Keep only scores, categories, timing, and the test disposition. Check that the broker uses ephemeral audio messages and that the capture client, API, and ML service write no audio files; also check that request-body logging and traffic capture are disabled. Keep scope traces for non-personal test tones only if needed.

| Setup field | Bench value |
|---|---|
| Date, bench run ID, firmware build, node ID | |
| MAX4466 module, trimmer position, measured supply and idle OUT (mV) | |
| Room, source ID, source volume setting, distance and angle | |
| Applied configuration revision, gain, offset, warning and critical thresholds (dB (est.)) | |
| Green floor, red step, incident confirmation (10 s), existing MIN_CONFIDENCE | |
| Repeat count, timing instrument, consent or synthetic-source record | |

## Measure level, ADC headroom, and ordinary LEDs

Record a pre-stimulus baseline and sequences of valid windows. Capture at least 20 steady windows for each stable condition when practical. Repeat sudden sounds at varied offsets within the one-second window, and keep source position fixed. Calculate level sampling rate as `samples × 1,000,000 / window_us`. Use the quiet scope trace and a steady known tone to check that the nonzero DC bias does not dominate centered RMS. Compare raw and adjusted estimates and watch for scope flattening, raw ADC plateaus, or low/high headroom counters. Report median and P95 for levels and the P95–P5 spread for stability. Retain counts of skipped windows and missing telemetry separately.

| Condition | Windows / skipped | Median level samples/s | AC RMS mV / ADC min–max mV | Headroom events / scope clipping | Adjusted dB (est.) median / P95 / spread | Ordinary LED counts, transitions, and response delay |
|---|---|---|---|---|---|---|
| Quiet | | | | | | |
| Normal conversation | | | | | | |
| Loud conversation | | | | | | |
| Sudden sound | | | | | | |
| Sustained noise | | | | | | |

Step the sound across warning, critical, and critical plus red step. Check the five green, three yellow, and two red outputs against the applied configuration. Observe the critical bulb separately. For acoustic-to-LED delay, capture a source onset and the LED edge on a shared scope or synchronized video timeline. Report sample count, median, P95, and maximum. The firmware's `generated_to_local_gpio_ms` log starts after the RMS reading is ready; use it for processing delay only. Track missing telemetry with `boot_id` and `seq` within each boot; use the receiver's own clock for arrival gaps.

| Recovery and continuity check | Evidence / observed value | Result |
|---|---|---|
| Compare local and dashboard ordinary LED counts across thresholds | | |
| MQTT sequence gaps with the node connected | | |
| NVS recovery after power cycle | | |
| Wi-Fi disconnect, reconnect, and first fresh LED command | | |
| Broker disconnect, reconnect, and config acknowledgment | | |
| Offline bulb off, ordinary bar failsafe, and reauthorization on reconnect | | |

For the NVS check, apply a distinct bench revision and verify its acknowledgment. Temporarily suppress config delivery on the isolated broker and reboot without erasing NVS. Observe the first reported revision before restoring config delivery, then compare with the saved revision. Record a failure to suppress re-delivery as an inconclusive NVS test. For reconnection, keep the bench audio or tone steady and record the node's timestamps, missing readings, and fresh authorization after reconnect. The existing offline LED failsafe remains part of the expected behavior. [Configuration protocol](LED_CONFIGURATION.md)

## Compare one second with 250 ms

The one-second production window and 10-second incident rule are the reference. If the bench can repeat the same input with a common onset, evaluate both windows on the same calibrated 4 kHz samples using the current high-pass filter, centered RMS, transfer curve, and adjustment. A bench-only second accumulator can report candidate 250 ms readings and predicted LED states while the one-second path continues to drive GPIO and publish telemetry. Use the same relative sample coverage for both windows (2,000 of nominal 4,000 samples for one second, 500 of nominal 1,000 for 250 ms). Keep any experimental stream out of the incident engine. Label candidate LED results as calculated unless observed on GPIO in an isolated bench build.

Compare equal-duration quiet and steady runs, 100 ms bursts, and changes held above threshold long enough to test the existing incident rule. Include both rise and recovery delays, spread and unwanted LED transitions, red-band crossings during bursts, and sustained detections. Keep a row pending when comparable data cannot be collected. Transient red crossings do not by themselves authorize the bulb or create a violation.

| Physical comparison | 1,000 ms | 250 ms candidate |
|---|---|---|
| Same stimulus and repetitions | | |
| Rise delay median / P95 / maximum | | |
| Recovery delay median / P95 / maximum | | |
| Quiet and steady dB (est.) spread (P95–P5) | | |
| Ordinary LED transitions and unwanted changes | | |
| Red crossings / short bursts | | |
| Above-threshold detections / sustained stimuli | | |

The firmware's existing one-second window stays in use pending comparable physical results. The software-only comparison below documents why shorter windows warrant a stability check.

## Verify YAMNet capture during monitoring

Use the normal backend-triggered path for network and continuity checks. Start a repeatable known-frequency tone above the bench critical threshold without clipping. Record the `[audio]`, `[level]`, local LED and MQTT receipt logs across the same trial. Compare measured PCM frame count and duration with the WAV rate and the ML log's `timing=capture_report`. Observe the model's sample count, mono channel and float32 dtype. A separate local debugger check at the return of `_decode_wav_to_yamnet_input` can verify `data.ndim`, `np.isfinite(data).all()`, `data.min()`, and `data.max()` in memory; keep only those numeric values. Do that format check separately from latency measurements.

Calculate frame jitter and late/lost frame counts from firmware diagnostics. Mean sample interval derives from DMA frame timing. Use a scope or a hardware clock reference for individual ADC conversion jitter if available. A known-frequency tone and an in-memory spectrum check can corroborate capture and resampling without storing a clip. [Capture timing and diagnostics](YAMNET_CAPTURE.md)

| Physical audio condition | Captured PCM count / duration / measured rate | Mean sample interval / frame jitter / late or lost frames | WAV timing / 16 kHz model count / dtype / range | Upload result / delay | Level gaps, ordinary LED response, and telemetry gaps |
|---|---|---|---|---|---|
| Normal network | | | | | |
| Slow bench network | | | | | |
| Optional ML service unavailable | | | | | |
| Delayed secondary audio upload | | | | | |

Repeat each condition and record how the delay or failure was introduced. For an unavailable ML case stop the isolated classifier while the broker and backend remain up. For a secondary-upload delay, use a private bench broker or test network that can delay the audio session independently of the primary telemetry session. Confirm from the logs that the audio upload actually slowed while primary receipts continued. Where that isolation is unavailable, record this condition as pending. Keep a full-network stall separate from an audio-only delay.

## Run the 50 exploratory trials

1. Use the planned stimuli in the [blank trial log](PHASE_7_CLASSIFICATION_TRIALS.csv). There are ten slots per category in alternating order. Keep gain, source placement, and `MIN_CONFIDENCE` fixed. Enter the actual sound category before looking at the result. Use fixed volume presets for the two conversation levels and stable phone/music sources.
2. Use a single deliberate request per trial. Quiet and normal speech may never prompt the normal backend gate. For these exploratory clips, the bench command below publishes a single non-retained request and forwards the matching clip directly to the loopback classifier, in memory. Keep the isolated backend online for LED heartbeats, and set its **bench trial table** to an unreachable critical threshold during this set (e.g. 110 dB (est.) with unity gain and zero offset, since the raw estimate is capped at 100). This avoids competing automatic audio requests. The backend can ignore the manually requested clip under its normal request acceptance rule. Restore the test table's normal thresholds and check the acknowledged revision before integrated Option A and LED transition testing.
3. Prepare sustained sounds before requesting the clip and keep them going through capture. For impacts, use a repeatable safe sound timed just after the request marker within the approximately one-second capture. Keep the stimulus code and onset evidence. Wait for the prior request to finish and allow at least ten seconds between trial requests. Run one trial at a time so the service log entry and firmware diagnostics can be paired.
4. Copy the clip result and top-five classes, scores, and mapped categories into the CSV. A returned category matching the actual category is Correct. A different category or Unclassified is Incorrect for that valid clip. A failed capture, transport timeout, invalid stimulus, metadata rejection, or unavailable model is a failed attempt. Report those separately, including the cause and any retest, and exclude them from the classification denominator. Preserve the same cutoff on all initial trials. If a cutoff change is considered later, keep that data set separate.

Start the local ML service on port 8001, then from the repository root set these values for the isolated broker and table. Use a test account on the broker. For a private CA set `PHASE7_MQTT_CA_FILE` to its PEM file; otherwise the client uses the system trust mechanism. The key must match the loopback service if one is configured.

```powershell
$env:PHASE7_MQTT_URL = 'mqtts://<bench-broker>:8883'
$env:PHASE7_NODE_ID = '<bench-node-id>'
$env:PHASE7_MQTT_USERNAME = '<bench-user>'
$env:PHASE7_MQTT_PASSWORD = '<bench-password>'
$env:PHASE7_ML_API_KEY = '<loopback-ML-key>'
$env:PHASE7_MIN_CONFIDENCE = '<existing backend setting>'
node server/scripts/phase7-classify-once.js 1
```

### Classification results and observations

| Actual category | Valid clips | Correct | Incorrect incl. Unclassified | Failed attempts | Observations |
|---|---:|---:|---:|---:|---|
| Loud Conversation | | | | | |
| Mobile Phone Noise | | | | | |
| Music | | | | | |
| Impact Noise | | | | | |
| Ambient Baseline | | | | | |
| Total | | | | | |

### Confusion matrix

Rows are actual categories, columns are the clip outcomes. Fill counts for valid clips only. The diagonal across the five mapped categories gives the correct predictions. The rightmost prediction column captures abstentions.

| Actual ↓ / Predicted → | Loud Conversation | Mobile Phone Noise | Music | Impact Noise | Ambient Baseline | Unclassified |
|---|---:|---:|---:|---:|---:|---:|
| Loud Conversation | | | | | | |
| Mobile Phone Noise | | | | | | |
| Music | | | | | | |
| Impact Noise | | | | | | |
| Ambient Baseline | | | | | | |

For each repeated confusion, note the actual stimulus, the competing top classes and scores, and any overlap, clipping, short capture, or background sound. State what the evidence supports and any alternative explanation. Report these as exploratory results for this node, room, source set, and threshold.

## Verify Option A

Use a test occupant where strike eligibility matters. Test label combinations deterministically with fixture responses and the full 10-second confirmation setting. Use physical readings for the on-node bulb and timing confirmation when the bench is available. Observe the original two-second allowed dip and 120-second cooldown, and use fresh test records or wait out the cooldown when repeating a case. Use disposable automated database fixtures for the rolling 24-hour and 30-day checks.

| Case | Expected behavior | Bench observation |
|---|---|---|
| Confident violation | Incident at 10 s; strict majority of usable violation votes yields Violation. Eligible test occupant gets a strike. Bulb blinks only while incident is ongoing and node is online. | |
| Confident non-violation | Incident at 10 s; Not a violation. Bulb remains off and no strike. | |
| Unclassified / unavailable | Incident at 10 s; Unverified without usable votes. Bulb remains off and no automatic strike. | |
| Mixed and strict majority | For two violation and one non-violation vote, classify as Violation. Unclassified clips abstain. | |
| Tie | Equal usable violation and non-violation votes yield Not a violation. | |
| Admin confirmation | A permitted category and administrator action can confirm Unverified; normal strike rules apply. | |
| Admin dismissal | Revoke the live critical bulb and remove the incident's strike if applicable. | |
| Late confident label | Existing eligibility window allows resolution. If the streak ended or the node is stale/offline, the bulb remains off. | |
| Dip, short burst, cooldown | A two-second dip is tolerated. A shorter-than-confirmation burst produces no incident; cooldown remains 120 s. | |
| Strike limits | One strike per rolling 24 h. Three within 30 days produce a seven-day restriction. | |

## Software verification at the checkpoint

| Check | Software result |
|---|---|
| Backend with isolated test database | 185 passed. Covers sustained confirmation, allowed dips, cooldown, majority and ties, Unclassified and Unverified, admin review, late labels, bulb authorization, and rolling strike restrictions. |
| Frontend | 8 passed. |
| ML service | 33 passed, including the original pretrained YAMNet with synthetic timed audio. Covers resampling, mismatched timing rejection, input dtype/range, and score-only diagnostics. |
| Virtual MQTT configuration | 1 passed. Covers revision acknowledgments, reconnect, and critical-only commands. |
| Native firmware | Audio timing and WAV tests passed. LED parity matched 16,408 vectors across eight configurations. |
| ESP32 bench build | Compiled with latency and level diagnostics enabled. |
| One-shot trial helper | Local virtual MQTT/HTTP smoke test passed. The helper ignored retained audio, forwarded the live fixture unchanged, and printed classification metadata only. |

Option A results here establish software behavior with fixture labels and test records. The on-device results, consent check for any human bench recordings, and all classification counts remain pending.

The portable RMS test uses a synthetic 1 kHz step at 100 different offsets and a synthetic 100 ms burst. Delays are to a calculated ordinary red threshold crossing.

| Synthetic RMS window | Median step delay | P95 | Maximum | Red crossings / 100 ms bursts |
|---|---:|---:|---:|---:|
| 1,000 ms | 805 ms | 1,250 ms | 1,300 ms | 0/100 |
| 250 ms | 200 ms | 310 ms | 320 ms | 80/100 |

The shorter window admits more brief red crossings on this fixture. The synthetic data do not quantify MAX4466 clipping, stability, GPIO timing, physical capture behavior, or classification accuracy.
