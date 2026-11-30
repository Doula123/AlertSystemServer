import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const validId = (id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
export const CANCELLATION_WINDOW_MS = 15000;

export function validateRecipient(value) {
  if (typeof value !== "string") throw new ApiError(400, "Enter one valid contact email address.");
  const email = value.trim();
  const parts = email.split("@");
  if (email.length > 254 || parts.length !== 2 || parts[0].length > 64 ||
      !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(parts[0]) ||
      parts[0].startsWith(".") || parts[0].endsWith(".") || parts[0].includes("..") ||
      !parts[1].includes(".") || parts[1].split(".").some((label) =>
        !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))
    throw new ApiError(400, "Enter one valid contact email address.");
  return `${parts[0]}@${parts[1].toLowerCase()}`;
}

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

// Shared incident rules. A file is used for local development; PostgresStore
// runs these same rules inside a database transaction in the hosted system.
export class IncidentStore {
  constructor(file = null, now = Date.now, emailEnabled = false, snapshot = null) {
    this.file = file;
    this.now = now;
    this.emailEnabled = emailEnabled;
    const data = snapshot ?? (file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
    const records = Array.isArray(data) ? data : data.records;
    if (!Array.isArray(records) || records.some((r) => !r || !validId(r.incidentId) ||
        !["pending", "cancelled", "expired"].includes(r.status) ||
        !Number.isFinite(r.deadlineMs))) throw new Error("Invalid incident storage file");
    this.records = new Map(records.map((record) => [record.incidentId, record]));
    this.settings = Array.isArray(data) ? { recipientEmail: null, updatedAtMs: null } : data.settings;
    if (!this.settings || (this.settings.recipientEmail !== null &&
        validateRecipient(this.settings.recipientEmail) !== this.settings.recipientEmail))
      throw new Error("Invalid contact settings");
    this.storageMode = file ? "local" : "memory";
  }

  snapshot() { return { version: 1, settings: this.settings, records: [...this.records.values()] }; }
  persist(records = this.records, settings = this.settings) {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify({ version: 1, settings, records: [...records.values()] }), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
  save(record) {
    const next = new Map(this.records);
    next.set(record.incidentId, record);
    this.persist(next);
    this.records = next; // Acknowledge only after the file write succeeds.
    return record;
  }

  getSettings() { return { ...this.settings }; }
  updateSettings(body) {
    const settings = { recipientEmail: validateRecipient(body?.recipientEmail), updatedAtMs: this.now() };
    this.persist(this.records, settings);
    this.settings = settings;
    return this.getSettings();
  }
  latest(deviceId) {
    let latest = null;
    for (const record of this.records.values()) {
      if (record.deviceId === deviceId && (!latest || record.receivedAtMs >= latest.receivedAtMs)) latest = record;
    }
    return latest;
  }

  // Claim before contacting EmailJS. Never automatically repeat an ambiguous send.
  claimEmail() {
    for (const record of this.records.values()) {
      if (record.notificationStatus === "sending" &&
          this.now() - (record.notificationAttemptAtMs ?? 0) >= 60000)
        this.save({ ...record, notificationStatus: "unknown" });
    }
    const due = [...this.records.values()].find((record) =>
      record.notificationStatus === "waiting" && this.current(record).status === "expired");
    if (!due) return null;
    if (!due.recipientEmail) {
      this.save({ ...due, status: "expired", notificationStatus: "no_recipient" });
      return null;
    }
    return this.save({ ...due, status: "expired", notificationStatus: "sending", notificationAttemptAtMs: this.now() });
  }
  finishEmail(id, result) {
    const record = this.records.get(id);
    if (!record || record.notificationStatus !== "sending") return;
    return this.save({ ...record, ...result, notificationFinishedAtMs: this.now() });
  }

  current(record, now = this.now()) {
    return record.status === "pending" && now >= record.deadlineMs
      ? { ...record, status: "expired" } : record;
  }

  describe(record) {
    const serverTimeMs = this.now();
    const current = this.current(record, serverTimeMs);
    // The contact is a dashboard setting; do not transmit it back over LoRa.
    const { recipientEmail, ...publicRecord } = current;
    return { ...publicRecord, serverTimeMs,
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
      location, recipientEmail: this.settings.recipientEmail,
      receivedAtMs: now, deadlineMs: now + CANCELLATION_WINDOW_MS,
      status: body.cancelRequested ? "cancelled" : "pending",
      cancelledAtMs: body.cancelRequested ? now : null,
      notificationStatus: body.cancelRequested ? "cancelled" :
        (!this.emailEnabled ? "disabled" : this.settings.recipientEmail ? "waiting" : "no_recipient"),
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
