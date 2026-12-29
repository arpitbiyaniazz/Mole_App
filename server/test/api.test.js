import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { openDb } from '../src/db.js';
import { createApp, ALLOWED_COMMANDS } from '../src/app.js';
import { attachSupportSignaling } from '../src/signaling.js';
import { attachRealtime } from '../src/realtime.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://localhost:5432/postgres';

async function startServer(options = {}) {
  // Each test gets its own schema so tests never share rows.
  const db = openDb(TEST_DB_URL, { schema: `mole_test_${crypto.randomBytes(4).toString('hex')}` });
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mole-test-'));
  const app = createApp({ db, jwtSecret: 'test-secret', runTimer: false, filesDir, ...options });
  const httpServer = http.createServer(app);
  const server = await new Promise((resolve) => {
    const s = httpServer.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const nowFn = options.now || (() => Date.now());
  attachSupportSignaling(server, { app, db, jwtSecret: 'test-secret', now: nowFn });
  const realtime = attachRealtime(server, { app, db, jwtSecret: 'test-secret', now: nowFn });
  const call = async (method, url, body, token) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, body: json };
  };
  return {
    db,
    app,
    server,
    base,
    call,
    filesDir,
    realtime,
    close: () =>
      new Promise((r) => {
        realtime.stop();
        server.close(() => {
          Promise.resolve(db.close())
            .catch(() => {})
            .finally(() => {
              fs.rmSync(filesDir, { recursive: true, force: true });
              r();
            });
        });
      }),
  };
}

async function setup(options = {}) {
  const ctx = await startServer(options);
  const admin = await ctx.call('POST', '/api/v1/auth/register', {
    name: 'Arpit', email: 'arpit@example.com', password: 'password123',
  });
  assert.equal(admin.status, 201);
  const token = admin.body.token;
  const code = await ctx.call('POST', '/api/v1/devices/enroll-codes', {}, token);
  assert.equal(code.status, 201);
  const enrolled = await ctx.call('POST', '/api/v1/devices/enroll', {
    code: code.body.code,
    deviceName: 'Arpit phone',
    model: 'Pixel 9',
    manufacturer: 'Google',
    androidVersion: '15',
    appVersion: '1.0.0',
    publicKey: 'device-public-key',
  });
  assert.equal(enrolled.status, 201);
  return {
    ctx,
    app: ctx.app,
    adminToken: token,
    deviceId: enrolled.body.deviceId,
    deviceToken: enrolled.body.deviceToken,
  };
}

test('device enrolls once with a one-time code and a reused code fails', async () => {
  const ctx = await startServer();
  try {
    const admin = await ctx.call('POST', '/api/v1/auth/register', {
      name: 'Arpit', email: 'arpit@example.com', password: 'password123',
    });
    const code = await ctx.call('POST', '/api/v1/devices/enroll-codes', { deviceName: 'Test phone' }, admin.body.token);
    assert.equal(code.status, 201);
    assert.match(code.body.code, /^\d{6}$/);
    assert.ok(Date.parse(code.body.expiresAt) > Date.now());

    const enroll = await ctx.call('POST', '/api/v1/devices/enroll', {
      code: code.body.code, model: 'Pixel 9', manufacturer: 'Google', androidVersion: '15', appVersion: '1.0.0',
    });
    assert.equal(enroll.status, 201);
    assert.equal(enroll.body.device.name, 'Test phone');
    assert.ok(enroll.body.deviceToken);

    const again = await ctx.call('POST', '/api/v1/devices/enroll', { code: code.body.code, model: 'Pixel 9' });
    assert.equal(again.status, 404);

    const list = await ctx.call('GET', '/api/v1/devices', undefined, admin.body.token);
    assert.equal(list.body.devices.length, 1);
    assert.equal(list.body.devices[0].model, 'Pixel 9');
    assert.equal(list.body.devices[0].status, 'paused');
  } finally {
    await ctx.close();
  }
});

