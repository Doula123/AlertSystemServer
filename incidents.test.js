import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncidentStore } from "./incidents.js";
import { createIncidentServer } from "./server.js";

const device = "bike-001";
const id = "1234567890abcdef00000001";
const payload = (overrides = {}) => ({
  incidentId: id, deviceId: device, kind: "suspected_fall",
  cancelRequested: false, peakDeviationG: 1.234, tiltDegrees: 70, ...overrides,
});
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "bike-api-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 100000;
  const file = join(directory, "incidents.json");
  const store = new IncidentStore(file, () => now);
  return { store, file, directory, setTime: (value) => { now = value; } };
}

test("retry uses the same record and original deadline; disk reload preserves it", (t) => {
  const f = fixture(t);
  const original = f.store.create(payload(), device);
  assert.equal(original.code, 201);
  assert.equal(original.record.deadlineMs, 115000);
  f.setTime(110000);
  const retry = f.store.create(payload(), device);
  assert.equal(retry.code, 200);
  assert.equal(retry.record.deadlineMs, original.record.deadlineMs);
  assert.equal(f.store.describe(retry.record).remainingMs, 5000);
  assert.equal(f.store.records.size, 1);
  const reloaded = new IncidentStore(f.file, () => 110001);
  assert.equal(reloaded.get(id, device).deadlineMs, 115000);
});

test("cancellation before the deadline is accepted and safe to retry afterward", (t) => {
  const f = fixture(t);
  f.store.create(payload(), device);
  f.setTime(114999);
  const cancelled = f.store.cancel(id, device);
  assert.equal(cancelled.code, 200);
  assert.equal(cancelled.record.status, "cancelled");
  f.setTime(130000);
  assert.deepEqual(f.store.cancel(id, device), cancelled);
  assert.equal(new IncidentStore(f.file).get(id, device).status, "cancelled");
});

test("exact deadline is too late, including a retried create carrying cancellation", (t) => {
  const f = fixture(t);
  f.store.create(payload(), device);
  f.setTime(115000);
  assert.equal(f.store.cancel(id, device).code, 409);
  assert.equal(f.store.get(id, device).status, "expired");
  assert.equal(f.store.create(payload({ cancelRequested: true }), device).code, 409);
  assert.equal(f.store.get(id, device).deadlineMs, 115000);
});

test("server starts 15s on first receipt, ignoring client timing; prior cancellation is retained", (t) => {
  const f = fixture(t);
  const created = f.store.create(payload({ warningRemainingMs: 0 }), device);
  assert.equal(created.record.status, "pending");
  assert.equal(created.record.deadlineMs, 115000);
  assert.equal(f.store.describe(created.record).remainingMs, 15000);
  f.setTime(110000);
  const retry = f.store.create(payload({ warningRemainingMs: 60000 }), device);
  assert.equal(retry.record.deadlineMs, 115000);
  assert.equal(f.store.describe(retry.record).remainingMs, 5000);
  const cancelled = f.store.create(payload({ incidentId: "1234567890abcdef00000002",
    warningRemainingMs: 0, cancelRequested: true, kind: "manual_test" }), device);
  assert.equal(cancelled.record.status, "cancelled");
  assert.equal(f.store.describe(cancelled.record).remainingMs, 0);
  assert.equal(cancelled.record.notificationStatus, "cancelled");
  f.setTime(115000);
  const lateReply = f.store.describe(created.record);
  assert.equal(lateReply.status, "expired");
  assert.equal(lateReply.remainingMs, 0);
  assert.equal(lateReply.serverTimeMs, 115000);
  assert.equal(f.store.create(payload(), device).record.status, "expired");
});

test("invalid fields and conflicting IDs are rejected without changing an existing incident", (t) => {
  const f = fixture(t);
  for (const change of [{ deviceId: "another-bike" }, { incidentId: "bad" }, { cancelRequested: "true" },
      { tiltDegrees: 181 }, { peakDeviationG: Infinity }, { kind: "something-else" }])
    assert.throws(() => f.store.create(payload(change), device), { status: 400 });
  const original = f.store.create(payload(), device).record;
  assert.throws(() => f.store.create(payload({ kind: "manual_test" }), device), { status: 409 });
  assert.deepEqual(f.store.get(id, device), original);
  assert.throws(() => f.store.cancel("ffffffffffffffffffffffff", device), { status: 404 });
  assert.throws(() => f.store.get(id, "another-bike"), { status: 404 });
});

test("failed persistence does not acknowledge or keep an unsaved incident", (t) => {
  const f = fixture(t);
  const blocker = join(f.directory, "not-a-directory");
  writeFileSync(blocker, "file");
  const store = new IncidentStore(join(blocker, "incidents.json"));
  assert.throws(() => store.create(payload(), device));
  assert.equal(store.records.size, 0);
  writeFileSync(f.file, "invalid-json");
  assert.throws(() => new IncidentStore(f.file));
});

