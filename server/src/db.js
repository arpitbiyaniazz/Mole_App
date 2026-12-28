import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';

const here = path.dirname(fileURLToPath(import.meta.url));
const QUERY_TIMEOUT_MS = Number(process.env.DB_QUERY_TIMEOUT_MS || 30000);

export const DEFAULT_DATABASE_URL = 'postgres://localhost:5432/mole';

// Schema for PostgreSQL (architecture doc section 7). Timestamps are milliseconds since the epoch (BIGINT).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  disabled_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  model TEXT,
  manufacturer TEXT,
  android_version TEXT,
  app_version TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  sharing_enabled SMALLINT NOT NULL DEFAULT 0,
  permissions TEXT,
  enrolled_at BIGINT NOT NULL,
  last_seen_at BIGINT,
  revoked_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON devices(last_seen_at);

CREATE TABLE IF NOT EXISTS enrollment_codes (
  code TEXT PRIMARY KEY,
  owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enrollment_codes_owner ON enrollment_codes(owner_id, used_at);

CREATE TABLE IF NOT EXISTS device_credentials (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  public_key TEXT,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT,
  last_used_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_credentials_device ON device_credentials(device_id);

CREATE TABLE IF NOT EXISTS location_history (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_m DOUBLE PRECISION,
  recorded_at BIGINT NOT NULL,
  received_at BIGINT NOT NULL,
  source TEXT
);

CREATE INDEX IF NOT EXISTS idx_location_history_device ON location_history(device_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS device_metrics (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  battery_percent INTEGER,
  is_charging SMALLINT,
  network_state TEXT,
  recorded_at BIGINT NOT NULL,
  received_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_metrics_device ON device_metrics(device_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS commands (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  actor_id BIGINT REFERENCES users(id),
  command_type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  acknowledged_at BIGINT,
  completed_at BIGINT,
  result_code TEXT,
  result TEXT
);

CREATE INDEX IF NOT EXISTS idx_commands_device ON commands(device_id, status, expires_at);

CREATE TABLE IF NOT EXISTS support_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  requested_by BIGINT REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at BIGINT NOT NULL,
  consented_at BIGINT,
  started_at BIGINT,
  ended_at BIGINT,
  end_reason TEXT,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_support_sessions_device ON support_sessions(device_id, requested_at DESC);

CREATE TABLE IF NOT EXISTS file_uploads (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  checksum TEXT,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS file_assets (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  uploaded_by TEXT,
  object_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  checksum TEXT,
  created_at BIGINT NOT NULL,
  deleted_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_file_assets_device ON file_assets(device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id TEXT,
  device_id TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'ok',
  correlation_id TEXT,
  created_at BIGINT NOT NULL,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_device ON audit_events(device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS reminders (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  payload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminders_admin ON reminders(admin_id, id DESC);

-- Kept from the earlier family-sharing version.
CREATE TABLE IF NOT EXISTS locations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy DOUBLE PRECISION,
  recorded_at BIGINT NOT NULL,
  received_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_locations_user ON locations(user_id, received_at DESC);
`;

// Added when PostGIS is available: a geography point on every location row (via trigger) and a spatial index.
const POSTGIS_SQL = `
ALTER TABLE location_history ADD COLUMN IF NOT EXISTS location geography(Point, 4326);
CREATE INDEX IF NOT EXISTS idx_location_history_geo ON location_history USING GIST (location);

CREATE OR REPLACE FUNCTION mole_location_sync() RETURNS trigger AS $$
BEGIN
  IF NEW.location IS NULL THEN
    NEW.location := ST_SetSRID(ST_MakePoint(NEW.longitude, NEW.latitude), 4326)::geography;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_location_history_geo ON location_history;
CREATE TRIGGER trg_location_history_geo BEFORE INSERT ON location_history
FOR EACH ROW EXECUTE FUNCTION mole_location_sync();
`;

// Converts SQLite-style placeholders (@name or ?) to PostgreSQL $1..$n.
function compile(sql) {
  const names = [];
  let positional = 0;
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '@' && /[A-Za-z_]/.test(sql[i + 1] || '')) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      names.push(sql.slice(i + 1, j));
      out += `$${names.length}`;
      i = j;
    } else if (ch === '?') {
      positional += 1;
      out += `$${positional}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  if (names.length && positional) throw new Error('Do not mix @name and ? placeholders in one query.');
  return { text: out, names, named: names.length > 0, count: names.length || positional };
}

function bindValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

/**
 * Opens a PostgreSQL connection pool in a worker thread and exposes a synchronous
 * better-sqlite3-style API (prepare().get/all/run) so the request handlers stay simple.
 * Throws when the database is not reachable.
 */
export function openDb(connectionString = DEFAULT_DATABASE_URL, { schema = null, postgis = true } = {}) {
  const replyChannel = new MessageChannel();
  const replyPort = replyChannel.port1;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL('./dbWorker.js', import.meta.url), {
    workerData: { connectionString, schema, usePostgis: postgis, signal, replyPort: replyChannel.port2 },
    transferList: [replyChannel.port2],
  });
  worker.on('error', (err) => {
    console.error('[db] worker error:', err.message);
  });
  let seq = 0;

  function call(workerMsg) {
    const id = ++seq;
    Atomics.store(signal, 0, 0);
    worker.postMessage({ ...workerMsg, id });
    const deadline = Date.now() + QUERY_TIMEOUT_MS;
    for (;;) {
      const msg = receiveMessageOnPort(replyPort);
      if (msg) {
        const payload = msg.message;
        if (payload.id !== id) continue;
        if (!payload.ok) {
          const err = new Error(payload.error || 'Database error.');
          err.dbError = true;
          throw err;
        }
        return payload.result;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('Database query timed out.');
      Atomics.wait(signal, 0, 0, Math.min(left, 25));
    }
  }

  let features;
  try {
    features = call({ method: 'init' });
    call({ method: 'query', text: SCHEMA, values: [] });
    if (features.postgis) call({ method: 'query', text: POSTGIS_SQL, values: [] });
  } catch (err) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    const hint = 'Check DATABASE_URL. Run "docker compose up -d db" for a local PostgreSQL with PostGIS.';
    const wrapped = new Error(`Could not open PostgreSQL database: ${err.message}. ${hint}`);
    wrapped.cause = err;
    throw wrapped;
  }

  function prepare(sql) {
    const c = compile(sql);
    const runQuery = (args) => {
      let values;
      if (c.named) {
        const obj = args[0] || {};
        values = c.names.map((n) => bindValue(obj[n]));
      } else {
        values = args.slice(0, c.count).map(bindValue);
      }
      return call({ method: 'query', text: c.text, values });
    };
    return {
      get: (...args) => runQuery(args).rows[0] ?? null,
      all: (...args) => runQuery(args).rows || [],
      run: (...args) => {
        const res = runQuery(args);
        return {
          changes: res.rowCount ?? 0,
          lastInsertRowid: res.rows?.[0]?.id ?? null,
        };
      },
    };
  }

  function exec(sqlText) {
    return call({ method: 'query', text: sqlText, values: [] });
  }

  function close() {
    try {
      call({ method: 'close' });
    } catch {
      // best effort
    }
    try {
      replyPort.close();
    } catch {
      // ignore
    }
    return worker.terminate();
  }

  return { prepare, exec, close, features };
}
