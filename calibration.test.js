import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalibrationRequests } from "./calibration.js";
import { DeviceStatusStore } from "./devices.js";
import { IncidentStore } from "./incidents.js";
import { createIncidentServer } from "./server.js";

const deviceId = "bike-001", bootId = "1234567890abcdef";
const initial = { deviceId, bootId, sequence: 1, uptimeMs: 1000, operatingState: "disarmed",
  phoneLocation: "disconnected", calibrationReady: false, buzzerOn: false, pendingIncidents: 0,
  setupVersion: 1, calibrationId: 0, calibrationResult: 0 };
const upright = { uprightConfirmed: true };
function unit() {
  let now = 100000;
  const devices = new DeviceStatusStore(() => now), setup = new CalibrationRequests(devices, () => now);
  const report = (changes = {}) => {
    const r = { ...initial, sequence: (devices.report?.sequence || 0) + 1, ...changes };
    if (devices.update(r, deviceId)) setup.observe(devices.report);
    return devices.report;
  };
  return { devices, setup, report, advance: (ms) => { now += ms; } };
}
test("setup requires fresh, capable, disarmed device and explicit upright confirmation", () => {
  const f = unit();
  assert.throws(() => f.setup.start(deviceId, upright), { status: 409 });
  f.report(); assert.throws(() => f.setup.start(deviceId, {}), { status: 400 });
  for (const change of [{ setupVersion: 0 }, { operatingState: "monitoring" }, { pendingIncidents: 1 }, { buzzerOn: true }]) {
    f.report(change); assert.throws(() => f.setup.start(deviceId, upright), { status: 409 });
  }
  f.report(); f.advance(30001); assert.throws(() => f.setup.start(deviceId, upright), { status: 409 });
});
test("command repeats safely, matching device result confirms saving; stale reports cannot regress it", () => {
  const f = unit(); let report = f.report();
  const command = f.setup.start(deviceId, upright);
  assert.equal(command.status, "queued"); assert.ok(command.id > 0);
  assert.equal(f.setup.command(report), command.id);
  assert.equal(f.setup.start(deviceId, upright).id, command.id);
  report = f.report({ calibrationId: command.id, calibrationResult: 1, operatingState: "calibrating" });
  assert.equal(f.setup.describe().status, "measuring"); assert.equal(f.setup.command(report), 0);
  f.report({ calibrationId: command.id, calibrationResult: 2, calibrationReady: true });
  assert.equal(f.setup.describe().status, "saved");
  f.report({ calibrationId: command.id, calibrationResult: 1, operatingState: "calibrating" });
  assert.equal(f.setup.describe().status, "saved");
  assert.throws(() => f.devices.validate({ ...initial, calibrationId: 3, calibrationResult: 0 }, deviceId), { status: 400 });
});
test("late/rebooted/armed commands are not delivered; timeout is unconfirmed, not fabricated success", () => {
  const f = unit(); const r = f.report(); const c = f.setup.start(deviceId, upright);
  f.advance(45000); assert.equal(f.setup.command(r), 0);
  f.advance(15000); assert.equal(f.setup.describe().status, "unconfirmed");
  f.report({ calibrationId: c.id, calibrationResult: 2, calibrationReady: true });
  assert.equal(f.setup.describe().status, "saved"); // Lost result can still arrive.
  const next = f.setup.start(deviceId, upright);
  f.report({ bootId: "abcdefabcdefabcd" });
  assert.equal(f.setup.describe().status, "interrupted"); assert.equal(f.setup.command(f.devices.report), 0);
  f.advance(10000); f.setup.start(deviceId, upright);
  f.report({ bootId: "abcdefabcdefabcd", operatingState: "monitoring" });
  assert.equal(f.setup.describe().status, "rejected"); assert.ok(next.id !== c.id);
  const restartedServer = new CalibrationRequests(f.devices);
  assert.equal(restartedServer.command(f.devices.report), 0); // Restart cannot replay setup.
});
test("authenticated webpage command travels in status reply and requires matching TTGO save confirmation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bike-setup-test-"));
  const store = new IncidentStore(join(dir, "incidents.json"));
  const server = createIncidentServer({ apiKey: "device-key", store, dashboardPassword: "test-dashboard-password" });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data, headers = {}) => fetch(base + path, { method: "POST", headers: {
    "Content-Type": "application/json", "X-Dashboard-Request": "1", ...headers }, body: JSON.stringify(data) });
  const device = (r) => post(`/devices/${deviceId}/status`, r, { "X-Device-Key": "device-key" });
  const commandPath = "/api/dashboard/calibration";
  assert.equal((await post(commandPath, upright)).status, 401);
  assert.equal((await post(commandPath, upright, { "X-Device-Key": "device-key" })).status, 401);
  const login = await post("/api/dashboard/login", { password: "test-dashboard-password" });
  const Cookie = login.headers.get("set-cookie");
  assert.equal((await post(commandPath, upright, { Cookie, Origin: "https://other.example" })).status, 403);
  assert.equal((await device(initial)).status, 200);
  let response = await post(commandPath, upright, { Cookie }); assert.equal(response.status, 202);
  const command = (await response.json()).calibration;
  response = await device({ ...initial, sequence: 2 });
  assert.equal(response.headers.get("X-Calibration-Command"), String(command.id));
  response = await device({ ...initial, sequence: 1 }); // Stale packet never carries a command.
  assert.equal(response.headers.get("X-Calibration-Command"), "0");
  await device({ ...initial, sequence: 3, calibrationId: command.id, calibrationResult: 2, calibrationReady: true });
  const view = await (await fetch(base + "/api/dashboard", { headers: { Cookie } })).json();
  assert.equal(view.calibration.status, "saved"); assert.equal(view.device.lastReport.calibrationReady, true);
  assert.equal(store.records.size, 0); // Setup never creates an incident or email.
});