test('expired enrollment code is rejected', async () => {
  let clock = 1_000_000;
  const ctx = await startServer({ now: () => clock });
  try {
    const admin = await ctx.call('POST', '/api/v1/auth/register', {
      name: 'Arpit', email: 'arpit@example.com', password: 'password123',
    });
    const code = await ctx.call('POST', '/api/v1/devices/enroll-codes', {}, admin.body.token);
    clock += 16 * 60 * 1000;
    const res = await ctx.call('POST', '/api/v1/devices/enroll', { code: code.body.code });
    assert.equal(res.status, 404);
  } finally {
    await ctx.close();
  }
});

test('device identity is separate from the admin session', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    assert.equal((await ctx.call('GET', '/api/v1/devices')).status, 401);
    assert.equal((await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, deviceToken)).status, 401);
    assert.equal((await ctx.call('GET', '/api/v1/device/me', undefined, adminToken)).status, 401);

    const me = await ctx.call('GET', '/api/v1/device/me', undefined, deviceToken);
    assert.equal(me.status, 200);
    assert.equal(me.body.device.name, 'Arpit phone');
    assert.equal(me.body.device.metrics, null);

    // A second admin cannot see the first admin's devices.
    const other = await ctx.call('POST', '/api/v1/auth/register', {
      name: 'Other', email: 'other@example.com', password: 'password123',
    });
    assert.equal((await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, other.body.token)).status, 404);
    assert.equal(
      (await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, { commandType: 'request_status' }, other.body.token)).status,
      404
    );
  } finally {
    await ctx.close();
  }
});

test('location is accepted only while sharing is on, and turning it off clears history', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const blocked = await ctx.call('POST', `/api/v1/devices/${deviceId}/locations`, { latitude: 28.6, longitude: 77.2 }, deviceToken);
    assert.equal(blocked.status, 409);

    const on = await ctx.call('POST', '/api/v1/device/sharing', { enabled: true }, deviceToken);
    assert.equal(on.status, 200);

    const bad = await ctx.call('POST', `/api/v1/devices/${deviceId}/locations`, { latitude: 999, longitude: 77.2 }, deviceToken);
    assert.equal(bad.status, 400);

    const wrongDevice = await ctx.call('POST', '/api/v1/devices/some-other-id/locations', { latitude: 28.6, longitude: 77.2 }, deviceToken);
    assert.equal(wrongDevice.status, 403);

    const sent = await ctx.call('POST', `/api/v1/devices/${deviceId}/locations`, {
      latitude: 28.6139, longitude: 77.209, accuracyMeters: 12.5, source: 'fused_location',
    }, deviceToken);
    assert.equal(sent.status, 201);

    let detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.status, 'live');
    assert.equal(detail.body.device.location.latitude, 28.6139);
    assert.ok(detail.body.device.location.recordedAt);

    // With PostGIS, every location row also stores a geography point in the spatial column.
    if (ctx.db.features.postgis) {
      const geo = ctx.db.prepare('SELECT ST_AsText(location) AS txt FROM location_history').get();
      assert.match(geo.txt, /POINT\(77\.209 28\.6139\)/);
    }

    const hist = await ctx.call('GET', `/api/v1/devices/${deviceId}/locations?limit=10`, undefined, adminToken);
    assert.equal(hist.status, 200);
    assert.equal(hist.body.locations.length, 1);

    const off = await ctx.call('POST', '/api/v1/device/sharing', { enabled: false }, deviceToken);
    assert.equal(off.status, 200);

    detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.status, 'paused');
    assert.equal(detail.body.device.location, null);
    const histAfter = await ctx.call('GET', `/api/v1/devices/${deviceId}/locations`, undefined, adminToken);
    assert.equal(histAfter.body.locations.length, 0);
  } finally {
    await ctx.close();
  }
});

