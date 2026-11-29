import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncidentStore } from "./incidents.js";
import { DeviceStatusStore } from "./devices.js";
import { createIncidentServer } from "./server.js";

const password = "dashboard-test-password", key = "device-secret-not-for-browser";
const deviceId = "bike-001", bootId = "1234567890abcdef";
const incident = (suffix = "00000001") => ({ deviceId, incidentId: bootId + suffix,
  kind: "suspected_fall", cancelRequested: false, peakDeviationG: 0.9, tiltDegrees: 80,
  location: { latitude: 45.5, longitude: -73.5, receivedAgeMs: 1000 } });
const status = { deviceId, bootId, sequence: 1, uptimeMs: 20000, operatingState: "monitoring",
  phoneLocation: "available", calibrationReady: true, buzzerOn: false, pendingIncidents: 0 };

async function fixture(t, settings = {}) {
  const directory = mkdtempSync(join(tmpdir(), "bike-dashboard-test-"));
  let now = 100000;
  const store = new IncidentStore(join(directory, "incidents.json"), () => now);
  const devices = new DeviceStatusStore(() => now);
  const server = createIncidentServer({ apiKey: key, store, devices, dashboardPassword: password,
    dashboardNow: () => now, ...settings });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); rmSync(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body = {}, cookie = "", extra = {}) => fetch(base + path, { method: "POST",
    headers: { "Content-Type": "application/json", "X-Dashboard-Request": "1", Cookie: cookie, ...extra }, body: JSON.stringify(body) });
  const login = async () => {
    const response = await post("/api/dashboard/login", { password });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie");
  };
  const get = (cookie = "") => fetch(base + "/api/dashboard", { headers: { Cookie: cookie } });
  return { base, store, devices, post, login, get, setTime: (ms) => { now = ms; } };
}

test("public page contains no private data; dashboard login cannot use or replace device authentication", async (t) => {
  const f = await fixture(t);
  f.store.create(incident(), deviceId);
  for (const path of ["/", "/dashboard.js", "/dashboard.css"]) {
    const response = await fetch(f.base + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    for (const secret of [password, key, "45.500000", bootId]) assert.ok(!text.includes(secret));
  }
  assert.equal((await f.get()).status, 401);
  assert.equal((await fetch(f.base + "/api/dashboard", { headers: { "X-Device-Key": key } })).status, 401);
  assert.equal((await f.post("/api/dashboard/login", { password: key })).status, 401);
  const cookie = await f.login();
  for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Max-Age=28800"]) assert.ok(cookie.includes(flag));
  const response = await f.get(cookie);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).latestIncident.location.latitude, 45.5);
  const write = await fetch(f.base + "/incidents", { method: "POST", headers: {
    Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ ...incident(), cancelRequested: true }) });
  assert.equal(write.status, 401);
  assert.equal(f.store.get(incident().incidentId, deviceId).status, "pending");
});

test("dashboard reports unknown/offline and latest incident without resetting deadlines or creating records", async (t) => {
  const f = await fixture(t);
  const cookie = await f.login();
  let data = await (await f.get(cookie)).json();
  assert.equal(data.device.lastReport, null); assert.equal(data.latestIncident, null);
  f.devices.update(status, deviceId);
  const first = f.store.create(incident(), deviceId).record;
  f.setTime(105000);
  const second = f.store.create(incident("00000002"), deviceId).record;
  f.store.create({ ...incident(), cancelRequested: true }, deviceId);
  data = await (await f.get(cookie)).json();
  assert.equal(data.latestIncident.incidentId, second.incidentId);
  assert.equal(data.latestIncident.status, "pending");
  assert.equal(data.latestIncident.remainingMs, 15000);
  assert.equal(data.device.online, true);
  f.setTime(120000);
  f.store.save({ ...second, notificationStatus: "accepted" });
  data = await (await f.get(cookie)).json();
  assert.equal(data.latestIncident.status, "expired");
  assert.equal(data.latestIncident.notificationStatus, "accepted");
  assert.equal(data.latestIncident.remainingMs, 0);
  assert.equal(f.store.records.get(second.incidentId).deadlineMs, second.deadlineMs);
  assert.equal(f.store.records.get(first.incidentId).status, "cancelled");
  assert.equal(f.store.records.size, 2);
  f.setTime(160000);
  data = await (await f.get(cookie)).json();
  assert.equal(data.device.online, false);
  assert.equal(data.device.lastReport.operatingState, "monitoring");
  assert.equal(data.device.ageMs, 60000);
  f.store.save({ ...second, incidentId: "abcdefabcdefabcd00000003", deviceId: "other", receivedAtMs: 160000 });
  assert.equal((await (await f.get(cookie)).json()).latestIncident.incidentId, second.incidentId);
});

test("login rejects cross-site requests, limits guesses, and sessions expire or log out", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post("/api/dashboard/login", { password }, "", { Origin: "https://untrusted.example" })).status, 403);
  assert.equal((await f.post("/api/dashboard/login", { password }, "", { "X-Dashboard-Request": "" })).status, 403);
  for (let i = 0; i < 10; i++) assert.equal((await f.post("/api/dashboard/login", { password: "incorrect" })).status, 401);
  const limited = await f.post("/api/dashboard/login", { password });
  assert.equal(limited.status, 429); assert.equal(limited.headers.get("retry-after"), "60");
  f.setTime(160000);
  const cookie = await f.login();
  const logout = await f.post("/api/dashboard/logout", {}, cookie);
  assert.equal(logout.status, 200); assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await f.get(cookie)).status, 401);
  const secondCookie = await f.login();
  f.setTime(160000 + 8 * 60 * 60 * 1000);
  assert.equal((await f.get(secondCookie)).status, 401);
});

test("unconfigured dashboard fails closed while the existing device API still works", async (t) => {
  const f = await fixture(t, { dashboardPassword: "short" });
  assert.equal((await f.post("/api/dashboard/login", { password: "short" })).status, 503);
  assert.equal((await f.get()).status, 401);
  assert.equal((await fetch(f.base + "/health")).status, 200);
  assert.equal((await fetch(f.base + "/devices/bike-001/status", { headers: { "X-Device-Key": key } })).status, 200);
});
