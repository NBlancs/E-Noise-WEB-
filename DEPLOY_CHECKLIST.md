# Deploy checklist

**Never paste a connection string, password or API key into chat, a commit or
a file in the repo.** They go only into the Neon/Render/Vercel/Brevo dashboards
and your PowerShell window.

**Current Phase 8 checkpoint (2026-12-03).** The defense build uses MAX4466 firmware 1.6.0 and migrations 001–021. The configured Neon ledger contained all 21 filenames in a read-only check. HiveMQ accepted a clean authenticated TLS connection. The hosted API and dashboard returned HTTP 200. Physical validation and the full hosted data path remain pending. [Integration report](docs/PHASE_8_INTEGRATION.md)

## Current release order

1. On the selected database, run `npm run db:migrate` from `server/`. The migrator applies pending files by number. Confirm 019 (late labels), then 020 (idempotency keys for incidents and history), then 021 (versioned LED configuration). An up-to-date database reports no pending migrations. Use local demo seeding only on the isolated demonstration database.
2. Deploy the API and dashboard with the matching environment. The API accepts raw dB (est.) and publishes approved critical state. Confirm the legacy LED command path if older test clients are still needed. Verify the configured broker ACLs for telemetry, status, config, config-ack, LED, audio request, and non-retained audio on a designated test node.
3. Apply migrations through `022`, then start the backend and the optional YAMNet service. Set the same `ML_API_KEY` on both ends. Check `/health`, then verify a timed WAV and a General Noise violation through the test path.
4. Confirm the broker plan. HiveMQ Cloud Serverless retires on 2026-12-31. Verify any replacement's hostname, TLS trust, credentials, and topic permissions before relying on it. [HiveMQ retirement notice](https://docs.hivemq.com/hivemq-cloud/serverless-end-of-life.html)
5. Commission the fixed-gain MAX4466 using the isolated worksheet. The Phase 8 workstation only listed Bluetooth COM5 and COM6. Resolve USB serial detection before flashing and recording hardware observations. [Bench worksheet](docs/PHASE_7_MAX4466.md)

## Earlier deployment records

On 2026-12-01 `deploy-prep` was live with migrations 001–018. See [the December 1 runbook](docs/PRODUCTION_UPDATE.md) for that rollout.