test('location becomes stale and the device goes offline when silent', async () => {
  let clock = 5_000_000;
  const { ctx, adminToken, deviceId, deviceToken } = await setup({ now: () => clock });
  try {
    await ctx.call('POST', '/api/v1/device/sharing', { enabled: true }, deviceToken);
    await ctx.call('POST', `/api/v1/devices/${deviceId}/locations`, { latitude: 10, longitude: 20 }, deviceToken);
    await ctx.call('POST', `/api/v1/devices/${deviceId}/heartbeat`, { batteryPercent: 80, isCharging: false, networkState: 'wifi' }, deviceToken);

    let detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.status, 'live');
    assert.equal(detail.body.device.online, true);

    clock += 13 * 60 * 1000;
    detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.status, 'stale');
    assert.equal(detail.body.device.online, false);
    // Stale data is still shown, with its recorded timestamp.
    assert.equal(detail.body.device.location.latitude, 10);
    assert.ok(detail.body.device.location.recordedAt);
  } finally {
    await ctx.close();
  }
});

test('heartbeat stores device health metrics', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const hb = await ctx.call('POST', `/api/v1/devices/${deviceId}/heartbeat`, {
      appVersion: '1.0.1', androidVersion: '15', model: 'Pixel 9', batteryPercent: 82, isCharging: false,
      networkState: 'wifi', permissions: { location: 'granted', backgroundLocation: 'denied' },
    }, deviceToken);
    assert.equal(hb.status, 200);
    assert.equal((await ctx.call('POST', `/api/v1/devices/${deviceId}/heartbeat`, { batteryPercent: 120 }, deviceToken)).status, 400);

    const detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.metrics.batteryPercent, 82);
    assert.equal(detail.body.device.appVersion, '1.0.1');
    assert.equal(detail.body.device.permissions.location, 'granted');
    const metrics = await ctx.call('GET', `/api/v1/devices/${deviceId}/metrics?limit=5`, undefined, adminToken);
    assert.equal(metrics.body.metrics.length, 1);
  } finally {
    await ctx.close();
  }
});

test('commands are allowlisted, expire, and move through ack and result', async () => {
  let clock = 2_000_000;
  const { ctx, adminToken, deviceId, deviceToken } = await setup({ now: () => clock });
  try {
    const bad = await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, { commandType: 'shell' }, adminToken);
    assert.equal(bad.status, 400);
    const badPayload = await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, {
      commandType: 'request_location', payload: { command: 'rm -rf' },
    }, adminToken);
    assert.equal(badPayload.status, 400);
    assert.ok(ALLOWED_COMMANDS.includes('request_location'));

    const created = await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, { commandType: 'request_location' }, adminToken);
    assert.equal(created.status, 201);
    const cmdId = created.body.command.id;
    assert.equal(created.body.command.status, 'pending');

    const next = await ctx.call('GET', `/api/v1/devices/${deviceId}/commands/next`, undefined, deviceToken);
    assert.equal(next.body.commands.length, 1);
    assert.equal(next.body.commands[0].commandType, 'request_location');

    // Leased commands are not handed out twice.
    const nextAgain = await ctx.call('GET', `/api/v1/devices/${deviceId}/commands/next`, undefined, deviceToken);
    assert.equal(nextAgain.body.commands.length, 0);

    const ack = await ctx.call('POST', `/api/v1/commands/${cmdId}/ack`, {}, deviceToken);
    assert.equal(ack.status, 200);
    const result = await ctx.call('POST', `/api/v1/commands/${cmdId}/result`, { ok: true, resultCode: 'sent' }, deviceToken);
    assert.equal(result.body.command.status, 'completed');
    assert.equal(result.body.command.resultCode, 'sent');

    // Expired command is swept and rejected on ack.
    const second = await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, { commandType: 'request_status' }, adminToken);
    clock += 6 * 60 * 1000;
    const expiredAck = await ctx.call('POST', `/api/v1/commands/${second.body.command.id}/ack`, {}, deviceToken);
    assert.equal(expiredAck.status, 409);
    const none = await ctx.call('GET', `/api/v1/devices/${deviceId}/commands/next`, undefined, deviceToken);
    assert.equal(none.body.commands.length, 0);
  } finally {
    await ctx.close();
  }
});

