# Mole — Android device management and remote support

Mole is a consent-based device-management console for Android phones owned by one administrator. The phone app
shows a clear consent screen, connects with a one-time enrollment code from the web dashboard, reports location
and health telemetry, and takes only narrow, typed commands from an allowlist.

The administrator signs in to the web dashboard and can:

- create one-time enrollment codes (short expiry, single use) and see enrolled devices;
- see online/offline state, model, Android version, app version, battery, last check-in, permission health,
  and the latest location with its recorded time and accuracy (stale data is labelled);
- see location history on a map;
- queue allowlisted commands: `request_status`, `request_location`, `request_support_session`,
  `stop_support_session`, and `revoke_device`;
- request a support session, which starts only after the phone user approves it, and stop it from either side;
- rename, suspend, revoke, or delete a device;
- list, download, and delete files the phone user selected for backup (stored privately on the server);
- read the audit trail of sensitive actions.

Every phone user sees a visible notice while location sharing is on or a support session is active, can stop
sharing with one tap (which deletes stored locations), can end a support session, and can unpair the phone.
Nothing is hidden from the phone user. The app has no hidden persistence, no shell access, and no remote control
of the phone.

## What is in this project

| Folder | What it is | Stack |
| --- | --- | --- |
| `server/` | Backend: admin auth, device registry, one-time enrollment codes, per-device credentials, location history, health metrics, typed commands, support sessions, private file storage, audit events, 5-minute reminder snapshots | Node.js, Express 5, PostgreSQL + PostGIS, JWT |
| `dashboard/` | Web console for the administrator: sign in, enroll codes, device list, map with history, device panel with actions, files and audit | React 19, Vite, Leaflet + OpenStreetMap |
| `agent/` | Native Android agent (Kotlin): consent, enrollment, location sharing, health check-ins, realtime commands, support-session approval, MediaProjection + WebRTC screen sharing, file backup, Find my phone | Kotlin, Android SDK, OkHttp, stream-webrtc-android |
| `mobile/` | Earlier Expo/React Native phone app, kept for reference. The native `agent/` app replaces it. | Expo SDK 58 / React Native 0.88 |

Everything runs free on your own computer or any small Node host. The map uses free OpenStreetMap tiles.

## How it works

1. **Phone app, first launch:** a consent screen explains what is shared, who sees it, that notices stay
   visible, that support sessions need approval, and that the user can stop sharing or uninstall at any time.
2. **Enrollment:** the administrator taps **New code** in the dashboard. The phone user opens **Connect this
   phone**, enters the 6-digit code, and the phone registers a device identity and receives its own credential
   (separate from the admin session). The code works once and expires after 15 minutes.
3. **Sharing:** while sharing is on, the phone sends its location every 5 minutes and check-ins with health
   data. A green notice stays at the top of the app, and Android shows a persistent notification from the
   location foreground service.
4. **Commands:** the dashboard can queue only allowlisted commands. Both sides hold one realtime WebSocket
   (`/api/v1/realtime/admin` and `/api/v1/realtime/device`). The server pushes a new command to the phone at
   once, the phone acknowledges it and reports a result over HTTP, and the result is pushed back to the
   dashboard. Commands expire after 5 minutes by default. An ack or result is still audited the same way.
5. **Support sessions:** the administrator clicks **Request support**. The phone shows a prompt with Approve
   and Decline. Only after approval does the session become active, with a visible notice and a one-tap end
   button on the phone; the dashboard can stop it too. Sessions expire after 30 minutes. When the session is
   active, the phone asks for Android screen-capture approval (MediaProjection), then sends the screen as
   WebRTC video straight to the dashboard. The server relays only offer/answer/ICE signaling over WebSocket,
   for active sessions only. Video is not recorded and does not pass through the server.
6. **Revoke:** the credential is rejected at once; the phone sees an error and must enroll again with a new
   code.
7. **Find my phone:** works on the phone itself. It shows the phone's own location on a map and plays a loud
   sound with vibration for 30 seconds. It is not remote control.
8. **Files:** the phone user taps **Choose files to back up** on the Home tab, picks images, videos, PDF, or text
   files (up to 5 MB each) in the Android file picker, and the phone uploads them with a short-lived upload
   authorization. Only picked files are sent. Objects are stored privately on the server and the administrator
   can download or delete them in the dashboard. The new file appears in the dashboard at once over realtime.
9. **Realtime:** the dashboard and phone connect to WebSocket channels with their own tokens
   (`?token=`, same as support signaling). The server sends a snapshot on connect, then pushes changes as they
   happen: device state and metrics, support requests, commands, files and the 5-minute reminder. Clients
   reconnect with backoff when the connection drops. A 15-second server reconcile expires stale commands and
   sessions and pushes time-based changes (online/offline, stale), so clients do not poll. The old
   `GET /devices/:id/commands/next` route still works for fallback and tests.

## Run it

You need Node.js 22 or newer. Run each part in its own terminal.

### 1. Database (PostgreSQL + PostGIS)

