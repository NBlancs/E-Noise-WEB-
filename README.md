# Project E-Noise

Project E-Noise is an IoT-based real-time noise monitoring and classification system for Studify, a local study hub. The current setup is designed for one sensor node per table, with about seven tables on Studify's second floor. Each node measures sound levels and reports them to a web dashboard, where staff can monitor table conditions and review sustained loud events.

| Part | Folder | Tech |
|---|---|---|
| Admin dashboard and client portal | `capstone/` | React 19, Vite, React Router, Chart.js |
| REST API, WebSocket and MQTT ingestion | `server/` | Node.js 22, Express, PostgreSQL (`pg`), MQTT.js, `ws` |
| ESP32 sensor firmware | `firmware/enoise_node/` | Arduino C++, PubSubClient, ArduinoJson |
| Supplementary sound classifier prototype | `ml-service/` | Python, FastAPI, TensorFlow, YAMNet |
| Local virtual nodes and end-to-end simulator | `tools/simulator/` | Node.js, Aedes, MQTT.js |
| Calibration utility | `tools/calibration/` | Node.js |

## Project overview and features

- Shows the current estimated noise level ("dB (est.)") and status for each configured table. Readings are uncalibrated estimates; a per-table offset can match a node to a phone sound-meter app ([`DEFENSE_CHECKLIST.md`](DEFENSE_CHECKLIST.md), section 2).
- Displays each table's LED-style state: green for below warning, yellow for warning, red for critical threshold, and a separate critical indicator when a sustained event is confirmed. Firmware controls an 11-LED array (5 green, 3 yellow, 2 red, and 1 critical indicator) from backend commands.
- Uses table-specific warning and critical thresholds (defaults 68 / 75 dB, editable per table, warning must stay below critical). An **incident** is recorded when a table stays at or above its critical threshold for its confirmation time (default 10 s); the sound classifier never decides whether an incident is recorded.
- A **strike** (violation) is given only when the incident's sound label is Loud Conversation, Mobile Phone Noise or Music, or when an admin clicks "Confirm as violation". Without a usable label the incident is "Unverified"; any other sound is "Not a violation". Three strikes within 30 days give a one-week ban (at most one strike per 24 h).
- Provides client accounts. The website opens on the client login; admins sign in at `/admin/login`. Clients register with their name and email, then set a password from the emailed link. Admin accounts use a separate registration flow with an invite code. One email can have both an admin and a client account, each with its own password. Both can change their password in their profile without email; this signs out their other sessions.
- Includes a web dashboard for live table overview, table monitoring and configuration, thresholds, incidents, occupants, analytics, and exports (CSV and JSON), plus a client portal. Every admin page shows an alert while a sensor node is offline (no reading for 30 s). The site is laid out for phones (360–430 px wide) without zooming.
- Offers optional sound classification through a prototype-level YAMNet service. It is supplementary and is not required for the core noise display or threshold monitoring. Its output is not validated against a labeled Studify audio dataset.

## Architecture

```text
ESP32 + MAX9814 microphone, one node per table
        | MQTT over TLS
        v
HiveMQ Cloud <---- MQTT ----> Node.js / Express backend
                                  | REST + WebSocket
                                  +---- PostgreSQL on Neon
                                  |     (local PostgreSQL for development)
                                  +---- React / Vite web dashboard
                                  |
                                  +---- optional YAMNet prototype service
```

The backend accepts node telemetry on `enoise/<node>/telemetry` and sends LED state on `enoise/<node>/led`. Other topics and payload parsing are defined in [`server/src/mqtt/topics.js`](server/src/mqtt/topics.js). When a table reaches its critical level, the backend asks the node for a 1-second audio clip (and again every 5 s while it stays loud) and forwards it, unstored, to the optional classifier. The label only decides whether a recorded incident earns a strike; labels that arrive late (until 15 s after the noise ends) can still decide an "Unverified" incident. The current default threshold values and LED bands are provisional and should be calibrated for the deployed sensors; see [`docs/CALIBRATION.md`](docs/CALIBRATION.md).

