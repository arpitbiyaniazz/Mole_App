export function initials(name) {
  return (name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

export function timeAgo(ts, now = Date.now()) {
  if (!ts) return 'never';
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 45) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} h ago`;
  return `${Math.round(hr / 24)} d ago`;
}

export function clockTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function dateTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const STATUS_LABEL = {
  live: 'Sharing · live',
  stale: 'No recent update',
  waiting: 'Waiting for first update',
  paused: 'Sharing is off',
};

export function memberSummary(m) {
  switch (m.status) {
    case 'live':
      return `Sharing, updated ${timeAgo(m.lastUpdateAt)}`;
    case 'stale':
      return `No update for ${timeAgo(m.lastUpdateAt)}`;
    case 'waiting':
      return 'Sharing is on, no location yet';
    default:
      return 'Sharing is off';
  }
}
