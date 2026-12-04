# Putting the defense fixes live (branch `defense-fixes`)

This runbook records the December 1, 2026 release. For the current MAX4466
defense build, use the [deployment checklist](../DEPLOY_CHECKLIST.md#e-updating-production-after-deploy-prep-is-ready)
and [hardware guide](HARDWARE_GUIDE.md).

For: the team member who updates Neon, Render, Vercel and the nodes.

**Never paste a connection string, password or API key into chat, a commit or
a file in the repo.** They go only into the Neon/Render/Vercel dashboards and
your PowerShell window.

## What changes

| Part | Change | Action needed |
|---|---|---|
| Database | New migration `019_defense_fixes.sql`: two columns on `sensor_status` (late sound labels), one constraint on `tables` (confirmation time at least 1 s, `NOT VALID`, so existing rows are not checked or changed), one column on `occupants` (`token_version`, default 0). Adds only; no row is changed. | Run it on `enoise-prod` and `enoise-dev` (section A) |
| Render (API) | `SENSOR_STALE_SECONDS` default 15 → **30**. `PHONE_CONFIRMATION_SECONDS` is **removed** (ignored if still set). No new variables. | Section B |
| Vercel (website) | No new or changed variables. The home page `/` is now the client login; admin login moved to `/admin/login`. Old addresses and emailed links still work. | None |
| Firmware | 1.2.0: LEDs off after 30 s without MQTT, stale LED commands ignored, 3 NTP servers with retry, watchdog. The sound measurement is unchanged, so offsets entered for 1.1.0 stay valid. **Untested on real hardware.** | Re-flash each node (section D) |

Order: A (database) → B (Render settings) → C (merge and deploy) → D
(firmware) → E (checks). Each step works with the version before it, so you
can stop between steps.

## A. Run migration 019 (before the merge)

The old code keeps working on the migrated database, so do this first.

1. Neon → project **enoise-prod** → **Connect** → switch **Connection pooling** off → copy the connection string.
2. Open PowerShell.
3. `cd "C:\Users\User\Downloads\Project E-Noise"`
4. `git checkout defense-fixes`
5. `cd server`
6. `$env:DATABASE_URL = "<the enoise-prod string>"`
7. `npm run db:migrate`
8. Check the first line: `[migrate] Database: <host>/neondb` must be the **enoise-prod** host. If it is not, press Ctrl+C now.
9. Expect `[migrate] Applying 019_defense_fixes.sql...` and `[migrate] Applied 1 migration(s).`
10. `Remove-Item Env:DATABASE_URL`
11. Neon → **enoise-prod** → **SQL Editor** → run this check:
    ```sql
    SELECT conname, convalidated FROM pg_constraint WHERE conname = 'tables_confirmation_min';
    ```
    Expect one row: `tables_confirmation_min`, `false`.
12. Run this check too:
    ```sql
    SELECT table_name, column_name FROM information_schema.columns
    WHERE column_name IN ('label_incident_id', 'label_until', 'token_version');
    ```
    Expect 3 rows.
13. Neon → project **enoise-dev** → **Connect** → pooling off → copy the string.
14. Repeat steps 6 to 12 with the enoise-dev string (check that step 8 shows the enoise-dev host).

If step 7 says `Already up to date.`, 019 already ran on that database; go on.

## B. Render settings

1. Render → **enoise-api** → **Environment**.
2. Find `SENSOR_STALE_SECONDS`. Set it to `30` (or delete it: the default is now 30).
3. Find `PHONE_CONFIRMATION_SECONDS`. Delete it.
4. Check that `CORS_ORIGIN` and `CLIENT_URL` are still `https://e-noise-web.vercel.app` (no change, no trailing slash).
5. Click **Save Changes**. (Render redeploys the old code with the new settings; that is fine.)

## C. Merge and deploy

1. Tell Claude Code to commit `defense-fixes`, push it and open a pull request.
2. On GitHub, review the pull request and click **Merge**.
3. Render → **enoise-api** → **Events**: a new deploy starts by itself. If not: **Manual Deploy → Deploy latest commit**.
4. If Render shows a **Blueprint sync** for `render.yaml`, approve it (it sets `SENSOR_STALE_SECONDS` to 30 and drops `PHONE_CONFIRMATION_SECONDS`, the same as section B).
5. Render → **Logs**: look for `listening on port`. There must be no `PHONE_CONFIRMATION_SECONDS is no longer used` line (if there is, do section B step 3).
6. Open `https://<render-url>/health` and `https://<render-url>/health/db`: both show `{"status":"ok"}`.
7. Vercel → project → **Deployments**: the new production deployment from `main` is **Ready**.

## D. Re-flash the nodes with firmware 1.2.0

Do this for every node, one at a time. Each node keeps its own `secrets.h`
(its `NODE_ID` and Wi-Fi/broker settings).

1. Connect the node to the laptop with its USB-C cable.
2. Open `firmware\enoise_node\secrets.h` and check `NODE_ID` is this node's ID (e.g. `NODE-003`). Save.
3. PowerShell: `cd "C:\Users\User\Downloads\Project E-Noise"`
4. `arduino-cli board list` → note the COM port of the node (e.g. `COM3`).
5. `arduino-cli compile --fqbn esp32:esp32:esp32 firmware\enoise_node`
6. `arduino-cli upload -p COM3 --fqbn esp32:esp32:esp32 firmware\enoise_node` (use your COM port).
7. `arduino-cli monitor -p COM3 -c baudrate=115200` → expect `[boot] E-Noise node NODE-003, firmware 1.2.0`, then `[mqtt] Connected.` Press Ctrl+C to close the monitor.
8. Unplug USB and power the node from its adapter.
9. Dashboard → **Table Monitoring** → that table: it shows `Firmware 1.2.0`.
10. Repeat for the next node.

The offset in Table Configuration does not need to change (1.2.0 does not
change how sound is measured).

## E. Checks after the update

1. Open https://e-noise-web.vercel.app on a phone: the **client login** appears, with a small **Admin login** link.
2. Tap **Admin login** → sign in → the Live Overview opens.
3. Switch one node off → within about 35 s an orange **"sensor node is offline"** alert appears at the top of every admin page. Switch it back on → the alert goes away.
4. Thresholds page: every table has confirmation time **10 s** and no table is **PAUSED** (Table Configuration → Status).
5. Do the demo test in DEFENSE_CHECKLIST.md, section 3.

## Rolling back

**Code (website and API):**
1. Render → **enoise-api** → **Deploys** → the deploy before the merge → **Rollback**.
2. Vercel → **Deployments** → the deployment before the merge → **⋯** → **Instant Rollback**.

The old code runs fine on a database with migration 019 (it only added
columns and a constraint). Leave the database as it is.

**Render settings:** you don't need to change them back. If you want to:
`SENSOR_STALE_SECONDS` = `15`, and add `PHONE_CONFIRMATION_SECONDS` = `4`.

**Firmware:** firmware 1.2.0 also works with the old API. To go back to 1.1.0 anyway:
1. `cd "C:\Users\User\Downloads\Project E-Noise"`
2. `git checkout b335886 -- firmware/enoise_node/enoise_node.ino` (the 1.1.0 sketch from before the merge).
3. Re-flash each node (section D, steps 1–10; expect `firmware 1.1.0`).
4. `git checkout HEAD -- firmware/enoise_node/enoise_node.ino` to get 1.2.0 back in your folder.

**Database (only if you really must remove 019):** run in Neon → SQL Editor,
with the old code deployed. It removes only what 019 added.
```sql
ALTER TABLE tables DROP CONSTRAINT IF EXISTS tables_confirmation_min;
ALTER TABLE sensor_status DROP COLUMN IF EXISTS label_incident_id;
ALTER TABLE sensor_status DROP COLUMN IF EXISTS label_until;
ALTER TABLE occupants DROP COLUMN IF EXISTS token_version;
DELETE FROM schema_migrations WHERE filename = '019_defense_fixes.sql';
```
