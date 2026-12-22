const BASE = (import.meta.env.VITE_API_URL || 'http://localhost:4000').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(path, { method = 'GET', body, token } = {}) {
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach the backend. Is the server running?', 0);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore empty body
  }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status})`, res.status);
  return data;
}

export const api = {
  login: (email, password) => request('/api/auth/login', { method: 'POST', body: { email, password } }),
  registerAdmin: (name, email, password) =>
    request('/api/auth/register', { method: 'POST', body: { name, email, password, role: 'admin' } }),
  overview: (token) => request('/api/admin/overview', { token }),
  pair: (token, code) => request('/api/admin/pair', { method: 'POST', token, body: { code } }),
  removeMember: (token, id) => request(`/api/admin/members/${id}`, { method: 'DELETE', token }),
};

export { BASE as API_BASE };