The backend needs PostgreSQL with the PostGIS extension. The easiest way is Docker:

```bash
docker compose up -d db
```

This starts `postgis/postgis:16-3.4` on port 5432 with user `mole`, password `mole`, database `mole`.
Alternatively use any PostgreSQL 16+ with PostGIS 3 and set `DATABASE_URL` (default is
`postgres://localhost:5432/mole`).

What PostGIS adds: every row in `location_history` also gets a `geography(Point,4326)` column filled from
latitude/longitude by a trigger, with a GiST spatial index. If the extension is missing, the server logs a warning
and still stores latitude/longitude.

### 2. Backend

```bash
cd server
npm install
DATABASE_URL=postgres://mole:mole@localhost:5432/mole npm start
```

The server listens on `http://127.0.0.1:4000` and stores data in PostgreSQL and uploaded files in `server/data/files/`.

To let phones on your Wi-Fi reach it, start it on all network interfaces and open port 4000 in your firewall:

```bash
HOST=0.0.0.0 npm start
```

Optional environment variables: `PORT` (default `4000`), `DATABASE_URL`, `DATA_DIR`, `JWT_SECRET`, `SCHEDULE_MS`
(default `300000`, which is 5 minutes).

### 3. Admin dashboard

```bash
cd dashboard
npm install
npm run dev
```

Open the printed address (default `http://localhost:5173`). Click **Create account** to make the admin account.
If the backend is not on `http://localhost:4000`, start the dashboard with
`VITE_API_URL=http://your-server:4000 npm run dev`, or build it with `npm run build` and serve `dist/`.

### 4. Phone app (native Kotlin agent)

The phone app is the native Android app in `agent/` (Kotlin, plain Android views, no Expo or React Native).
Open `agent/` in Android Studio (Ladybug or newer, JDK 17, Android SDK 35) and run it on a phone or emulator, or
build from the command line:

```bash
cd agent
./gradlew assembleDebug     # or assembleRelease
```

The Gradle wrapper (Gradle 8.11.1) is included. The APK is written to
`agent/app/build/outputs/apk/debug/app-debug.apk`.

On the enrollment screen, enter the server address of the computer that runs the backend, for example
`http://192.168.1.20:4000`, and the 6-digit code from the dashboard. On a phone, `localhost` means the phone
itself.

What the native agent does:

- consent screen first, then enrollment with a one-time code (device token kept in app storage);
- location sharing through a visible foreground service (`LocationSharingService`) using Android's built-in
  `LocationManager`, at most once per 5 minutes; turning sharing off deletes the saved location on the server;
- health check-ins with model, Android version, battery/network and permission health;
- realtime WebSocket (`RealtimeClient`) for state changes and allowlisted commands; acks and results use HTTP;
- support requests appear as an Approve / Decline dialog, with a visible banner and one-tap end;
- screen sharing uses MediaProjection after the Android dialog plus WebRTC (`ScreenShareController`,
  `ScreenShareService`, `io.getstream:stream-webrtc-android:1.3.10`); video is peer-to-peer, never recorded;
- file backup: the user picks images, videos, PDF, or text files (up to 5 MB) with Android's file picker
  (`ACTION_OPEN_DOCUMENT`) and the app uploads them with a short-lived upload authorization;
- Find my phone rings and vibrates for 15 seconds; Unpair removes the connection.

The earlier Expo app is still in `mobile/` for reference and is not needed with the native agent.

## Install the Android APK

`Mole-Agent-v1.0.0.apk` in the project root is the native Kotlin agent (package `com.mole.agent`, version
1.0.0) built from `agent/` with `./gradlew assembleDebug`. It matches the current `/api/v1` backend including
realtime, screen sharing, and file backup. The old `Mole-Family-v1.0.0.apk` (family-sharing version) was removed.

The root APK is debug-signed, for testing on your own phones. For wider distribution, build a release APK
signed with your own key:

```bash
cd agent
./gradlew assembleRelease
```

Then configure the signing in `agent/app/build.gradle.kts` (or build a bundle in Android Studio).

## Test

```bash
cd server && npm test          # 15 API tests against PostgreSQL (uses TEST_DATABASE_URL or DATABASE_URL)
cd dashboard && npm run build  # production build
```

For the tests, start PostgreSQL/PostGIS first (for example `docker compose up -d db`), then run
`TEST_DATABASE_URL=postgres://mole:mole@localhost:5432/mole npm test` from `server/`. Each test creates and drops
its own schema, so tests never touch existing data. When `TEST_DATABASE_URL` is not set, the tests use
`postgres://localhost:5432/postgres`.

The server tests cover enrollment code single use and expiry, separate device/admin identity, ownership
checks, location only while sharing (and the PostGIS geography column), stale/offline states, health metrics,
command allowlist, expiry, ack and result, support session consent/decline/stop, revocation, audit events, file
uploads, health endpoints, support signaling (offer/answer/ICE relay, refusal before consent, refusal after
revoke, close on stop), and realtime WebSocket push.

