import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceStatusStore } from "./devices.js";
import { IncidentStore } from "./incidents.js";
import { createIncidentServer } from "./server.js";

const deviceId = "bike-001", bootId = "1234567890abcdef";
const status = (extra = {}) => ({ deviceId, bootId, sequence: 1, uptimeMs: 1234,
  operatingState: "disarmed", phoneLocation: "disconnected", calibrationReady: false,
  buzzerOn: false, pendingIncidents: 0, ...extra });

test("status is unknown until received, then becomes offline without an update", () => {
  let now = 100000;
  const store = new DeviceStatusStore(() => now);
  assert.equal(store.describe(deviceId).online, false);
  assert.equal(store.describe(deviceId).lastReport, null);
  assert.equal(store.update(status(), deviceId), true);
  now += 59999;
  assert.equal(store.describe(deviceId).online, true);
  now++;
  const offline = store.describe(deviceId);
  assert.equal(offline.online, false);
  assert.equal(offline.lastSeenAtMs, 100000);
  assert.equal(offline.lastReport.operatingState, "disarmed"); // Last known, not a fresh observation.
  assert.equal(store.update(status({ sequence: 2, phoneLocation: "available" }), deviceId), true);
  assert.equal(store.describe(deviceId).online, true);
  assert.equal(store.describe(deviceId).lastReport.phoneLocation, "available");
  assert.equal(new DeviceStatusStore().describe(deviceId).lastReport, null);
});

test("retries, out-of-order status and retired boots cannot refresh online or roll state backward", () => {
  let now = 100000;
  const store = new DeviceStatusStore(() => now);
  store.update(status({ sequence: 5, operatingState: "monitoring" }), deviceId);
  now += 100000;
  assert.equal(store.update(status({ sequence: 5 }), deviceId), false);
  assert.equal(store.update(status({ sequence: 4, operatingState: "warning" }), deviceId), false);
  assert.equal(store.describe(deviceId).online, false);
  assert.equal(store.describe(deviceId).lastReport.operatingState, "monitoring");
  assert.equal(store.update(status({ bootId: "abcdefabcdefabcd" }), deviceId), true);
  assert.equal(store.update(status({ sequence: 99 }), deviceId), false);
  assert.equal(store.describe(deviceId).lastReport.sequence, 1);
  // Uptime can wrap; sequence, not uptime, determines order.
  assert.equal(store.update(status({ bootId: "abcdefabcdefabcd", sequence: 2, uptimeMs: 0 }), deviceId), true);
});

test("invalid status is rejected without altering the last report", () => {
  const store = new DeviceStatusStore();
  store.update(status(), deviceId);
  for (const change of [{ deviceId: "other" }, { sequence: 0 }, { sequence: 0x100000000 }, { sequence: 1.5 },
    { uptimeMs: -1 }, { bootId: "bad" }, { operatingState: "accident" }, { phoneLocation: "yes" },
    { buzzerOn: "false" }, { calibrationReady: null }, { pendingIncidents: 5 }])
    assert.throws(() => store.update(status(change), deviceId), { status: 400 });
  assert.deepEqual(store.describe(deviceId).lastReport, status());
});

test("authenticated HTTP status, incident snapshots, cancellation ordering and offline reporting", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bike-status-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 100000, emails = 0;
  const devices = new DeviceStatusStore(() => now);
  const store = new IncidentStore(join(directory, "incidents.json"), () => now);
  const server = createIncidentServer({ apiKey: "test-key", store, devices, sendEmail: async () => { emails++; } });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = "/devices/bike-001/status";
  const headers = { "Content-Type": "application/json", "X-Device-Key": "test-key" };
  const get = async () => (await fetch(base + path, { headers })).json();
  const post = (path, body) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.deviceStatusSupported, true);
  assert.equal(health.apiVersion, 7);
  assert.equal((await fetch(base + path)).status, 401);
  assert.equal((await fetch(base + path, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await get()).lastReport, null);
  const first = await post(path, status());
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("X-Device-Boot-Id"), bootId);
  assert.equal(first.headers.get("X-Device-Status-Sequence"), "1");
  assert.equal((await first.json()).accepted, true);
  assert.equal(store.records.size, 0); // Heartbeats never become incidents or email jobs.
  now += 60000;
  assert.equal((await get()).online, false);
  const duplicate = await post(path, status());
  assert.equal((await duplicate.json()).accepted, false);
  assert.equal((await get()).online, false);
  assert.equal((await post(path, status({ sequence: 0 }))).status, 400);
  const incident = { incidentId: bootId + "00000001", deviceId, kind: "manual_test", cancelRequested: false,
    peakDeviationG: 0, tiltDegrees: 0, location: null,
    deviceStatus: status({ sequence: 3, operatingState: "warning", buzzerOn: true, pendingIncidents: 1 }) };
  assert.equal((await post("/incidents", incident)).status, 201);
  assert.equal((await get()).lastReport.operatingState, "warning");
  const deadline = store.get(incident.incidentId, deviceId).deadlineMs;
  assert.equal((await post(path, status({ sequence: 4, operatingState: "monitoring" }))).status, 200);
  now += 1000;
  // A delayed incident with old status still cancels; it cannot restore the old warning display.
  const cancelled = await post("/incidents", { ...incident, cancelRequested: true });
  assert.equal((await cancelled.json()).status, "cancelled");
  assert.equal((await get()).lastReport.operatingState, "monitoring");
  assert.equal(store.get(incident.incidentId, deviceId).deadlineMs, deadline);
  assert.equal((await post("/incidents", { ...incident, incidentId: bootId + "00000002",
    deviceStatus: status({ sequence: 5, operatingState: "bad" }) })).status, 400);
  assert.equal(store.records.size, 1);
  assert.equal(emails, 0);
});
