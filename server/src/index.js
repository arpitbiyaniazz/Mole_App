import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, DEFAULT_DATABASE_URL } from './db.js';
import { createApp, DEFAULT_SCHEDULE_MS } from './app.js';
import { attachSupportSignaling } from './signaling.js';
import { attachRealtime } from './realtime.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const filesDir = path.join(dataDir, 'files');
fs.mkdirSync(filesDir, { recursive: true });

// Keep the signing secret across restarts, but out of the database file.
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const file = path.join(dataDir, 'jwt-secret.txt');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

const PORT = Number(process.env.PORT || 4000);
// Use HOST=0.0.0.0 when phones on your local network must reach this server.
const HOST = process.env.HOST || '127.0.0.1';
const scheduleMs = Number(process.env.SCHEDULE_MS || DEFAULT_SCHEDULE_MS);

// PostgreSQL with PostGIS. Set DATABASE_URL to point at your database.
const db = openDb(process.env.DATABASE_URL || DEFAULT_DATABASE_URL);
const jwtSecret = loadSecret();
const app = createApp({ db, jwtSecret, scheduleMs, logRequests: true, filesDir });

const server = http.createServer(app);
// WebRTC signaling for support sessions (offer/answer/ICE relay only; media is peer-to-peer).
attachSupportSignaling(server, { app, db, jwtSecret });
// Realtime channels for the dashboard (device state) and the phone (state + commands).
attachRealtime(server, { app, db, jwtSecret });

server.listen(PORT, HOST, () => {
  console.log(`Device manager backend listening on http://${HOST}:${PORT}`);
  console.log(`Reminder schedule runs every ${Math.round(scheduleMs / 60000)} minute(s).`);
  console.log(`Support signaling is on ws://${HOST}:${PORT}/api/v1/support-sessions/:id/signaling`);
  console.log(`Realtime is on ws://${HOST}:${PORT}/api/v1/realtime/admin and ws://${HOST}:${PORT}/api/v1/realtime/device`);
});
