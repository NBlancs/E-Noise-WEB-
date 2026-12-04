import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const require = createRequire(new URL("../../server/package.json", import.meta.url));
const mqtt = require("mqtt");
const WebSocket = require("ws");
const api = new URL(process.env.ENOISE_DIAG_API || "https://enoise-api.onrender.com");
const ml = new URL(process.env.ENOISE_DIAG_ML || "http://127.0.0.1:8001");
const token = process.env.ENOISE_DIAG_TOKEN;
delete process.env.ENOISE_DIAG_TOKEN;
const nodeIds = Array.from({ length: 7 }, (_, index) => `NODE-00${index + 1}`);
const kinds = ["telemetry", "status", "led", "config", "config-ack", "audio-request"];
const topics = nodeIds.flatMap(id => kinds.map(kind => `enoise/${id}/${kind}`));
const nodes = new Map(nodeIds.map(id => [id, {}]));
const logPath = join(mkdtempSync(join(tmpdir(), "enoise-live-")), "observations.jsonl");
const clock = new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", timeStyle: "medium", hourCycle: "h23" });
const now = () => new Date().toISOString();
const age = value => value ? (Date.now() - Date.parse(value)) / 1000 : Infinity;
const time = value => value && Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : "—";
const show = value => value ?? "—";
const number = value => Number.isFinite(value) ? value : null;
const parseNumber = value => value == null || value === "" ? null : number(Number(value));
const text = value => typeof value === "string" ? value.slice(0, 100) : null;
const levels = value => value && [value.green, value.yellow, value.red].every(Number.isInteger)
  ? { green: value.green, yellow: value.yellow, red: value.red, critical: value.critical === true } : null;
const ledText = led => led ? `${led.green}/${led.yellow}/${led.red}${led.critical ? "!" : ""}` : "—";

let brokerState = "connecting";
let websocketState = token ? "connecting" : "needs admin session";
let grants = null;
let health = {};
let staleSeconds = 30;
let snapshotError = token ? "waiting for authenticated API" : "needs admin session";
let socket;
let closing = false;

function record(kind, fields = {}) {
  appendFileSync(logPath, `${JSON.stringify({ observed_at: now(), kind, ...fields })}\n`, { mode: 0o600 });
}

