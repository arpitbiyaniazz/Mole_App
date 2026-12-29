import { getApiUrl } from './config';
import { KEYS, getItem } from './storage';

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function request(path, { method = 'GET', body, token, apiUrl } = {}) {
  const base = (apiUrl || (await getApiUrl())).replace(/\/$/, '');
  const authToken = token === undefined ? await getItem(KEYS.token) : token;
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach the server. Check the server address and your internet connection.', 0);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // empty body
  }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status})`, res.status);
  return data;
}

export const api = {
  register: (body, apiUrl) => request('/api/auth/register', { method: 'POST', body, token: null, apiUrl }),
  login: (body, apiUrl) => request('/api/auth/login', { method: 'POST', body, token: null, apiUrl }),
  me: () => request('/api/me'),
  newPairCode: () => request('/api/member/pair-code', { method: 'POST' }),
  setSharing: (enabled) => request('/api/member/sharing', { method: 'POST', body: { enabled } }),
};
