// WebSocket /ws: only admin tokens may connect; events are pushed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import { WebSocket } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { app, resetDatabase, closeDatabase, createAdmin, createOccupant, createTable, pool, query } from "./helpers.js";
import { createWsServer, broadcastTableUpdate } from "../src/realtime/wsServer.js";
import { ingestTelemetry } from "../src/services/telemetryService.js";
import { runInNodeQueue } from "../src/services/nodeQueue.js";

let server, wss, url, admin, client;
before(async () => {
  await resetDatabase();
  admin = await createAdmin();
  client = await createOccupant({ email: "ws@test.local", password: "Password123" });
  server = http.createServer(app);
  wss = createWsServer(server);
  await new Promise(resolve => server.listen(0, resolve));
  url = `ws://127.0.0.1:${server.address().port}/ws`;
});
after(async () => {
  wss.close();
  await new Promise(resolve => server.close(resolve));
  await closeDatabase();
});

// Opens a socket and resolves with the first message or the close code.
function connect(token) {
  return new Promise(resolve => {
    const socket = new WebSocket(token ? `${url}?token=${encodeURIComponent(token)}` : url);
    socket.on("message", data => resolve({ socket, message: JSON.parse(data) }));
    socket.on("close", code => resolve({ socket, closeCode: code }));
  });
}

test("no token or a client token is closed with 4001", async () => {
  assert.equal((await connect(null)).closeCode, 4001);
  assert.equal((await connect("garbage")).closeCode, 4001);
  assert.equal((await connect(client.token)).closeCode, 4001);
});

test("admin token connects and receives table updates", async () => {
  const { socket, message } = await connect(admin.token);
  assert.deepEqual(message, { type: "connected" });
  const next = new Promise(resolve => socket.once("message", data => resolve(JSON.parse(data))));
  broadcastTableUpdate({ id: 1, current_db: 55 });
  assert.deepEqual(await next, { type: "table:update", table: { id: 1, current_db: 55 } });
  socket.close();
});

test("a blocked dashboard read leaves the node queue free and coalesces pending refreshes", { timeout: 8000 }, async () => {
  const table = await createTable();
  const { socket } = await connect(admin.token);
  const messages = [];
  socket.on("message", raw => messages.push(JSON.parse(raw)));
  const locker = await pool.connect();
  const windowStart = Math.floor(Date.now() / 10000) * 10000;
  const ingest = (nodeId, level, seconds) => runInNodeQueue(nodeId, () =>
    ingestTelemetry(nodeId, { db_level: level }, { now: new Date(windowStart + seconds * 1000) })
  );
  let committed = false;
  try {
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE noise_readings IN ACCESS EXCLUSIVE MODE");
    await ingest(table.sensor_node_id, 51, 1);
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      const { rows } = await query(`SELECT 1 FROM pg_stat_activity
        WHERE pid <> pg_backend_pid() AND datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%AS history_db%'`);
      if (rows.length) {
        waiting = true;
        break;
      }
      await delay(20);
    }
    assert.equal(waiting, true, "the first snapshot is waiting on a real database lock");
    await Promise.race([
      Promise.all([ingest(table.sensor_node_id.toLowerCase(), 53, 2), ingest(table.sensor_node_id, 57, 3)]),
      delay(2500, undefined, { ref: false }).then(() => assert.fail("Dashboard held the node queue"))
    ]);
    const { rows } = await query("SELECT current_db::float FROM sensor_status WHERE table_id = $1", [table.id]);
    assert.equal(rows[0].current_db, 57, "telemetry continued in order while the dashboard was blocked");
    assert.equal(messages.length, 0);
    await locker.query("COMMIT");
    committed = true;
    for (let i = 0; i < 100 && messages.length < 2; i++) await delay(20);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].table.current_db, 57);
  } finally {
    if (!committed) await locker.query("ROLLBACK");
    locker.release();
    socket.close();
  }
});
