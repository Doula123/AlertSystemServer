import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const validId = (id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
export const CANCELLATION_WINDOW_MS = 15000;

// Optional phone position captured when the TTGO starts its warning.
// receivedAgeMs is the BLE packet's age then; the phone supplies no GPS fix age.
function locationFrom(value) {
  if (value === undefined || value === null) return null; // Existing devices remain supported.
  if (typeof value !== "object" || Array.isArray(value) ||
      !Number.isFinite(value.latitude) || value.latitude < -90 || value.latitude > 90 ||
      !Number.isFinite(value.longitude) || value.longitude < -180 || value.longitude > 180 ||
      !Number.isInteger(value.receivedAgeMs) || value.receivedAgeMs < 0 || value.receivedAgeMs > 60000)
    throw new ApiError(400, "Invalid phone location");
  return { latitude: value.latitude, longitude: value.longitude, receivedAgeMs: value.receivedAgeMs };
}
function sameLocation(a, b) {
  return a === null && b === null || a !== null && b !== null &&
    a.latitude === b.latitude && a.longitude === b.longitude && a.receivedAgeMs === b.receivedAgeMs;
}

// A JSON file suits this single-process prototype. Render Free files are
// temporary; a persistent disk/database is still needed for the final system.
export class IncidentStore {
  constructor(file, now = Date.now, emailEnabled = false) {
    this.file = file;
    this.now = now;
    this.emailEnabled = emailEnabled;
    const records = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    if (!Array.isArray(records) || records.some((r) => !r || !validId(r.incidentId) ||
        !["pending", "cancelled", "expired"].includes(r.status) ||
        !Number.isFinite(r.deadlineMs))) throw new Error("Invalid incident storage file");
    this.records = new Map(records.map((record) => [record.incidentId, record]));
  }

  save(record) {
    const next = new Map(this.records);
    next.set(record.incidentId, record);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify([...next.values()], null, 2), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
    this.records = next; // Acknowledge only after the file write succeeds.
    return record;
  }

  current(record, now = this.now()) {
    return record.status === "pending" && now >= record.deadlineMs
      ? { ...record, status: "expired" } : record;
  }

  describe(record) {
    const serverTimeMs = this.now();
    const current = this.current(record, serverTimeMs);
    return { ...current, serverTimeMs,
      remainingMs: current.status === "pending" ? Math.max(0, current.deadlineMs - serverTimeMs) : 0 };
  }

  get(id, deviceId, now = this.now()) {
    const record = this.records.get(id);
    if (!record || record.deviceId !== deviceId) throw new ApiError(404, "Incident not found");
    return this.current(record, now);
  }

  create(body, deviceId) {
    if (!body || !validId(body.incidentId) || body.deviceId !== deviceId ||
        !["suspected_fall", "manual_test"].includes(body.kind) ||
        typeof body.cancelRequested !== "boolean" ||
        !Number.isFinite(body.peakDeviationG) || body.peakDeviationG < 0 || body.peakDeviationG > 30 ||
        !Number.isFinite(body.tiltDegrees) || body.tiltDegrees < 0 || body.tiltDegrees > 180)
      throw new ApiError(400, "Invalid incident fields");
    const location = locationFrom(body.location);
    const existing = this.records.get(body.incidentId);
    if (existing) {
      if (existing.deviceId !== deviceId || existing.kind !== body.kind ||
          existing.peakDeviationG !== body.peakDeviationG || existing.tiltDegrees !== body.tiltDegrees ||
          !sameLocation(existing.location ?? null, location))
        throw new ApiError(409, "Incident ID already used with different data");
      // Retrying the same ID never starts another cancellation period.
      return body.cancelRequested ? this.cancel(body.incidentId, deviceId)
        : { code: 200, record: this.current(existing) };
    }
    if (this.records.size >= 1000) throw new ApiError(503, "Prototype storage is full");
    const now = this.now();
    const record = {
      incidentId: body.incidentId, deviceId, kind: body.kind,
      peakDeviationG: body.peakDeviationG, tiltDegrees: body.tiltDegrees,
      location,
      receivedAtMs: now, deadlineMs: now + CANCELLATION_WINDOW_MS,
      status: body.cancelRequested ? "cancelled" : "pending",
      cancelledAtMs: body.cancelRequested ? now : null,
      notificationStatus: body.cancelRequested ? "cancelled" :
        (this.emailEnabled ? "waiting" : "disabled"),
    };
    return { code: 201, record: this.save(record) };
  }

  cancel(id, deviceId) {
    const now = this.now();
    const record = this.get(id, deviceId, now);
    if (record.status === "cancelled") return { code: 200, record };
    if (record.status === "expired") return { code: 409, record: this.save(record) };
    return { code: 200, record: this.save({ ...record, status: "cancelled", cancelledAtMs: now,
      notificationStatus: "cancelled" }) };
  }
}
