import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { getUpgradeHub, rejectUpgrade } from './upgradeHub.js';

const MAX_MESSAGE_BYTES = 16 * 1024;
// Server-side reconcile: expires stale commands/sessions and pushes time-based state changes
// (online/offline, stale, expiry) to connected clients. Clients do not poll.
export const RECONCILE_MS = 15_000;

function overviewDigest(o) {
  return JSON.stringify({ devices: o.devices, reminderId: o.latestReminder?.id ?? null });
}

/**
 * Realtime WebSocket channels for the dashboard and the phone.
 * - /api/v1/realtime/admin?token=ADMIN_JWT   -> { type: 'snapshot' | 'overview', ... }
 * - /api/v1/realtime/device?token=DEVICE_JWT -> { type: 'snapshot' | 'me' | 'commands', ... }
 * The server pushes state changes. Commands are sent to the phone as soon as they are queued.
 * Acks and results still use the normal HTTP routes so they are audited the same way.
 */
export function attachRealtime(server, { app, db, jwtSecret, now = () => Date.now() }) {
  const wss = new WebSocketServer({ noServer: true });
  const adminSockets = new Map(); // userId (string) -> Set<ws>
  const deviceSockets = new Map(); // deviceId -> Set<ws>
  const lastAdminDigest = new Map(); // userId (string) -> digest
  const lastMeDigest = new Map(); // deviceId -> digest

  const stmt = {
    user: db.prepare('SELECT * FROM users WHERE id = ?'),
    device: db.prepare('SELECT * FROM devices WHERE id = ?'),
    credential: db.prepare('SELECT * FROM device_credentials WHERE id = ?'),
  };

  function send(ws, message) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }

  function addSocket(map, key, ws) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(ws);
  }

  function removeSocket(map, key, ws) {
    const set = map.get(key);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) map.delete(key);
  }

  function authorizeAdmin(token) {
    if (!token) return { error: 'Missing token.', status: 401 };
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret);
    } catch {
      return { error: 'Token is not valid.', status: 401 };
    }
    if (payload.typ !== 'session') return { error: 'Use the admin session token here.', status: 401 };
    const user = stmt.user.get(payload.sub);
    if (!user || user.role !== 'admin' || user.disabled_at) {
      return { error: 'Admin is not authorized.', status: 401 };
    }
    return { userId: user.id };
  }

  function authorizeDevice(token) {
    if (!token) return { error: 'Missing token.', status: 401 };
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret);
    } catch {
      return { error: 'Token is not valid.', status: 401 };
    }
    if (payload.typ !== 'device') return { error: 'Use the device credential here.', status: 401 };
    const device = stmt.device.get(payload.sub);
    const cred = stmt.credential.get(payload.credId);
    if (!device || !cred || cred.device_id !== device.id || cred.revoked_at || device.status === 'revoked') {
      return { error: 'Device is not authorized.', status: 401 };
    }
    if (device.status === 'suspended') return { error: 'Device is suspended.', status: 403 };
    return { deviceId: device.id };
  }

  const realtime = {
    pushOverview(userId, info = {}) {
      const key = String(userId);
      const sockets = adminSockets.get(key);
      if (!sockets || sockets.size === 0) return;
      const overview = app.locals.snapshotOverview?.(Number(key));
      if (!overview) return;
      const digest = overviewDigest(overview);
      if (info.reason === 'tick' && lastAdminDigest.get(key) === digest) return;
      lastAdminDigest.set(key, digest);
      for (const ws of sockets) {
        send(ws, {
          type: 'overview',
          reason: info.reason || 'change',
          deviceId: info.deviceId || null,
          overview,
        });
      }
    },

    pushMe(deviceId) {
      const sockets = deviceSockets.get(deviceId);
      if (!sockets || sockets.size === 0) return;
      const me = app.locals.snapshotDeviceMe?.(deviceId);
      if (!me) return;
      const digest = JSON.stringify(me);
      if (lastMeDigest.get(deviceId) === digest) return;
      lastMeDigest.set(deviceId, digest);
      for (const ws of sockets) send(ws, { type: 'me', me });
    },

    pushCommands(deviceId) {
      const sockets = deviceSockets.get(deviceId);
      if (!sockets || sockets.size === 0) return;
      const commands = app.locals.takePendingCommands?.(deviceId) || [];
      if (!commands.length) return;
      for (const ws of sockets) send(ws, { type: 'commands', commands });
    },

    disconnectDevice(deviceId, code = 4001, reason = 'device disconnected') {
      const sockets = deviceSockets.get(deviceId);
      if (!sockets) return;
      deviceSockets.delete(deviceId);
      lastMeDigest.delete(deviceId);
      for (const ws of sockets) {
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    },

    disconnectAdmin(userId, code = 4001, reason = 'signed out') {
      const key = String(userId);
      const sockets = adminSockets.get(key);
      if (!sockets) return;
      adminSockets.delete(key);
      lastAdminDigest.delete(key);
      for (const ws of sockets) {
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    },
  };

  const hub = getUpgradeHub(server);

  hub.add(/^\/api\/v1\/realtime\/admin$/, (req, socket, head, url) => {
    const auth = authorizeAdmin(url.searchParams.get('token'));
    if (auth.error) {
      rejectUpgrade(socket, auth.status || 401, auth.status === 403 ? 'Forbidden' : 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const key = String(auth.userId);
      const overview = app.locals.snapshotOverview?.(auth.userId) || null;
      if (overview) lastAdminDigest.set(key, overviewDigest(overview));
      addSocket(adminSockets, key, ws);
      send(ws, { type: 'snapshot', overview, at: new Date(now()).toISOString() });
      ws.on('message', () => {
        // The dashboard only listens. Changes go through the REST API.
      });
      ws.on('close', () => removeSocket(adminSockets, key, ws));
      ws.on('error', () => {});
    });
  });

  hub.add(/^\/api\/v1\/realtime\/device$/, (req, socket, head, url) => {
    const auth = authorizeDevice(url.searchParams.get('token'));
    if (auth.error) {
      rejectUpgrade(socket, auth.status || 401, auth.status === 403 ? 'Forbidden' : 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const deviceId = auth.deviceId;
      const me = app.locals.snapshotDeviceMe?.(deviceId) || null;
      if (me) lastMeDigest.set(deviceId, JSON.stringify(me));
      addSocket(deviceSockets, deviceId, ws);
      const commands = app.locals.takePendingCommands?.(deviceId) || [];
      send(ws, { type: 'snapshot', me, commands, at: new Date(now()).toISOString() });
      ws.on('message', (raw) => {
        // The phone only listens here. Acks and results go through the REST API.
        if (raw.length > MAX_MESSAGE_BYTES) return;
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg?.type === 'ping') send(ws, { type: 'pong' });
      });
      ws.on('close', () => removeSocket(deviceSockets, deviceId, ws));
      ws.on('error', () => {});
    });
  });

  const timer = setInterval(() => {
    try {
      app.locals.sweep?.();
      for (const key of [...adminSockets.keys()]) {
        realtime.pushOverview(Number(key), { reason: 'tick' });
      }
      for (const deviceId of [...deviceSockets.keys()]) {
        realtime.pushMe(deviceId);
        realtime.pushCommands(deviceId);
      }
    } catch (err) {
      console.error('Realtime reconcile failed', err.message);
    }
  }, RECONCILE_MS);
  if (typeof timer.unref === 'function') timer.unref();

  function stop() {
    clearInterval(timer);
    for (const sockets of [...adminSockets.values(), ...deviceSockets.values()]) {
      for (const ws of sockets) {
        try {
          ws.close(1001, 'server shutting down');
        } catch {
          // ignore
        }
      }
    }
    adminSockets.clear();
    deviceSockets.clear();
  }

  if (app) app.locals.realtime = realtime;
  return { wss, realtime, stop };
}
