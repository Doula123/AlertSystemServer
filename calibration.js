import { randomBytes } from "node:crypto";
import { ApiError } from "./incidents.js";

const results = [null, "measuring", "saved", "rejected", "timed_out", "save_failed", "sensor_fault"];
const active = (status) => status === "queued" || status === "measuring";

// A short-lived command for the currently connected boot. Never replay setup
// after a server/bike restart. The actual reference is stored in the TTGO's NVS.
export class CalibrationRequests {
  constructor(devices, now = Date.now) { this.devices = devices; this.now = now; this.current = null; }
  describe() {
    const c = this.current;
    if (c && active(c.status) && this.now() >= c.expiresAtMs) c.status = "unconfirmed";
    return c ? { ...c } : null;
  }
  start(deviceId, body) {
    if (body?.uprightConfirmed !== true) throw new ApiError(400, "Confirm that the mounted bicycle is upright and still.");
    const { online, ageMs, lastReport: r } = this.devices.describe(deviceId);
    if (!online || ageMs > 30000) throw new ApiError(409, "Wait for a fresh device update before calibrating.");
    if (r.setupVersion !== 1) throw new ApiError(409, "Upload the saved-calibration firmware to both TTGOs first.");
    const c = this.describe();
    if (c && c.bootId === r.bootId && active(c.status)) return c;
    if (r.operatingState !== "disarmed" || r.buzzerOn || r.pendingIncidents)
      throw new ApiError(409, "Disarm the device and wait for pending incident communication to finish.");
    if (c && this.now() - c.requestedAtMs < 10000) throw new ApiError(429, "Wait a few seconds before requesting another calibration.");
    let id;
    do { id = randomBytes(4).readUInt32BE(); } while (!id || id === c?.id || id === r.calibrationId);
    this.current = { id, bootId: r.bootId, status: "queued", requestedAtMs: this.now(), expiresAtMs: this.now() + 60000 };
    return this.describe();
  }
  observe(report) {
    const c = this.current;
    if (!c) return;
    this.describe();
    if (report.bootId !== c.bootId) {
      if (active(c.status) || c.status === "unconfirmed") c.status = "interrupted";
      return;
    }
    // Only fresh, accepted status reaches here. A delayed ACK can resolve an
    // unconfirmed result, but an old RUNNING report cannot undo a terminal result.
    if (!active(c.status) && c.status !== "unconfirmed") return;
    if (report.calibrationId === c.id && results[report.calibrationResult]) {
      if (report.calibrationResult === 2 && !report.calibrationReady) return;
      if (report.calibrationResult !== 1 || c.status !== "unconfirmed") c.status = results[report.calibrationResult];
    } else if (report.operatingState !== "disarmed" || report.buzzerOn || report.pendingIncidents) {
      c.status = "rejected";
    }
  }
  command(report) {
    const c = this.describe();
    // Leave room for network delay; late commands must not start unexpected setup.
    return c?.status === "queued" && c.bootId === report.bootId &&
      report.operatingState === "disarmed" && !report.buzzerOn && !report.pendingIncidents &&
      report.setupVersion === 1 && this.now() < c.expiresAtMs - 15000 ? c.id : 0;
  }
}
