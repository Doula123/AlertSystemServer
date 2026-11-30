import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ApiError, validId, CANCELLATION_WINDOW_MS } from "./incidents.js";
import { createEmailSender, EmailNotifier } from "./email.js";
import { DeviceStatusStore, DEVICE_OFFLINE_AFTER_MS, DEVICE_STATUS_INTERVAL_MS } from "./devices.js";
import { createDashboard } from "./dashboard.js";
import { CalibrationRequests } from "./calibration.js";
import { openStore } from "./database.js";

function send(response, code, body) {
  const json = JSON.stringify(body);
  if (body.incidentId) {
    response.setHeader("X-Incident-Id", body.incidentId);
    response.setHeader("X-Incident-Status", body.status);
    response.setHeader("X-Cancellation-Remaining-Ms", String(body.remainingMs));
    response.setHeader("X-Notification-Status", body.notificationStatus);
    response.setHeader("X-Location-Status", body.location ? "included" : "unavailable");
  }
  if (body.calibrationCommand !== undefined) response.setHeader("X-Calibration-Command", String(body.calibrationCommand));
  if (body.lastReport) {
    response.setHeader("X-Device-Boot-Id", body.lastReport.bootId);
    response.setHeader("X-Device-Status-Sequence", String(body.lastReport.sequence));
  }
  response.writeHead(code, {
    "Content-Type": "application/json", "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(json),
  });
  response.end(json);
}

function readJson(request) {
  if (!request.headers["content-type"]?.startsWith("application/json"))
    throw new ApiError(415, "Use application/json");
  return new Promise((resolve, reject) => {
    let body = "", size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4096) { reject(new ApiError(413, "Request too large")); return; }
      body += chunk;
    });
    request.on("end", () => {
      try { resolve(JSON.parse(body)); }
      catch { reject(new ApiError(400, "Invalid JSON")); }
    });
    request.on("error", reject);
  });
}

export function createIncidentServer({ apiKey, store, deviceId = "bike-001", sendEmail = null,
  devices = new DeviceStatusStore(), dashboardPassword = "", secureCookies = true, dashboardNow = Date.now }) {
  store.emailEnabled = Boolean(sendEmail);
  const notifier = new EmailNotifier(store, sendEmail);
  const calibration = new CalibrationRequests(devices, dashboardNow);
  const dashboard = createDashboard({ password: dashboardPassword, deviceId, store, devices,
    readJson, send, calibration, secureCookies, now: dashboardNow });
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, "http://localhost").pathname;
      if (await dashboard(request, response, path)) return;
      if (request.method === "GET" && path === "/health") {
        if (store.storageMode === "postgres") await store.getSettings();
        send(response, 200, { status: "ok", service: "bike-incident-server", apiVersion: 8, setupCalibrationSupported: true,
          storageMode: store.storageMode, contactSettingsSupported: true,
          incidentApiReady: Boolean(apiKey), timerMode: "server", cancellationWindowMs: CANCELLATION_WINDOW_MS,
          emailConfigured: Boolean(sendEmail), notificationProvider: "emailjs", phoneLocationSupported: true,
          deviceStatusSupported: true, deviceStatusIntervalMs: DEVICE_STATUS_INTERVAL_MS,
          deviceOfflineAfterMs: DEVICE_OFFLINE_AFTER_MS });
        return;
      }
      if (!apiKey) throw new ApiError(503, "Set DEVICE_API_KEY on the server first");
      const provided = Buffer.from(request.headers["x-device-key"] || "");
      const expected = Buffer.from(apiKey);
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
        throw new ApiError(401, "Unauthorized device");

      if (path === `/devices/${deviceId}/status`) {
        let accepted;
        if (request.method === "POST") accepted = devices.update(await readJson(request), deviceId);
        else if (request.method !== "GET") throw new ApiError(405, "Method not allowed");
        const snapshot = devices.describe(deviceId);
        if (accepted) calibration.observe(snapshot.lastReport);
        send(response, 200, { ...snapshot, ...(accepted === undefined ? {} : { accepted }),
          calibrationCommand: accepted ? calibration.command(snapshot.lastReport) : 0 });
        return;
      }

      let result;
      if (request.method === "POST" && path === "/incidents") {
        const body = await readJson(request);
        // Status attached to an incident is optional for existing HTTPS clients.
        // Validate first; a bad status must not produce a partially accepted incident.
        const status = body?.deviceStatus == null ? null : devices.validate(body.deviceStatus, deviceId);
        if (status && (!validId(body.incidentId) || status.bootId !== body.incidentId.slice(0, 16)))
          throw new ApiError(400, "Device status boot ID does not match incident");
        result = await store.create(body, deviceId);
        if (status && devices.update(status, deviceId)) calibration.observe(devices.describe(deviceId).lastReport); // Old status never blocks cancellation.
      } else {
        const match = path.match(/^\/incidents\/([^/]+)(\/cancel)?$/);
        if (!match || !validId(match[1])) throw new ApiError(404, "Endpoint not found");
        if (request.method === "POST" && match[2]) {
          await readJson(request);
          result = await store.cancel(match[1], deviceId);
        }
        else if (request.method === "GET" && !match[2]) result = { code: 200, record: await store.get(match[1], deviceId) };
        else throw new ApiError(405, "Method not allowed");
      }
      send(response, result.code, store.describe(result.record));
      if (request.method === "POST")
        console.log(`Incident ${result.record.incidentId}: ${result.record.status} (${result.code})`);
    } catch (error) {
      if (!(error instanceof ApiError)) console.error("Incident request failed:", error.message);
      send(response, error instanceof ApiError ? error.status : 500,
        { error: error instanceof ApiError ? error.message : "Could not save incident" });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  let emailTimer;
  server.once("listening", () => {
    emailTimer = setInterval(() => { void notifier.tick(); }, 1000);
    emailTimer.unref();
  });
  server.once("close", () => clearInterval(emailTimer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const store = await openStore();
  const apiKey = process.env.DEVICE_API_KEY || "";
  const sendEmail = createEmailSender();
  if (!apiKey) console.warn("Set DEVICE_API_KEY to enable incident reporting and cancellation.");
  console.log(sendEmail ? "EmailJS configured; new uncancelled incidents can request email." :
    "Email disabled: set the three EMAILJS environment settings to enable new incident emails.");
  const dashboardPassword = process.env.DASHBOARD_PASSWORD || "";
  if (dashboardPassword.length < 12) console.warn("Set DASHBOARD_PASSWORD (at least 12 characters) to enable dashboard sign-in.");
  const server = createIncidentServer({ apiKey, store, sendEmail, dashboardPassword });
  server.once("close", () => { void store.close?.(); });
  server.listen(port, "0.0.0.0", () => {
    console.log(`Bike incident server listening on port ${server.address().port}`);
  });
}
