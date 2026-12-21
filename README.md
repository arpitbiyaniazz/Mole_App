# Mole — family safety and lost phone tracker

Mole is a consent-based family location app. A family member installs the phone app, reads a clear consent
screen, agrees, signs up, and receives a 6-digit code. The admin (Arpit) signs in to a web dashboard, enters
that code, and then sees the member's latest location on a map.

Every phone user sees that location sharing is on, can stop it with one tap, and can uninstall the app at any
time. Turning sharing off stops the 5-minute updates and deletes the saved location on the server. Mole does
not read files, photos, messages or the camera, and it has no remote control of the phone. Nothing is hidden
from the phone user.

## What is in this project

| Folder | What it is | Stack |
| --- | --- | --- |
| `server/` | Backend: accounts, roles (admin and member), pairing codes, location storage, 5-minute reminder schedule | Node.js, Express 5, SQLite (better-sqlite3), JWT |
| `dashboard/` | Web dashboard for the admin: sign in, connect members by code, live map, browser reminders | React 19, Vite, Leaflet + OpenStreetMap |
| `mobile/` | Phone app for family members (Android and iOS) | Expo SDK 58 / React Native 0.88 |

Everything runs free on your own computer or any small Node host. The map uses free OpenStreetMap tiles.

## How it works

1. **Phone app, first launch:** a consent screen explains what is shared, who sees it, that a notice stays
   visible, and that the user can stop sharing or uninstall at any time. Location permission is requested
   only after the user taps **I agree** and later taps **Start sharing**.
2. **Sign up:** the member creates an account (member role). The backend records the consent time and gives
   the member a 6-digit pairing code that is valid for 15 minutes. The app can make a new code at any time.
3. **Admin dashboard:** the admin creates an admin account, enters the 6-digit code, and the member appears
   on the map.
4. **Sharing:** while sharing is on, the phone sends its location every 5 minutes. A green notice stays at
   the top of the app on every screen, and Android shows a persistent notification from the location
   foreground service. iOS shows its own background location indicator.
5. **Dashboard updates:** the backend creates a reminder snapshot for each admin every 5 minutes. The
   dashboard polls live every 20 seconds for the map, and on every new reminder it shows an in-app toast
   and a browser notification with each member's latest location. It also shows a countdown to the next
   reminder.
6. **Stop sharing:** one tap on the notice or the "Stop sharing" button. The background task stops, no more
   updates are sent, and the server deletes the stored locations. The dashboard then shows "Sharing is off".
7. **Find my phone:** works on the phone itself. It shows the phone's own location on a map and plays a
   loud sound with vibration for 30 seconds. It is not remote control and cannot be started from another
   device.

## Run it

You need Node.js 22 or newer. Run each part in its own terminal.

### 1. Backend

```bash
cd server
npm install
npm start
```

The server listens on `http://127.0.0.1:4000` and stores data in `server/data/mole.db`.

To let phones on your Wi-Fi reach it, start it on all network interfaces and open port 4000 in your firewall:

```bash
HOST=0.0.0.0 npm start
```

Optional environment variables: `PORT` (default `4000`), `DATA_DIR`, `JWT_SECRET`, `SCHEDULE_MS` (default
`300000`, which is 5 minutes).

### 2. Admin dashboard

```bash
cd dashboard
npm install
npm run dev
```

Open the printed address (default `http://localhost:5173`). Click **Create account** and make the admin
account for Arpit. If the backend is not on `http://localhost:4000`, start the dashboard with
`VITE_API_URL=http://your-server:4000 npm run dev`, or build it with `npm run build` and serve `dist/`.

Click **Enable browser reminders** in the dashboard header so the browser shows a notification every
5 minutes.

### 3. Phone app

```bash
cd mobile
npm install
npx expo start
```

- Fast test: scan the QR code with Expo Go. Foreground sharing, pairing, consent and Find my phone work.
  Background location needs a development build (Expo Go does not support background location tasks).
- Real phone build (needed for background sharing):

```bash
npx expo run:android     # needs Android Studio and a device or emulator
npx expo run:ios         # needs a Mac with Xcode
```

  Or use EAS Build in the cloud: `npx eas-cli@latest build --profile development`.

