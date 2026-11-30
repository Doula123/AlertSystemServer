import { IncidentStore } from "./incidents.js";

// One device, at most 1,000 incidents: one JSON document keeps the database small.
// A row lock serializes changes across requests/processes. The incident rules
// stay in IncidentStore, shared with local-file tests, rather than being duplicated.
export class PostgresStore extends IncidentStore {
  constructor(pool, now = Date.now) {
    super(null, now);
    this.pool = pool;
    this.storageMode = "postgres";
  }

  async initialize(importFile = null) {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS bike_app_state (
      id smallint PRIMARY KEY CHECK (id = 1), data jsonb NOT NULL)`);
    // Import the old JSON file only when the database is first initialized.
    // Records already lost on an earlier Render restart cannot be recovered.
    const exists = await this.pool.query("SELECT id FROM bike_app_state WHERE id = 1");
    if (!exists.rowCount) {
      const initial = new IncidentStore(importFile).snapshot();
      await this.pool.query("INSERT INTO bike_app_state (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING",
        [JSON.stringify(initial)]);
    }
  }

  async read(method, ...args) {
    const result = await this.pool.query("SELECT data FROM bike_app_state WHERE id = 1");
    if (!result.rowCount) throw new Error("Database storage is missing");
    return new IncidentStore(null, this.now, this.emailEnabled, result.rows[0].data)[method](...args);
  }

  async change(method, ...args) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '5s'");
      const result = await client.query("SELECT data FROM bike_app_state WHERE id = 1 FOR UPDATE");
      if (!result.rowCount) throw new Error("Database storage is missing");
      const state = new IncidentStore(null, this.now, this.emailEnabled, result.rows[0].data);
      const before = JSON.stringify(state.snapshot());
      const response = state[method](...args);
      const after = JSON.stringify(state.snapshot());
      if (before !== after) await client.query("UPDATE bike_app_state SET data = $1::jsonb WHERE id = 1", [after]);
      await client.query("COMMIT"); // Only then may the HTTP endpoint acknowledge success.
      return response;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  get(id, deviceId) { return this.read("get", id, deviceId); }
  latest(deviceId) { return this.read("latest", deviceId); }
  getSettings() { return this.read("getSettings"); }
  create(body, deviceId) { return this.change("create", body, deviceId); }
  cancel(id, deviceId) { return this.change("cancel", id, deviceId); }
  updateSettings(body) { return this.change("updateSettings", body); }
  claimEmail() { return this.change("claimEmail"); }
  finishEmail(id, result) { return this.change("finishEmail", id, result); }
  close() { return this.pool.end(); }
}

export async function openStore(env = process.env) {
  const file = env.DATA_FILE || "data/incidents.json";
  if (!env.DATABASE_URL) {
    if (env.RENDER === "true") throw new Error("Set DATABASE_URL in Render before deploying this version.");
    return new IncidentStore(file); // Local development only; no silent cloud fallback.
  }
  const { Pool } = await import("pg");
  const url = new URL(env.DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("DATABASE_URL must be a PostgreSQL URL");
  // Hosted connections verify the database certificate and hostname.
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.searchParams.set("sslmode", "verify-full");
  const pool = new Pool({ connectionString: url.toString(), max: 3,
    connectionTimeoutMillis: 8000, query_timeout: 8000 });
  pool.on("error", () => console.error("Database connection interrupted; requests will retry on a new connection."));
  const store = new PostgresStore(pool);
  try { await store.initialize(file); return store; }
  catch (error) { await pool.end(); throw error; }
}