test('support session needs phone consent before it becomes active and can be stopped from either side', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const req = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    assert.equal(req.status, 201);
    const sessionId = req.body.session.id;
    assert.equal(req.body.session.status, 'pending');

    const duplicate = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    assert.equal(duplicate.status, 409);

    // Not active before consent.
    let detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.supportSession.status, 'pending');

    const consent = await ctx.call('POST', `/api/v1/support-sessions/${sessionId}/consent`, { approved: true }, deviceToken);
    assert.equal(consent.status, 200);
    assert.equal(consent.body.session.status, 'active');
    assert.ok(consent.body.session.consentedAt);

    const stop = await ctx.call('POST', `/api/v1/support-sessions/${sessionId}/stop`, {}, deviceToken);
    assert.equal(stop.status, 200);
    assert.equal(stop.body.session.status, 'ended');
    assert.equal(stop.body.session.endReason, 'stopped_by_device');

    // Idempotent stop.
    const stopAgain = await ctx.call('POST', `/api/v1/support-sessions/${sessionId}/stop`, {}, adminToken);
    assert.equal(stopAgain.status, 200);
    assert.equal(stopAgain.body.session.status, 'ended');

    // Declined request is recorded.
    const second = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    const decline = await ctx.call('POST', `/api/v1/support-sessions/${second.body.session.id}/consent`, { approved: false }, deviceToken);
    assert.equal(decline.body.session.status, 'declined');
    assert.equal(decline.body.session.endReason, 'declined_by_device');

    // Admin can stop an active session too.
    const third = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    await ctx.call('POST', `/api/v1/support-sessions/${third.body.session.id}/consent`, { approved: true }, deviceToken);
    const adminStop = await ctx.call('POST', `/api/v1/support-sessions/${third.body.session.id}/stop`, {}, adminToken);
    assert.equal(adminStop.body.session.status, 'ended');
    assert.equal(adminStop.body.session.endReason, 'stopped_by_admin');

    detail = await ctx.call('GET', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(detail.body.device.supportSession, null);
  } finally {
    await ctx.close();
  }
});

test('revoking a device rejects its future requests immediately', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    await ctx.call('POST', '/api/v1/device/sharing', { enabled: true }, deviceToken);
    const revoked = await ctx.call('POST', `/api/v1/devices/${deviceId}/revoke`, {}, adminToken);
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.device.status, 'revoked');

    assert.equal((await ctx.call('GET', '/api/v1/device/me', undefined, deviceToken)).status, 401);
    assert.equal((await ctx.call('POST', `/api/v1/devices/${deviceId}/locations`, { latitude: 1, longitude: 2 }, deviceToken)).status, 401);
    const cmd = await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, { commandType: 'request_status' }, adminToken);
    assert.equal(cmd.status, 409);
  } finally {
    await ctx.close();
  }
});

test('rename, suspend and delete work and are audited', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const renamed = await ctx.call('PATCH', `/api/v1/devices/${deviceId}`, { deviceName: 'Office phone' }, adminToken);
    assert.equal(renamed.body.device.name, 'Office phone');

    const suspended = await ctx.call('PATCH', `/api/v1/devices/${deviceId}`, { status: 'suspended' }, adminToken);
    assert.equal(suspended.body.device.status, 'suspended');
    assert.equal((await ctx.call('GET', '/api/v1/device/me', undefined, deviceToken)).status, 403);
    await ctx.call('PATCH', `/api/v1/devices/${deviceId}`, { status: 'active' }, adminToken);
    assert.equal((await ctx.call('GET', '/api/v1/device/me', undefined, deviceToken)).status, 200);

    const audit = await ctx.call('GET', '/api/v1/audit-events?deviceId=' + deviceId, undefined, adminToken);
    assert.equal(audit.status, 200);
    const actions = audit.body.events.map((e) => e.action);
    assert.ok(actions.includes('device.enroll'));
    assert.ok(actions.includes('device.rename'));
    assert.ok(actions.includes('device.suspend'));
    assert.ok(actions.includes('device.resume'));
    assert.ok(!JSON.stringify(audit.body).includes(deviceToken));

    const removed = await ctx.call('DELETE', `/api/v1/devices/${deviceId}`, undefined, adminToken);
    assert.equal(removed.status, 200);
    assert.equal((await ctx.call('GET', '/api/v1/device/me', undefined, deviceToken)).status, 401);
    const list = await ctx.call('GET', '/api/v1/devices', undefined, adminToken);
    assert.equal(list.body.devices.length, 0);
  } finally {
    await ctx.close();
  }
});

