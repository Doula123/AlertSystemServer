import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncidentStore } from "./incidents.js";
import { createEmailSender, EmailNotifier } from "./email.js";
import { createIncidentServer } from "./server.js";

const id = "1234567890abcdef00000001";
const secondId = "1234567890abcdef00000002";
const payload = (incidentId = id, cancelRequested = false) => ({ incidentId,
  deviceId: "bike-001", kind: "manual_test", cancelRequested, peakDeviationG: 1.2, tiltDegrees: 70 });
const accepted = { notificationStatus: "accepted", notificationHttpStatus: 200 };
function fixture(t, enabled = true) {
  const directory = mkdtempSync(join(tmpdir(), "bike-email-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 100000;
  const file = join(directory, "incidents.json");
  const clock = () => now;
  const store = new IncidentStore(file, clock, enabled);
  return { store, file, clock, setTime(value) { now = value; } };
}

test("email is claimed at expiry once, despite concurrent ticks, retries and disk reload", async (t) => {
  const f = fixture(t);
  f.store.create(payload(), "bike-001");
  let calls = 0, finish;
  const notifier = new EmailNotifier(f.store, async () => {
    calls++;
    return new Promise((resolve) => { finish = resolve; });
  }, () => {});
  f.setTime(114999);
  await notifier.tick();
  assert.equal(calls, 0);
  f.setTime(115000);
  const sending = notifier.tick();
  assert.equal(calls, 1);
  assert.equal(new IncidentStore(f.file).records.get(id).notificationStatus, "sending");
  await notifier.tick();
  assert.equal(f.store.cancel(id, "bike-001").code, 409);
  f.store.create(payload(), "bike-001");
  finish(accepted);
  await sending;
  f.setTime(130000);
  await notifier.tick();
  const reloaded = new IncidentStore(f.file, f.clock, true);
  await new EmailNotifier(reloaded, async () => { calls++; return accepted; }, () => {}).tick();
  assert.equal(calls, 1);
  assert.equal(reloaded.get(id, "bike-001").notificationStatus, "accepted");
  assert.equal(reloaded.get(id, "bike-001").deadlineMs, 115000);
});

test("on-time and pre-upload cancellation prevent email", async (t) => {
  const f = fixture(t);
  f.store.create(payload(), "bike-001");
  f.store.create(payload(secondId, true), "bike-001");
  f.setTime(114999);
  f.store.cancel(id, "bike-001");
  f.setTime(120000);
  let calls = 0;
  await new EmailNotifier(f.store, async () => { calls++; }, () => {}).tick();
  assert.equal(calls, 0);
  assert.equal(f.store.get(id, "bike-001").notificationStatus, "cancelled");
});

test("disabled and legacy records are not emailed when configuration is added later", async (t) => {
  const f = fixture(t, false);
  f.store.create(payload(), "bike-001");
  const legacy = f.store.create(payload(secondId), "bike-001").record;
  f.store.save({ ...legacy, notificationStatus: "not_implemented" });
  f.store.emailEnabled = true;
  f.setTime(130000);
  let calls = 0;
  await new EmailNotifier(f.store, async () => { calls++; }, () => {}).tick();
  assert.equal(calls, 0);
  assert.equal(f.store.get(id, "bike-001").notificationStatus, "disabled");
});

test("restart during email is unknown and is not automatically resent", async (t) => {
  const f = fixture(t);
  const record = f.store.create(payload(), "bike-001").record;
  f.store.save({ ...record, status: "expired", notificationStatus: "sending" });
  f.setTime(120000);
  const reloaded = new IncidentStore(f.file, f.clock, true);
  let calls = 0;
  const notifier = new EmailNotifier(reloaded, async () => { calls++; }, () => {});
  await notifier.tick();
  assert.equal(calls, 0);
  assert.equal(new IncidentStore(f.file).records.get(id).notificationStatus, "unknown");
});

test("email requests are spaced apart and failed/unknown results stay visible", async (t) => {
  const f = fixture(t);
  f.store.create(payload(), "bike-001");
  f.store.create(payload(secondId), "bike-001");
  f.setTime(120000);
  let calls = 0;
  const notifier = new EmailNotifier(f.store, async () => ({
    notificationStatus: ++calls === 1 ? "failed" : "unknown", notificationHttpStatus: null,
  }), () => {});
  await notifier.tick();
  await notifier.tick();
  assert.equal(calls, 1);
  f.setTime(121000);
  await notifier.tick();
  f.setTime(130000);
  await notifier.tick();
  assert.equal(calls, 2);
  assert.equal(f.store.get(id, "bike-001").notificationStatus, "failed");
  assert.equal(f.store.get(secondId, "bike-001").notificationStatus, "unknown");
});

test("storage failure before claiming prevents sending", async (t) => {
  const f = fixture(t);
  f.store.create(payload(), "bike-001");
  f.setTime(120000);
  f.store.save = () => { throw new Error("disk unavailable"); };
  let calls = 0;
  await new EmailNotifier(f.store, async () => { calls++; }, () => {}).tick();
  assert.equal(calls, 0);
});

test("EmailJS HTTPS payload, optional private key and response failures", async (t) => {
  const f = fixture(t);
  const record = f.store.create(payload(), "bike-001").record;
  const env = { EMAILJS_SERVICE_ID: "test-service", EMAILJS_TEMPLATE_ID: "test-template",
    EMAILJS_PUBLIC_KEY: "test-public", EMAILJS_PRIVATE_KEY: "test-private" };
  let sentBody;
  const send = createEmailSender(env, async (url, options) => {
    assert.equal(url, "https://api.emailjs.com/api/v1.0/email/send");
    assert.equal(options.method, "POST");
    sentBody = JSON.parse(options.body);
    assert.ok(options.signal instanceof AbortSignal);
    return new Response("OK", { status: 200 });
  });
  assert.deepEqual(await send(record), accepted);
  assert.equal(sentBody.accessToken, "test-private");
  assert.equal(sentBody.service_id, "test-service");
  assert.equal(sentBody.template_id, "test-template");
  assert.equal(sentBody.user_id, "test-public");
  assert.match(sentBody.template_params.alert_title, /TEST/);
  assert.match(sentBody.template_params.message, new RegExp(id));
  await send({ ...record, kind: "suspected_fall" });
  assert.match(sentBody.template_params.message, /not a confirmed crash/);
  assert.equal(createEmailSender({}), null);
  assert.throws(() => createEmailSender({ EMAILJS_SERVICE_ID: "partial" }), /together/);
  for (const [status, expected] of [[400, "failed"], [429, "failed"], [503, "unknown"]]) {
    const result = await createEmailSender(env, async () => new Response("provider details", { status }))(record);
    assert.deepEqual(result, { notificationStatus: expected, notificationHttpStatus: status,
      notificationError: "provider details" });
  }
  const timeout = await createEmailSender(env, async () => { throw new Error("timeout"); })(record);
  assert.equal(timeout.notificationStatus, "unknown");
  const withoutPrivateKey = { ...env, EMAILJS_PRIVATE_KEY: "" };
  await createEmailSender(withoutPrivateKey, async (_url, options) => {
    assert.equal("accessToken" in JSON.parse(options.body), false);
    return new Response("OK");
  })(record);
});

test("403 explanation reaches logs and stored record without credentials or recipient address", async (t) => {
  const f = fixture(t);
  f.store.create(payload(), "bike-001");
  f.setTime(120000);
  const env = { EMAILJS_SERVICE_ID: "service-test", EMAILJS_TEMPLATE_ID: "template-test",
    EMAILJS_PUBLIC_KEY: "public-secret", EMAILJS_PRIVATE_KEY: "private+secret" };
  const explanation = "API calls in strict mode, but no private key was passed";
  const send = createEmailSender(env, async () => new Response(
    `${explanation}\npublic-secret private+secret private%2Bsecret person@example.com service-test template-test`,
    { status: 403 }));
  const logs = [];
  await new EmailNotifier(f.store, send, (line) => logs.push(line)).tick();
  const stored = new IncidentStore(f.file).get(id, "bike-001");
  assert.equal(stored.notificationStatus, "failed");
  assert.ok(stored.notificationError.startsWith(explanation));
  const reasonLine = logs.find((line) => line.includes("REASON:"));
  assert.ok(reasonLine.includes(explanation));
  assert.equal(reasonLine.includes("\n"), false);
  for (const value of [...Object.values(env), "private%2Bsecret", "person@example.com"]) {
    assert.equal(JSON.stringify(stored).includes(value), false);
    assert.equal(reasonLine.includes(value), false);
  }
});

test("provider error text is bounded and strips markup and control characters", async (t) => {
  const f = fixture(t);
  const record = f.store.create(payload(), "bike-001").record;
  const env = { EMAILJS_SERVICE_ID: "test-service", EMAILJS_TEMPLATE_ID: "test-template",
    EMAILJS_PUBLIC_KEY: "test-public" };
  const result = await createEmailSender(env, async () => new Response(
    '<b>Forbidden</b>\r\n' + 'details '.repeat(100), { status: 403 }))(record);
  assert.equal(result.notificationError.length, 240);
  assert.ok(result.notificationError.startsWith("Forbidden details"));
  assert.equal(/[<>\r\n]/.test(result.notificationError), false);
});

test("running HTTP server expires an incident and exposes email result without another POST", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const server = createIncidentServer({ apiKey: "test-device-key", store: f.store,
    sendEmail: async () => { calls++; return accepted; } });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "Content-Type": "application/json", "X-Device-Key": "test-device-key" };
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.emailConfigured, true);
  await fetch(base + "/incidents", { method: "POST", headers, body: JSON.stringify(payload()) });
  f.setTime(115000);
  const stopWaiting = Date.now() + 3000;
  while (calls === 0 && Date.now() < stopWaiting) await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls, 1);
  const response = await fetch(base + `/incidents/${id}`, { headers });
  assert.equal(response.headers.get("X-Notification-Status"), "accepted");
  const result = await response.json();
  assert.equal(result.status, "expired");
  assert.equal(result.notificationStatus, "accepted");
});