On the sign-in screen, open **Server address (for setup)** and enter the address of the computer that runs
the backend, for example `http://192.168.1.20:4000`. On a phone, `localhost` means the phone itself.

Background sharing notes:

- Android: the app asks for notifications and "Allow all the time" location. A persistent notification
  "Location sharing is ON" shows while the background task runs. Swiping the app away stops the task.
- iOS: choose "Always" location. iOS shows its own background location indicator and may pause updates when
  the phone is still; opening the app sends an update right away.
- If background permission is not given, sharing still works while the app is open, and the app says so.

## Install the Android APK

A ready release APK is in the project root: `Mole-Family-v1.0.0.apk` (about 29 MB, arm64 phones only).
It is signed with a debug key, so it is for testing on your own phones, not for the Play Store.

1. Start the backend so phones can reach it: `cd server && HOST=0.0.0.0 PORT=4000 npm start`.
2. Copy `Mole-Family-v1.0.0.apk` to the phone (USB cable, Google Drive, or a file send app).
3. Open the APK on the phone and allow **Install unknown apps** for the app you opened it from.
4. Open **Mole Family**. Accept the consent screen, sign up, and tap **Start sharing**.
5. If your computer's Wi-Fi address is not `192.168.2.199`, open **Server address (for setup)** on the
   sign-up screen and enter `http://YOUR-COMPUTER-IP:4000`.

To rebuild the APK after code changes (needs JDK 17 and the Android SDK):

```bash
cd mobile
npx expo prebuild --platform android --no-install
cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
```

The output file is `mobile/android/app/build/outputs/apk/release/app-release.apk`.

## Test

```bash
cd server && npm test          # 7 API tests
cd dashboard && npm run build  # production build
cd mobile && npx expo export --platform android --output-dir /tmp/mole-export   # JS bundle check
```

The server tests cover consent, pairing codes, expiry, sharing on and off, location validation, stale
members, role checks, member removal, and the 5-minute reminder snapshot.

## API summary

| Method | Path | Who | Purpose |
| --- | --- | --- | --- |
| POST | `/api/auth/register` | anyone | Create admin, or member with `consentAccepted: true` |
| POST | `/api/auth/login` | anyone | Get a token |
| GET | `/api/me` | signed in | Account, admin link, pair code, sharing state |
| POST | `/api/member/pair-code` | member | Make a new 6-digit code |
| POST | `/api/member/sharing` | member | Turn sharing on or off (off deletes stored locations) |
| POST | `/api/member/location` | member, sharing on | Store a location (rejected with 409 when sharing is off) |
| POST | `/api/admin/pair` | admin | Connect a member with their code |
| GET | `/api/admin/members` | admin | Linked members |
| DELETE | `/api/admin/members/:id` | admin | Disconnect a member and delete their stored locations |
| GET | `/api/admin/overview` | admin | Members, latest locations, next reminder time, latest reminder |
| GET | `/api/admin/reminders` | admin | Latest 5-minute reminder snapshot |
| GET | `/api/health` | anyone | Server time and schedule info |

## What Arpit needs to provide

1. **The backend address.** The phone and the dashboard must reach the server. For home use, run the
   backend on a computer on the same Wi-Fi and use its LAN IP (`HOST=0.0.0.0 npm start`). For use outside
   home, put the backend on a small public host with HTTPS, and set `VITE_API_URL` for the dashboard.
2. **Build accounts for the phone app.** Free Expo Go works for testing. To install on family phones with
   background sharing, use a development build (`npx expo run:android` / `run:ios`), or an Expo account for
   EAS Build and, for store distribution, Apple and Google developer accounts. Change the app identifiers
   `com.mole.familysafety` in `mobile/app.json` to your own before publishing.
3. **Admin account email and password.** These are not created for you. Create them on the dashboard's
   "Create account" screen.
4. **A decision on data retention.** The backend keeps location history rows in `server/data/mole.db`.
   Sharing off and member removal delete them. Say if you want automatic deletion after a set number of days.
