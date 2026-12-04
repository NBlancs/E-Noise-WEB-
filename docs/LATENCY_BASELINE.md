# Project E-Noise latency baseline

Run this procedure on the physical ESP32 with the permanent MAX4466. Compile the instrumented firmware and enable backend logs for the same run. The readings and thresholds remain in dB (est.). The recorded intervals start when the firmware generates a reading from a completed RMS window.

## Set up the node and logging

1. Connect MAX4466 VCC to ESP32 3V3, GND to common ground, and OUT to GPIO34. Set the gain trimmer manually and keep the same position throughout the comparison. Use an existing test table and make sure its node ID matches the firmware `secrets.h`. Keep the API and broker configuration you intend to measure, and use an unoccupied test table for loud runs.
2. At the repository root, identify the USB serial port, compile, then upload the **same build**. Replace `COM7` below with your board's port.

   ```powershell
   arduino-cli board list
   $phaseBuild = Join-Path $env:TEMP 'enoise-phase1-bench-build'
   arduino-cli compile --fqbn esp32:esp32:esp32 --build-property "compiler.cpp.extra_flags=-DENOISE_LATENCY=1" --build-path $phaseBuild firmware/enoise_node
   arduino-cli upload --fqbn esp32:esp32:esp32 --port COM7 --input-dir $phaseBuild firmware/enoise_node
   ```

3. Start one backend with `ENOISE_LATENCY=1` and capture its output. For a hosted backend, set that environment variable on the service and export its logs. Open the table view in the admin dashboard so the run includes at least one connected WebSocket client.

   ```powershell
   Set-Location server
   $env:ENOISE_LATENCY = '1'
   npm.cmd start 2>&1 | Tee-Object -FilePath ..\backend-baseline.log
   ```