test('selected file backup: upload authorization, private storage, list and delete', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const badType = await ctx.call('POST', `/api/v1/devices/${deviceId}/file-uploads`, {
      originalName: 'run.sh', mimeType: 'application/x-sh', sizeBytes: 10,
    }, deviceToken);
    assert.equal(badType.status, 400);

    const content = Buffer.from('hello backup');
    const checksum = crypto.createHash('sha256').update(content).digest('hex');
    const auth = await ctx.call('POST', `/api/v1/devices/${deviceId}/file-uploads`, {
      originalName: 'note.txt', mimeType: 'text/plain', sizeBytes: content.length, checksum,
    }, deviceToken);
    assert.equal(auth.status, 201);

    const put = await ctx.call('PUT', `/api/v1/file-uploads/${auth.body.uploadId}`, {
      contentBase64: content.toString('base64'),
    }, deviceToken);
    assert.equal(put.status, 201);
    assert.equal(put.body.file.sizeBytes, content.length);
    const fileId = put.body.file.id;

    // Upload authorization is single use.
    const reuse = await ctx.call('PUT', `/api/v1/file-uploads/${auth.body.uploadId}`, {
      contentBase64: content.toString('base64'),
    }, deviceToken);
    assert.equal(reuse.status, 409);

    const list = await ctx.call('GET', `/api/v1/devices/${deviceId}/files`, undefined, adminToken);
    assert.equal(list.body.files.length, 1);
    assert.equal(list.body.files[0].originalName, 'note.txt');

    const removed = await ctx.call('DELETE', `/api/v1/files/${fileId}`, undefined, adminToken);
    assert.equal(removed.status, 200);
    const listAfter = await ctx.call('GET', `/api/v1/devices/${deviceId}/files`, undefined, adminToken);
    assert.equal(listAfter.body.files.length, 0);
    assert.equal(fs.readdirSync(ctx.filesDir).length, 0);
  } finally {
    await ctx.close();
  }
});

