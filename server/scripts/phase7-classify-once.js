// Isolated MAX4466 bench only. Request a single clip and forward it to the
// local classifier in memory. This script loads no backend configuration.
import { readFile } from "node:fs/promises";
import mqtt from "mqtt";

const trial = process.argv[2];
const nodeId = process.env.PHASE7_NODE_ID;
const brokerUrl = process.env.PHASE7_MQTT_URL;
const minimum = process.env.PHASE7_MIN_CONFIDENCE;
const classifierUrl = "http://127.0.0.1:8001/classify";

async function capture(client, root) {
  const topic = `${root}/audio`;
  await client.subscribeAsync(topic, { qos: 1 });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("No live clip received within 10 seconds.")), 10000);
    function finish(err, clip) {
      clearTimeout(timeout);
      client.off("message", receive);
      if (err) reject(err);
      else resolve(clip);
    }
    function receive(name, clip, packet) {
      if (name === topic && !packet.retain) finish(null, clip);
    }
    client.on("message", receive);
    console.error(`Trial ${trial} capture requested now.`);
    client.publish(`${root}/audio-request`, '{"request":"capture"}', { qos: 1, retain: false }, err => {
      if (err) finish(new Error("Broker did not accept the capture request."));
    });
  });
}

async function main() {
  if (!trial || !/^\d+$/.test(trial) || !nodeId || !/^[A-Za-z0-9_-]{1,100}$/.test(nodeId) ||
      !brokerUrl || !minimum?.trim() || !Number.isFinite(Number(minimum)) ||
      Number(minimum) < 0 || Number(minimum) > 1) {
    throw new Error("Provide a numeric trial ID and set PHASE7_NODE_ID, PHASE7_MQTT_URL, and PHASE7_MIN_CONFIDENCE.");
  }
  const url = new URL(brokerUrl);
  if (url.protocol !== "mqtts:" && !(url.protocol === "mqtt:" && url.hostname === "127.0.0.1")) {
    throw new Error("Use MQTT over TLS for the bench node or loopback MQTT for a virtual test.");
  }

  const caFile = process.env.PHASE7_MQTT_CA_FILE;
  const client = await mqtt.connectAsync(brokerUrl, {
    username: process.env.PHASE7_MQTT_USERNAME,
    password: process.env.PHASE7_MQTT_PASSWORD,
    ca: caFile ? await readFile(caFile) : undefined,
    reconnectPeriod: 0,
    connectTimeout: 6000
  });
  try {
    const clip = await capture(client, `enoise/${nodeId}`);
    const headers = { "Content-Type": "audio/wav", "X-Min-Confidence": minimum };
    if (process.env.PHASE7_ML_API_KEY) headers["X-API-Key"] = process.env.PHASE7_ML_API_KEY;
    const response = await fetch(classifierUrl, {
      method: "POST", headers, body: clip, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`Classifier returned HTTP ${response.status}; record this as a failed attempt.`);
    const { category, confidence, top_class } = await response.json();
    console.log(JSON.stringify({ trial, category, confidence, top_class }));
  } finally {
    await client.endAsync(true);
  }
}

try {
  await main();
} catch (err) {
  console.error(`Bench trial failed (${err.code ?? err.message}).`);
  process.exitCode = 1;
}
