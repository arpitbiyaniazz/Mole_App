import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api.js';
import AuthPage from './AuthPage.jsx';
import MapView from './MapView.jsx';
import { STATUS_LABEL, clockTime, dateTime, initials, memberSummary, timeAgo } from './util.js';

const POLL_MS = 20_000;
const TOKEN_KEY = 'mole_token';
const USER_KEY = 'mole_user';

function loadSession() {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    const user = JSON.parse(localStorage.getItem(USER_KEY) || 'null');
    return token && user ? { token, user } : null;
  } catch {
    return null;
  }
}

function reminderText(reminder) {
  if (!reminder.members?.length) return 'No family members connected yet.';
  return reminder.members.map((m) => `${m.name}: ${memberSummary(m)}`).join('\n');
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function App() {
  const [session, setSession] = useState(loadSession);
  const [overview, setOverview] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [toast, setToast] = useState(null);
  const [notifPermission, setNotifPermission] = useState(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );
  const [countdown, setCountdown] = useState(null);
  const offsetRef = useRef(0);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const signOut = useCallback((message = '') => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setSession(null);
    setOverview(null);
    setSelectedId(null);
    setToast(null);
    if (message) setLoadError(message);
  }, []);

  const handleAuth = useCallback((token, user) => {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    setLoadError('');
    setSession({ token, user });
  }, []);

  const applyOverview = useCallback((data, s) => {
    offsetRef.current = data.now - Date.now();
    setOverview(data);

    const r = data.latestReminder;
    if (!r) return;
    const key = `mole_seen_reminder_${s.user.id}`;
    const seen = Number(localStorage.getItem(key) || 0);
    if (!seen) {
      localStorage.setItem(key, String(r.id));
      return;
    }
    if (r.id > seen) {
      localStorage.setItem(key, String(r.id));
      const body = reminderText(r);
      setToast({ title: '5-minute location update', body, at: Date.now() });
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification('Mole: family location update', { body, tag: 'mole-reminder' });
        } catch {
          // Some browsers need a service worker; the in-app toast still shows.
        }
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    try {
      const data = await api.overview(s.token);
      setLoadError('');
      applyOverview(data, s);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        signOut('Your session expired. Sign in again.');
      } else {
        setLoadError(err.message);
      }
    }
  }, [applyOverview, signOut]);

  // Live map refresh.
  useEffect(() => {
    if (!session) return undefined;
    refresh();
    const id = setInterval(refresh, POLL_MS);
    return () => clearInterval(id);
  }, [session, refresh]);

  // Countdown to the next server-side 5-minute reminder.
  useEffect(() => {
    if (!overview?.nextScheduleAt) {
      setCountdown(null);
      return undefined;
    }
    const tick = () => {
      const serverNow = Date.now() + offsetRef.current;
      setCountdown(overview.nextScheduleAt - serverNow);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [overview?.nextScheduleAt]);

  // Auto-hide the in-app reminder toast.
  useEffect(() => {
    if (!toast) return undefined;
    const id = setTimeout(() => setToast(null), 12_000);
    return () => clearTimeout(id);
  }, [toast]);

  // If the browser tab stays open past a reminder time, pull the overview right away.
  useEffect(() => {
    if (!session || countdown == null) return undefined;
    if (countdown <= 0) {
      const id = setTimeout(refresh, 1200);
      return () => clearTimeout(id);
    }
    return undefined;
  }, [countdown, session, refresh]);

  async function enableNotifications() {
    if (typeof Notification === 'undefined') return;
    try {
      const p = await Notification.requestPermission();
      setNotifPermission(p);
      if (p === 'granted') {
        new Notification('Mole reminders are on', {
          body: 'You will get a browser reminder every 5 minutes with each member’s latest location.',
          tag: 'mole-reminder-on',
        });
      }
    } catch {
      setNotifPermission('denied');
    }
  }

  if (!session) return <AuthPage onAuth={handleAuth} notice={loadError} />;

  const members = overview?.members || [];
  const live = members.filter((m) => m.status === 'live').length;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img src="/mole.svg" alt="" width="36" height="36" />
          <div>
            <div className="brand-name">Mole</div>
            <div className="brand-sub">Family dashboard</div>
          </div>
        </div>
        <div className="topbar-right">
          {notifPermission === 'granted' ? (
            <span className="chip ok">Reminders on</span>
          ) : notifPermission === 'unsupported' ? (
            <span className="chip">No browser notifications here</span>
          ) : (
            <button type="button" className="btn ghost small" onClick={enableNotifications}>
              Enable browser reminders
            </button>
          )}
          {countdown != null && (
            <span className="chip" title="The server creates a new reminder every 5 minutes">
              Next update in {countdown > 0 ? formatCountdown(countdown) : '00:00'}
            </span>
          )}
          <span className="who">{session.user.name}</span>
          <button type="button" className="btn ghost small" onClick={() => signOut()}>
            Sign out
          </button>
        </div>
      </header>

      {loadError && <div className="banner error-banner">{loadError}</div>}

      <div className="layout">
        <aside className="sidebar">
          <AddMemberCard
            token={session.token}
            onPaired={(member) => {
              setSelectedId(member.id);
              setToast({ title: 'Member connected', body: `${member.name} is now on your dashboard.`, at: Date.now() });
              refresh();
            }}
          />

          <div className="section-head">
            <h2>Family members</h2>
            <span className="count">{members.length}</span>
          </div>

          {members.length === 0 ? (
            <div className="empty-card">
              <strong>No members yet</strong>
              <p>Ask each family member to install the Mole app, agree to share, and read you the 6-digit code. Enter that code above.</p>
            </div>
          ) : (
            <ul className="member-list">
              {members.map((m) => (
                <li key={m.id}>
                  <div
                    className={`member-card${selectedId === m.id ? ' selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedId(m.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedId(m.id);
                      }
                    }}
                  >
                    <div className={`avatar avatar-${m.status}`}>{initials(m.name)}</div>
                    <div className="member-info">
                      <div className="member-name">{m.name}</div>
                      <div className="member-email">{m.email}</div>
                      <div className={`status-line status-${m.status}`}>
                        <span className="dot" />
                        {STATUS_LABEL[m.status] || m.status}
                      </div>
                      <div className="member-meta">
                        <span title={dateTime(m.lastUpdateAt)}>
                          Last update: {m.lastUpdateAt ? timeAgo(m.lastUpdateAt) : '—'}
                          {m.lastUpdateAt ? ` (${clockTime(m.lastUpdateAt)})` : ''}
                        </span>
                      </div>
                      {m.location && (
                        <div className="member-coords">
                          {m.location.latitude.toFixed(4)}, {m.location.longitude.toFixed(4)}
                          {m.location.accuracy ? ` · ±${Math.round(m.location.accuracy)} m` : ''}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="remove-btn"
                      title="Disconnect this member"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeMember(session.token, m, refresh, signOut, setToast);
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="side-note">
            Locations are stored only while the member shares. When a member turns sharing off, their stored locations are deleted.
          </p>
        </aside>

        <main className="main">
          <MapView members={members} selectedId={selectedId} onSelect={setSelectedId} />
          <div className="map-legend">
            <span><i className="dot live" /> Live ({live})</span>
            <span><i className="dot stale" /> No recent update</span>
            <span><i className="dot waiting" /> Waiting</span>
            <span><i className="dot paused" /> Sharing off</span>
          </div>
        </main>
      </div>

      {toast && (
        <div className="toast" role="status">
          <button type="button" className="toast-close" onClick={() => setToast(null)} aria-label="Close">
            ×
          </button>
          <div className="toast-title">{toast.title}</div>
          <div className="toast-body">{toast.body}</div>
        </div>
      )}
    </div>
  );
}

async function removeMember(token, member, refresh, signOut, setToast) {
  const ok = window.confirm(
    `Disconnect ${member.name}? You will stop seeing their location. Their app keeps working until they sign in again.`
  );
  if (!ok) return;
  try {
    await api.removeMember(token, member.id);
    setToast({ title: 'Member removed', body: `${member.name} is disconnected from your dashboard.`, at: Date.now() });
    await refresh();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) signOut('Your session expired. Sign in again.');
    else setToast({ title: 'Could not remove member', body: err.message, at: Date.now() });
  }
}

function AddMemberCard({ token, onPaired }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await api.pair(token, code);
      setCode('');
      onPaired(res.member);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const digits = useMemo(() => code.replace(/\D/g, '').slice(0, 6), [code]);

  return (
    <section className="add-card">
      <h2>Add a family member</h2>
      <p>Open the Mole app on their phone. Tap “New code” in the app, then enter the 6-digit code here.</p>
      <form onSubmit={submit} className="code-form">
        <input
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          aria-label="6-digit member code"
          placeholder="000000"
          value={digits}
          onChange={(e) => setCode(e.target.value)}
          maxLength={6}
          required
        />
        <button className="btn primary" type="submit" disabled={busy || digits.length !== 6}>
          {busy ? 'Connecting…' : 'Connect'}
        </button>
      </form>
      {error && <div className="error" role="alert">{error}</div>}
    </section>
  );
}
