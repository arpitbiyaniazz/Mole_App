import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ENROLL_CODE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_SCHEDULE_MS = 5 * 60 * 1000;
// A device that is sharing but has not sent a location for this long is "stale".
export const STALE_AFTER_MS = 12 * 60 * 1000;
// A device that has not checked in for this long is "offline".
export const ONLINE_WINDOW_MS = 6 * 60 * 1000;
export const COMMAND_TTL_MS = 5 * 60 * 1000;
export const MAX_COMMAND_TTL_MS = 60 * 60 * 1000;
export const SUPPORT_REQUEST_TTL_MS = 2 * 60 * 1000;
export const SUPPORT_SESSION_TTL_MS = 30 * 60 * 1000;
export const UPLOAD_TTL_MS = 10 * 60 * 1000;
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

// Typed command allowlist (doc section 5.5). No shell or code execution commands.
export const ALLOWED_COMMANDS = [
  'request_status',
  'request_location',
  'request_support_session',
  'stop_support_session',
  'revoke_device',
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_MIME = [/^image\//i, /^video\//i, /^application\/pdf$/i, /^text\/plain$/i];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function cleanText(value, max = 120) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  return s.slice(0, max);
}

function makeLimiter(getNow) {
  const hits = new Map();
  return function allow(key, limit, windowMs) {
    const t = getNow();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= limit) {
      hits.set(key, arr);
      return false;
    }
    arr.push(t);
    hits.set(key, arr);
    return true;
  };
}

