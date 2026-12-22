import * as SecureStore from 'expo-secure-store';

export const KEYS = {
  token: 'mole_token',
  user: 'mole_user',
  apiUrl: 'mole_api_url',
  consent: 'mole_consent',
  sharing: 'mole_sharing',
  lastSent: 'mole_last_sent',
  lastLocation: 'mole_last_location',
};

export async function getItem(key) {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

export async function setItem(key, value) {
  try {
    await SecureStore.setItemAsync(key, String(value));
  } catch {
    // Storage failure must not crash the app.
  }
}

export async function removeItem(key) {
  try {
    await SecureStore.deleteItemAsync(key);
  } catch {
    // ignore
  }
}

export async function getJson(key) {
  const raw = await getItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
