import { ApiError } from "./incidents.js";

export const DEVICE_OFFLINE_AFTER_MS = 60000;
export const DEVICE_STATUS_INTERVAL_MS = 15000;
const states = ["disarmed", "calibrating", "filling_history", "monitoring", "evaluating", "warning", "fault"];
const phoneStates = ["bluetooth_off", "disconnected", "waiting", "available", "stale"];
const uint32 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

// Live status is deliberately kept in memory. After a server restart it is
// unknown until a new update arrives; an old disk record must not imply online.
// This class never creates incidents, starts deadlines, or sends email.
export class DeviceStatusStore {
  constructor(now = Date.now) {
    this.now = now;
    this.report = null;
    this.lastSeenAtMs = null;
    this.retiredBoots = new Set();
  }

  validate(body, deviceId) {
    if (!body || typeof body !== "object" || Array.isArray(body) || body.deviceId !== deviceId ||
        typeof body.bootId !== "string" || !/^[a-f0-9]{16}$/.test(body.bootId) ||
        !uint32(body.sequence) || body.sequence === 0 || !uint32(body.uptimeMs) ||
        !states.includes(body.operatingState) || !phoneStates.includes(body.phoneLocation) ||
        typeof body.calibrationReady !== "boolean" || typeof body.buzzerOn !== "boolean" ||
        !Number.isInteger(body.pendingIncidents) || body.pendingIncidents < 0 || body.pendingIncidents > 4)
      throw new ApiError(400, "Invalid device status");
    const setup = {};
    if (body.setupVersion !== undefined || body.calibrationId !== undefined || body.calibrationResult !== undefined) {
      if (![0, 1].includes(body.setupVersion) || !uint32(body.calibrationId) ||
          !Number.isInteger(body.calibrationResult) || body.calibrationResult < 0 || body.calibrationResult > 6 ||
          ((body.calibrationId === 0) !== (body.calibrationResult === 0)) || (!body.setupVersion && body.calibrationId))
        throw new ApiError(400, "Invalid calibration status");
      Object.assign(setup, { setupVersion: body.setupVersion, calibrationId: body.calibrationId, calibrationResult: body.calibrationResult });
    }
    return { ...setup, deviceId, bootId: body.bootId, sequence: body.sequence, uptimeMs: body.uptimeMs,
      operatingState: body.operatingState, phoneLocation: body.phoneLocation,
      calibrationReady: body.calibrationReady, buzzerOn: body.buzzerOn, pendingIncidents: body.pendingIncidents };
  }

  update(body, deviceId) {
    const next = this.validate(body, deviceId);
    if (this.retiredBoots.has(next.bootId)) return false;
    if (this.report?.bootId === next.bootId && next.sequence <= this.report.sequence) return false;
    if (this.report && this.report.bootId !== next.bootId) {
      this.retiredBoots.add(this.report.bootId);
      // Bounded memory for this single-device prototype.
      if (this.retiredBoots.size > 32) this.retiredBoots.delete(this.retiredBoots.values().next().value);
    }
    this.report = next;
    this.lastSeenAtMs = this.now();
    return true;
  }

  describe(deviceId) {
    const serverTimeMs = this.now();
    const ageMs = this.lastSeenAtMs === null ? null : Math.max(0, serverTimeMs - this.lastSeenAtMs);
    return { deviceId, online: ageMs !== null && ageMs < DEVICE_OFFLINE_AFTER_MS,
      lastSeenAtMs: this.lastSeenAtMs, ageMs, serverTimeMs, offlineAfterMs: DEVICE_OFFLINE_AFTER_MS,
      // These are LAST REPORTED values, not current assertions when offline.
      lastReport: this.report ? { ...this.report } : null };
  }
}