test('health endpoints and the 5-minute reminder snapshot work', async () => {
  const { ctx, adminToken, deviceId, deviceToken, app } = await setup();
  try {
    assert.equal((await ctx.call('GET', '/api/v1/health/live')).status, 200);
    const ready = await ctx.call('GET', '/api/v1/health/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.body.ok, true);

    await ctx.call('POST', '/api/v1/device/sharing', { enabled: true }, deviceToken);
    await ctx.call('POST', `/api/v1/devices/${deviceId}/locations`, { latitude: 19.076, longitude: 72.8777 }, deviceToken);

    const created = app.locals.runScheduleOnce();
    assert.equal(created.length, 1);

    const overview = await ctx.call('GET', '/api/v1/admin/overview', undefined, adminToken);
    assert.ok(Date.parse(overview.body.nextScheduleAt) > Date.parse(overview.body.now));
    assert.equal(overview.body.latestReminder.summary.live, 1);
    assert.equal(overview.body.latestReminder.devices[0].location.latitude, 19.076);
  } finally {
    await ctx.close();
  }
});

function openSignal(ctx, sessionId, token) {
  return openSocket(ctx, `/api/v1/support-sessions/${sessionId}/signaling`, token);
}

function openSocket(ctx, pathname, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${ctx.base.replace(/^http/, 'ws')}${pathname}?token=${encodeURIComponent(token || '')}`);
    const messages = [];
    let closed = null;
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg)) {
          waiters[i].resolve(msg);
          waiters.splice(i, 1);
        }
      }
    });
    ws.on('close', (code) => {
      closed = code;
    });
    ws.on('error', () => {});
    const next = (pred, timeoutMs = 2000) =>
      new Promise((res, rej) => {
        const hit = messages.find(pred);
        if (hit) return res(hit);
        const w = { pred, resolve: res };
        waiters.push(w);
        setTimeout(() => {
          const idx = waiters.indexOf(w);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for signaling message'));
        }, timeoutMs);
      });
    const opened = new Promise((res) => {
      ws.on('open', () => res(true));
      ws.on('close', () => res(false));
      ws.on('error', () => res(false));
    });
    resolve({ ws, opened, next, messages, get closed() { return closed; } });
  });
}

test('signaling relays offer/answer only for an active support session and closes on stop', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const req = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    const sessionId = req.body.session.id;
    await ctx.call('POST', `/api/v1/support-sessions/${sessionId}/consent`, { approved: true }, deviceToken);

    // Wrong token is rejected before the upgrade completes.
    const bad = await openSignal(ctx, sessionId, 'not-a-token');
    assert.equal(await bad.opened, false);

    const phone = await openSignal(ctx, sessionId, deviceToken);
    assert.equal(await phone.opened, true);
    const welcome = await phone.next((m) => m.type === 'welcome');
    assert.equal(welcome.role, 'device');
    assert.ok(Array.isArray(welcome.iceServers) && welcome.iceServers.length >= 1);

    const admin = await openSignal(ctx, sessionId, adminToken);
    await admin.next((m) => m.type === 'welcome');
    await phone.next((m) => m.type === 'peer-joined' && m.role === 'admin');

    phone.ws.send(JSON.stringify({ type: 'offer', sdp: 'v=0 test-offer' }));
    const offer = await admin.next((m) => m.type === 'offer');
    assert.equal(offer.sdp, 'v=0 test-offer');
    assert.equal(offer.from, 'device');

    // The phone must not be able to send an answer.
    phone.ws.send(JSON.stringify({ type: 'answer', sdp: 'not-allowed' }));
    admin.ws.send(JSON.stringify({ type: 'answer', sdp: 'v=0 test-answer' }));
    const answer = await phone.next((m) => m.type === 'answer');
    assert.equal(answer.sdp, 'v=0 test-answer');

    admin.ws.send(JSON.stringify({ type: 'ice', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } }));
    const ice = await phone.next((m) => m.type === 'ice');
    assert.equal(ice.candidate.candidate, 'candidate:1');

    // Stopping the session closes both signaling sockets.
    const closedP = Promise.all([
      new Promise((r) => admin.ws.on('close', (code) => r(code))),
      new Promise((r) => phone.ws.on('close', (code) => r(code))),
    ]);
    await ctx.call('POST', `/api/v1/support-sessions/${sessionId}/stop`, {}, adminToken);
    const codes = await closedP;
    assert.deepEqual(codes, [4001, 4001]);
  } finally {
    await ctx.close();
  }
});

test('realtime pushes device updates to the dashboard and commands to the phone', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  const adminWs = await openSocket(ctx, '/api/v1/realtime/admin', adminToken);
  const phoneWs = await openSocket(ctx, '/api/v1/realtime/device', deviceToken);
  try {
    // Each side gets a snapshot on connect.
    const snap = await adminWs.next((m) => m.type === 'snapshot');
    assert.equal(snap.overview.devices.length, 1);
    assert.equal(snap.overview.devices[0].id, deviceId);
    const phoneSnap = await phoneWs.next((m) => m.type === 'snapshot');
    assert.equal(phoneSnap.me.device.id, deviceId);
    assert.deepEqual(phoneSnap.commands, []);

    // Wrong token types are refused before the upgrade completes.
    const badAdmin = await openSocket(ctx, '/api/v1/realtime/admin', deviceToken);
    assert.equal(await badAdmin.opened, false);
    const badPhone = await openSocket(ctx, '/api/v1/realtime/device', adminToken);
    assert.equal(await badPhone.opened, false);

    // A heartbeat is pushed to the dashboard at once (no dashboard poll).
    await ctx.call('POST', `/api/v1/devices/${deviceId}/heartbeat`, { batteryPercent: 55 }, deviceToken);
    const pushed = await adminWs.next(
      (m) => m.type === 'overview' && m.reason === 'change' && m.overview.devices[0]?.metrics?.batteryPercent === 55
    );
    assert.equal(pushed.deviceId, deviceId);

    // A queued command is pushed to the phone and leased, so /commands/next returns nothing.
    const created = await ctx.call('POST', `/api/v1/devices/${deviceId}/commands`, { commandType: 'request_status' }, adminToken);
    const cmdMsg = await phoneWs.next((m) => m.type === 'commands');
    assert.equal(cmdMsg.commands.length, 1);
    assert.equal(cmdMsg.commands[0].id, created.body.command.id);
    assert.equal(cmdMsg.commands[0].commandType, 'request_status');
    const next = await ctx.call('GET', `/api/v1/devices/${deviceId}/commands/next`, undefined, deviceToken);
    assert.equal(next.body.commands.length, 0);

    // Command result is pushed back to the dashboard.
    await ctx.call('POST', `/api/v1/commands/${created.body.command.id}/ack`, {}, deviceToken);
    await ctx.call('POST', `/api/v1/commands/${created.body.command.id}/result`, { ok: true, resultCode: 'reported' }, deviceToken);
    const cmdDone = await adminWs.next(
      (m) => m.type === 'overview' && m.overview.devices[0]?.pendingCommands === 0 && m.overview.devices[0]?.status === 'paused'
    );
    assert.ok(cmdDone);

    // A support request appears on the phone at once without polling.
    const req = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    const mePush = await phoneWs.next((m) => m.type === 'me' && m.me.supportSession?.status === 'pending');
    assert.equal(mePush.me.supportSession.id, req.body.session.id);

    const consent = await ctx.call('POST', `/api/v1/support-sessions/${req.body.session.id}/consent`, { approved: true }, deviceToken);
    assert.equal(consent.status, 200);
    const activePush = await adminWs.next(
      (m) => m.type === 'overview' && m.overview.devices[0]?.supportSession?.status === 'active'
    );
    assert.ok(activePush);

    // Revoking the device closes its realtime socket.
    const phoneClosed = new Promise((r) => phoneWs.ws.on('close', (code) => r(code)));
    await ctx.call('POST', `/api/v1/devices/${deviceId}/revoke`, {}, adminToken);
    assert.equal(await phoneClosed, 4001);
    const revokedPush = await adminWs.next(
      (m) => m.type === 'overview' && m.overview.devices[0]?.status === 'revoked'
    );
    assert.ok(revokedPush);
  } finally {
    adminWs.ws.close();
    phoneWs.ws.close();
    await ctx.close();
  }
});

test('signaling is refused before consent and after the device is revoked', async () => {
  const { ctx, adminToken, deviceId, deviceToken } = await setup();
  try {
    const req = await ctx.call('POST', `/api/v1/devices/${deviceId}/support-sessions`, {}, adminToken);
    const sessionId = req.body.session.id;
    // Still pending: no signaling yet, so no stream can start before approval.
    const early = await openSignal(ctx, sessionId, deviceToken);
    assert.equal(await early.opened, false);

    await ctx.call('POST', `/api/v1/support-sessions/${sessionId}/consent`, { approved: true }, deviceToken);
    await ctx.call('POST', `/api/v1/devices/${deviceId}/revoke`, {}, adminToken);
    const afterRevoke = await openSignal(ctx, sessionId, deviceToken);
    assert.equal(await afterRevoke.opened, false);
  } finally {
    await ctx.close();
  }
});
