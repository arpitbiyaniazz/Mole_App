import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { getUpgradeHub, rejectUpgrade } from './upgradeHub.js';

const MAX_MESSAGE_BYTES = 64 * 1024;
const ALLOWED_TYPES = new Set(['offer', 'answer', 'ice', 'bye']);

// ICE servers for WebRTC. STUN is free; TURN is optional and comes from env.
export function iceServersFromEnv() {
  const list = [{ urls: (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()) }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  return list;
}

/**
 * WebRTC signaling for support sessions. The server only relays offer/answer/ICE
 * between the enrolled phone and the admin dashboard for an ACTIVE, consented
 * session. Media never passes through this server.
 */
export function attachSupportSignaling(server, { app, db, jwtSecret, now = () => Date.now(), iceServers = null }) {
  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map(); // sessionId -> Set<{ ws, role }>

  const stmt = {
    session: db.prepare('SELECT * FROM support_sessions WHERE id = ?'),
    device: db.prepare('SELECT * FROM devices WHERE id = ?'),
    credential: db.prepare('SELECT * FROM device_credentials WHERE id = ?'),
    user: db.prepare('SELECT * FROM users WHERE id = ?'),
  };

  function authorize(sessionId, token) {
    if (!token) return { error: 'Missing token.' };
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret);
    } catch {
      return { error: 'Token is not valid.' };
    }
    const session = stmt.session.get(sessionId);
    if (!session) return { error: 'Support session not found.' };
    if (session.status !== 'active' || session.expires_at <= now()) {
      return { error: 'Support session is not active.' };
    }
    const device = stmt.device.get(session.device_id);
    if (!device || device.status === 'revoked') return { error: 'Device is not authorized.' };
    if (payload.typ === 'device') {
      const cred = stmt.credential.get(payload.credId);
      if (payload.sub !== session.device_id || !cred || cred.revoked_at) {
        return { error: 'Device is not authorized for this session.' };
      }
      return { role: 'device' };
    }
    if (payload.typ === 'session') {
      const user = stmt.user.get(payload.sub);
      if (!user || user.role !== 'admin' || user.disabled_at || device.owner_id !== user.id) {
        return { error: 'Admin is not authorized for this session.' };
      }
      return { role: 'admin' };
    }
    return { error: 'Unknown token type.' };
  }

  function roomFor(sessionId) {
    let room = rooms.get(sessionId);
    if (!room) {
      room = new Set();
      rooms.set(sessionId, room);
    }
    return room;
  }

  function send(ws, message) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }

  function broadcast(sessionId, sender, message) {
    const room = rooms.get(sessionId);
    if (!room) return;
    for (const peer of room) {
      if (peer.ws !== sender) send(peer.ws, message);
    }
  }

  getUpgradeHub(server).add(/^\/api\/v1\/support-sessions\/([^/]+)\/signaling$/, (req, socket, head, url, match) => {
    const sessionId = decodeURIComponent(match[1]);
    const auth = authorize(sessionId, url.searchParams.get('token'));
    if (auth.error) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const room = roomFor(sessionId);
      if (auth.role === 'device') {
        const existing = [...room].find((p) => p.role === 'device');
        if (existing) {
          send(existing.ws, { type: 'replaced' });
          try {
            existing.ws.close(4002, 'replaced by a new phone connection');
          } catch {
            // ignore
          }
          room.delete(existing);
        }
      }
      if (room.size >= 4) {
        ws.close(4003, 'room is full');
        return;
      }
      // Tell the new peer who is already here, so both sides know a viewer/watcher exists.
      const existingRoles = [...room].map((p) => p.role);
      const peer = { ws, role: auth.role };
      room.add(peer);
      send(ws, { type: 'welcome', role: auth.role, sessionId, iceServers: iceServers || iceServersFromEnv() });
      for (const r of existingRoles) send(ws, { type: 'peer-joined', role: r });
      broadcast(sessionId, ws, { type: 'peer-joined', role: auth.role });

      ws.on('message', (raw) => {
        if (raw.length > MAX_MESSAGE_BYTES) return;
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!msg || !ALLOWED_TYPES.has(msg.type)) return;
        if (msg.type === 'offer' && auth.role !== 'device') return;
        if (msg.type === 'answer' && auth.role !== 'admin') return;
        const out = { type: msg.type, from: auth.role };
        if (msg.type === 'offer' || msg.type === 'answer') {
          if (typeof msg.sdp !== 'string' || msg.sdp.length > MAX_MESSAGE_BYTES) return;
          out.sdp = msg.sdp;
        }
        if (msg.type === 'ice') {
          if (!msg.candidate || typeof msg.candidate !== 'object') return;
          const c = msg.candidate;
          out.candidate = {
            candidate: typeof c.candidate === 'string' ? c.candidate.slice(0, 2000) : '',
            sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid.slice(0, 64) : null,
            sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : 0,
          };
        }
        broadcast(sessionId, ws, out);
      });

      ws.on('close', () => {
        room.delete(peer);
        if (room.size === 0) rooms.delete(sessionId);
        else broadcast(sessionId, ws, { type: 'peer-left', role: auth.role });
      });
      ws.on('error', () => {
        // close handler cleans up
      });
    });
  });

  // Close every signaling connection when a session ends, expires, or the device is revoked.
  function closeSupportSession(sessionId) {
    const room = rooms.get(sessionId);
    if (!room) return;
    rooms.delete(sessionId);
    for (const peer of room) {
      try {
        peer.ws.close(4001, 'support session ended');
      } catch {
        // ignore
      }
    }
  }

  if (app) app.locals.closeSupportSession = closeSupportSession;
  return { wss, closeSupportSession, rooms };
}
