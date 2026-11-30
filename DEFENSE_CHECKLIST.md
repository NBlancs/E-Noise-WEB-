# E-Noise defense checklist

For: the team running the live demo at the final defense. Everything here
matches the code on branch `defense-fixes` (see docs/SYSTEM_FACTS.md for the
exact values and where they come from).

What runs by itself: the website (Vercel), the database (Neon, wakes on the
first request), email (Brevo) and the MQTT broker (HiveMQ Cloud). What you
start by hand: the ML service + tunnel (section 1B), Render's wake-up (1C)
and the nodes (1D).

---

## 1. Pre-defense setup

### 1A. The day before

1. Open https://e-noise-web.vercel.app → **Admin login** → sign in.
2. **Table Configuration**: check that **no table is PAUSED** (a paused table never gives a strike). Set any paused table to AVAILABLE → Save.
3. **Thresholds**: check every table shows warning **68**, critical **75**, confirmation **10 s** (or the values you tuned, written down in section 2).
4. **Table Monitoring**: every node you will use shows `Firmware 1.2.0`.
5. **Occupants**: pick the demo occupant (a client account you can sign in to on a phone). Write down its email and password.
6. Check the demo occupant has **no strike in the last 24 hours**: one occupant gets at most 1 strike per rolling 24 h, so a rehearsal today blocks the strike tomorrow at the same hour. If it has one, use another occupant.
7. Prepare a **phone hotspot** with exactly the Wi-Fi name and password in the nodes' `secrets.h` (2.4 GHz). Use it if the venue Wi-Fi blocks the nodes (step 1D.5).
8. Charge the laptop and the phones. Bring the node power adapters and a power strip.

### 1B. ML service + Cloudflare tunnel (on the laptop), 30 minutes before

1. Plug in the laptop. Windows Settings → System → Power → Sleep: **Never**.
2. Open VS Code → the project.
3. Terminal → **New Terminal** (Terminal 1).
4. `cd ml-service`
5. `$env:ML_API_KEY = "<the same key as ML_API_KEY on Render>"`
6. `.\.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8001`
7. Wait for `Uvicorn running on http://127.0.0.1:8001`.
   If you see "error while attempting to bind on address": something old holds port 8001. Run
   `Get-NetTCPConnection -LocalPort 8001 -State Listen | ForEach-Object { Get-Process -Id $_.OwningProcess }`,
   then `Stop-Process -Id <Id>`, then step 6 again.
8. Terminal → **New Terminal** (Terminal 2).
9. `& "C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --url http://127.0.0.1:8001`
10. Copy the new `https://....trycloudflare.com` address it prints (it is different every time).
11. In Chrome, open `<tunnel address>/health` → it shows `"model_loaded":true`.
12. Render → **enoise-api** → **Environment** → **Edit** → `ML_SERVICE_URL` → paste the tunnel address → **Save Changes**.
13. Render → **Events** → wait for **Deploy live**.

If the ML service can't start, skip it: incidents are still recorded (as
**Unverified**), and you can show "Confirm as violation" instead (section 3,
step 9).

### 1C. Wake up Render, 15 minutes before

1. Open `https://<render-url>/health`. The first load can take about a minute.
2. When it shows `{"status":"ok"}`, open https://e-noise-web.vercel.app → **Admin login** → sign in.
3. Keep a tab open on **Live Overview**. It keeps Render awake during the demo.

### 1D. Power the nodes, 10 minutes before

1. Power each node from its adapter (not from a laptop USB port).
2. Wait about 1 minute.
3. Live Overview → **Sensors online** counts up, and the orange **"sensor node is offline"** alert disappears once all are online.
4. If a node stays offline after 2 minutes: unplug it, wait 5 s, plug it in again.
5. If no node comes online at all, the venue Wi-Fi may block the time servers (NTP) the nodes need for the secure connection: switch on the phone hotspot from step 1A.7, then re-power the nodes.
6. Still offline: go to section 4 (simulator fallback).

### Don't do during the demo

- Don't run `npm run dev` in `server/` with HiveMQ settings (it would fight Render over the same nodes).
- Don't run `npm run db:seed` (demo data) on the production database.
- Don't restart the tunnel (the address changes; you would have to update Render again).

---

## 2. Five-minute quick tuning with a phone sound-meter app (per node)

Readings are **estimated dB**, not calibrated. This makes one node read about
the same as a phone sound-meter app, using the per-table **offset**. Gain
stays 1.

