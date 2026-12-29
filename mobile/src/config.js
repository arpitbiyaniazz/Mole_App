import Constants from 'expo-constants';
import { KEYS, getItem, setItem } from './storage';

export function defaultApiUrl() {
  return (Constants.expoConfig?.extra?.apiUrl || 'http://localhost:4000').replace(/\/$/, '');
}

export async function getApiUrl() {
  const saved = await getItem(KEYS.apiUrl);
  return (saved || defaultApiUrl()).replace(/\/$/, '');
}

export async function setApiUrl(url) {
  const clean = String(url || '').trim().replace(/\/$/, '');
  if (clean) await setItem(KEYS.apiUrl, clean);
  return clean || defaultApiUrl();
}