Production on 2026-11-25 (before the `deploy-prep` merge): Render (Singapore) and Vercel
(https://e-noise-web.vercel.app) ran the **old `main`**. `enoise-prod` was
migrated with the **old 017** (data only). Login and Brevo email worked.

---

## A. Historical deploy-prep verification

| Area | Change |
|---|---|
| Database | Migration 017 rewritten as schema-only (node-ID format CHECK); the 7 tables moved to `npm run db:seed:tables`. **New migration 018** (additive): calibration offset/gain per table, raw reading + firmware version per sensor, `peak_db` + `samples` on readings. |
| Accounts | `npm run admin:create`: creates/verifies an admin without email (section C). |
| Config | Production refuses to start without `JWT_SECRET`, `DATABASE_URL`, `CORS_ORIGIN`, `CLIENT_URL`. The dashboard build fails without `VITE_API_BASE_URL`. Node 22 pinned. `render.yaml`: region Singapore. |
| Rules | New tables default to 68/75 dB. LED bands: green from a 50 dB floor, 2nd red at critical + 5. Level badge reads QUIET/ELEVATED/LOUD. Loud streaks timed by arrival time. |
| Calibration | Per-node offset/gain in Table Configuration. Firmware 1.1.0: calibration mode (`cal`), version in each reading, 150 Hz high-pass filter. `tools/calibration/compute-offset.js`. |
| Database load | One reading row per table per 10 s (violations still judged per reading). No queries while no node is on. Readings cleanup daily. |
| Other | `/health/db`, 10 s DB connection timeout, start-up log lines for ML/email, ESLint, ML model-cache self-repair, dead code removed, docs (`CODE_WALKTHROUGH.md`, `docs/CALIBRATION.md`, `docs/DB_LOAD_PROPOSAL.md`). |

**Verified:**
- Server tests: 152/152 on Node 22.21.1 and on Node 24.15.
- ML tests: 20/20. Calibration tool tests: 4/4.
- ESLint clean (server and dashboard); dashboard build OK.
- Migrations 001→018 from empty.
- Simulator: 23/23 end-to-end scenarios with the API on Node 22.
- Firmware 1.1.0 compiles (normal and calibration build), no warnings.
- **Not tested on real hardware.**

## B. Studify opening hours: when the nodes are on

Power the 7 nodes **only during opening hours** (Asia/Manila time). The hours
cross midnight:

| Day | Nodes ON | Nodes OFF |
|---|---|---|
| Monday – Saturday | 10:00 | 01:00 the next day |
| Sunday | 15:00 | 01:00 (Monday) |

That is 100 hours per week. With the nodes off, the API makes no database
queries, so Neon sleeps; the 14-day study then uses ≈ 52 of the 100 free
compute hours and ≈ 46 MB of storage (docs/DB_LOAD_PROPOSAL.md). A smart plug
or timer on the nodes' power strip makes this automatic.

Keep the cron-job.org ping (`/health`, every 10 min) running **24/7**. It
doesn't touch the database, and it keeps Render awake so the API is already
connected to the broker when the nodes switch on at 10:00 / 15:00.

## C. Fallback: create an admin without email (`npm run admin:create`)

Use this if email isn't working, or an admin registered but never got the
verification email. Run it in **PowerShell** (Git Bash may show the password
while you type).

1. `cd "C:\Users\User\Downloads\Project E-Noise\server"`
2. `$env:DATABASE_URL = "<Neon connection string>"`
3. `npm run admin:create`
4. Check the host and database it shows, then type `y`.
5. Enter the name, email and password (twice). The password isn't shown or
   printed.
6. `Remove-Item Env:DATABASE_URL`

A new email gets a verified admin. An existing admin is verified, gets the new
password, and its old sessions are signed out. A DISABLED admin stays disabled.

## D. Bring a database that ran the OLD 017 in line (enoise-prod and enoise-dev)

`npm run db:migrate` will **not** run the new 017 on these databases, because
`schema_migrations` already has a row for that file name. Add its constraint
by hand. Run this **before** merging: it is compatible with the old code,
which already applies the same rule.

In Neon → the project (`enoise-prod`, then `enoise-dev`) → **SQL Editor**:

1. Safety check: must return **no rows**.
   ```sql
   SELECT id, table_number, sensor_node_id FROM tables
   WHERE sensor_node_id !~ '^[A-Za-z0-9_-]{1,100}$';
   ```
   If it returns rows, rename those node IDs in Table Configuration first.
2. Add the constraint:
   ```sql
   ALTER TABLE tables DROP CONSTRAINT IF EXISTS tables_sensor_node_id_format;
   ALTER TABLE tables ADD CONSTRAINT tables_sensor_node_id_format
     CHECK (sensor_node_id ~ '^[A-Za-z0-9_-]{1,100}$');
   ```
3. Check: returns one row.
   ```sql
   SELECT conname FROM pg_constraint WHERE conname = 'tables_sensor_node_id_format';
   ```

The tables the old 017 inserted stay; they are your real 7 tables.

## E. Updating production after `deploy-prep` is ready

**Before the merge:**

1. Render → `enoise-api` → **Environment**: check that `CORS_ORIGIN` and
   `CLIENT_URL` are both set to `https://e-noise-web.vercel.app`. The new code
   refuses to start without them.
2. Neon → `enoise-prod` → SQL Editor: run section D, steps 1–3.
3. Neon → `enoise-prod` → **Connect** → **Connection pooling off** → copy the string.
4. PowerShell: `cd "C:\Users\User\Downloads\Project E-Noise"`
5. `git checkout deploy-prep`
6. `cd server`
7. `$env:DATABASE_URL = "<the enoise-prod string>"`
8. `npm run db:migrate`. Expect `Applying 018_calibration_firmware_reading_windows.sql...`
   and `Applied 1 migration(s).` (018 only adds columns; the running old code
   keeps working.)
9. `Remove-Item Env:DATABASE_URL`
10. Optional: repeat steps 2–9 for `enoise-dev`.

**Merge:**

11. Tell Claude Code to push `deploy-prep` and open the pull request.
12. On GitHub, review and **merge** the pull request into `main`.

**After the merge:**

13. Render → `enoise-api` → **Events**: a new deploy starts by itself
    (`autoDeploy`). If not: **Manual Deploy → Deploy latest commit**.
14. If Render shows a **Blueprint sync** for `render.yaml`, approve it. It only
    adds `DEFAULT_*_THRESHOLD` and `LED_*` with the same values as the built-in
    defaults.
15. Render → **Logs**: look for `listening on port` and
    `[email] Sending email with brevo.`
16. Open `https://<render-url>/health` and `/health/db`: both answer
    `{"status":"ok"}`.
17. Vercel → project → **Deployments**: the new production deployment from
    `main` is **Ready**.
18. Open https://e-noise-web.vercel.app and sign in.
19. Neon → `enoise-prod` → SQL Editor: move the existing tables to the
    provisional thresholds (the old 017 gave them 50/60 and 48/58):
    ```sql
    UPDATE tables SET warning_threshold = 68, critical_threshold = 75, updated_at = NOW()
    WHERE table_number BETWEEN 1 AND 7;
    ```
20. Dashboard → **Table Configuration**: each table shows *Calibration offset* 0
    and *gain* 1.

**Devices:**

21. Use the permanent MAX4466 on 3V3, common ground and GPIO34. Check headroom and fix the trimmer setting. [Bench procedure](docs/CALIBRATION.md)
22. Apply current backend migrations through `021` and enable each node's `config` and `config-ack` topic permissions. [MQTT configuration](docs/LED_CONFIGURATION.md)
23. Flash firmware 1.6.0 once the USB serial port is available. Verify the device and applied configuration revisions.
24. Enter any software gain and offset in Table Configuration and repeat the threshold checks.
25. Set the nodes' power to the opening hours (section B).

The original rollout's fallback was a Render rollback after additive migration 018. For the current build, check compatibility with the applied schema before choosing a rollback.

## F. Migrations after 017

| File | What it does | Run on |
|---|---|---|
| `018_calibration_firmware_reading_windows.sql` | Calibration settings, raw estimate and firmware version, and reading-window columns | Selected environment |
| `019_defense_fixes.sql` | Existing late-label tracking and defense fixes | Selected environment |
| `020_retry_safe_telemetry.sql` | Automatic incident and history idempotency keys | Selected environment |
| `021_led_configuration.sql` | LED configuration sequence, revision trigger, band settings, and node acknowledgment | Selected environment |

**Every time a new migration is merged:** run `npm run db:migrate` against Neon
again. Render's build does not run migrations.

## G. Reference: first-time setup (already done for this deployment)

1. **Neon:** project in AWS Asia Pacific (Singapore). `npm run db:migrate`
   (string with pooling off), then optionally `npm run db:seed:tables`. Never
   `npm run db:seed` (demo data).
2. **Brevo:** verify the sender; create an API key.
3. **Render:** New → Blueprint → repo. Fill in:

| Variable | Where to get it | Required? | Example format |
|---|---|---|---|
| `DATABASE_URL` | Neon → Connect, **pooling on** | Required | `postgresql://neondb_owner:****@ep-xxxx-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require` |
| `CORS_ORIGIN` | The Vercel URL | Required | `https://e-noise-web.vercel.app` |
| `CLIENT_URL` | The Vercel URL, no trailing slash | Required | `https://e-noise-web.vercel.app` |
| `ADMIN_SIGNUP_CODE` | Make one up (20+ random characters) | Required for `/register` | |
| `EMAIL_FROM` | The verified Brevo sender | Required | `E-Noise <you@yourdomain.com>` |
| `BREVO_API_KEY` | Brevo → SMTP & API → API keys | Required | `xkeysib-...` |
| `HIVEMQ_HOST`, `HIVEMQ_USERNAME`, `HIVEMQ_PASSWORD` | HiveMQ cluster + backend credential | For sensors | `xxxx.s1.eu.hivemq.cloud` |
| `ML_SERVICE_URL` | The `cloudflared` address | Optional | `https://abc-def.trycloudflare.com` |
| `ML_API_KEY` | Make one up; same on the ML service | Required if `ML_SERVICE_URL` is set | 32+ random characters |
| `JWT_SECRET` | Generated by Render | Automatic | |

4. **Vercel:** import the repo, Root Directory `capstone`, set `VITE_API_BASE_URL`
   to the Render URL.
5. Put the Vercel URL into `CORS_ORIGIN` and `CLIENT_URL` on Render; redeploy.
6. First admin: `/register` with `ADMIN_SIGNUP_CODE`, or section C.
7. cron-job.org: `https://<render-url>/health` every 10 minutes, 24/7.

## H. Known limitations

Filled in after the post-deploy checks (Phase 4).