## Folder structure

```text
capstone/                 React dashboard and client portal
  src/components/         Reusable interface components, including table LED arrays
  src/pages/              Admin and client pages
  src/services/           Frontend API clients
server/
  db/migrations/          Numbered PostgreSQL schema migrations
  db/                     Migration runner and seed scripts
  src/routes/             Express route modules
  src/services/           API, telemetry, threshold, and account logic
  src/mqtt/               MQTT topics and broker client
firmware/
  enoise_node/            ESP32 sensor node sketch and example secrets header
  led_test/               LED test sketch
ml-service/               YAMNet classification prototype
tools/
  simulator/              Virtual nodes, local broker, mock classifier, scenarios
  calibration/            Calibration calculation utility and examples
docs/                     Hardware, calibration, system facts, production update steps
DEFENSE_CHECKLIST.md      Defense day setup, quick tuning, demo script, fallback, limitations
CODE_WALKTHROUGH.md       One section per feature, in the order data flows
```

## Local setup

Prerequisites: Node.js 22, npm, and PostgreSQL. Python 3.11 and Arduino tooling are only needed to run the optional ML service or compile firmware. For Windows PowerShell, use `Copy-Item` to copy environment templates and `npm.cmd` if the PowerShell execution policy blocks `npm`.

### 1. Database

Create a local PostgreSQL database named `enoise` (for example, `createdb enoise` or `CREATE DATABASE enoise;` in `psql`). Copy `server/.env.example` to `server/.env` and set `DATABASE_URL` to that database. Then run the migrations and, if wanted, initialize the seven Studify tables:

```bash
cd server
npm install
npm run db:migrate
npm run db:seed:tables
```

The table seed creates tables 1–7 as `NODE-001` through `NODE-007`, labeled for Studify's second floor. It does not create accounts or sample activity. `npm run db:seed` is a separate demo-data seed; avoid using it when you do not want demo records.

### 2. Backend

In `server/.env`, configure at least `DATABASE_URL`. Copy `server/.env.example` to that path if you have not already done so. Start the API:

```bash
cd server
npm run dev
```

The API listens on port 5000 by default. `GET http://localhost:5000/health` is the health check. Without MQTT broker settings the REST API and dashboard can run, but live sensor readings will not arrive. For local testing, use the simulator's local broker (below), never the production HiveMQ broker.

To run the backend tests, create a second, empty local database whose name contains `test` (e.g. `enoise_test`) and set `TEST_DATABASE_URL` to it (the tests wipe it):

```bash
cd server
npm test
npm run lint
```

### 3. Frontend

Copy `capstone/.env.example` to `capstone/.env`. Set `VITE_API_BASE_URL` to the backend URL, then start Vite:

```bash
cd capstone
npm install
npm run dev
```

Vite serves the app at `http://127.0.0.1:5173` by default. `/` is the client login; the admin login is `/admin/login`. `npm test` (no database needed) checks the page routing rules and the phone settings; `npm run lint` checks the code.

### Optional services

The backend can use HiveMQ Cloud by setting the broker variables below. The sensor firmware expects its own `secrets.h`, copied from `firmware/enoise_node/secrets.example.h`, with Wi-Fi, node ID, broker, and CA certificate settings. `secrets.h` should not be committed. Compile with Arduino CLI using the command in the firmware source or Arduino IDE; PubSubClient 2.8 and ArduinoJson 7 are required. See [`docs/HARDWARE_GUIDE.md`](docs/HARDWARE_GUIDE.md).

The YAMNet service can run separately from the backend. See [`ml-service/README.md`](ml-service/README.md) for Python dependencies and its launch command. It is not needed to run the web app or display threshold-based table levels. With classification unavailable, incidents are still recorded, as "Unverified": no strike until an admin confirms one.