1. Install a sound-meter app on a phone (for example NIOSH SLM on iPhone). Set it to **dB(A)** and **slow** (or LAeq), if it has those settings.
2. Dashboard → **Table Configuration** → the table → set **Offset** to `0` → **Save**.
3. Put the phone's microphone right next to the node's microphone, same height, pointing the same way.
4. From about 1 m away, play a **steady** sound from a second phone or laptop (a 1 kHz tone or pink noise from any free tone-generator app or website) until the app reads about **65 dB(A)**.
5. Watch the table's page (**Table Monitoring** → the table) for 20 seconds. Note the node's typical **dB (est.)** value.
6. Note the app's typical value over the same 20 seconds.
7. Offset = app value − node value (example: app 65.0, node 58.5 → offset `6.5`).
8. **Table Configuration** → the table → **Offset** → type the offset → **Save**.
9. Play the same sound again: the table page should now read within about 2 dB of the app.
10. Optional: play it louder (about 75 dB(A) on the app) and note how far apart they are. A bigger gap at loud levels is the MAX9814's automatic gain control (section 6).
11. Write down: node ID, date, app name, offset, the difference at 65 and 75 dB(A).

Then check the thresholds by ear at that table: normal talking should light
**yellow** (warning, 68), shouting or clapping should reach **red** (critical,
75). If not, adjust warning/critical on the **Thresholds** page (warning must
stay below critical) and write down why.

---

## 3. Demo script (about 5 minutes)

Before you start: the demo occupant is seated at the demo table
(**Occupants** → the occupant → **Assign** → the table), and the client is
signed in on a phone at https://e-noise-web.vercel.app.

1. **Normal.** Show **Live Overview**: the table is green, "QUIET", the value is labelled **dB (est.)**. Say: "Each node sends one reading per second; the dashboard updates live."
2. **Warning.** Talk normally near the node → yellow LEDs on the node and on the dashboard, "ELEVATED".
3. **Sustained critical.** Talk loudly (or play music) near the node for **more than 10 seconds** → red LEDs; the table card shows "Loud for 3/10 s ... 10/10 s". Say: "Loud alone is not enough; it must stay at or above the critical level for 10 seconds. A door slam or a cough is too short."
4. **Incident.** At 10 s the incident is recorded (it appears under **Incident Logs**). Say: "The incident is recorded from the sound level and the 10-second rule only. The classifier never decides whether it is recorded."
5. **Label.** The YAMNet label arrives (a few seconds later): "Loud Conversation" (or "Music").
6. **Violation.** Because the label is a violation sound, the incident becomes a **Violation**: the **critical bulb** (11th LED) blinks on the node while the noise continues, the card shows **VIOLATION**, and the seated occupant gets **one strike**.
7. **Client view.** On the phone: the client's dashboard shows the strike (1 of 3). Say: "Three strikes within 30 days give a one-week ban; at most one strike per day."
8. **Not a violation.** Slam a door or drop a book: red for a moment, no incident (too short).
9. **Admin confirmation.** Open **Incident Logs → Filtered**: an **Unverified** or **Not a violation** incident can be turned into a strike with **Confirm as violation**. Say: "Without a usable label, no strike is given unless an admin confirms it."

Wait 2 minutes between two incidents on the same table (the table's
cooldown).

---

## 4. Fallback: the simulator (no hardware, no Wi-Fi, no cloud)

Use this if the nodes or the venue network fail. It runs everything on the
laptop: a local broker, a mock classifier, the API with a local database, and
the dashboard. It never touches HiveMQ, Neon or Render.

**Prepare once, at home (needs the local PostgreSQL from README.md):**

1. PowerShell: `cd "C:\Users\User\Downloads\Project E-Noise\server"`
2. `$env:DATABASE_URL = "postgresql://enoise@127.0.0.1:5433/enoise"`
3. `npm run db:migrate` (check the first line says `127.0.0.1:5433/enoise`)
4. `npm run db:seed:tables`
5. `npm run db:seed` (local demo data: admin `admin@enoise.local` / `Admin@12345`; client `client@enoise.local` / `Client@12345`)
6. `Remove-Item Env:DATABASE_URL`
7. `cd ..\tools\simulator`
8. `npm install`

**At the defense (five PowerShell windows, all started in `tools\simulator`):**

