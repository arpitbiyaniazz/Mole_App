import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Platform, PermissionsAndroid } from 'react-native';
import { KEYS, getItem, setItem, removeItem } from './storage';
import { request as apiRequest } from './api';

export const LOCATION_TASK = 'mole-location-share';
export const SEND_INTERVAL_MS = 5 * 60 * 1000;
const THROTTLE_MS = SEND_INTERVAL_MS - 10_000;

// Send one location to the backend, at most once per 5 minutes unless forced.
// The task and the foreground timer both call this, so updates never duplicate.
async function sendCoords(coords, { force = false } = {}) {
  const [token, sharing, lastSentRaw] = await Promise.all([
    getItem(KEYS.token),
    getItem(KEYS.sharing),
    getItem(KEYS.lastSent),
  ]);
  if (!token || sharing !== '1') return { skipped: true };

  const now = Date.now();
  const lastSent = Number(lastSentRaw || 0);
  if (!force && lastSent && now - lastSent < THROTTLE_MS) {
    return { skipped: true, nextDueAt: lastSent + SEND_INTERVAL_MS };
  }

  const payload = {
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy: typeof coords.accuracy === 'number' && Number.isFinite(coords.accuracy) ? coords.accuracy : null,
    recordedAt: coords.timestamp || now,
  };

  try {
    await apiRequest('/api/member/location', { method: 'POST', token, body: payload });
    await Promise.all([
      setItem(KEYS.lastSent, String(now)),
      setItem(KEYS.lastLocation, JSON.stringify({ ...payload, sentAt: now })),
    ]);
    return { ok: true, at: now, location: payload };
  } catch (err) {
    if (err.status === 409) {
      // The server says sharing is off for this account. Stop locally to match.
      await setItem(KEYS.sharing, '0');
      await stopLocationTask();
      return { skipped: true, sharingStoppedByServer: true };
    }
    if (err.status === 401) {
      // Session is no longer valid; sharing cannot continue.
      await setItem(KEYS.sharing, '0');
      await stopLocationTask();
      return { skipped: true, authExpired: true };
    }
    return { error: err.message || 'Could not send location.' };
  }
}

if (!TaskManager.isTaskDefined(LOCATION_TASK)) {
  TaskManager.defineTask(LOCATION_TASK, async ({ data, error }) => {
    if (error) {
      console.warn('Mole location task error', error);
      return;
    }
    const locations = data?.locations || [];
    const latest = locations[locations.length - 1];
    if (!latest?.coords) return;
    await sendCoords({
      latitude: latest.coords.latitude,
      longitude: latest.coords.longitude,
      accuracy: latest.coords.accuracy,
      timestamp: latest.timestamp,
    });
  });
}

export async function getPermissionSummary() {
  try {
    const fg = await Location.getForegroundPermissionsAsync();
    let bg = { status: 'denied' };
    try {
      bg = await Location.getBackgroundPermissionsAsync();
    } catch {
      // not granted yet
    }
    return { foreground: fg.status === 'granted', background: bg.status === 'granted' };
  } catch {
    return { foreground: false, background: false };
  }
}

export async function startLocationTask() {
  const already = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);
  if (already) return;
  await Location.startLocationUpdatesAsync(LOCATION_TASK, {
    accuracy: Location.Accuracy.Balanced,
    timeInterval: SEND_INTERVAL_MS,
    distanceInterval: 0,
    deferredUpdatesInterval: SEND_INTERVAL_MS,
    deferredUpdatesDistance: 0,
    showsBackgroundLocationIndicator: true,
    activityType: Location.ActivityType?.Other,
    pausesUpdatesAutomatically: false,
    foregroundService: {
      notificationTitle: 'Location sharing is ON',
      notificationBody: 'Mole shares this phone’s location with your family admin. Open Mole to stop sharing.',
      notificationColor: '#0F3D3A',
      killServiceOnDestroy: true,
    },
  });
}

export async function stopLocationTask() {
  try {
    if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK)) {
      await Location.stopLocationUpdatesAsync(LOCATION_TASK);
    }
  } catch {
    // task was not running
  }
}

export function describePermissionError(reason) {
  if (reason === 'foreground-denied') return 'Location permission is off for Mole.';
  if (reason === 'server') return 'Could not reach the server.';
  return 'Something went wrong.';
}

// Turn sharing on with the user's permission. Requests location permission only here,
// after the user has already accepted the consent screen and tapped "Start sharing".
export async function startSharing() {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') return { ok: false, reason: 'foreground-denied' };

  if (Platform.OS === 'android' && Platform.Version >= 33) {
    try {
      await PermissionsAndroid.request('android.permission.POST_NOTIFICATIONS');
    } catch {
      // Notification permission is optional; the in-app notice still shows.
    }
  }

  let bg;
  try {
    bg = await Location.getBackgroundPermissionsAsync();
  } catch {
    bg = { status: 'denied' };
  }
  if (bg.status !== 'granted') {
    try {
      bg = await Location.requestBackgroundPermissionsAsync();
    } catch {
      bg = { status: 'denied' };
    }
  }

  // Tell the server first. If this fails, sharing stays off.
  try {
    await apiRequest('/api/member/sharing', { method: 'POST', body: { enabled: true } });
  } catch (err) {
    return { ok: false, reason: 'server', message: err.message };
  }

  await setItem(KEYS.sharing, '1');
  await removeItem(KEYS.lastSent);
  await removeItem(KEYS.lastLocation);

  let background = false;
  if (bg.status === 'granted') {
    try {
      await startLocationTask();
      background = true;
    } catch (err) {
      console.warn('Background location could not start', err);
    }
  }

  // Send the first location right away so the dashboard updates quickly.
  const first = await sendCurrentLocation({ force: true });
  return { ok: true, background, first };
}

// Stop sharing: stop the task, clear local state, and delete stored locations on the server.
export async function stopSharing() {
  await setItem(KEYS.sharing, '0');
  await Promise.all([removeItem(KEYS.lastSent), removeItem(KEYS.lastLocation)]);
  await stopLocationTask();
  try {
    await apiRequest('/api/member/sharing', { method: 'POST', body: { enabled: false } });
    return { ok: true };
  } catch {
    return {
      ok: true,
      serverWarning:
        'Sharing is off on this phone. The server could not be reached to delete the saved location. It will be deleted the next time the app is online.',
    };
  }
}

export async function sendCurrentLocation({ force = false } = {}) {
  if ((await getItem(KEYS.sharing)) !== '1') return { skipped: true };
  const perm = await Location.getForegroundPermissionsAsync();
  if (perm.status !== 'granted') {
    return { error: 'Location permission is off. Allow location for Mole in phone settings.' };
  }
  try {
    const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    const result = await sendCoords(
      {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        timestamp: pos.timestamp,
      },
      { force }
    );
    return { ...result, position: pos };
  } catch {
    return { error: 'Could not read this phone’s location. Check that location services are on.' };
  }
}

// Read the phone's own location for the Find my phone screen. Nothing is sent to the server here.
export async function readOwnLocation() {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted') return { ok: false, reason: 'denied' };
  try {
    const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    return {
      ok: true,
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      accuracy: pos.coords.accuracy,
      at: Date.now(),
    };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}
