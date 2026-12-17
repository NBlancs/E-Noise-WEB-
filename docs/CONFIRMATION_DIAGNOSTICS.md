# Investigating a countdown reset

In Render, open **enoise-api → Logs** and search for `[confirmation]`. Match the node ID and the streak's `since` timestamp (including its UTC offset). Check the running instance and deployment time before attributing errors to a release.

| Event | Interpretation |
| --- | --- |
| `started` | The first critical reading opened a window. Check the node, threshold and required seconds. |
| `irregular_timing` | Compare the time since the previous message (`gap_ms`) with the current and last loud sequence numbers. Quiet readings also increment the sequence. A sequence jump alone does not prove packet loss. |
| `window_advanced` | Old evidence expired before confirmation. Check the retained sample count. |
| `reset` | The reason identifies quiet or missing slots, a gap over five seconds, a configuration or source change, a sequence wrap, or an empty pending window. |
| `offline` | MQTT reported the node offline. Pending confirmation is cleared. |
| `ignored` / `blocked` | A stale or duplicate sample was ignored, or the table is in reconnect cooldown. |
| `recorded` / `reused` | The database transaction completed. Match the incident ID and status to Incident Logs. A paused table records an ignored incident. |
| `processing_error` | Check the adjacent MQTT error and database error code. |

Firmware 1.7.0 increments the sequence for each one-second measurement. The backend uses the boot ID and sequence to distinguish readings delivered together. It still requires the configured elapsed time and a fresh loud reading. A six-second setting requires six measured loud slots in eight. A gap never supplies missing loud readings. Older payloads without both identifiers use arrival-time buckets.

The network task sends a WAV file on the same MQTT connection as telemetry. While it writes the clip, the firmware retains only the newest queued reading. For sequenced nodes the API therefore requests audio after recording. The initial category can be General Noise until a late label arrives. Check serial `[audio] upload_ms` output against server gaps if the node stalls after confirmation.

To verify on an isolated unassigned table, sustain noise above its threshold, check for one recorded ID and compare it with the open log. After quiet, try a brief spike and check that it resets without another incident. The dashboard uses reported progress and will hold during a delivery gap.
