# E-Noise demo day checklist

Use the fixed-gain MAX4466 for the physical demonstration. Verify wiring, ADC headroom, and the applied configuration revision before running the demo. [MAX4466 bench procedure](docs/CALIBRATION.md)

**Demo readiness.** The virtual demonstration and real YAMNet path with synthetic audio passed in Phase 8. NODE-001 on COM7 later demonstrated live readings, audio upload, and a Loud Conversation violation with firmware 1.6.1. Complete the remaining MAX4466 bench checks before the physical demo. [Integration report](docs/PHASE_8_INTEGRATION.md) · [Bench worksheet](docs/PHASE_7_MAX4466.md)

## Runs by itself (don't touch)

| Part        | Where                            | Notes                                                   |
| ----------- | -------------------------------- | ------------------------------------------------------- |
| Website     | Vercel (e-noise-web.vercel.app)  | Always on                                               |
| Database    | Neon (enoise-prod)               | Wakes up by itself on the first request (a few seconds) |
| Email       | Brevo                            | Always on                                               |
| MQTT broker | HiveMQ Cloud                     | Confirm the active endpoint and plan at rehearsal. [Serverless retirement notice](https://docs.hivemq.com/hivemq-cloud/serverless-end-of-life.html) |
| API         | Render (enoise-api.onrender.com) | Sleeps after 15 min idle; needs a wake-up (step 2)      |

## Start by hand (in this order)

### 1. ML service + tunnel (on your PC), 30 minutes before

1. Plug in the PC. Check Windows Settings → System → Power → Sleep: Never.
2. Open VS Code → your project.
3. Terminal → New Terminal (Terminal 1). Type:

```powershell
cd ml-service
$env:ML_API_KEY="<same key as Render>"
.\.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8001
```

4. Wait for `Uvicorn running on http://127.0.0.1:8001`. If you get "error while attempting to bind on address", something old is on port 8001: run `Get-NetTCPConnection -LocalPort 8001 -State Listen | ForEach-Object { Get-Process -Id $_.OwningProcess }`, then `Stop-Process -Id <Id>`, then start again.
5. Terminal → New Terminal (Terminal 2). Type:

```powershell
& "C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --url http://127.0.0.1:8001
```

6. Copy the new `https://....trycloudflare.com` address (it's different every time).
7. Render → enoise-api → Environment → Edit → ML_SERVICE_URL → paste → Save Changes.
8. Wait for Render → Events → "Deploy live".
9. Check in Chrome: `<tunnel address>/health` shows `"model_loaded":true`.

### 2. Wake up Render, 15 minutes before

1. Open `https://enoise-api.onrender.com/health`. The first load can take about a minute.
2. When it shows OK, open `https://e-noise-web.vercel.app` and log in as admin.
3. Keep a tab open on Live Overview. It keeps Render awake while the demo runs.

### 3. Sensor devices, 10 minutes before

1. Power each node from its adapter (not a laptop USB port).
2. Wait for MQTT to connect. Check the registered demo table and firmware 1.7.0. Check the applied LED revision and compare the device LEDs with the web display.
3. If the Serial Monitor is printing `[cal]` readings, send `cal off` at 115200 baud with **New Line** selected. Calibration mode pauses both telemetry and audio capture.
4. Live Overview should show the expected number of connected demo nodes.

## Don't run during the demo

- `npm run dev` in `server/` (it would fight Render over the same HiveMQ devices).
- `npm run db:seed` (demo data) on the production database.
- Restarting the tunnel (the address changes; you would have to update Render again).

## Final demonstration sequence

Prepare two isolated test tables and a test occupant who is eligible for a strike. Confirm the table settings and 10-second confirmation, and leave the automatic strike limits in place. Open Live Overview as a test administrator and the client portal as the test occupant in separate browser sessions.

1. **Live monitoring.** Show the table online, its changing dB (est.) estimate, and the warning and critical thresholds.
2. **Local LED feedback.** Raise the sound across warning and critical on a verified MAX4466 node. Show green, yellow, and red on the ordinary bar. In the virtual rehearsal, show the dashboard representation and identify the virtual device.
3. **Incident recording.** Sustain the critical level for at least 10 seconds and open the event. A short burst alone creates no incident. Explain that the threshold and duration determine when the event is recorded.
4. **YAMNet classification.** Show the model's sound category or Unclassified and the score-only diagnostics. While a confirmed violation is ongoing, the critical bulb follows the live critical level.
5. **General Noise.** Use the second isolated table while the classifier is unavailable or has insufficient sound evidence. Sustain the critical level and show a confirmed General Noise violation.
6. **Administrator review.** In Incident Logs, correct the category of a test violation. Use a separate test incident to demonstrate dismissal.
7. **Occupant violation record.** Refresh the test occupant's Violations view and show the new entry. Explain the one-strike-per-rolling-24-hour limit, three-in-30-days rule, and seven-day restriction. When reusing the table, let the readings fall below critical long enough for the previous streak to end.

The local simulator is the rehearsal route while hardware testing is pending. Identify the source of readings and classifier output to the audience. [Local simulator setup](tools/simulator/README.md)

## If something fails

| Problem                                                | Fix                                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Website loads but shows a "server is starting" message | Wait 1 minute (Render waking up), then Refresh                             |
| Sound labels are missing or Unclassified | Check the ML service and Cloudflare tunnel. Sustained critical readings still produce General Noise violations. |
| Sensors offline                                        | Check Wi-Fi at Studify, re-power the node; check HiveMQ cluster is running |
| No email arrives                                       | Check spam; fallback `npm run admin:create`                                |
| Hardware fails completely                              | Run the simulator (`tools/simulator/README.md`) to show the same flow      |

## After the demo

1. Ctrl + C in Terminal 2 (tunnel), then Terminal 1 (ML service).
2. Devices can stay on during the study's opening hours; off otherwise.