function readBrokerConfig() {
  const source = readFileSync(new URL("../../firmware/enoise_node/secrets.h", import.meta.url), "utf8");
  const quoted = name => {
    const match = source.match(new RegExp(String.raw`^#define\s+${name}\s+("(?:[^"\\]|\\.)*")`, "m"));
    if (!match) throw new Error(`Missing ${name} in the existing firmware configuration.`);
    return JSON.parse(match[1]);
  };
  const port = Number(source.match(/^#define\s+MQTT_PORT\s+(\d+)/m)?.[1]);
  const pem = source.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)?.[0];
  if (!pem || !(port > 0 && port <= 65535)) throw new Error("The existing MQTT TLS certificate or port is unavailable.");
  const ca = pem.replace(/\\r/g, "").replace(/\\n/g, "\n").replace(/"[\s\\]*"/g, "");
  return { host: quoted("MQTT_HOST"), port, ca, username: quoted("MQTT_USERNAME"), password: quoted("MQTT_PASSWORD") };
}

const broker = readBrokerConfig();
const client = mqtt.connect({ ...broker, protocol: "mqtts", rejectUnauthorized: true, clean: true,
  clientId: `enoise-observe-${randomBytes(5).toString("hex")}`, reconnectPeriod: 5000, connectTimeout: 8000 });

client.on("connect", () => {
  brokerState = "connected";
  client.subscribe(topics, { qos: 1 }, (error, granted) => {
    grants = error ? null : granted.filter(row => row.qos < 128).length;
    record("broker", { state: brokerState, granted: grants, requested: topics.length });
  });
});
client.on("close", () => { brokerState = "disconnected"; });
client.on("reconnect", () => { brokerState = "reconnecting"; });
client.on("error", error => { brokerState = "connection error"; record("broker-error", { code: text(error.code) }); });
client.on("message", (topic, payload, packet) => {
  const [, id, kind] = topic.split("/");
  const state = nodes.get(id);
  if (!state || !payload.length) return;
  let data;
  try { data = JSON.parse(payload); } catch { record("invalid-json", { topic }); return; }
  if (!data || typeof data !== "object") return;
  const received = now();
  let fields;
  if (kind === "telemetry" && number(data.db_level) != null && !packet.retain) {
    fields = state.telemetry = { received, raw_db: data.db_level, fw: text(data.fw), seq: number(data.seq),
      boot_id: text(data.boot_id), device_time: text(data.timestamp), version: number(data.config_version) };
    state.receivedCount = (state.receivedCount ?? 0) + 1;
  } else if (kind === "status" && typeof data.online === "boolean") {
    fields = state.status = { received, online: data.online, retained: packet.retain };
  } else if (kind === "led" && !packet.retain) {
    const receivedLed = levels(data);
    if (receivedLed) state.led = { received, ...receivedLed };
    fields = { received, led: receivedLed, critical: typeof data.critical === "boolean" ? data.critical : null,
      server_ts: number(data.ts), seq: number(data.seq) };
  } else if (kind === "config") {
    fields = state.config = { warning: parseNumber(data.warning_threshold), critical: parseNumber(data.critical_threshold),
      confirmation: parseNumber(data.confirmation_seconds), version: parseNumber(data.config_version), retained: packet.retain };
  } else if (kind === "config-ack") {
    fields = state.configAck = { version: parseNumber(data.config_version) };
  } else if (kind === "audio-request" && !packet.retain && data.request === "capture") {
    state.audioRequested = received;
    state.labelAfterRequest = null;
    fields = { received };
  }
  if (fields) record(kind, { id, topic, ...fields });
});

function updateTable(table, source) {
  const state = nodes.get(table?.sensor_node_id);
  if (!state) return;
  const sensor = table.sensor_status;
  const progress = table.monitoring;
  const row = {
    id: number(table.id), table_number: number(table.table_number), is_online: table.is_online === true,
    last_seen: text(sensor?.last_seen), current_db: number(table.current_db), raw_db: number(sensor?.raw_db),
    warning: number(table.warning_threshold), critical: number(table.critical_threshold),
    confirmation: number(table.confirmation_seconds), fw: text(sensor?.firmware_version),
    led: levels(table.led_state), classification: text(table.classification), confidence: number(table.confidence),
    cooldown: text(table.cooldown_until), last_incident_at: text(table.last_incident_at),
    calibration_gain: number(table.calibration_gain), calibration_offset: number(table.calibration_offset_db),
    progress: progress ? { since: text(progress.since), last_loud: text(progress.last_loud_at),
      required: number(progress.required_seconds), decided: progress.decided === true,
      awaiting_label: progress.awaiting_label === true } : null
  };
  const previous = state.table;
  if (previous && state.audioRequested && row.classification &&
      (previous.classification !== row.classification || previous.confidence !== row.confidence)) {
    state.labelAfterRequest = now();
  }
  state.table = row;
  if (JSON.stringify(previous) !== JSON.stringify(row)) {
    record("table-update", { node: table.sensor_node_id, source, ...row });
  }
}

function updateIncident(incident, source) {
  const state = [...nodes.values()].find(entry => entry.table?.id === incident?.table_id);
  if (!state) return;
  const row = { id: number(incident.id), table_id: number(incident.table_id), status: text(incident.status),
    at: text(incident.occurred_at), category: text(incident.category), reason: text(incident.filter_reason),
    db: number(incident.peak_db ?? incident.db_level), duration: number(incident.duration_seconds),
    confidence: number(incident.confidence), top_class: text(incident.top_class) };
  if (state.incident && Date.parse(state.incident.at) > Date.parse(row.at)) return;
  if (JSON.stringify(state.incident) !== JSON.stringify(row)) record("incident", { source, ...row });
  state.incident = row;
}

async function get(base, path, credential) {
  const response = await fetch(new URL(path, base), { method: "GET", redirect: "error",
    headers: credential ? { Authorization: `Bearer ${credential}` } : {}, signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function errorStatus(error) {
  return /^HTTP \d{3}$/.test(error.message) ? error.message : error.name === "TimeoutError" ? "timeout" : "unreachable";
}

async function pollHealth() {
  const checks = [["API", api, "/health"], ["PostgreSQL via API", api, "/health/db"], ["local ML", ml, "/health"]];
  if (process.env.ENOISE_DIAG_TUNNEL) checks.push(["tunnel ML", new URL(process.env.ENOISE_DIAG_TUNNEL), "/health"]);
  if (token) checks.push(["API to ML", api, "/api/system/status", token]);
  for (const [name, result] of await Promise.all(checks.map(async ([name, base, path, credential]) => {
    try {
      const data = await get(base, path, credential);
      if (name === "API to ML") {
        if (number(data.sensor_stale_seconds)) staleSeconds = data.sensor_stale_seconds;
        return [name, text(data.ml_service) ?? "unknown"];
      }
      return [name, name.endsWith(" ML") && !data.model_loaded ? "model not loaded" : "online"];
    } catch (error) { return [name, errorStatus(error)]; }
  }))) {
    if (health[name] !== result) record("service", { service: name, status: result });
    health[name] = result;
  }
}

let polling = false;
async function pollTables() {
  if (!token || polling) return;
  polling = true;
  try {
    const data = await get(api, "/api/tables", token);
    for (const table of data.tables ?? []) updateTable(table, "API");
    snapshotError = null;
    const from = new Date(Date.now() - 86400_000).toISOString();
    const recent = await get(api, `/api/incidents?from=${encodeURIComponent(from)}`, token);
    for (const row of recent.incidents ?? []) updateIncident(row, "API");
  } catch (error) { snapshotError = errorStatus(error); }
  finally { polling = false; }
}

function openSocket() {
  if (!token || closing) return;
  const url = new URL("/ws", api);
  url.protocol = api.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  socket = new WebSocket(url, { handshakeTimeout: 7000, followRedirects: false });
  socket.on("open", () => { websocketState = "online"; record("dashboard-ws", { state: websocketState }); });
  socket.on("message", raw => {
    let event;
    try { event = JSON.parse(raw); } catch { return; }
    if (event.type === "table:update") updateTable(event.table, "dashboard WS");
    if (event.type === "incident:created" || event.type === "incident:updated") updateIncident(event.incident, event.type);
  });
  socket.on("error", () => { websocketState = "connection error"; });
  socket.on("close", code => {
    websocketState = code === 4001 ? "admin session expired" : "disconnected";
    record("dashboard-ws", { state: websocketState, code });
    if (!closing && code !== 4001) setTimeout(openSocket, 6000).unref();
  });
}

function rowFor(state, id) {
  const { table, telemetry, config, status, incident } = state;
  const mqttFresh = age(telemetry?.received) < staleSeconds;
  const apiFresh = table?.is_online && age(table.last_seen) < staleSeconds;
  const online = mqttFresh || apiFresh;
  const last = telemetry?.received ?? table?.last_seen;
  const progress = apiFresh ? table.progress : null;
  const required = progress?.required ?? table?.confirmation ?? config?.confirmation;
  const elapsed = progress?.since && progress.last_loud
    ? number(Math.max(0, (Date.parse(progress.last_loud) - Date.parse(progress.since)) / 1000)) : null;
  const recentLed = age(state.led?.received) < staleSeconds ? state.led : null;
  const audio = state.labelAfterRequest ? "Label changed after request; audio unverified" : state.audioRequested
    ? `${age(state.audioRequested) < 15 ? "Requested" : "No new label"} ${time(state.audioRequested)}; audio unverified` : "Audio unverified; no request seen";
  return {
    Node: id, Table: show(table?.table_number), Active: Boolean(last || status || table || config),
    Link: online ? "Online" : last ? "Offline/stale" : status?.online === false ? "Offline/will" : "No telemetry",
    "MQTT last": time(telemetry?.received), "Raw dB": mqttFresh ? telemetry.raw_db.toFixed(1) : "—",
    "API last": time(table?.last_seen), "API dB": apiFresh ? show(table.current_db?.toFixed(1)) : "—",
    "Warn/Crit": `${show(table?.warning ?? config?.warning)}/${show(table?.critical ?? config?.critical)}`,
    Timer: required != null ? `${show(elapsed?.toFixed(1))}/${required}s` : "—",
    Violation: apiFresh ? table.led?.critical ? "Confirmed" : progress && (!progress.decided || progress.awaiting_label) ? "Pending" : "None" : "—",
    "LED G/Y/R": online ? ledText(recentLed ?? (apiFresh ? table.led : null)) : "—",
    "LED source": recentLed && online ? "MQTT" : apiFresh && table.led ? "API" : "—",
    FW: show(telemetry?.fw ?? table?.fw), Audio: audio, "Config ack": show(state.configAck?.version),
    YAMNet: apiFresh && table.classification ? `${table.classification} ${table.confidence == null ? "" : `${Math.round(table.confidence * 100)}%`}` : "—",
    "Last incident": incident ? `${incident.status} #${incident.id} ${time(incident.at)}` : time(table?.last_incident_at)
  };
}

function draw() {
  if (process.stdout.isTTY) console.clear();
  console.log(`E-Noise live diagnostics | ${time(now())} Manila | dB (est.) | broker ${brokerState} ${grants == null ? "" : `(${grants}/${topics.length} subscriptions)`} | dashboard WS ${websocketState}`);
  console.log(Object.entries(health).map(([name, value]) => `${name} ${value}`).join(" | ") || "Health checks pending");
  if (snapshotError) console.log(`Authenticated snapshot: ${snapshotError}. Broker observations continue.`);
  for (const [id, state] of nodes) {
    const row = rowFor(state, id);
    const table = row.Table === "—" ? "" : ` table ${row.Table}`;
    console.log(`${id}${table}  ${row.Link}  |  MQTT ${row["MQTT last"]}  ${row["Raw dB"]} dB  |  API ${row["API last"]}  ${row["API dB"]} dB`);
    if (!row.Active) continue;
    console.log(`  Warn/crit ${row["Warn/Crit"]}  Timer ${row.Timer}  Violation ${row.Violation}  |  LED G/Y/R ${row["LED G/Y/R"]} (${row["LED source"]})  FW ${row.FW}  Ack ${row["Config ack"]}`);
    console.log(`  ${row.Audio}  |  YAMNet ${row.YAMNet}  |  Incident ${row["Last incident"]}`);
  }
  console.log(`Transmitted during this session: ${[...nodes.values()].filter(s => s.receivedCount).length}/7 | stale after ${staleSeconds}s | ! critical blink command`);
  console.log(`No audio payloads subscribed | ${logPath} | Ctrl+C to stop`);
}

record("monitor-start", { broker: broker.host, port: broker.port, topics, api: api.origin, authenticated: Boolean(token) });
openSocket();
void pollHealth();
void pollTables();
const healthTimer = setInterval(pollHealth, 15000);
let tick = 0;
const renderTimer = setInterval(() => {
  if (++tick % (websocketState === "online" ? 6 : 1) === 0) void pollTables();
  draw();
}, 5000);
draw();

function stop() {
  if (closing) return;
  closing = true;
  clearInterval(renderTimer);
  clearInterval(healthTimer);
  socket?.terminate();
  client.end(true, () => { record("monitor-stop"); process.exit(0); });
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