The local simulator can exercise MQTT and backend flows without physical nodes. Its commands and setup are documented in [`tools/simulator/README.md`](tools/simulator/README.md); available npm scripts are `broker`, `mock-ml`, `node`, `watch`, and `scenarios` in `tools/simulator/package.json`.

## Environment variables

Variable names only are listed here; do not put real credentials in this README. Full templates are in `server/.env.example` and `capstone/.env.example`.

### Backend (`server/.env`)

`NODE_ENV`, `PORT`, `CORS_ORIGIN`, `CLIENT_URL`, `SENSOR_STALE_SECONDS`, `VIOLATION_RETENTION_DAYS`, `NOISE_READINGS_RETENTION_DAYS`, `MIN_CONFIDENCE`, `VIOLATION_COOLDOWN_SECONDS`, `STRIKE_COOLDOWN_HOURS`, `DEFAULT_WARNING_THRESHOLD`, `DEFAULT_CRITICAL_THRESHOLD`, `LED_GREEN_FLOOR_DB`, `LED_RED_STEP_DB`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `ADMIN_JWT_EXPIRES_IN`, `ADMIN_SIGNUP_CODE`, `DATABASE_URL`, `TEST_DATABASE_URL`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_CLIENT_EMAIL`, `SEED_CLIENT_PASSWORD`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `BREVO_API_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `HIVEMQ_HOST`, `HIVEMQ_PORT`, `HIVEMQ_USERNAME`, `HIVEMQ_PASSWORD`, `MQTT_PROTOCOL`, `ML_SERVICE_URL`, `ML_API_KEY`.

### Frontend (`capstone/.env`)

`VITE_API_BASE_URL`

### ML service

`ML_API_KEY`, `TFHUB_CACHE_DIR` (optional).

## Current development status

### Implemented in the repository

- Express API, PostgreSQL migrations and table/account seed scripts.
- React admin dashboard and client portal, including email-based client verification and email/password account setup.
- MQTT ingestion, table status and thresholds, per-table LED state, WebSocket updates (one socket per browser tab), incident handling with late sound labels, offline-node alerts, and persistence of readings and account activity. Database migrations 001–019.
- ESP32 firmware 1.2.0 for MAX9814 level sampling, MQTT communication, and backend-directed LED control (LEDs off after 30 s without MQTT, NTP retry, watchdog). Firmware 1.2.0 compiles; it is not yet tested on real hardware. The firmware and a virtual-node simulator are present in the repository; this alone does not confirm that all planned physical nodes are installed at Studify.
- Optional FastAPI/YAMNet classification service. This is a prototype supplementary feature, not a validated classifier or core dependency.

### Planned or requiring field work

- Physical installation and verification of a sensor node at each of the approximately seven second-floor tables: TODO confirm deployment status.
- Calibration of each deployed sensor against a reference meter and validation of threshold settings at Studify; current default values are provisional.
- Collection of labeled Studify recordings and evaluation or improvement of the YAMNet category mapping. No accuracy claim is currently supported by the repository.
- Confirmation of final team, adviser, and collaborator names for this README. TODO add names when verified.

## Team and collaborators

TODO: The existing repository README did not identify team members, adviser, or collaborators. Add the verified names and affiliations here.

## Useful project documents

- [Defense checklist](DEFENSE_CHECKLIST.md)
- [System facts (exact values and their source)](docs/SYSTEM_FACTS.md)
- [Production update steps](docs/PRODUCTION_UPDATE.md)
- [Code walkthrough](CODE_WALKTHROUGH.md)
- [Hardware guide](docs/HARDWARE_GUIDE.md)
- [Calibration guide](docs/CALIBRATION.md)
- [Deployment checklist](DEPLOY_CHECKLIST.md)
- [Simulator guide](tools/simulator/README.md)
- [ML service notes](ml-service/README.md)
