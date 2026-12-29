/**
 * Leaflet map controller for WhereIsHere.
 * Supports Carto Light, OpenStreetMap, and HERE Raster Tile API v3 layers,
 * renders Route Planner vs HERE Official markers, navigation access pins,
 * dashed drift vectors with distance labels, and all-stops overview mode.
 */

import { formatDistance, hereWeGoUrl, googleMapsUrl } from './geo.js';

const DEFAULT_CENTER = [39.8283, -98.5795];
const DEFAULT_ZOOM = 4;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function makePinIcon(className, size = 16) {
  return window.L.divIcon({
    className: '',
    html: `<div class="wh-pin ${className}"></div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2]
  });
}

function makeDriftLabelIcon(text) {
  return window.L.divIcon({
    className: '',
    html: `<div class="wh-drift-label">${escapeHtml(text)}</div>`,
    iconSize: null,
    iconAnchor: [0, 0]
  });
}

export class MapManager {
  constructor(elementId, { getApiKey, getUnits } = {}) {
    this.elementId = elementId;
    this.getApiKey = getApiKey || (() => '');
    this.getUnits = getUnits || (() => 'imperial');
    this.map = null;
    this.tileLayer = null;
    this.overlayGroup = null;
    this.currentBasemap = 'osm';
    this.lastBounds = null;
  }

  init() {
    if (this.map) return this.map;
    const el = document.getElementById(this.elementId);
    if (!el || !window.L) return null;

    this.map = window.L.map(el, {
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      zoomControl: true
    });

    this.overlayGroup = window.L.layerGroup().addTo(this.map);
    this.setBasemap(this.currentBasemap);
    return this.map;
  }

  invalidateSize() {
    if (this.map) {
      setTimeout(() => this.map.invalidateSize(), 60);
    }
  }

  setBasemap(styleKey) {
    this.currentBasemap = styleKey;
    if (!this.map) return true;

    const apiKey = this.getApiKey();
    let url = '';
    let attribution = '';
    let maxZoom = 19;

    if (styleKey.startsWith('here-')) {
      if (!apiKey) {
        return false;
      }
      const hereStyle =
        styleKey === 'here-satellite'
          ? 'satellite.day'
          : styleKey === 'here-logistics'
            ? 'logistics.day'
            : 'explore.day';
      url = `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png8?style=${hereStyle}&apiKey=${encodeURIComponent(apiKey)}`;
      attribution = '&copy; HERE Technologies';
      maxZoom = 20;
    } else if (styleKey === 'topo') {
      url = 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png';
      attribution = '&copy; OpenStreetMap contributors, SRTM | &copy; OpenTopoMap';
      maxZoom = 17;
    } else {
      url = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
      attribution = '&copy; OpenStreetMap contributors';
    }

    if (this.tileLayer) {
      this.map.removeLayer(this.tileLayer);
    }
    this.tileLayer = window.L.tileLayer(url, {
      attribution,
      maxZoom
    }).addTo(this.map);
    return true;
  }

  clear() {
    if (this.overlayGroup) this.overlayGroup.clearLayers();
    this.lastBounds = null;
  }

  /**
   * Render a single Source vs HERE comparison on the map.
   */
  showComparison(result, label = '') {
    this.init();
    if (!this.map) return;
    this.clear();

    const L = window.L;
    const units = this.getUnits();
    const bounds = [];

    if (result?.source) {
      const s = result.source;
      bounds.push([s.lat, s.lng]);
      const revTitle = result.sourceReverse?.title
        ? `<br/><span style="color:#666">At: ${escapeHtml(result.sourceReverse.title)}</span>`
        : '';
      L.marker([s.lat, s.lng], { icon: makePinIcon('wh-pin-source', 16), zIndexOffset: 200 })
        .bindPopup(
          `<strong>Route Planner${label ? ` · ${escapeHtml(label)}` : ''}</strong><br/>` +
            `<code>${s.lat.toFixed(6)}, ${s.lng.toFixed(6)}</code>${revTitle}<br/>` +
            `<a href="${hereWeGoUrl(s.lat, s.lng)}" target="_blank" rel="noopener">HERE WeGo</a> · ` +
            `<a href="${googleMapsUrl(s.lat, s.lng)}" target="_blank" rel="noopener">Google Maps</a>`
        )
        .addTo(this.overlayGroup);
    }

    if (result?.target) {
      const t = result.target;
      bounds.push([t.lat, t.lng]);
      const hereTitle = result.here?.title
        ? `<br/><span style="color:#666">${escapeHtml(result.here.title)}</span>`
        : '';
      L.marker([t.lat, t.lng], { icon: makePinIcon('wh-pin-here', 16), zIndexOffset: 250 })
        .bindPopup(
          `<strong>HERE Official (${escapeHtml(t.pointType)})</strong><br/>` +
            `<code>${t.lat.toFixed(6)}, ${t.lng.toFixed(6)}</code>${hereTitle}<br/>` +
            `<a href="${hereWeGoUrl(t.lat, t.lng)}" target="_blank" rel="noopener">HERE WeGo</a> · ` +
            `<a href="${googleMapsUrl(t.lat, t.lng)}" target="_blank" rel="noopener">Google Maps</a>`
        )
        .addTo(this.overlayGroup);
    }

    // Show HERE navigation access point if distinct from target
    if (
      result?.here?.access &&
      result?.target &&
      (Math.abs(result.here.access.lat - result.target.lat) > 0.00003 ||
        Math.abs(result.here.access.lng - result.target.lng) > 0.00003)
    ) {
      const a = result.here.access;
      bounds.push([a.lat, a.lng]);
      L.marker([a.lat, a.lng], { icon: makePinIcon('wh-pin-access', 12), zIndexOffset: 150 })
        .bindPopup(
          `<strong>HERE Navigation Access</strong><br/><code>${a.lat.toFixed(6)}, ${a.lng.toFixed(6)}</code>`
        )
        .addTo(this.overlayGroup);
    }

    // Drift vector line + midpoint distance pill
    if (result?.source && result?.target && result?.comparison) {
      const s = result.source;
      const t = result.target;
      const sev = result.comparison.severity;
      const color = sev === 'critical' ? '#C93B2B' : sev === 'warning' ? '#B36B0B' : '#007F73';

      L.polyline(
        [
          [t.lat, t.lng],
          [s.lat, s.lng]
        ],
        {
          color,
          weight: 3,
          opacity: 0.9,
          dashArray: '7, 6'
        }
      ).addTo(this.overlayGroup);

      if (result.comparison.meters > 5) {
        const midLat = (s.lat + t.lat) / 2;
        const midLng = (s.lng + t.lng) / 2;
        const distText = formatDistance(result.comparison.meters, units);
        L.marker([midLat, midLng], {
          icon: makeDriftLabelIcon(distText),
          interactive: false,
          zIndexOffset: 300
        }).addTo(this.overlayGroup);
      }
    }

    this.fitBounds(bounds);
  }

  /**
   * Show a single uncompared preview point (as soon as user pastes coordinates).
   */
  showPreviewPoint(lat, lng, label = 'Route Planner Coordinate') {
    this.init();
    if (!this.map) return;
    this.clear();

    window.L.marker([lat, lng], { icon: makePinIcon('wh-pin-source', 16) })
      .bindPopup(`<strong>${escapeHtml(label)}</strong><br/><code>${lat.toFixed(6)}, ${lng.toFixed(6)}</code>`)
      .addTo(this.overlayGroup);

    this.lastBounds = [[lat, lng]];
    this.map.setView([lat, lng], 15, { animate: true });
  }

  /**
   * Render all audited CSV drift vectors at once on the map.
   */
  showAllVectors(rows, onSelectRow) {
    this.init();
    if (!this.map) return;
    this.clear();

    const L = window.L;
    const units = this.getUnits();
    const bounds = [];

    for (const row of rows) {
      const r = row.result;
      if (!r?.source || !r?.target || !r?.comparison) continue;

      const s = r.source;
      const t = r.target;
      const sev = r.comparison.severity;
      const color = sev === 'critical' ? '#C93B2B' : sev === 'warning' ? '#B36B0B' : '#007F73';

      bounds.push([s.lat, s.lng], [t.lat, t.lng]);

      const line = L.polyline(
        [
          [t.lat, t.lng],
          [s.lat, s.lng]
        ],
        {
          color,
          weight: sev === 'critical' ? 3 : 2,
          opacity: sev === 'ok' ? 0.45 : 0.85,
          dashArray: sev === 'ok' ? undefined : '5, 5'
        }
      ).addTo(this.overlayGroup);

      const distLabel = formatDistance(r.comparison.meters, units);
      const tooltipHtml = `<strong>${escapeHtml(row.stopLabel)}</strong> · ${escapeHtml(distLabel)}`;

      line.bindTooltip(tooltipHtml, { sticky: true });
      if (onSelectRow) {
        line.on('click', () => onSelectRow(row.index));
      }

      const srcMarker = L.circleMarker([s.lat, s.lng], {
        radius: sev === 'critical' ? 6 : 4.5,
        fillColor: '#C93B2B',
        color: '#ffffff',
        weight: 1.5,
        fillOpacity: 0.95
      })
        .bindTooltip(`Route: ${tooltipHtml}`)
        .addTo(this.overlayGroup);

      const hereMarker = L.circleMarker([t.lat, t.lng], {
        radius: 4.5,
        fillColor: '#007F73',
        color: '#ffffff',
        weight: 1.5,
        fillOpacity: 0.95
      })
        .bindTooltip(`HERE: ${escapeHtml(row.stopLabel)}`)
        .addTo(this.overlayGroup);

      if (onSelectRow) {
        srcMarker.on('click', () => onSelectRow(row.index));
        hereMarker.on('click', () => onSelectRow(row.index));
      }
    }

    this.fitBounds(bounds);
  }

  fitBounds(bounds = this.lastBounds) {
    if (!this.map || !bounds || bounds.length === 0) return;
    this.lastBounds = bounds;

    if (bounds.length === 1) {
      this.map.setView(bounds[0], 15, { animate: true });
      return;
    }

    const latLngBounds = window.L.latLngBounds(bounds);
    if (!latLngBounds.isValid()) return;

    // If points are nearly identical, avoid zooming past 17
    if (latLngBounds.getNorthEast().equals(latLngBounds.getSouthWest())) {
      this.map.setView(latLngBounds.getCenter(), 16, { animate: true });
      return;
    }

    this.map.fitBounds(latLngBounds, {
      padding: [48, 48],
      maxZoom: 17,
      animate: true
    });
  }
}