4. Record Serial at 115200 baud in a separate terminal. Close any other serial monitor using the port. This example records for five minutes.

   ```powershell
   $phasePort = [System.IO.Ports.SerialPort]::new('COM7', 115200)
   $phasePort.ReadTimeout = 1000
   $phaseDeadline = [DateTime]::UtcNow.AddMinutes(5)
   & {
     $phasePort.Open()
     try {
       while ([DateTime]::UtcNow -lt $phaseDeadline) {
         try { $phasePort.ReadLine().TrimEnd("`r") } catch [System.TimeoutException] {}
       }
     } finally {
       $phasePort.Dispose()
     }
   } | Tee-Object -FilePath esp32-baseline.log
   ```

## Collect and compare

- Use separate files for a quiet run and a run with repeated loud periods. Let Wi-Fi, NTP, and MQTT connect and confirm that the dashboard shows the node online before timing the runs. Keep normal telemetry enabled. For the loud run, use the same repeatable sound and distance, sustain it beyond the configured confirmation duration, and leave enough quiet time for the 120-second cooldown before repeating. Include the optional classifier in the same on/off state for both builds.
- Aim for at least 100 matched telemetry/LED pairs per condition. Record counts and missing responses along with the latency statistics. A log cutoff can leave some telemetry without a recorded reply. Save the firmware build, backend commit, thresholds, software adjustment, gain setting, broker/database setup, dashboard client count, and test conditions with each result.
- Run the report from the repository root. Pass either input alone to inspect one clock domain.

  ```powershell
  node tools/latency-report.mjs --backend backend-baseline.log --esp32 esp32-baseline.log --node NODE-001
  ```

- For the comparison, rerun the same procedure with new filenames and the same hardware, gain, sound, distance, network, services, and client count. Compare the median and P95 for matching start and end points. Record any changed measurement boundary with the result.

## Measurement boundaries

| Metric | Measurement |
|---|---|
| ESP32 generated → publish | Valid RMS reading generated to entry into `mqtt.publish()` |
| ESP32 MQTT round trip | Entry into telemetry `mqtt.publish()` to entry into the matching LED receive callback, including time the firmware takes to service MQTT |
| ESP32 LED callback → GPIO complete | LED callback entry to completion of the command's GPIO writes, including command parsing and freshness checks |
| ESP32 GPIO update block | Microsecond interval around the ordinary LED writes and the critical-off write when applicable. Critical blinking still runs on its existing local timer. |
| Backend queue and processing | Queue submission to task start, task start to LED publish, and task start to completion |
| Backend MQTT receive → LED publish | Entry into the MQTT message handler to the call that submits the LED command to MQTT.js |
| Database | Separate client-observed durations for each query, grouped by SQL operation and by before-LED, after-LED history, or dashboard-snapshot phase. Pooled queries include pool wait and the client round trip. Transaction checkout and transaction statements are timed individually. |
| Dashboard | Separate durations for waiting to start a snapshot, building it, and serializing/submitting its WebSocket broadcast. Browser delivery and rendering are outside the interval. Phase 1 logged dashboard timing inside the MQTT task. Phase 2 emits a separate dashboard line. The report reads both formats. |

An LED reply carries the originating `seq` and `boot_id`. The report matches them with `node_id` and keeps the ESP32 and backend durations in separate clock domains. Timestamps used for latency are monotonic. Firmware subtraction is wrap-safe, and timestamps use milliseconds except for the GPIO write interval. The ESP32 remembers the last 32 publication slots and attributes commands up to 60 seconds old. Other LED commands, such as a late classification update, still work and have no telemetry sequence. The report counts successful and failed local publish calls and matched LED replies. Use those counts alongside the statistics to account for missing replies. The median averages the middle two samples for even counts. P95 uses the nearest rank.

The GPIO timing measures the write calls on the board. Use a logic analyzer on the LED pin if you need independent timing of the electrical transition. A full acoustic-to-LED measurement also needs an external trigger for the start of the sound. Serial logging adds some workload, so use the same instrumentation settings for a valid comparison.

## Phase 2 backend notes

Apply migration `020_retry_safe_telemetry.sql` with the normal `npm run db:migrate` command before starting the updated backend. It adds keys for new automatic incidents and history writes. Existing incidents and readings keep their identity.

- Each MQTT task still waits for the latest sensor status and any required incident decision before publishing its LED command. The history rollover write stays awaited inside the node queue and now runs after the command. A slow write can still delay the next reading for that node.
- Live dashboard snapshots use one worker. If several updates for a table arrive before its next snapshot starts, the worker refreshes from the latest pending update. Incident events and MQTT messages keep their original delivery paths. The report can therefore have fewer dashboard snapshots than MQTT readings in a load test.
- The automatic incident, linked strike or restriction, and sensor decision commit together. Retryable failures get up to three attempts. A replay uses the same automatic streak identity. History uses a key scoped to the completed window write, so a retried insert counts once and independently flushed partial windows still contribute all their samples.
- A history write that exhausts its retries logs the table, window start, and sample count. The open history window is in memory. A process crash or prolonged database outage can still lose samples. These diagnostics do not measure physical-device performance.

## Phase 3 local bar timing

Firmware 1.3.0 measures reading generation to the local bar update separately from the backend critical-command round trip. Critical commands are sent on a state change and periodically while the node reports, so their sample count is lower than the telemetry count. A virtual reading benchmark can measure the backend stages. GPIO timing requires the physical MAX4466 bench test. See [LED configuration and compatibility](LED_CONFIGURATION.md).

Before implementing the local bar, a 250-reading Phase 2 run used local MQTT, PostgreSQL, and one authenticated dashboard. Each virtual reading waited for its LED reply and dashboard update, followed by 150 ms before the next reading. All replies and updates matched.

| Backend metric | Median (ms) | P95 (ms) | Maximum (ms) |
|---|---:|---:|---:|
| MQTT receipt → LED publish | 14.620 | 17.367 | 26.766 |
| Telemetry queue wait | 0.025 | 0.108 | 0.216 |
| Before-LED sensor status UPDATE | 13.459 | 15.065 | 18.226 |
| Dashboard snapshot | 2.358 | 4.862 | 30.153 |

The status UPDATE dominated this run. A separate local database probe measured median UPDATE times of 3.229 ms with synchronous commit, 0.896 ms with it disabled in that session, and 3.161 ms after re-enabling it. This isolates a commit cost. It does not determine the cause of the entire benchmark difference.
