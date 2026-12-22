import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { initials, STATUS_LABEL, dateTime, timeAgo } from './util.js';

const DEFAULT_CENTER = [20.5937, 78.9629];
const DEFAULT_ZOOM = 5;

export default function MapView({ members, selectedId, onSelect }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef(new Map());
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  // Create the map once.
  useEffect(() => {
    if (mapRef.current) return undefined;
    const map = L.map(containerRef.current, { zoomControl: false }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    mapRef.current = map;
    const markers = markersRef.current;
    return () => {
      map.remove();
      mapRef.current = null;
      markers.clear();
    };
  }, []);

  // Sync markers with members.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const markers = markersRef.current;
    const withLocation = members.filter((m) => m.location);
    const ids = new Set(withLocation.map((m) => String(m.id)));

    for (const [id, marker] of markers) {
      if (!ids.has(id)) {
        marker.remove();
        markers.delete(id);
      }
    }

    for (const m of withLocation) {
      const id = String(m.id);
      const { latitude, longitude } = m.location;
      let marker = markers.get(id);
      if (!marker) {
        marker = L.marker([latitude, longitude], {
          icon: markerIcon(m),
          keyboard: true,
          title: m.name,
        }).addTo(map);
        marker.bindPopup(popupElement(m), { closeButton: true });
        marker.on('click', () => onSelectRef.current?.(m.id));
        markers.set(id, marker);
      } else {
        marker.setLatLng([latitude, longitude]);
        marker.setIcon(markerIcon(m));
        marker.getPopup()?.setContent(popupElement(m));
      }
    }
  }, [members]);

  // Focus the selected member on the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || selectedId == null) return;
    const m = members.find((x) => x.id === selectedId);
    if (m?.location) {
      map.flyTo([m.location.latitude, m.location.longitude], 14, { duration: 0.8 });
    }
  }, [selectedId, members]);

  const hasPoints = members.some((m) => m.location);

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" aria-label="Family map" />
      {!hasPoints && (
        <div className="map-empty">
          <strong>No locations on the map yet</strong>
          <span>Locations appear here when a family member turns on sharing in the app.</span>
        </div>
      )}
    </div>
  );
}

function markerIcon(m) {
  return L.divIcon({
    className: 'pin-wrap',
    html: `<div class="pin pin-${m.status}">${initials(m.name)}</div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    popupAnchor: [0, -18],
  });
}

function popupElement(m) {
  const root = document.createElement('div');
  root.className = 'popup';

  const name = document.createElement('strong');
  name.textContent = m.name;
  root.appendChild(name);

  const status = document.createElement('div');
  status.className = `popup-status status-text-${m.status}`;
  status.textContent = STATUS_LABEL[m.status] || m.status;
  root.appendChild(status);

  const updated = document.createElement('div');
  updated.textContent = `Last update: ${timeAgo(m.lastUpdateAt)} (${dateTime(m.lastUpdateAt)})`;
  root.appendChild(updated);

  if (m.location) {
    const coords = document.createElement('div');
    coords.className = 'popup-coords';
    coords.textContent = `${m.location.latitude.toFixed(5)}, ${m.location.longitude.toFixed(5)}${
      m.location.accuracy ? ` · ±${Math.round(m.location.accuracy)} m` : ''
    }`;
    root.appendChild(coords);
  }
  return root;
}
