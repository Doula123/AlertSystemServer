import { readFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError } from "./incidents.js";

const SESSION_MS = 8 * 60 * 60 * 1000;
const COOKIE = "bike_dashboard";
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/dashboard.css", ["dashboard.css", "text/css; charset=utf-8"]],
  ["/dashboard.js", ["dashboard.js", "text/javascript; charset=utf-8"]],
].map(([url, [file, type]]) => [url, { type, body: readFileSync(new URL(`./public/${file}`, import.meta.url)) }]));
const digest = (value) => createHash("sha256").update(value).digest();

// A separate dashboard login for viewing status and requesting setup. The device API key never goes to the browser.
// Sessions are bounded and kept in memory: a server restart requires signing in again.
export function createDashboard({ password, deviceId, store, devices, readJson, send, calibration,
  secureCookies = true, now = Date.now }) {
  const enabled = typeof password === "string" && password.length >= 12;
  const passwordHash = enabled ? digest(password) : null;
  const sessions = new Map();
  let failedAttempts = 0, attemptWindowMs = now();
  const tokenFrom = (request) => request.headers.cookie?.match(/(?:^|;\s*)bike_dashboard=([a-f0-9]{64})(?:;|$)/)?.[1];
  function cookie(response, token, seconds) {
    response.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secureCookies ? "; Secure" : ""}`);
  }
  function requireBrowserRequest(request) {
    // Cross-origin scripts cannot send this header without a successful CORS preflight.
    if (request.headers["x-dashboard-request"] !== "1") throw new ApiError(403, "Invalid dashboard request");
    const origin = request.headers.origin;
    if (origin) {
      let host;
      try { host = new URL(origin).host; } catch { throw new ApiError(403, "Invalid origin"); }
      if (host !== request.headers.host) throw new ApiError(403, "Invalid origin");
    }
  }
  function authorized(request) {
    for (const [token, expires] of sessions) if (expires <= now()) sessions.delete(token);
    return enabled && sessions.has(tokenFrom(request));
  }
  return async function dashboard(request, response, path) {
    if (!assets.has(path) && !path.startsWith("/api/dashboard")) return false;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if (assets.has(path)) {
      if (request.method !== "GET" && request.method !== "HEAD") throw new ApiError(405, "Method not allowed");
      const asset = assets.get(path);
      response.writeHead(200, { "Content-Type": asset.type, "Content-Length": asset.body.length });
      response.end(request.method === "HEAD" ? undefined : asset.body);
      return true;
    }
    if (path === "/api/dashboard/login" && request.method === "POST") {
      requireBrowserRequest(request);
      if (!enabled) throw new ApiError(503, "Dashboard sign-in is not configured yet.");
      if (now() - attemptWindowMs >= 60000) { failedAttempts = 0; attemptWindowMs = now(); }
      if (failedAttempts >= 10) {
        response.setHeader("Retry-After", "60");
        throw new ApiError(429, "Too many attempts. Please wait one minute.");
      }
      const body = await readJson(request);
      if (typeof body?.password !== "string" || !timingSafeEqual(digest(body.password), passwordHash)) {
        failedAttempts++;
        throw new ApiError(401, "Incorrect dashboard password.");
      }
      authorized(request); // Remove expired sessions before adding a new one.
      sessions.delete(tokenFrom(request));
      if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
      const token = randomBytes(32).toString("hex");
      sessions.set(token, now() + SESSION_MS);
      cookie(response, token, SESSION_MS / 1000);
      send(response, 200, { signedIn: true });
      return true;
    }
    if (path === "/api/dashboard/logout" && request.method === "POST") {
      requireBrowserRequest(request);
      sessions.delete(tokenFrom(request));
      cookie(response, "", 0);
      send(response, 200, { signedIn: false });
      return true;
    }
    if (path === "/api/dashboard/calibration" && request.method === "POST") {
      requireBrowserRequest(request);
      if (!authorized(request)) throw new ApiError(401, "Sign in to calibrate your device.");
      const result = calibration.start(deviceId, await readJson(request));
      send(response, 202, { calibration: result });
      return true;
    }
    if (path === "/api/dashboard/contact" && request.method === "POST") {
      requireBrowserRequest(request);
      if (!authorized(request)) throw new ApiError(401, "Sign in to update the alert contact.");
      const contact = await store.updateSettings(await readJson(request));
      send(response, 200, { contact });
      return true;
    }
    if (path === "/api/dashboard" && request.method === "GET") {
      if (!authorized(request)) throw new ApiError(401, "Sign in to view your device.");
      const latest = await store.latest(deviceId);
      const contact = await store.getSettings();
      send(response, 200, { device: devices.describe(deviceId),
        latestIncident: latest ? store.describe(latest) : null,
        calibration: calibration.describe(), emailConfigured: store.emailEnabled, contact,
        storageMode: store.storageMode, refreshIntervalMs: 5000 });
      return true;
    }
    throw new ApiError(404, "Dashboard endpoint not found");
  };
}
