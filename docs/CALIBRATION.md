# MAX4466 sound-level adjustment and bench procedure

Firmware 1.6.0 targets the fixed-gain MAX4466. All readings and table thresholds use **dB (est.)**. The November 10–24, 2026 deployment used the MAX9814 at Table 1 on Studify's second floor. The earlier informal observations of about 60 dB (est.) in quiet and 80–90 dB (est.) near speech are historical MAX9814 observations. The seven-table installation remains planned.

## Wiring and gain

1. With power removed, connect MAX4466 VCC to ESP32 3V3, GND to common ground, and OUT to GPIO34 (ADC1). Identify pins by their silk labels. [Hardware wiring and pin map](HARDWARE_GUIDE.md)
2. Power the node and measure the supply and idle OUT with a meter. For an Adafruit-style board, the nominal bias is near VCC/2 (about 1.65 V with 3.3 V power). Observe OUT on a scope while playing a repeatable sound at the loudest level planned for the demo. Check the minimum, maximum, and whether either peak flattens. [Breakout guide](https://learn.adafruit.com/adafruit-microphone-amplifier-breakout) · [Analog Devices data sheet](https://www.analog.com/en/products/max4466.html)
3. Start at low trimmer gain and increase only as needed to distinguish quiet and speech. Check the scope and Serial headroom counts at the loud setting. Reduce gain if the peaks flatten or approach the ADC range. An optional standalone raw-code check in the hardware guide can reveal a plateau at the ADC limits. Record the final trimmer position and keep it fixed through the tests and demonstration.
4. Open Serial Monitor at 115200 baud and enter cal on. Each valid window prints raw_db, rms_mv, samples, window_us, min_mv, max_mv, low_samples, high_samples, and possible_clipping. This mode pauses telemetry. Enter cal off to run the integrated test or build with -DENOISE_LEVEL_DIAGNOSTICS=1 for the same diagnostics during telemetry. Calculate actual average samples/s as samples × 1,000,000 ÷ window_us. The nominal 4 kHz target is a scheduling target.

The 150 mV and 3100 mV boundaries are diagnostic guardrails for the classic ESP32 at 11 dB attenuation, based on Espressif's Arduino measurement range. The actual ADC and microphone can limit earlier. Treat a flagged window as a reason to check the scope and raw ADC codes. The flag does not change the level calculation or incident logic. [Arduino-ESP32 ADC documentation](https://docs.espressif.com/projects/arduino-esp32/en/latest/api/adc.html)

## How the reading is calculated

The level path targets one calibrated ADC1 sample every 250 µs. The audio-enabled build takes every eighth conversion from a 32 kHz DMA stream. Level-only and fallback builds use scheduled one-shot conversions. A first-order 150 Hz high-pass reduces DC and low-frequency rumble. For the filtered samples x in a nominal one-second window, the firmware calculates sqrt(sum((x − mean(x))²) / N) using the equivalent running-sum formula. It skips windows with fewer than 2,000 samples. Capture and MQTT socket waits run independently of the level window. A DMA failure starts a fresh window on the one-shot path.

The provisional transfer curve maps 2, 10, 50, and 250 mV RMS to 35, 50, 65, and 80 dB (est.). It interpolates in 20 log₁₀(mV), extrapolates at the ends, and clamps to 30–100 dB (est.). The points are software reference values. They remain provisional pending MAX4466 bench evidence. Readings represent relative levels at the chosen physical gain. The one-second RMS window already integrates bursts, so this build uses no moving average across readings. A short burst can be diluted within that window. A three-reading average would retain the two prior one-second readings and could delay an LED transition by up to two more readings after a persistent step. The high-pass response and ADC sample cadence also affect the estimate.

Table Configuration exposes calibration_gain and calibration_offset_db, with defaults of 1 and 0, and warning_threshold and critical_threshold. The node uses gain × raw + offset on the same one-decimal raw estimate it sends in telemetry. The backend independently applies that same adjustment to the raw value for incident decisions. Both clamp the adjusted result to 0–200 dB (est.) and round to two decimals. Compare the backend's desired and applied configuration revisions before checking parity. [LED configuration protocol](LED_CONFIGURATION.md)

A phone sound-meter app can provide an informal consistency check at fixed placement, distance, and source level. Log the phone's displayed reference separately from the node's dB (est.) value. Use the raw and adjusted node values to choose a software offset or gain if needed. Keep a repeatable loudness order and check behavior at the configured thresholds. The process provides no certified dBA accuracy or formal acoustic calibration.

## Physical test matrix

Use a test table and note the firmware revision, microphone, trimmer position, distance, threshold configuration and active revision. Record Serial, telemetry and LED observations. Capture separate latency runs with verbose level diagnostics disabled. [Latency procedure](LATENCY_BASELINE.md)

| Test | Observe and record |
|---|---|
| Quiet | Idle bias, ADC extrema, sample count and window duration. Check repeatability and a stable ordinary bar below the warning threshold when the adjusted level is below it. |
| Normal conversation | Repeat at a fixed distance and position. Record the level range and changes in the ordinary bar. |
| Loud conversation | Check both ADC ends and waveform peaks. Verify level ordering and record the bar state for the measured adjusted level. |
| Sudden sound | Log peak window level, ordinary LED response and return to baseline. Confirm a short burst below the confirmation duration produces no incident. |
| Sustained noise | Hold the adjusted level at or above critical for the configured 10 seconds. Confirm threshold-based incident recording and verify critical-bulb authorization for Violation, Unverified and Not a violation. Keep the allowed dip and cooldown settings. |
| Threshold transitions | Step a repeatable source across warning and critical with a stable gain. Compare local and dashboard LED counts at acknowledged settings. Check the upper red transition at critical plus red step. |
| Reconnect and restart | Verify LED failsafes, then check saved revision recovery after power cycling and fresh authorization after reconnecting. |

The Phase 8 workstation reported only Bluetooth COM5 and COM6. Physical ADC sampling cadence, clipping and RMS stability, LED response, and the phone sound-meter comparison remain pending. Use the physical result tables once the ESP32 enumerates on a USB serial port. [Phase 7 bench worksheet](PHASE_7_MAX4466.md) · [Audio capture diagnostics](YAMNET_CAPTURE.md)