export function createApp({
  db,
  jwtSecret,
  now = () => Date.now(),
  scheduleMs = DEFAULT_SCHEDULE_MS,
  runTimer = true,
  logRequests = false,
  filesDir = null,
}) {
  const app = express();
  const storageDir = filesDir || path.join(os.tmpdir(), 'mole-files');
  app.use(cors());
  // JSON bodies are small (32 kb) except for file upload content (8 MB).
  const smallJson = express.json({ limit: '32kb' });
  const bigJson = express.json({ limit: '8mb' });
  app.use((req, res, next) => {
    if (req.method === 'PUT' && req.path.startsWith('/api/v1/file-uploads/')) return bigJson(req, res, next);
    return smallJson(req, res, next);
  });
  if (logRequests) {
    // Log method, path and status only. Never log request bodies, tokens or location values.
    app.use((req, res, next) => {
      const t0 = Date.now();
      res.on('finish', () =>
        console.log(`${new Date().toISOString()} ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - t0} ms)`)
      );
      next();
    });
  }

  const state = { lastScheduleAt: null, nextScheduleAt: null };
  const rateLimit = makeLimiter(now);
  const V1 = '/api/v1';

  // ---------- prepared statements ----------

  const stmts = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertUser: db.prepare(
      `INSERT INTO users (role, name, email, password_hash, created_at)
       VALUES ('admin', @name, @email, @password_hash, @created_at) RETURNING id`
    ),

    invalidateCodes: db.prepare('UPDATE enrollment_codes SET used_at = ? WHERE owner_id = ? AND used_at IS NULL'),
    insertCode: db.prepare(
      'INSERT INTO enrollment_codes (code, owner_id, device_name, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
    ),
    codeGet: db.prepare('SELECT * FROM enrollment_codes WHERE code = ?'),
    consumeCode: db.prepare('UPDATE enrollment_codes SET used_at = ? WHERE code = ? AND used_at IS NULL'),

    insertDevice: db.prepare(
      `INSERT INTO devices (id, owner_id, device_name, model, manufacturer, android_version, app_version, status, sharing_enabled, permissions, enrolled_at)
       VALUES (@id, @owner_id, @device_name, @model, @manufacturer, @android_version, @app_version, 'active', 0, NULL, @enrolled_at)`
    ),
    deviceById: db.prepare('SELECT * FROM devices WHERE id = ?'),
    devicesByOwner: db.prepare('SELECT * FROM devices WHERE owner_id = ? ORDER BY enrolled_at DESC'),
    updateDeviceHeartbeat: db.prepare(
      `UPDATE devices SET last_seen_at = @last_seen_at,
         app_version = COALESCE(@app_version, app_version),
         android_version = COALESCE(@android_version, android_version),
         model = COALESCE(@model, model),
         manufacturer = COALESCE(@manufacturer, manufacturer),
         permissions = COALESCE(@permissions, permissions)
       WHERE id = @id`
    ),
    setDeviceName: db.prepare('UPDATE devices SET device_name = ? WHERE id = ?'),
    setDeviceStatus: db.prepare('UPDATE devices SET status = ?, revoked_at = ? WHERE id = ?'),
    setSharing: db.prepare('UPDATE devices SET sharing_enabled = ? WHERE id = ?'),
    deleteDevice: db.prepare('DELETE FROM devices WHERE id = ?'),
    touchSeen: db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?'),

    insertCredential: db.prepare(
      'INSERT INTO device_credentials (id, device_id, public_key, key_version, created_at) VALUES (?, ?, ?, 1, ?)'
    ),
    credentialById: db.prepare('SELECT * FROM device_credentials WHERE id = ?'),
    revokeCredentials: db.prepare('UPDATE device_credentials SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL'),
    touchCredential: db.prepare('UPDATE device_credentials SET last_used_at = ? WHERE id = ?'),

    insertLocation: db.prepare(
      `INSERT INTO location_history (device_id, latitude, longitude, accuracy_m, recorded_at, received_at, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ),
    latestLocation: db.prepare(
      'SELECT * FROM location_history WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1'
    ),
    locationsRange: db.prepare(
      'SELECT * FROM location_history WHERE device_id = ? AND recorded_at >= ? AND recorded_at <= ? ORDER BY recorded_at DESC, id DESC LIMIT ?'
    ),
    clearLocations: db.prepare('DELETE FROM location_history WHERE device_id = ?'),

    insertMetric: db.prepare(
      `INSERT INTO device_metrics (device_id, battery_percent, is_charging, network_state, recorded_at, received_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ),
    latestMetric: db.prepare('SELECT * FROM device_metrics WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1'),
    metricsList: db.prepare('SELECT * FROM device_metrics WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT ?'),

    insertCommand: db.prepare(
      `INSERT INTO commands (id, device_id, actor_id, command_type, payload, status, created_at, expires_at)
       VALUES (@id, @device_id, @actor_id, @command_type, @payload, 'pending', @created_at, @expires_at)`
    ),
    commandById: db.prepare('SELECT * FROM commands WHERE id = ?'),
    nextCommands: db.prepare(
      "SELECT * FROM commands WHERE device_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at ASC LIMIT 5"
    ),
    leaseCommand: db.prepare("UPDATE commands SET status = 'leased' WHERE id = ? AND status = 'pending'"),
    ackCommand: db.prepare("UPDATE commands SET status = 'acknowledged', acknowledged_at = ? WHERE id = ? AND status IN ('pending', 'leased')"),
    finishCommand: db.prepare(
      "UPDATE commands SET status = @status, completed_at = @completed_at, result_code = @result_code, result = @result WHERE id = @id"
    ),
    expireCommands: db.prepare(
      "UPDATE commands SET status = 'expired', completed_at = ? WHERE status IN ('pending', 'leased') AND expires_at <= ?"
    ),
    recentCommands: db.prepare('SELECT * FROM commands WHERE device_id = ? ORDER BY created_at DESC LIMIT ?'),
    pendingCommands: db.prepare(
      "SELECT COUNT(*) AS n FROM commands WHERE device_id = ? AND status IN ('pending', 'leased') AND expires_at > ?"
    ),

    insertSession: db.prepare(
      `INSERT INTO support_sessions (id, device_id, requested_by, status, requested_at, expires_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`
    ),
    sessionById: db.prepare('SELECT * FROM support_sessions WHERE id = ?'),
    openSessionForDevice: db.prepare(
      "SELECT * FROM support_sessions WHERE device_id = ? AND status IN ('pending', 'active') ORDER BY requested_at DESC LIMIT 1"
    ),
    recentSessions: db.prepare('SELECT * FROM support_sessions WHERE device_id = ? ORDER BY requested_at DESC LIMIT ?'),
    setSessionStatus: db.prepare(
      `UPDATE support_sessions SET status = @status, consented_at = COALESCE(@consented_at, consented_at),
         started_at = COALESCE(@started_at, started_at), ended_at = COALESCE(@ended_at, ended_at),
         end_reason = COALESCE(@end_reason, end_reason), expires_at = COALESCE(@expires_at, expires_at)
       WHERE id = @id`
    ),
    expirePendingSessions: db.prepare(
      "UPDATE support_sessions SET status = 'expired', ended_at = ?, end_reason = 'expired' WHERE status = 'pending' AND expires_at <= ?"
    ),
    expireActiveSessions: db.prepare(
      "UPDATE support_sessions SET status = 'ended', ended_at = ?, end_reason = 'expired' WHERE status = 'active' AND expires_at <= ?"
    ),

    insertUpload: db.prepare(
      'INSERT INTO file_uploads (id, device_id, original_name, mime_type, size_bytes, checksum, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    uploadById: db.prepare('SELECT * FROM file_uploads WHERE id = ?'),
    consumeUpload: db.prepare('UPDATE file_uploads SET used_at = ? WHERE id = ? AND used_at IS NULL'),
    insertAsset: db.prepare(
      `INSERT INTO file_assets (id, device_id, uploaded_by, object_key, original_name, mime_type, size_bytes, checksum, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    filesByDevice: db.prepare('SELECT * FROM file_assets WHERE device_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT ?'),
    fileById: db.prepare('SELECT * FROM file_assets WHERE id = ?'),
    softDeleteFile: db.prepare('UPDATE file_assets SET deleted_at = ? WHERE id = ?'),

    insertAudit: db.prepare(
      'INSERT INTO audit_events (actor_id, device_id, action, outcome, correlation_id, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
    auditList: db.prepare(
      'SELECT * FROM audit_events WHERE created_at >= ? AND created_at <= ? ORDER BY id DESC LIMIT ?'
    ),
    auditListByDevice: db.prepare(
      'SELECT * FROM audit_events WHERE device_id = ? AND created_at >= ? AND created_at <= ? ORDER BY id DESC LIMIT ?'
    ),

    insertReminder: db.prepare('INSERT INTO reminders (admin_id, created_at, payload) VALUES (?, ?, ?) RETURNING id'),
    latestReminder: db.prepare('SELECT * FROM reminders WHERE admin_id = ? ORDER BY id DESC LIMIT 1'),
    trimReminders: db.prepare(
      `DELETE FROM reminders WHERE admin_id = ? AND id NOT IN (
         SELECT id FROM reminders WHERE admin_id = ? ORDER BY id DESC LIMIT 50
       )`
    ),
    allAdmins: db.prepare("SELECT id, name FROM users WHERE role = 'admin'"),
  };

  // ---------- helpers ----------

  function audit({ actorId = null, deviceId = null, action, outcome = 'ok', correlationId = null, metadata = null }) {
    try {
      stmts.insertAudit.run(
        actorId == null ? null : String(actorId),
        deviceId || null,
        action,
        outcome,
        correlationId,
        now(),
        metadata ? JSON.stringify(metadata) : null
      );
    } catch (err) {
      console.error('Audit write failed', err.message);
    }
  }

  function sweep() {
    const t = now();
    stmts.expireCommands.run(t, t);
    stmts.expirePendingSessions.run(t, t);
    const expiring = db.prepare("SELECT id FROM support_sessions WHERE status = 'active' AND expires_at <= ?").all(t);
    stmts.expireActiveSessions.run(t, t);
    for (const row of expiring) app.locals.closeSupportSession?.(row.id);
  }

  function signSession(user) {
    return jwt.sign({ sub: user.id, role: user.role, typ: 'session' }, jwtSecret, { expiresIn: '12h' });
  }

  function signDevice(device, credential) {
    return jwt.sign(
      { sub: device.id, role: 'device', typ: 'device', credId: credential.id },
      jwtSecret,
      { expiresIn: '180d' }
    );
  }

  function publicUser(u) {
    return { id: u.id, role: u.role, name: u.name, email: u.email };
  }

  function locationOut(l) {
    return {
      id: l.id,
      latitude: l.latitude,
      longitude: l.longitude,
      accuracyMeters: l.accuracy_m,
      recordedAt: iso(l.recorded_at),
      receivedAt: iso(l.received_at),
      source: l.source,
    };
  }

  function metricOut(m) {
    return {
      id: m.id,
      batteryPercent: m.battery_percent,
      isCharging: m.is_charging == null ? null : !!m.is_charging,
      networkState: m.network_state,
      recordedAt: iso(m.recorded_at),
      receivedAt: iso(m.received_at),
    };
  }

  function commandOut(c) {
    let payload = {};
    try {
      payload = JSON.parse(c.payload || '{}');
    } catch {
      payload = {};
    }
    let result = null;
    try {
      result = c.result ? JSON.parse(c.result) : null;
    } catch {
      result = null;
    }
    return {
      id: c.id,
      deviceId: c.device_id,
      commandType: c.command_type,
      payload,
      status: c.status,
      createdAt: iso(c.created_at),
      expiresAt: iso(c.expires_at),
      acknowledgedAt: iso(c.acknowledged_at),
      completedAt: iso(c.completed_at),
      resultCode: c.result_code,
      result,
    };
  }

  function sessionOut(s) {
    return {
      id: s.id,
      deviceId: s.device_id,
      status: s.status,
      requestedAt: iso(s.requested_at),
      consentedAt: iso(s.consented_at),
      startedAt: iso(s.started_at),
      endedAt: iso(s.ended_at),
      endReason: s.end_reason,
      expiresAt: iso(s.expires_at),
    };
  }

  function fileOut(f) {
    return {
      id: f.id,
      deviceId: f.device_id,
      originalName: f.original_name,
      mimeType: f.mime_type,
      sizeBytes: f.size_bytes,
      checksum: f.checksum,
      createdAt: iso(f.created_at),
    };
  }

  function auditOut(a) {
    let metadata = null;
    try {
      metadata = a.metadata ? JSON.parse(a.metadata) : null;
    } catch {
      metadata = null;
    }
    return {
      id: a.id,
      actorId: a.actor_id,
      deviceId: a.device_id,
      action: a.action,
      outcome: a.outcome,
      correlationId: a.correlation_id,
      createdAt: iso(a.created_at),
      metadata,
    };
  }

  // Status model: revoked | suspended | paused (sharing off) | waiting | live | stale.
  function deviceStatus(d) {
    if (d.status === 'revoked') return 'revoked';
    if (d.status === 'suspended') return 'suspended';
    if (!d.sharing_enabled) return 'paused';
    const loc = stmts.latestLocation.get(d.id);
    if (!loc) return 'waiting';
    if (now() - loc.recorded_at > STALE_AFTER_MS) return 'stale';
    return 'live';
  }

  function deviceSnapshot(d) {
    sweep();
    const loc = d.sharing_enabled ? stmts.latestLocation.get(d.id) : null;
    const metric = stmts.latestMetric.get(d.id);
    const session = stmts.openSessionForDevice.get(d.id);
    const online = !!d.last_seen_at && now() - d.last_seen_at <= ONLINE_WINDOW_MS && d.status === 'active';
    let permissions = null;
    try {
      permissions = d.permissions ? JSON.parse(d.permissions) : null;
    } catch {
      permissions = null;
    }
    return {
      id: d.id,
      name: d.device_name,
      model: d.model,
      manufacturer: d.manufacturer,
      androidVersion: d.android_version,
      appVersion: d.app_version,
      status: deviceStatus(d),
      online,
      sharingEnabled: !!d.sharing_enabled,
      permissions,
      enrolledAt: iso(d.enrolled_at),
      lastSeenAt: iso(d.last_seen_at),
      revokedAt: iso(d.revoked_at),
      location: loc ? locationOut(loc) : null,
      metrics: metric ? metricOut(metric) : null,
      supportSession: session ? sessionOut(session) : null,
      pendingCommands: stmts.pendingCommands.get(d.id, now()).n,
    };
  }

  function snapshotOverviewFor(userId) {
    const user = stmts.userById.get(userId);
    if (!user) return null;
    const devices = stmts.devicesByOwner.all(user.id).map(deviceSnapshot);
    const r = stmts.latestReminder.get(user.id);
    return {
      now: iso(now()),
      scheduleMs,
      nextScheduleAt: iso(state.nextScheduleAt),
      devices,
      latestReminder: r ? { id: r.id, createdAt: iso(r.created_at), ...JSON.parse(r.payload) } : null,
    };
  }

  function snapshotDeviceMeFor(deviceId) {
    sweep();
    const d = stmts.deviceById.get(deviceId);
    if (!d) return null;
    const owner = stmts.userById.get(d.owner_id);
    const open = stmts.openSessionForDevice.get(d.id);
    return {
      owner: owner ? { name: owner.name } : null,
      device: deviceSnapshot(d),
      supportSession: open ? sessionOut(open) : null,
    };
  }

  function takePendingCommandsFor(deviceId) {
    sweep();
    const rows = stmts.nextCommands.all(deviceId, now());
    for (const row of rows) stmts.leaseCommand.run(row.id);
    return rows.map((r) => commandOut(stmts.commandById.get(r.id)));
  }

  // Push to connected WebSocket clients. No-op when nobody is connected.
  function pushAdmin(ownerId, deviceId = null, reason = 'change') {
    if (ownerId == null) return;
    app.locals.realtime?.pushOverview?.(ownerId, { reason, deviceId });
  }

  app.locals.snapshotOverview = snapshotOverviewFor;
  app.locals.snapshotDeviceMe = snapshotDeviceMeFor;
  app.locals.takePendingCommands = takePendingCommandsFor;
  app.locals.sweep = sweep;

  // ---------- middleware ----------

  function requireAdmin(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Sign in first.' });
    try {
      const payload = jwt.verify(token, jwtSecret);
      if (payload.typ !== 'session') return res.status(401).json({ error: 'Device tokens cannot use this endpoint.' });
      const user = stmts.userById.get(payload.sub);
      if (!user || user.role !== 'admin' || user.disabled_at) {
        return res.status(401).json({ error: 'Account not found.' });
      }
      req.user = user;
      next();
    } catch {
      return res.status(401).json({ error: 'Session expired. Sign in again.' });
    }
  }

  function requireDevice(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Device is not enrolled.' });
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret);
    } catch {
      return res.status(401).json({ error: 'Device session expired. Enroll again.' });
    }
    if (payload.typ !== 'device') return res.status(401).json({ error: 'Use the device credential here.' });
    const device = stmts.deviceById.get(payload.sub);
    const cred = stmts.credentialById.get(payload.credId);
    if (!device || !cred || cred.device_id !== device.id || cred.revoked_at || device.status === 'revoked') {
      return res.status(401).json({ error: 'This device was revoked. Enroll again with a new code.' });
    }
    if (device.status === 'suspended') {
      return res.status(403).json({ error: 'This device is suspended.' });
    }
    if (req.params.deviceId && req.params.deviceId !== device.id) {
      return res.status(403).json({ error: 'This device cannot act for another device.' });
    }
    stmts.touchCredential.run(now(), cred.id);
    req.device = device;
    next();
  }

  function ownDevice(req, res, next) {
    const device = stmts.deviceById.get(req.params.deviceId);
    if (!device || device.owner_id !== req.user.id) return res.status(404).json({ error: 'Device not found.' });
    req.deviceRow = device;
    next();
  }

  // ---------- health ----------

  app.get(`${V1}/health/live`, (_req, res) => res.json({ ok: true }));
  app.get(`${V1}/health/ready`, (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ ok: true, db: 'ready', now: iso(now()) });
    } catch {
      res.status(503).json({ ok: false, db: 'unavailable' });
    }
  });
  // Old path kept as an alias.
  app.get('/api/health', (_req, res) => res.json({ ok: true, now: iso(now()), scheduleMs, nextScheduleAt: iso(state.nextScheduleAt) }));

  // ---------- auth ----------

  app.post(`${V1}/auth/register`, (req, res) => {
    const { name, email, password } = req.body || {};
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: 'Enter your name (2 to 80 characters).' });
    }
    if (!EMAIL_RE.test(cleanEmail)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Use a password with at least 8 characters.' });
    }
    if (stmts.userByEmail.get(cleanEmail)) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }
    const info = stmts.insertUser.run({
      name: cleanName,
      email: cleanEmail,
      password_hash: bcrypt.hashSync(password, 10),
      created_at: now(),
    });
    const user = stmts.userById.get(info.lastInsertRowid);
    audit({ actorId: user.id, action: 'admin.register' });
    res.status(201).json({ token: signSession(user), user: publicUser(user) });
  });

  app.post(`${V1}/auth/login`, (req, res) => {
    const { email, password } = req.body || {};
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!rateLimit(`login:${req.ip}`, 15, 60_000)) return res.status(429).json({ error: 'Too many sign-in tries. Wait a minute.' });
    const user = stmts.userByEmail.get(cleanEmail);
    if (!user || !user.password_hash || typeof password !== 'string' || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    if (user.role !== 'admin' || user.disabled_at) {
      return res.status(403).json({ error: 'This account cannot use the dashboard.' });
    }
    audit({ actorId: user.id, action: 'admin.login' });
    res.json({ token: signSession(user), user: publicUser(user) });
  });

  app.post(`${V1}/auth/logout`, requireAdmin, (req, res) => {
    audit({ actorId: req.user.id, action: 'admin.logout' });
    res.json({ ok: true });
  });

  app.get(`${V1}/me`, requireAdmin, (req, res) => {
    res.json({ user: publicUser(req.user) });
  });

  // ---------- enrollment (admin side) ----------

  app.post(`${V1}/devices/enroll-codes`, requireAdmin, (req, res) => {
    if (!rateLimit(`enroll-code:${req.user.id}`, 10, 60_000)) {
      return res.status(429).json({ error: 'Too many codes. Wait a minute.' });
    }
    const t = now();
    const desiredName = cleanText(req.body?.deviceName, 80);
    stmts.invalidateCodes.run(t, req.user.id);
    let code = null;
    for (let i = 0; i < 20; i += 1) {
      const candidate = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      if (stmts.codeGet.get(candidate)) continue;
      code = candidate;
      break;
    }
    if (!code) return res.status(503).json({ error: 'Could not create a code. Try again.' });
    stmts.insertCode.run(code, req.user.id, desiredName, t + ENROLL_CODE_TTL_MS, t);
    audit({ actorId: req.user.id, action: 'enroll_code.create', metadata: { deviceName: desiredName } });
    res.status(201).json({ code, expiresAt: iso(t + ENROLL_CODE_TTL_MS) });
  });

  // ---------- enrollment (device side) ----------

  app.post(`${V1}/devices/enroll`, (req, res) => {
    if (!rateLimit(`enroll:${req.ip}`, 20, 60_000)) {
      return res.status(429).json({ error: 'Too many tries. Wait a minute.' });
    }
    const { code, deviceName, model, manufacturer, androidVersion, appVersion, publicKey } = req.body || {};
    const cleanCode = typeof code === 'string' ? code.trim() : '';
    if (!/^\d{6}$/.test(cleanCode)) return res.status(400).json({ error: 'Enter the 6-digit code from the dashboard.' });
    const t = now();
    const row = stmts.codeGet.get(cleanCode);
    if (!row || row.used_at || row.expires_at <= t) {
      return res.status(404).json({ error: 'This code is wrong or has expired. Ask the admin for a new code.' });
    }
    const owner = stmts.userById.get(row.owner_id);
    if (!owner || owner.disabled_at) return res.status(404).json({ error: 'This code is wrong or has expired.' });
    if (publicKey !== undefined && (typeof publicKey !== 'string' || publicKey.length > 4096)) {
      return res.status(400).json({ error: 'publicKey must be a string.' });
    }
    const consumed = stmts.consumeCode.run(t, cleanCode);
    if (consumed.changes !== 1) {
      return res.status(409).json({ error: 'This code was already used.' });
    }
    const deviceId = crypto.randomUUID();
    const fallbackName = cleanText(row.device_name, 80) || cleanText(model, 80) || 'Android device';
    stmts.insertDevice.run({
      id: deviceId,
      owner_id: owner.id,
      device_name: cleanText(deviceName, 80) || fallbackName,
      model: cleanText(model, 80),
      manufacturer: cleanText(manufacturer, 80),
      android_version: cleanText(androidVersion, 40),
      app_version: cleanText(appVersion, 40),
      enrolled_at: t,
    });
    const credId = crypto.randomUUID();
    stmts.insertCredential.run(credId, deviceId, typeof publicKey === 'string' ? publicKey : null, t);
    const device = stmts.deviceById.get(deviceId);
    const cred = stmts.credentialById.get(credId);
    stmts.touchSeen.run(t, deviceId);
    audit({ actorId: `device:${deviceId}`, deviceId, action: 'device.enroll', metadata: { name: device.device_name } });
    pushAdmin(owner.id, deviceId);
    res.status(201).json({
      deviceId,
      deviceToken: signDevice(device, cred),
      device: deviceSnapshot(stmts.deviceById.get(deviceId)),
    });
  });

  // ---------- admin: device registry ----------

  app.get(`${V1}/devices`, requireAdmin, (req, res) => {
    const devices = stmts.devicesByOwner.all(req.user.id).map(deviceSnapshot);
    res.json({ devices });
  });

  app.get(`${V1}/devices/:deviceId`, requireAdmin, ownDevice, (req, res) => {
    res.json({
      device: deviceSnapshot(stmts.deviceById.get(req.deviceRow.id)),
      commands: stmts.recentCommands.all(req.deviceRow.id, 15).map(commandOut),
      supportSessions: stmts.recentSessions.all(req.deviceRow.id, 10).map(sessionOut),
    });
  });

  app.patch(`${V1}/devices/:deviceId`, requireAdmin, ownDevice, (req, res) => {
    const { deviceName, status } = req.body || {};
    const d = req.deviceRow;
    let changed = false;
    if (deviceName !== undefined) {
      const clean = cleanText(deviceName, 80);
      if (!clean) return res.status(400).json({ error: 'Enter a device name (1 to 80 characters).' });
      stmts.setDeviceName.run(clean, d.id);
      audit({ actorId: req.user.id, deviceId: d.id, action: 'device.rename', metadata: { from: d.device_name, to: clean } });
      changed = true;
    }
    if (status !== undefined) {
      if (status !== 'active' && status !== 'suspended') {
        return res.status(400).json({ error: 'Status can be active or suspended. Use revoke for removal.' });
      }
      if (d.status === 'revoked') return res.status(409).json({ error: 'A revoked device cannot be changed.' });
      stmts.setDeviceStatus.run(status, status === 'suspended' ? null : d.revoked_at, d.id);
      audit({ actorId: req.user.id, deviceId: d.id, action: status === 'suspended' ? 'device.suspend' : 'device.resume' });
      changed = true;
    }
    if (!changed) return res.status(400).json({ error: 'Send deviceName or status.' });
    if (status === 'suspended') app.locals.realtime?.disconnectDevice?.(d.id, 4003, 'device suspended');
    pushAdmin(d.owner_id, d.id);
    res.json({ device: deviceSnapshot(stmts.deviceById.get(d.id)) });
  });

  app.post(`${V1}/devices/:deviceId/revoke`, requireAdmin, ownDevice, (req, res) => {
    const d = req.deviceRow;
    const t = now();
    stmts.setDeviceStatus.run('revoked', t, d.id);
    stmts.revokeCredentials.run(t, d.id);
    // Close any open support session for the revoked device.
    const open = stmts.openSessionForDevice.get(d.id);
    if (open) {
      stmts.setSessionStatus.run({ id: open.id, status: 'ended', consented_at: null, started_at: null, ended_at: t, end_reason: 'device_revoked', expires_at: null });
      app.locals.closeSupportSession?.(open.id);
    }
    audit({ actorId: req.user.id, deviceId: d.id, action: 'device.revoke' });
    app.locals.realtime?.disconnectDevice?.(d.id, 4001, 'device revoked');
    pushAdmin(d.owner_id, d.id);
    res.json({ ok: true, device: deviceSnapshot(stmts.deviceById.get(d.id)) });
  });

  app.delete(`${V1}/devices/:deviceId`, requireAdmin, ownDevice, (req, res) => {
    const d = req.deviceRow;
    audit({ actorId: req.user.id, deviceId: d.id, action: 'device.delete', metadata: { name: d.device_name } });
    stmts.deleteDevice.run(d.id);
    app.locals.realtime?.disconnectDevice?.(d.id, 4001, 'device deleted');
    pushAdmin(d.owner_id, null);
    res.json({ ok: true });
  });

  // ---------- admin: location history and metrics ----------

  app.get(`${V1}/devices/:deviceId/locations`, requireAdmin, ownDevice, (req, res) => {
    const d = req.deviceRow;
    const t = now();
    const from = req.query.from ? toMs(req.query.from) : t - 24 * 60 * 60 * 1000;
    const to = req.query.to ? toMs(req.query.to) : t;
    if (from == null || to == null || from > to) return res.status(400).json({ error: 'Use a valid from and to range.' });
    if (to - from > 366 * 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'Date range is too large.' });
    let limit = req.query.limit == null ? 200 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: 'limit must be a positive integer.' });
    limit = Math.min(limit, 1000);
    const rows = stmts.locationsRange.all(d.id, from, to, limit);
    res.json({
      deviceId: d.id,
      from: iso(from),
      to: iso(to),
      limit,
      locations: rows.map(locationOut),
    });
  });

  app.get(`${V1}/devices/:deviceId/metrics`, requireAdmin, ownDevice, (req, res) => {
    let limit = req.query.limit == null ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: 'limit must be a positive integer.' });
    limit = Math.min(limit, 200);
    res.json({ deviceId: req.deviceRow.id, metrics: stmts.metricsList.all(req.deviceRow.id, limit).map(metricOut) });
  });

  // ---------- admin: commands ----------

  app.post(`${V1}/devices/:deviceId/commands`, requireAdmin, ownDevice, (req, res) => {
    const d = req.deviceRow;
    const { commandType, expiresAt, payload } = req.body || {};
    if (!ALLOWED_COMMANDS.includes(commandType)) {
      return res.status(400).json({
        error: `Command is not allowed. Allowed commands: ${ALLOWED_COMMANDS.join(', ')}.`,
      });
    }
    if (d.status === 'revoked') return res.status(409).json({ error: 'This device is revoked.' });
    if (d.status === 'suspended') return res.status(409).json({ error: 'This device is suspended.' });
    if (!rateLimit(`command:${req.user.id}:${d.id}`, 20, 60_000)) {
      return res.status(429).json({ error: 'Too many commands. Wait a minute.' });
    }
    const t = now();
    let exp = t + COMMAND_TTL_MS;
    if (expiresAt !== undefined) {
      const parsed = toMs(expiresAt);
      if (parsed == null) return res.status(400).json({ error: 'expiresAt must be an ISO-8601 time.' });
      if (parsed <= t) return res.status(400).json({ error: 'expiresAt must be in the future.' });
      if (parsed > t + MAX_COMMAND_TTL_MS) return res.status(400).json({ error: 'expiresAt is too far in the future.' });
      exp = parsed;
    }
    let cleanPayload = {};
    if (payload !== undefined) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return res.status(400).json({ error: 'payload must be an object.' });
      }
      if (Object.keys(payload).length > 0) {
        return res.status(400).json({ error: 'This command takes an empty payload.' });
      }
      cleanPayload = {};
    }

    if (commandType === 'revoke_device') {
      // Revocation takes effect at once on the server; the device is locked out on its next request.
      stmts.setDeviceStatus.run('revoked', t, d.id);
      stmts.revokeCredentials.run(t, d.id);
      const id = crypto.randomUUID();
      stmts.insertCommand.run({
        id,
        device_id: d.id,
        actor_id: req.user.id,
        command_type: commandType,
        payload: JSON.stringify(cleanPayload),
        created_at: t,
        expires_at: exp,
      });
      stmts.finishCommand.run({
        id,
        status: 'completed',
        completed_at: t,
        result_code: 'revoked',
        result: JSON.stringify({ note: 'Device credential revoked by admin.' }),
      });
      audit({ actorId: req.user.id, deviceId: d.id, action: 'device.revoke', metadata: { via: 'command' } });
      app.locals.realtime?.disconnectDevice?.(d.id, 4001, 'device revoked');
      pushAdmin(d.owner_id, d.id);
      return res.status(201).json({ command: commandOut(stmts.commandById.get(id)) });
    }

    const id = crypto.randomUUID();
    stmts.insertCommand.run({
      id,
      device_id: d.id,
      actor_id: req.user.id,
      command_type: commandType,
      payload: JSON.stringify(cleanPayload),
      created_at: t,
      expires_at: exp,
    });
    audit({ actorId: req.user.id, deviceId: d.id, action: 'command.create', metadata: { commandType, commandId: id } });
    app.locals.realtime?.pushCommands?.(d.id);
    pushAdmin(d.owner_id, d.id);
    res.status(201).json({ command: commandOut(stmts.commandById.get(id)) });
  });

  // ---------- device routes: telemetry and identity ----------

  app.get(`${V1}/device/me`, requireDevice, (req, res) => {
    res.json(snapshotDeviceMeFor(req.device.id));
  });

  app.post(`${V1}/device/sharing`, requireDevice, (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Send enabled: true or false.' });
    stmts.setSharing.run(enabled ? 1 : 0, req.device.id);
    if (!enabled) stmts.clearLocations.run(req.device.id);
    audit({
      actorId: `device:${req.device.id}`,
      deviceId: req.device.id,
      action: enabled ? 'device.sharing_on' : 'device.sharing_off',
    });
    app.locals.realtime?.pushMe?.(req.device.id);
    pushAdmin(req.device.owner_id, req.device.id);
    res.json({ sharingEnabled: enabled });
  });

  app.post(`${V1}/devices/:deviceId/heartbeat`, requireDevice, (req, res) => {
    const d = req.device;
    const t = now();
    const body = req.body || {};
    if (body.recordedAt !== undefined) {
      const rec = toMs(body.recordedAt);
      if (rec == null || rec > t + 60_000) return res.status(400).json({ error: 'recordedAt is not valid.' });
    }
    let battery = null;
    if (body.batteryPercent !== undefined && body.batteryPercent !== null) {
      if (typeof body.batteryPercent !== 'number' || !Number.isFinite(body.batteryPercent) || body.batteryPercent < 0 || body.batteryPercent > 100) {
        return res.status(400).json({ error: 'batteryPercent must be a number from 0 to 100.' });
      }
      battery = Math.round(body.batteryPercent);
    }
    const isCharging = typeof body.isCharging === 'boolean' ? (body.isCharging ? 1 : 0) : null;
    const network = cleanText(body.networkState, 20);
    let permissions = null;
    if (body.permissions && typeof body.permissions === 'object' && !Array.isArray(body.permissions)) {
      const pick = {};
      for (const k of ['location', 'backgroundLocation', 'notifications']) {
        if (typeof body.permissions[k] === 'string' && body.permissions[k].length <= 30) pick[k] = body.permissions[k];
      }
      permissions = JSON.stringify(pick);
    }
    stmts.updateDeviceHeartbeat.run({
      id: d.id,
      last_seen_at: t,
      app_version: cleanText(body.appVersion, 40),
      android_version: cleanText(body.androidVersion, 40),
      model: cleanText(body.model, 80),
      manufacturer: cleanText(body.manufacturer, 80),
      permissions,
    });
    stmts.insertMetric.run(d.id, battery, isCharging, network, t, t);
    pushAdmin(d.owner_id, d.id);
    res.json({ ok: true, receivedAt: iso(t) });
  });

  app.post(`${V1}/devices/:deviceId/locations`, requireDevice, (req, res) => {
    const d = req.device;
    if (!d.sharing_enabled) {
      return res.status(409).json({ error: 'Location sharing is off on this phone. Turn it on in the app first.' });
    }
    const { latitude, longitude, accuracyMeters, recordedAt, source } = req.body || {};
    if (
      typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    ) {
      return res.status(400).json({ error: 'Send a valid latitude and longitude.' });
    }
    const t = now();
    let acc = null;
    if (accuracyMeters !== undefined && accuracyMeters !== null) {
      if (typeof accuracyMeters !== 'number' || !Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
        return res.status(400).json({ error: 'accuracyMeters must be a positive number.' });
      }
      acc = accuracyMeters;
    }
    let rec = t;
    if (recordedAt !== undefined) {
      const parsed = toMs(recordedAt);
      if (parsed == null || parsed > t + 60_000 || parsed <= 0) {
        return res.status(400).json({ error: 'recordedAt is not valid.' });
      }
      rec = parsed;
    }
    const src = cleanText(source, 40) || 'device';
    stmts.insertLocation.run(d.id, latitude, longitude, acc, rec, t, src);
    stmts.touchSeen.run(t, d.id);
    audit({ actorId: `device:${d.id}`, deviceId: d.id, action: 'location.report', metadata: { source: src } });
    pushAdmin(d.owner_id, d.id);
    res.status(201).json({ ok: true, receivedAt: iso(t) });
  });

  // ---------- device routes: command queue ----------

  app.get(`${V1}/devices/:deviceId/commands/next`, requireDevice, (req, res) => {
    res.json({ commands: takePendingCommandsFor(req.device.id) });
  });

  app.post(`${V1}/commands/:commandId/ack`, requireDevice, (req, res) => {
    const cmd = stmts.commandById.get(req.params.commandId);
    if (!cmd || cmd.device_id !== req.device.id) return res.status(404).json({ error: 'Command not found.' });
    if (cmd.status === 'expired') return res.status(409).json({ error: 'Command expired.' });
    if (cmd.expires_at <= now()) {
      stmts.expireCommands.run(now(), now());
      return res.status(409).json({ error: 'Command expired.' });
    }
    stmts.ackCommand.run(now(), cmd.id);
    const ackDev = stmts.deviceById.get(cmd.device_id);
    pushAdmin(ackDev?.owner_id, cmd.device_id);
    res.json({ command: commandOut(stmts.commandById.get(cmd.id)) });
  });

  app.post(`${V1}/commands/:commandId/result`, requireDevice, (req, res) => {
    const cmd = stmts.commandById.get(req.params.commandId);
    if (!cmd || cmd.device_id !== req.device.id) return res.status(404).json({ error: 'Command not found.' });
    if (cmd.status === 'expired') return res.status(409).json({ error: 'Command expired.' });
    const { ok, resultCode, result } = req.body || {};
    if (typeof ok !== 'boolean') return res.status(400).json({ error: 'Send ok: true or false.' });
    const code = cleanText(resultCode, 60) || (ok ? 'ok' : 'failed');
    let resultJson = null;
    if (result !== undefined) {
      if (result !== null && (typeof result !== 'object' || Array.isArray(result))) {
        return res.status(400).json({ error: 'result must be an object.' });
      }
      const text = JSON.stringify(result || {});
      if (text.length > 4000) return res.status(400).json({ error: 'result is too large.' });
      resultJson = text;
    }
    stmts.finishCommand.run({
      id: cmd.id,
      status: ok ? 'completed' : 'failed',
      completed_at: now(),
      result_code: code,
      result: resultJson,
    });
    audit({
      actorId: `device:${req.device.id}`,
      deviceId: req.device.id,
      action: 'command.result',
      outcome: ok ? 'ok' : 'failed',
      metadata: { commandType: cmd.command_type, commandId: cmd.id, resultCode: code },
    });
    const resultDev = stmts.deviceById.get(cmd.device_id);
    pushAdmin(resultDev?.owner_id, cmd.device_id);
    res.json({ command: commandOut(stmts.commandById.get(cmd.id)) });
  });

  // ---------- support sessions ----------

  app.post(`${V1}/devices/:deviceId/support-sessions`, requireAdmin, ownDevice, (req, res) => {
    const d = req.deviceRow;
    if (d.status === 'revoked') return res.status(409).json({ error: 'This device is revoked.' });
    if (d.status === 'suspended') return res.status(409).json({ error: 'This device is suspended.' });
    sweep();
    if (!rateLimit(`support:${req.user.id}:${d.id}`, 10, 60_000)) {
      return res.status(429).json({ error: 'Too many support requests. Wait a minute.' });
    }
    const open = stmts.openSessionForDevice.get(d.id);
    if (open) return res.status(409).json({ error: 'This device already has an open support session.' });
    const id = crypto.randomUUID();
    const t = now();
    stmts.insertSession.run(id, d.id, req.user.id, t, t + SUPPORT_REQUEST_TTL_MS);
    audit({ actorId: req.user.id, deviceId: d.id, action: 'support.request', metadata: { sessionId: id } });
    app.locals.realtime?.pushMe?.(d.id);
    pushAdmin(d.owner_id, d.id);
    res.status(201).json({ session: sessionOut(stmts.sessionById.get(id)) });
  });

  app.post(`${V1}/support-sessions/:sessionId/consent`, requireDevice, (req, res) => {
    sweep();
    const s = stmts.sessionById.get(req.params.sessionId);
    if (!s || s.device_id !== req.device.id) return res.status(404).json({ error: 'Support session not found.' });
    const { approved } = req.body || {};
    if (typeof approved !== 'boolean') return res.status(400).json({ error: 'Send approved: true or false.' });
    const t = now();
    if (s.status !== 'pending') return res.status(409).json({ error: `Session is ${s.status}.` });
    if (s.expires_at <= t) {
      stmts.setSessionStatus.run({ id: s.id, status: 'expired', consented_at: null, started_at: null, ended_at: t, end_reason: 'expired', expires_at: null });
      return res.status(409).json({ error: 'Support request expired.' });
    }
    if (approved) {
      stmts.setSessionStatus.run({
        id: s.id,
        status: 'active',
        consented_at: t,
        started_at: t,
        ended_at: null,
        end_reason: null,
        expires_at: t + SUPPORT_SESSION_TTL_MS,
      });
    } else {
      stmts.setSessionStatus.run({
        id: s.id,
        status: 'declined',
        consented_at: t,
        started_at: null,
        ended_at: t,
        end_reason: 'declined_by_device',
        expires_at: null,
      });
    }
    audit({
      actorId: `device:${req.device.id}`,
      deviceId: req.device.id,
      action: approved ? 'support.consent' : 'support.decline',
      metadata: { sessionId: s.id },
    });
    app.locals.realtime?.pushMe?.(req.device.id);
    pushAdmin(req.device.owner_id, req.device.id);
    res.json({ session: sessionOut(stmts.sessionById.get(s.id)) });
  });

  app.post(`${V1}/support-sessions/:sessionId/stop`, (req, res) => {
    // Admin or the target device can stop; the call is idempotent.
    const s = stmts.sessionById.get(req.params.sessionId);
    if (!s) return res.status(404).json({ error: 'Support session not found.' });
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Sign in first.' });
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret);
    } catch {
      return res.status(401).json({ error: 'Session expired.' });
    }
    let actorType;
    if (payload.typ === 'session') {
      const user = stmts.userById.get(payload.sub);
      const device = stmts.deviceById.get(s.device_id);
      if (!user || user.role !== 'admin' || !device || device.owner_id !== user.id) {
        return res.status(404).json({ error: 'Support session not found.' });
      }
      actorType = `admin:${user.id}`;
    } else if (payload.typ === 'device') {
      const cred = stmts.credentialById.get(payload.credId);
      if (payload.sub !== s.device_id || !cred || cred.revoked_at) {
        return res.status(403).json({ error: 'This device cannot stop this session.' });
      }
      actorType = `device:${payload.sub}`;
    } else {
      return res.status(401).json({ error: 'Not authorized.' });
    }
    if (s.status === 'ended' || s.status === 'declined' || s.status === 'expired') {
      return res.json({ session: sessionOut(s) });
    }
    const t = now();
    stmts.setSessionStatus.run({
      id: s.id,
      status: 'ended',
      consented_at: null,
      started_at: null,
      ended_at: t,
      end_reason: payload.typ === 'session' ? 'stopped_by_admin' : 'stopped_by_device',
      expires_at: null,
    });
    audit({ actorId: actorType, deviceId: s.device_id, action: 'support.stop', metadata: { sessionId: s.id } });
    app.locals.closeSupportSession?.(s.id);
    app.locals.realtime?.pushMe?.(s.device_id);
    const stopDev = stmts.deviceById.get(s.device_id);
    pushAdmin(stopDev?.owner_id, s.device_id);
    res.json({ session: sessionOut(stmts.sessionById.get(s.id)) });
  });

  // ---------- files (authorized backup) ----------

  app.post(`${V1}/devices/:deviceId/file-uploads`, requireDevice, (req, res) => {
    const { originalName, mimeType, sizeBytes, checksum } = req.body || {};
    const name = cleanText(originalName, 200);
    if (!name) return res.status(400).json({ error: 'Send originalName.' });
    if (typeof mimeType !== 'string' || !ALLOWED_MIME.some((re) => re.test(mimeType))) {
      return res.status(400).json({ error: 'This file type is not allowed.' });
    }
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: `sizeBytes must be from 1 to ${MAX_UPLOAD_BYTES}.` });
    }
    if (checksum !== undefined && checksum !== null && (typeof checksum !== 'string' || checksum.length > 128)) {
      return res.status(400).json({ error: 'checksum must be a short string.' });
    }
    if (!rateLimit(`upload:${req.device.id}`, 30, 60_000)) return res.status(429).json({ error: 'Too many uploads. Wait a minute.' });
    const id = crypto.randomUUID();
    const t = now();
    stmts.insertUpload.run(id, req.device.id, path.basename(name), mimeType, sizeBytes, checksum || null, t + UPLOAD_TTL_MS, t);
    res.status(201).json({ uploadId: id, expiresAt: iso(t + UPLOAD_TTL_MS) });
  });

  // Larger body limit is applied for this path in the JSON middleware above.
  app.put(`${V1}/file-uploads/:uploadId`, requireDevice, (req, res) => {
    const upload = stmts.uploadById.get(req.params.uploadId);
    const t = now();
    if (!upload || upload.device_id !== req.device.id) return res.status(404).json({ error: 'Upload not found.' });
    if (upload.used_at) return res.status(409).json({ error: 'Upload was already used.' });
    if (upload.expires_at <= t) return res.status(409).json({ error: 'Upload authorization expired.' });
    const content = req.body?.contentBase64;
    if (typeof content !== 'string' || !content) return res.status(400).json({ error: 'Send contentBase64.' });
    let buf;
    try {
      buf = Buffer.from(content, 'base64');
    } catch {
      return res.status(400).json({ error: 'contentBase64 is not valid.' });
    }
    if (!buf.length || buf.length > MAX_UPLOAD_BYTES) return res.status(400).json({ error: 'File is empty or too large.' });
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    if (upload.checksum && upload.checksum !== digest) return res.status(400).json({ error: 'Checksum does not match.' });
    const consumed = stmts.consumeUpload.run(t, upload.id);
    if (consumed.changes !== 1) return res.status(409).json({ error: 'Upload was already used.' });
    fs.mkdirSync(storageDir, { recursive: true });
    const objectKey = crypto.randomUUID();
    fs.writeFileSync(path.join(storageDir, objectKey), buf, { mode: 0o600 });
    const assetId = crypto.randomUUID();
    stmts.insertAsset.run(assetId, req.device.id, `device:${req.device.id}`, objectKey, upload.original_name, upload.mime_type, buf.length, digest, t);
    audit({ actorId: `device:${req.device.id}`, deviceId: req.device.id, action: 'file.upload', metadata: { fileId: assetId, mimeType: upload.mime_type, sizeBytes: buf.length } });
    pushAdmin(req.device.owner_id, req.device.id);
    res.status(201).json({ file: fileOut(stmts.fileById.get(assetId)) });
  });

  app.get(`${V1}/devices/:deviceId/files`, requireAdmin, ownDevice, (req, res) => {
    res.json({ deviceId: req.deviceRow.id, files: stmts.filesByDevice.all(req.deviceRow.id, 100).map(fileOut) });
  });

  app.get(`${V1}/files/:fileId/download`, requireAdmin, (req, res) => {
    const f = stmts.fileById.get(req.params.fileId);
    if (!f || f.deleted_at) return res.status(404).json({ error: 'File not found.' });
    const device = stmts.deviceById.get(f.device_id);
    if (!device || device.owner_id !== req.user.id) return res.status(404).json({ error: 'File not found.' });
    const full = path.join(storageDir, path.basename(f.object_key));
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'File content is missing.' });
    res.setHeader('Content-Type', f.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${f.original_name.replace(/[^\w.\- ]/g, '_')}"`);
    res.sendFile(full);
  });

  app.delete(`${V1}/files/:fileId`, requireAdmin, (req, res) => {
    const f = stmts.fileById.get(req.params.fileId);
    if (!f || f.deleted_at) return res.status(404).json({ error: 'File not found.' });
    const device = stmts.deviceById.get(f.device_id);
    if (!device || device.owner_id !== req.user.id) return res.status(404).json({ error: 'File not found.' });
    stmts.softDeleteFile.run(now(), f.id);
    try {
      fs.rmSync(path.join(storageDir, path.basename(f.object_key)), { force: true });
    } catch {
      // metadata delete still counts
    }
    audit({ actorId: req.user.id, deviceId: f.device_id, action: 'file.delete', metadata: { fileId: f.id } });
    pushAdmin(device.owner_id, f.device_id);
    res.json({ ok: true });
  });

  // ---------- audit ----------

  app.get(`${V1}/audit-events`, requireAdmin, (req, res) => {
    const t = now();
    const from = req.query.from ? toMs(req.query.from) : t - 7 * 24 * 60 * 60 * 1000;
    const to = req.query.to ? toMs(req.query.to) : t;
    if (from == null || to == null || from > to) return res.status(400).json({ error: 'Use a valid from and to range.' });
    let limit = req.query.limit == null ? 100 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: 'limit must be a positive integer.' });
    limit = Math.min(limit, 500);
    const deviceId = typeof req.query.deviceId === 'string' && req.query.deviceId ? req.query.deviceId : null;
    let rows;
    if (deviceId) {
      const device = stmts.deviceById.get(deviceId);
      if (!device || device.owner_id !== req.user.id) return res.status(404).json({ error: 'Device not found.' });
      rows = stmts.auditListByDevice.all(deviceId, from, to, limit);
    } else {
      // Only events for this admin's own devices or own actions.
      const owned = new Set(stmts.devicesByOwner.all(req.user.id).map((d) => d.id));
      rows = stmts.auditList
        .all(from, to, 500)
        .filter((a) => (a.device_id ? owned.has(a.device_id) : a.actor_id === String(req.user.id)))
        .slice(0, limit);
    }
    res.json({ from: iso(from), to: iso(to), limit, events: rows.map(auditOut) });
  });

  // ---------- overview + 5-minute reminder schedule ----------

  app.get(`${V1}/admin/overview`, requireAdmin, (req, res) => {
    res.json(snapshotOverviewFor(req.user.id));
  });

  app.get(`${V1}/admin/reminders`, requireAdmin, (req, res) => {
    const r = stmts.latestReminder.get(req.user.id);
    res.json({ latest: r ? { id: r.id, createdAt: iso(r.created_at), ...JSON.parse(r.payload) } : null });
  });

  function runScheduleOnce() {
    const ts = now();
    const created = [];
    for (const admin of stmts.allAdmins.all()) {
      const devices = stmts.devicesByOwner.all(admin.id).map(deviceSnapshot);
      const payload = {
        summary: {
          total: devices.length,
          live: devices.filter((d) => d.status === 'live').length,
          stale: devices.filter((d) => d.status === 'stale').length,
          waiting: devices.filter((d) => d.status === 'waiting').length,
          paused: devices.filter((d) => d.status === 'paused').length,
          offline: devices.filter((d) => !d.online && d.status !== 'revoked').length,
        },
        devices: devices.map((d) => ({
          id: d.id,
          name: d.name,
          status: d.status,
          online: d.online,
          lastSeenAt: d.lastSeenAt,
          location: d.location,
        })),
      };
      const info = stmts.insertReminder.run(admin.id, ts, JSON.stringify(payload));
      stmts.trimReminders.run(admin.id, admin.id);
      created.push({ id: info.lastInsertRowid, adminId: admin.id });
    }
    state.lastScheduleAt = ts;
    state.nextScheduleAt = ts + scheduleMs;
    // Push the new reminder to connected dashboards right away (no polling).
    for (const c of created) app.locals.realtime?.pushOverview?.(c.adminId, { reason: 'reminder' });
    return created;
  }

  let timer = null;
  if (runTimer) {
    runScheduleOnce();
    timer = setInterval(runScheduleOnce, scheduleMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  app.locals.runScheduleOnce = runScheduleOnce;
  app.locals.stopScheduler = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body is too large.' });
    }
    if (err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Request body is not valid JSON.' });
    }
    console.error('Unhandled error', err);
    res.status(500).json({ error: 'Server error.' });
  });

  return app;
}