test("HTTP create, authenticated read, cancellation, validation and deadline responses", async (t) => {
  const f = fixture(t);
  const server = createIncidentServer({ apiKey: "local-test-key", store: f.store });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "Content-Type": "application/json", "X-Device-Key": "local-test-key" };
  const post = (path, body, supplied = headers) => fetch(base + path, { method: "POST", headers: supplied, body: JSON.stringify(body) });
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.apiVersion, 7);
  assert.equal(health.phoneLocationSupported, true);
  assert.equal(health.emailConfigured, false);
  assert.equal(health.incidentApiReady, true);
  assert.equal(health.timerMode, "server");
  assert.equal(health.cancellationWindowMs, 15000);
  assert.equal((await post("/incidents", payload(), {})).status, 401);
  const created = await post("/incidents", payload());
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("X-Incident-Id"), id);
  assert.equal(created.headers.get("X-Incident-Status"), "pending");
  assert.equal(created.headers.get("X-Location-Status"), "unavailable");
  assert.equal(created.headers.get("X-Cancellation-Remaining-Ms"), "15000");
  assert.equal((await created.json()).deadlineMs, 115000);
  assert.equal((await post("/incidents", payload({ deviceId: "wrong" }))).status, 400);
  assert.equal((await fetch(base + "/incidents", { method: "POST", headers, body: "{" })).status, 400);
  assert.equal((await post("/incidents", payload(), { "X-Device-Key": "local-test-key" })).status, 415);
  assert.equal((await post("/incidents", { text: "x".repeat(5000) })).status, 413);
  f.setTime(110000);
  const retry = await post("/incidents", payload());
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get("X-Cancellation-Remaining-Ms"), "5000");
  assert.equal((await retry.json()).deadlineMs, 115000);
  assert.equal((await post(`/incidents/${id}/cancel`, {})).status, 200);
  const read = await fetch(base + `/incidents/${id}`, { headers });
  assert.equal(read.headers.get("X-Cancellation-Remaining-Ms"), "0");
  assert.equal((await read.json()).status, "cancelled");
  const second = "1234567890abcdef00000002";
  await post("/incidents", payload({ incidentId: second, warningRemainingMs: 1000 }));
  f.setTime(125000);
  const tooLate = await post(`/incidents/${second}/cancel`, {});
  assert.equal(tooLate.status, 409);
  assert.equal(tooLate.headers.get("X-Cancellation-Remaining-Ms"), "0");
  assert.equal(tooLate.headers.get("X-Incident-Status"), "expired");
  const expired = await tooLate.json();
  assert.equal(expired.deadlineMs, 125000);
  assert.equal(expired.remainingMs, 0);
  assert.equal((await post("/incidents/ffffffffffffffffffffffff/cancel", {})).status, 404);
});

test("phone location survives retries, cancellation and reload; changing a snapshot conflicts", (t) => {
  const f = fixture(t);
  const location = { latitude: 45.5, longitude: -73.5, receivedAgeMs: 250 };
  const original = f.store.create(payload({ location }), device).record;
  assert.deepEqual(original.location, location);
  location.latitude = 10;
  assert.equal(original.location.latitude, 45.5); // Store owns its copy.
  f.setTime(110000);
  assert.equal(f.store.create(payload({ location: original.location }), device).code, 200);
  assert.throws(() => f.store.create(payload({ location }), device), { status: 409 });
  assert.throws(() => f.store.create(payload(), device), { status: 409 });
  const cancelled = f.store.create(payload({ location: original.location, cancelRequested: true }), device);
  assert.equal(cancelled.record.status, "cancelled");
  assert.equal(cancelled.record.deadlineMs, original.deadlineMs);
  assert.deepEqual(new IncidentStore(f.file).get(id, device).location, original.location);
});

test("invalid phone positions are rejected; missing and zero coordinates have distinct meanings", (t) => {
  const f = fixture(t);
  const location = { latitude: 0, longitude: 0, receivedAgeMs: 0 };
  for (const bad of [[], "position", {}, { ...location, latitude: 91 },
      { ...location, longitude: -181 }, { ...location, latitude: NaN },
      { ...location, longitude: "0" }, { ...location, receivedAgeMs: -1 },
      { ...location, receivedAgeMs: 60001 }, { ...location, receivedAgeMs: 0.5 }])
    assert.throws(() => f.store.create(payload({ location: bad }), device), { status: 400 });
  assert.equal(f.store.records.size, 0);
  assert.deepEqual(f.store.create(payload({ location }), device).record.location, location);
  const absent = f.store.create(payload({ incidentId: "1234567890abcdef00000002", location: null }), device);
  assert.equal(absent.record.location, null);
});

test("HTTP returns stored phone location and explicit acknowledgement", async (t) => {
  const f = fixture(t);
  const server = createIncidentServer({ apiKey: "location-test-key", store: f.store });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "Content-Type": "application/json", "X-Device-Key": "location-test-key" };
  const location = { latitude: 45.5, longitude: -73.5, receivedAgeMs: 250 };
  const response = await fetch(base + "/incidents", { method: "POST", headers,
    body: JSON.stringify(payload({ location })) });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("X-Location-Status"), "included");
  assert.deepEqual((await response.json()).location, location);
  const read = await fetch(base + `/incidents/${id}`, { headers });
  assert.deepEqual((await read.json()).location, location);
});

test("missing server key leaves health usable but refuses incident writes", async (t) => {
  const f = fixture(t);
  const server = createIncidentServer({ apiKey: "", store: f.store });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await (await fetch(base + "/health")).json()).incidentApiReady, false);
  assert.equal((await fetch(base + "/incidents", { method: "POST" })).status, 503);
});