Note: the migration in `server/src/db.js` keeps a synchronous-style `prepare().get/all/run` API, backed by `pg`
in a worker thread, so existing route code stayed mostly unchanged.

## API summary (base path `/api/v1`)

| Method | Path | Who | Purpose |
| --- | --- | --- | --- |
| POST | `/auth/register` | anyone | Create the admin account |
| POST | `/auth/login` | anyone | Admin sign in |
| POST | `/auth/logout` | admin | End session |
| GET | `/devices` | admin | List owned devices with current state |
| GET | `/devices/:id` | admin | Device detail, recent commands, support sessions |
| PATCH | `/devices/:id` | admin | Rename, suspend, or resume |
| DELETE | `/devices/:id` | admin | Delete device and its data |
| POST | `/devices/enroll-codes` | admin | Create one-time enrollment code |
| POST | `/devices/enroll` | device (code) | Enroll with code + public key, get device token |
| POST | `/devices/:id/revoke` | admin | Revoke device credential immediately |
| POST | `/devices/:id/heartbeat` | device | Health and permission check-in |
| POST | `/devices/:id/locations` | device, sharing on | Submit a location sample |
| GET | `/devices/:id/locations` | admin | Location history (bounded range) |
| GET | `/devices/:id/metrics` | admin | Health metrics |
| POST | `/devices/:id/commands` | admin | Queue an allowlisted command |
| GET | `/devices/:id/commands/next` | device | Fetch pending commands |
| POST | `/commands/:id/ack` | device | Acknowledge a command |
| POST | `/commands/:id/result` | device | Report a command result |
| POST | `/devices/:id/support-sessions` | admin | Request a support session |
| POST | `/support-sessions/:id/consent` | device | Approve or decline (`approved: true/false`) |
| POST | `/support-sessions/:id/stop` | admin or device | End a session (idempotent); closes signaling |
| WS | `/support-sessions/:id/signaling?token=` | admin or device, active session | Relays WebRTC offer/answer/ICE |
| WS | `/realtime/admin?token=` | admin | Realtime push for the dashboard (snapshot, overview, reminder) |
| WS | `/realtime/device?token=` | device | Realtime push for the phone (snapshot, me, commands) |
| POST | `/devices/:id/file-uploads` | device | Create short-lived upload authorization |
| PUT | `/file-uploads/:id` | device | Upload file content (base64, size/type limited) |
| GET | `/devices/:id/files` | admin | List file metadata |
| GET | `/files/:id/download` | admin | Download a stored file |
| DELETE | `/files/:id` | admin | Delete a file |
| GET | `/audit-events` | admin | Audit trail (bounded, no secrets) |
| GET | `/health/live`, `/health/ready` | anyone | Health checks |
| GET | `/device/me`, POST `/device/sharing` | device | Device state and sharing switch |

## Screen sharing (MediaProjection + WebRTC)

- **Signaling:** WebSocket at `ws://HOST:PORT/api/v1/support-sessions/:id/signaling?token=...`. Only an
  active, consented session can connect. The phone sends offers and ICE; the dashboard sends answers and
  ICE. The server relays those messages and never carries video. Stopping a session, expiry, or revoking the
  device closes the sockets with code 4001.
- **ICE servers:** STUN defaults to `stun:stun.l.google.com:19302`. For phones on mobile data behind NAT,
  set `TURN_URL`, `TURN_USERNAME` and `TURN_CREDENTIAL` on the server (for example a coturn instance), and
  `STUN_URLS` can replace the default STUN list.
- **Phone:** the native agent uses `agent/.../ScreenShareController.kt` with Android MediaProjection (after the
  system approval dialog) and the WebRTC library `io.getstream:stream-webrtc-android:1.3.10`. A visible
  foreground service notification shows while the screen is shared. (The older Expo app used
  `mobile/android/.../ScreenShareModule.kt`.)
- **Dashboard:** the active support session card shows the live screen (`ScreenViewer.jsx`), with states for
  waiting, connecting, live, and ended.

## Not included yet (from the architecture doc)

- **Android Keystore device key pair:** device registration stores the device credential server-side; the device
  public key is optional and no Keystore key pair is generated.
- **MFA:** only email + password sign-in is implemented.

## What Arpit needs to provide

1. **The backend address.** The phone and the dashboard must reach the server. For home use, run the backend on
   a computer on the same Wi-Fi and use its LAN IP (`HOST=0.0.0.0 npm start`). For use outside home, put the
   backend on a small public host with HTTPS, and set `VITE_API_URL` for the dashboard.
2. **Build tools for the native phone app.** Install Android Studio with JDK 17 and Android SDK 35 to build the
   Kotlin agent in `agent/`. Sign the release build with your own key before installing it on phones.
3. **A database for the backend.** Run `docker compose up -d db`, or use your own PostgreSQL 16+ with PostGIS.
4. **Admin account email and password.** These are not created for you. Create them on the dashboard's
   "Create account" screen.
5. **A decision on data retention.** The backend keeps location history until sharing is turned off, a device
   is deleted, or the phone is revoked. Say if you want automatic deletion after a set number of days.
