# E-Noise live diagnostics

In a PowerShell terminal at the workspace root, run:

```powershell
node .\tools\diagnostics\live-monitor.mjs
```

The monitor uses the installed `server` dependencies and the existing TLS settings in `firmware/enoise_node/secrets.h`. Keep the running ML terminal open. The diagnostics terminal prints the location of its temporary JSONL log. Use Ctrl+C to stop it.

To include Cloudflare health and authenticated production reads, use the masked prompt with an existing admin session token. Replace the example URL with the active tunnel.

```powershell
.\tools\diagnostics\start-live.ps1 -TunnelUrl 'https://your-active-subdomain.trycloudflare.com' -PromptForAdmin
```

The admin session enables production table and incident reads, the API's ML status, and the dashboard WebSocket. Without it, the monitor still reports MQTT observations and public health. Enter a session only in the masked prompt. The log contains selected telemetry and incident fields and excludes authentication and occupant details.

MQTT observations cover `telemetry`, `status`, `led`, `config`, `config-ack`, and `audio-request` for `enoise/NODE-001` through `enoise/NODE-007`. The monitor makes no MQTT publishes and subscribes to no WAV payloads. A received audio request or label change cannot establish that a particular clip reached inference. Use the existing Arduino Serial Monitor and ML terminal to confirm captures and inference. Render service logs are available from the `enoise-api` service's Logs page.

Display times use Asia/Manila. JSONL times are UTC. MQTT dB estimates are the values published by the node. API values have the table calibration applied. Stale measurements have blank dB values and retain their last-seen timestamps. The LED counts are server commands or the dashboard state, as indicated. Verify the physical lights at the device. A field shown as `—` had no available data.