1. Start the local PostgreSQL if it isn't running: `& "C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe" -D ..\..\.pgdata -o "-p 5433" -l ..\..\.pgdata\log.txt start`
2. Window 1: `node broker.js --port 1883`
3. Window 2: `$env:ML_API_KEY = "local-demo-key"; node mock-ml.js --port 8001`
4. Window 3 (the API, from this folder so `server\.env` is not loaded), one line at a time:
   - `$env:DATABASE_URL = "postgresql://enoise@127.0.0.1:5433/enoise"`
   - `$env:HIVEMQ_HOST = "127.0.0.1"; $env:HIVEMQ_PORT = "1883"; $env:MQTT_PROTOCOL = "mqtt"`
   - `$env:ML_SERVICE_URL = "http://127.0.0.1:8001"; $env:ML_API_KEY = "local-demo-key"`
   - `$env:JWT_SECRET = "local-demo-only-secret-change-me-0123456789"`
   - `node ..\..\server\src\server.js`
5. Window 4 (the dashboard): `cd ..\..\capstone`, then `$env:VITE_API_BASE_URL = "http://localhost:5000"`, then `npm run dev`
6. Open http://127.0.0.1:5173 → **Admin login** → `admin@enoise.local` / `Admin@12345` → Live Overview.
7. Window 5 (a virtual node): `node virtual-node.js --node NODE-002 --scenario talking`
8. Follow the demo script (section 3) on the dashboard: the virtual node plays 18 s of loud talking → incident → label → violation. Other scenarios: `node virtual-node.js --list`.

---

## 5. Manual phone test (client login first, no zoom, same email, password change)

Use an iPhone (Safari) and an Android phone (Chrome) if you can.

1. Open https://e-noise-web.vercel.app. The **client sign-in** page appears first.
2. Check the page has **Create an account**, and a small **Admin login** link at the bottom.
3. Tap the **Email** field. The page must **not zoom in**.
4. Tap the **Password** field. No zoom.
5. Double-tap anywhere on the page. No zoom.
6. Swipe left and right on every page you open. The page must not move sideways (wide tables scroll inside their own box).
7. Pinch with two fingers. On iPhone the page **still zooms** (Safari always allows pinch zoom); on Android it should not.
8. Tap **Admin login** → sign in as an admin → you land on **Live Overview**.
9. Type `/client/dashboard` at the end of the address and open it → you are sent back to **Live Overview**.
10. Sign out. Sign in on the first page with a **client** account → you land on the **client dashboard**.
11. Type `/overview` at the end of the address → you are sent back to the **client dashboard**.
12. Same email test: use an email that has both an admin and a client account. Sign in on `/` with the **client** password → client dashboard. Sign out. **Admin login** with the **admin** password → Live Overview. The client password on Admin login must fail, and the admin password on the client page must fail.
13. Client → **Profile** → **Change password**: type the current password, a new one twice → **Change password** → "Password updated". No email arrives.
14. On a second phone or browser that was signed in to the same client account: refresh → it is signed out.
15. Sign out and sign in with the new password → works. The admin account's password is unchanged.
16. Repeat steps 13–15 for an admin account (Admin Profile → Change password).
17. Open an old admin verification link (`/verify-email?token=...`) if you have one → it opens the **admin** verification page.

---

## 6. Honest limitations (say these if asked)

- **Uncalibrated, estimated dB.** Readings are labelled "dB (est.)". The quick tuning in section 2 only matches one phone app at one level; it is not a calibration against a sound level meter, and phone apps differ.
- **MAX9814 automatic gain control (AGC).** The microphone module turns its own gain down when it gets loud, so loud sounds read lower than they are and the gap between talking and shouting is compressed. The firmware cannot switch it off.
- **No A-weighting.** The node has a 150 Hz high-pass filter, not a full dB(A) filter, so low rumble reads somewhat higher than on a dB(A) meter.
- **YAMNet is a prototype.** It is Google's general-purpose model, not trained on Studify sounds, and the mapping to our 5 categories has not been validated on a labelled Studify dataset. That is why a label never decides whether an incident is recorded, only whether it earns a strike, and an admin can always confirm or dismiss it.
- **Adjacent-table crosstalk.** A loud neighbour can push a quiet table over its threshold. The system has no table positions, so it cannot tell which table was the source.
- **Seat assignments.** A strike goes to whoever was assigned to the table when the noise started. No assigned occupant means no strike.
- **Untested on hardware:** firmware 1.2.0 (LED rules, NTP retry, watchdog) has only been compiled and simulated.
