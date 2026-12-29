import { parseCoordinateString, isValidLatLng, countDecimals, describePrecision } from './coordParser.js';
import {
  haversineMeters,
  calculateBearing,
  bearingToCardinal,
  distanceBreakdown,
  formatDistance,
  formatSecondaryDistance,
  classifySeverity,
  hereWeGoUrl,
  googleMapsUrl
} from './geo.js';
import { diagnoseCoordinateDrift, diffCoordinateStrings } from './diagnostics.js';
import { parseCsv, detectColumns, stringifyCsv } from './csv.js';
import { SAMPLE_ROUTE_CSV, QUICK_CHECKER_EXAMPLES } from './sampleData.js';
import { MapManager } from './mapManager.js';

const STORAGE_KEYS = {
  apiKey: 'whereishere.hereApiKey',
  prefs: 'whereishere.prefs',
  history: 'whereishere.quickHistory'
};

const DEFAULT_PREFS = {
  units: 'imperial',
  targetPoint: 'position',
  warnMiles: 0.25,
  criticalMiles: 1.0,
  concurrency: 4
};

const state = {
  activeView: 'quick',
  apiKey: '',
  serverHasDefaultKey: false,
  prefs: { ...DEFAULT_PREFS },
  quickMode: 'forward',
  quickResult: null,
  quickHistory: [],

  // CSV Batch Audit state
  csv: {
    filename: '',
    headers: [],
    rawRows: [],
    results: [],
    selectedIndex: null,
    filter: 'all',
    search: '',
    sort: 'drift-desc',
    mapMode: 'selected',
    running: false,
    paused: false,
    cancelled: false,
    completedCount: 0,
    setupCollapsed: false
  }
};

let quickMap = null;
let csvMap = null;

// ==================== HELPERS ====================
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message) {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, 2600);
}

function flashGrabbed(...inputs) {
  for (const el of inputs) {
    if (!el) continue;
    el.classList.add('is-grabbed');
    setTimeout(() => el.classList.remove('is-grabbed'), 900);
  }
}

async function copyText(text, label = 'Copied') {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label}: ${text}`);
  } catch {
    showToast('Clipboard access unavailable in this browser context.');
  }
}

function hasEffectiveApiKey() {
  return Boolean(state.apiKey.trim() || state.serverHasDefaultKey);
}

function apiHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (state.apiKey.trim()) {
    headers['X-Here-Api-Key'] = state.apiKey.trim();
  }
  return headers;
}

async function safeFetchJson(url, options) {
  const resp = await fetch(url, options);
  const raw = await resp.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = { ok: false, error: `Server returned HTTP ${resp.status}: ${raw.slice(0, 140) || resp.statusText}` };
  }
  return { resp, data: data || { ok: false, error: `HTTP ${resp.status}` } };
}

/**
 * Pure client-side geodesic comparison & malformation diagnosis for Direct Mode
 * (2nd Coord Pair & Offline Reference CSV) — instant, zero latency, offline-capable.
 */
function computeDirectComparisonLocal({
  sourceLat,
  sourceLng,
  sourceLatRaw,
  sourceLngRaw,
  refLat,
  refLng,
  warnMiles,
  criticalMiles
}) {
  const meters = haversineMeters(sourceLat, sourceLng, refLat, refLng);
  const dist = distanceBreakdown(meters);
  const bearingDeg = Number(calculateBearing(refLat, refLng, sourceLat, sourceLng).toFixed(1));
  const bearingCardinal = bearingToCardinal(bearingDeg);
  const severity = classifySeverity(dist.miles, warnMiles, criticalMiles);
  const diagnosis = diagnoseCoordinateDrift({
    sourceLat,
    sourceLng,
    sourceLatRaw,
    sourceLngRaw,
    hereLat: refLat,
    hereLng: refLng
  });

  return {
    ok: true,
    mode: 'direct',
    status: 'matched',
    source: {
      lat: sourceLat,
      lng: sourceLng,
      latDecimals: countDecimals(sourceLatRaw),
      lngDecimals: countDecimals(sourceLngRaw),
      hereUrl: hereWeGoUrl(sourceLat, sourceLng),
      googleUrl: googleMapsUrl(sourceLat, sourceLng)
    },
    target: {
      lat: refLat,
      lng: refLng,
      pointType: 'reference',
      hereUrl: hereWeGoUrl(refLat, refLng),
      googleUrl: googleMapsUrl(refLat, refLng)
    },
    here: null,
    candidates: [],
    sourceReverse: null,
    comparison: {
      ...dist,
      deltaLat: Number((sourceLat - refLat).toFixed(7)),
      deltaLng: Number((sourceLng - refLng).toFixed(7)),
      bearingDeg,
      bearingCardinal,
      severity,
      accessDistance: null,
      diagnosis
    }
  };
}

function severityLabel(sev) {
  if (sev === 'critical') return 'Critical Drift';
  if (sev === 'warning') return 'Warning';
  if (sev === 'ok') return 'Aligned';
  return 'Error';
}

function isMalformedCode(code) {
  return [
    'NULL_ISLAND',
    'SWAPPED_LAT_LNG',
    'SIGN_FLIP_LNG',
    'SIGN_FLIP_LAT',
    'PRECISION_TRUNCATION',
    'LOW_PRECISION',
    'DMS_DECIMAL_CONFUSION',
    'LONGITUDE_CORRUPTION',
    'LATITUDE_CORRUPTION'
  ].includes(code);
}

function renderDiffPairHtml(sourceLat, sourceLng, hereLat, hereLng) {
  const latDiff = diffCoordinateStrings(sourceLat, hereLat, 6);
  const lngDiff = diffCoordinateStrings(sourceLng, hereLng, 6);

  const sourceHtml =
    `${escapeHtml(latDiff.sourcePrefix)}<span class="diff-hi-src">${escapeHtml(latDiff.sourceDiff)}</span>, ` +
    `${escapeHtml(lngDiff.sourcePrefix)}<span class="diff-hi-src">${escapeHtml(lngDiff.sourceDiff)}</span>`;
  const hereHtml =
    `${escapeHtml(latDiff.herePrefix)}<span class="diff-hi-here">${escapeHtml(latDiff.hereDiff)}</span>, ` +
    `${escapeHtml(lngDiff.herePrefix)}<span class="diff-hi-here">${escapeHtml(lngDiff.hereDiff)}</span>`;

  return { sourceHtml, hereHtml };
}

// ==================== STORAGE & SETTINGS ====================
function loadPersistedState() {
  try {
    state.apiKey = localStorage.getItem(STORAGE_KEYS.apiKey) || '';
    const savedPrefs = JSON.parse(localStorage.getItem(STORAGE_KEYS.prefs) || 'null');
    if (savedPrefs && typeof savedPrefs === 'object') {
      state.prefs = { ...DEFAULT_PREFS, ...savedPrefs };
    }
    const savedHistory = JSON.parse(localStorage.getItem(STORAGE_KEYS.history) || '[]');
    if (Array.isArray(savedHistory)) {
      state.quickHistory = savedHistory.slice(0, 15);
    }
  } catch {
    // Ignore storage parse failures
  }
}

function savePrefsToStorage() {
  try {
    localStorage.setItem(STORAGE_KEYS.prefs, JSON.stringify(state.prefs));
  } catch {
    // Ignore quota errors
  }
}

function saveApiKeyToStorage(key) {
  state.apiKey = key.trim();
  try {
    if (state.apiKey) {
      localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
    } else {
      localStorage.removeItem(STORAGE_KEYS.apiKey);
    }
  } catch {
    // Ignore
  }
  updateApiStatusUI();
}

function saveQuickHistory() {
  try {
    localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.quickHistory.slice(0, 15)));
  } catch {
    // Ignore
  }
}

function updateApiStatusUI() {
  const btn = $('api-status-btn');
  const label = $('api-status-label');
  if (state.apiKey.trim()) {
    btn.classList.remove('is-missing');
    btn.classList.add('is-ready');
    label.textContent = 'HERE API Key Configured';
  } else if (state.serverHasDefaultKey) {
    btn.classList.remove('is-missing');
    btn.classList.add('is-ready');
    label.textContent = 'HERE API Key (Server Env)';
  } else {
    btn.classList.remove('is-ready');
    btn.classList.add('is-missing');
    label.textContent = 'HERE API Key Not Set';
  }
}

function openSettingsDrawer() {
  $('settings-api-key').value = state.apiKey;
  $('settings-units').value = state.prefs.units;
  $('settings-target-point').value = state.prefs.targetPoint;
  $('settings-warn-miles').value = state.prefs.warnMiles;
  $('settings-crit-miles').value = state.prefs.criticalMiles;
  $('settings-concurrency').value = String(state.prefs.concurrency);
  $('settings-key-status').classList.add('is-hidden');

  $('settings-backdrop').classList.remove('is-hidden');
  $('settings-drawer').classList.remove('is-hidden');
  $('settings-api-key').focus();
}

function closeSettingsDrawer() {
  $('settings-backdrop').classList.add('is-hidden');
  $('settings-drawer').classList.add('is-hidden');
}

async function testHereApiKey() {
  const key = $('settings-api-key').value.trim();
  const statusEl = $('settings-key-status');
  statusEl.className = 'key-test-status';
  statusEl.textContent = 'Testing connection to HERE Geocoding & Search API v7…';
  statusEl.classList.remove('is-hidden');

  try {
    const { data } = await safeFetchJson('/api/here/test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { 'X-Here-Api-Key': key } : {})
      }
    });
    if (data.ok) {
      saveApiKeyToStorage(key);
      statusEl.className = 'key-test-status is-ok';
      statusEl.textContent = `${data.message}${data.sample?.title ? ` Verified sample: ${data.sample.title}` : ''}`;
      showToast('HERE API key verified & saved');
    } else {
      statusEl.className = 'key-test-status is-error';
      statusEl.textContent = data.error || 'Connection test failed.';
    }
  } catch (err) {
    statusEl.className = 'key-test-status is-error';
    statusEl.textContent = `Network error while testing key: ${err.message}`;
  }
}

// ==================== NAVIGATION ====================
function switchView(view) {
  state.activeView = view;
  const isQuick = view === 'quick';

  $('view-quick').classList.toggle('is-active', isQuick);
  $('view-csv').classList.toggle('is-active', !isQuick);

  $('nav-quick-btn').classList.toggle('is-active', isQuick);
  $('nav-quick-btn').setAttribute('aria-pressed', String(isQuick));
  $('nav-csv-btn').classList.toggle('is-active', !isQuick);
  $('nav-csv-btn').setAttribute('aria-pressed', String(!isQuick));

  if (isQuick) {
    quickMap?.invalidateSize();
  } else {
    csvMap?.init();
    csvMap?.invalidateSize();
  }
}

// ==================== QUICK CHECKER ====================
function showQuickAlert(message, offerSettings = false) {
  const el = $('quick-alert');
  el.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = message;
  el.appendChild(span);

  if (offerSettings) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm';
    btn.textContent = 'Open Settings';
    btn.addEventListener('click', openSettingsDrawer);
    el.appendChild(btn);
  }
  el.classList.remove('is-hidden');
}

function hideQuickAlert() {
  $('quick-alert').classList.add('is-hidden');
}

function updateQuickPrecisionChip() {
  const latStr = $('quick-lat').value.trim();
  const lngStr = $('quick-lng').value.trim();
  const chip = $('quick-precision-chip');

  if (!latStr && !lngStr) {
    chip.className = 'meta-chip';
    chip.textContent = 'Awaiting coordinates';
    return;
  }

  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (!isValidLatLng(lat, lng)) {
    chip.className = 'meta-chip is-risk';
    chip.textContent = 'Invalid WGS84 range (lat ±90, lng ±180)';
    return;
  }

  const minDec = Math.min(countDecimals(latStr), countDecimals(lngStr));
  const desc = describePrecision(minDec);
  chip.className = `meta-chip ${minDec <= 2 ? 'is-risk' : minDec >= 5 ? 'is-good' : ''}`;
  chip.textContent = `${minDec} dec · ${desc}`;

  // Show immediate pin on map if no full comparison is showing yet
  if (!state.quickResult) {
    quickMap?.showPreviewPoint(lat, lng, 'Route Planner Coordinate');
  }
}

function applyGrabbedCoords(rawText, target = 'source') {
  const parsed = parseCoordinateString(rawText);
  const feedback = $('quick-grab-feedback');

  if (!parsed) {
    if (target === 'source' && rawText.trim()) {
      feedback.className = 'grab-feedback is-error';
      feedback.textContent = 'Could not recognize two coordinates in that string. Try "lat, lng", DMS, or a map URL.';
      feedback.classList.remove('is-hidden');
    }
    return false;
  }

  if (target === 'source') {
    $('quick-lat').value = parsed.latStr;
    $('quick-lng').value = parsed.lngStr;
    flashGrabbed($('quick-lat'), $('quick-lng'));

    feedback.className = 'grab-feedback';
    feedback.textContent = `Grabbed & split (${parsed.format}): ${parsed.latStr} / ${parsed.lngStr}`;
    feedback.classList.remove('is-hidden');

    state.quickResult = null;
    updateQuickPrecisionChip();
  } else {
    $('quick-ref-lat').value = parsed.latStr;
    $('quick-ref-lng').value = parsed.lngStr;
    flashGrabbed($('quick-ref-lat'), $('quick-ref-lng'));
    showToast(`Split reference coords (${parsed.format})`);
  }

  return true;
}

function setQuickMode(mode) {
  state.quickMode = mode;
  for (const m of ['forward', 'reverse', 'direct']) {
    const btn = $(`qmode-${m}`);
    const panel = $(`qmode-panel-${m}`);
    const active = m === mode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
    panel.classList.toggle('is-hidden', !active);
  }

  const runBtn = $('quick-run-btn');
  if (mode === 'forward') {
    runBtn.textContent = 'Compare Address Against HERE';
  } else if (mode === 'reverse') {
    runBtn.textContent = 'Reverse Lookup on HERE';
  } else {
    runBtn.textContent = 'Calculate Coordinate Drift';
  }
  hideQuickAlert();
}

function renderQuickResult(data, meta = {}) {
  state.quickResult = data;
  const panel = $('quick-result-panel');
  panel.classList.remove('is-hidden');

  if (data.status === 'not_found' || !data.comparison) {
    $('qr-distance-primary').textContent = 'No Match';
    $('qr-distance-secondary').textContent = data.error || 'HERE returned no results.';
    $('qr-severity-badge').className = 'severity-badge is-error';
    $('qr-severity-badge').textContent = 'Not Found';
    $('qr-bearing').textContent = '—';
    $('qr-diagnosis-box').className = 'diagnosis-card is-warning';
    $('qr-diagnosis-title').textContent = 'Unmatched Query';
    $('qr-diagnosis-detail').textContent = data.error || 'Check address formatting or try reverse lookup.';
    $('qr-diff-source').textContent = data.source ? `${data.source.lat}, ${data.source.lng}` : '—';
    $('qr-diff-here').textContent = '—';
    $('qr-delta-line').textContent = '';
    $('qr-addresses').innerHTML = '';
    $('qr-external-links').innerHTML = '';
    if (data.source) {
      quickMap?.showPreviewPoint(data.source.lat, data.source.lng, 'Route Planner (No HERE Match)');
    }
    return;
  }

  const c = data.comparison;
  const units = state.prefs.units;
  $('qr-distance-primary').textContent = formatDistance(c.meters, units);
  $('qr-distance-secondary').textContent = formatSecondaryDistance(c.meters, units);

  const badge = $('qr-severity-badge');
  badge.className = `severity-badge is-${c.severity}`;
  badge.textContent = severityLabel(c.severity);

  $('qr-bearing').textContent = `${c.bearingDeg}° ${c.bearingCardinal}`;

  const primaryDiag = c.diagnosis?.primary || {
    severity: c.severity,
    label: 'Comparison Complete',
    detail: ''
  };
  const diagBox = $('qr-diagnosis-box');
  diagBox.className = `diagnosis-card is-${primaryDiag.severity === 'info' ? 'warning' : primaryDiag.severity}`;
  $('qr-diagnosis-title').textContent = primaryDiag.label;
  $('qr-diagnosis-detail').textContent = primaryDiag.detail;

  $('qr-point-type').textContent =
    data.target.pointType === 'access'
      ? 'vs HERE Nav Access'
      : data.target.pointType === 'reference'
        ? 'vs Pasted Reference'
        : 'vs HERE Rooftop Position';

  const { sourceHtml, hereHtml } = renderDiffPairHtml(
    data.source.lat,
    data.source.lng,
    data.target.lat,
    data.target.lng
  );
  $('qr-diff-source').innerHTML = sourceHtml;
  $('qr-diff-here').innerHTML = hereHtml;
  $('qr-delta-line').textContent = `ΔLat ${c.deltaLat >= 0 ? '+' : ''}${c.deltaLat.toFixed(6)}°  ·  ΔLng ${c.deltaLng >= 0 ? '+' : ''}${c.deltaLng.toFixed(6)}°`;

  // Address details
  const addrWrap = $('qr-addresses');
  addrWrap.innerHTML = '';

  if (data.here) {
    const score = data.here.scoring?.queryScore;
    const metaParts = [
      data.here.resultType ? `Type: ${data.here.resultType}` : null,
      data.here.houseNumberType ? `Match: ${data.here.houseNumberType}` : null,
      score !== undefined ? `Score: ${(score * 100).toFixed(0)}%` : null,
      c.accessDistance ? `Nav Access Drift: ${formatDistance(c.accessDistance.meters, units)}` : null
    ].filter(Boolean);

    const card = document.createElement('div');
    card.className = 'addr-card';
    card.innerHTML =
      `<div class="addr-card-label">HERE Official Match</div>` +
      `<div class="addr-card-value">${escapeHtml(data.here.title)}</div>` +
      (metaParts.length ? `<div class="addr-card-meta">${escapeHtml(metaParts.join(' · '))}</div>` : '');
    addrWrap.appendChild(card);

    // In reverse mode, offer a 1-click button to forward-check the returned address
    if (data.mode === 'reverse' && data.here.title) {
      const fwdBtn = document.createElement('button');
      fwdBtn.type = 'button';
      fwdBtn.className = 'link-btn';
      fwdBtn.style.marginTop = '6px';
      fwdBtn.textContent = 'Forward-geocode this address →';
      fwdBtn.addEventListener('click', () => {
        $('quick-address').value = data.here.title;
        setQuickMode('forward');
        runQuickCheck();
      });
      card.appendChild(fwdBtn);
    }
  }

  if (data.sourceReverse?.title) {
    const revCard = document.createElement('div');
    revCard.className = 'addr-card';
    revCard.innerHTML =
      `<div class="addr-card-label">Where Route Planner Pin Actually Landed</div>` +
      `<div class="addr-card-value">${escapeHtml(data.sourceReverse.title)}</div>` +
      `<div class="addr-card-meta">Reverse-geocoded from route planner coordinates</div>`;
    addrWrap.appendChild(revCard);
  }

  // External cross-check links
  const linksEl = $('qr-external-links');
  linksEl.innerHTML =
    `<a class="ext-link" href="${data.target.hereUrl}" target="_blank" rel="noopener noreferrer">HERE Pin on maps.here.com ↗</a>` +
    `<a class="ext-link" href="${data.source.hereUrl}" target="_blank" rel="noopener noreferrer">Route Pin on maps.here.com ↗</a>` +
    `<a class="ext-link" href="${data.source.googleUrl}" target="_blank" rel="noopener noreferrer">Route Pin on Google Maps ↗</a>`;

  quickMap?.showComparison(data, meta.label || '');
}

async function runQuickCheck() {
  hideQuickAlert();

  // If user typed a combined string into smart paste without blurring, parse it first
  const smartRaw = $('quick-smart-paste').value.trim();
  if (smartRaw && (!$('quick-lat').value.trim() || !$('quick-lng').value.trim())) {
    applyGrabbedCoords(smartRaw, 'source');
  }

  const latStr = $('quick-lat').value.trim();
  const lngStr = $('quick-lng').value.trim();
  const sourceLat = Number(latStr);
  const sourceLng = Number(lngStr);

  if (!latStr || !lngStr || !isValidLatLng(sourceLat, sourceLng)) {
    showQuickAlert('Enter or paste valid Route Planner latitude and longitude coordinates.');
    return;
  }

  const payload = {
    mode: state.quickMode,
    sourceLat,
    sourceLng,
    sourceLatRaw: latStr,
    sourceLngRaw: lngStr,
    warnMiles: state.prefs.warnMiles,
    criticalMiles: state.prefs.criticalMiles,
    useAccessPoint: state.prefs.targetPoint === 'access',
    reverseOnDrift: true
  };

  if (state.quickMode === 'forward') {
    const address = $('quick-address').value.trim();
    if (!address) {
      showQuickAlert('Enter a stop address to compare against HERE, or switch to HERE Reverse / 2nd Coord Pair.');
      return;
    }
    if (!hasEffectiveApiKey()) {
      showQuickAlert('Add your HERE API key in Settings to run live address lookups (or use 2nd Coord Pair mode).', true);
      return;
    }
    payload.address = address;
  } else if (state.quickMode === 'reverse') {
    if (!hasEffectiveApiKey()) {
      showQuickAlert('Add your HERE API key in Settings to run HERE Reverse Geocoding.', true);
      return;
    }
  } else if (state.quickMode === 'direct') {
    const refPaste = $('quick-ref-paste').value.trim();
    if (refPaste && (!$('quick-ref-lat').value.trim() || !$('quick-ref-lng').value.trim())) {
      applyGrabbedCoords(refPaste, 'ref');
    }
    const refLat = Number($('quick-ref-lat').value.trim());
    const refLng = Number($('quick-ref-lng').value.trim());
    if (!$('quick-ref-lat').value.trim() || !$('quick-ref-lng').value.trim() || !isValidLatLng(refLat, refLng)) {
      showQuickAlert('Paste or enter a valid second reference coordinate pair.');
      return;
    }
    payload.refLat = refLat;
    payload.refLng = refLng;
    payload.enrichWithHere = hasEffectiveApiKey();
  }

  const btn = $('quick-run-btn');
  const prevText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Checking…';

  try {
    let data = null;
    if (state.quickMode === 'direct' && !payload.enrichWithHere) {
      data = computeDirectComparisonLocal(payload);
    } else {
      const { resp, data: apiData } = await safeFetchJson('/api/here/compare', {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify(payload)
      });
      if (!resp.ok || !apiData.ok) {
        if (state.quickMode === 'direct') {
          data = computeDirectComparisonLocal(payload);
        } else {
          showQuickAlert(apiData.error || 'Comparison failed.', resp.status === 400 || resp.status === 401);
          return;
        }
      } else {
        data = apiData;
      }
    }

    renderQuickResult(data, { label: payload.address || '' });

    // Record in quick history
    if (data.comparison) {
      const entry = {
        ts: Date.now(),
        mode: state.quickMode,
        latStr,
        lngStr,
        address: payload.address || data.here?.title || '',
        refLat: payload.refLat ?? null,
        refLng: payload.refLng ?? null,
        meters: data.comparison.meters,
        severity: data.comparison.severity,
        diagnosis: data.comparison.diagnosis?.primary?.label || ''
      };
      state.quickHistory = [entry, ...state.quickHistory.filter((h) => !(h.latStr === latStr && h.lngStr === lngStr && h.address === entry.address))].slice(0, 12);
      saveQuickHistory();
      renderQuickHistory();
    }
  } catch (err) {
    showQuickAlert(`Request failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
}

function renderQuickHistory() {
  const panel = $('quick-history-panel');
  const list = $('quick-history-list');
  if (!state.quickHistory.length) {
    panel.classList.add('is-hidden');
    return;
  }
  panel.classList.remove('is-hidden');
  list.innerHTML = '';

  for (const item of state.quickHistory) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history-item';
    btn.innerHTML =
      `<div>` +
        `<div class="history-item-title">${escapeHtml(item.address || `${item.latStr}, ${item.lngStr}`)}</div>` +
        `<div class="history-item-sub mono">${escapeHtml(item.latStr)}, ${escapeHtml(item.lngStr)} · ${escapeHtml(item.diagnosis)}</div>` +
      `</div>` +
      `<span class="severity-badge is-${escapeHtml(item.severity)} mono">${escapeHtml(formatDistance(item.meters, state.prefs.units))}</span>`;

    btn.addEventListener('click', () => {
      $('quick-lat').value = item.latStr;
      $('quick-lng').value = item.lngStr;
      $('quick-address').value = item.address || '';
      if (item.mode === 'direct' && item.refLat != null && item.refLng != null) {
        $('quick-ref-lat').value = String(item.refLat);
        $('quick-ref-lng').value = String(item.refLng);
      }
      setQuickMode(item.mode);
      updateQuickPrecisionChip();
      runQuickCheck();
    });
    li.appendChild(btn);
    list.appendChild(li);
  }
}

// ==================== CSV BATCH AUDITOR ====================
function showCsvAlert(message, offerSettings = false) {
  const el = $('csv-alert');
  el.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = message;
  el.appendChild(span);

  if (offerSettings) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm';
    btn.textContent = 'Open Settings';
    btn.addEventListener('click', openSettingsDrawer);
    el.appendChild(btn);
  }
  el.classList.remove('is-hidden');
}

function hideCsvAlert() {
  $('csv-alert').classList.add('is-hidden');
}

function populateSelect(selectEl, headers, selectedValue = '', allowBlank = true) {
  selectEl.innerHTML = '';
  if (allowBlank) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '— None —';
    selectEl.appendChild(opt);
  }
  for (const h of headers) {
    const opt = document.createElement('option');
    opt.value = h;
    opt.textContent = h;
    if (h === selectedValue) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

function getCsvMapping() {
  return {
    idCol: $('map-col-id').value,
    coordMode: $('map-coord-mode').value,
    latCol: $('map-col-lat').value,
    lngCol: $('map-col-lng').value,
    combinedCol: $('map-col-combined').value,
    compareMode: $('map-compare-mode').value,
    addressCol: $('map-col-address').value,
    streetCol: $('map-col-street').value,
    cityCol: $('map-col-city').value,
    stateCol: $('map-col-state').value,
    zipCol: $('map-col-zip').value,
    refLatCol: $('map-col-ref-lat').value,
    refLngCol: $('map-col-ref-lng').value,
    reverseOnDrift: $('opt-reverse-on-drift').checked
  };
}

function extractRowInputs(rawRow, mapping, idx) {
  const stopLabel = (mapping.idCol && rawRow[mapping.idCol]) ? rawRow[mapping.idCol] : `Row ${idx + 1}`;
  let sourceLat = NaN;
  let sourceLng = NaN;
  let sourceLatRaw = '';
  let sourceLngRaw = '';
  let parseNote = '';

  if (mapping.coordMode === 'combined') {
    const raw = rawRow[mapping.combinedCol] || '';
    const parsed = parseCoordinateString(raw);
    if (parsed) {
      sourceLat = parsed.lat;
      sourceLng = parsed.lng;
      sourceLatRaw = parsed.latStr;
      sourceLngRaw = parsed.lngStr;
      parseNote = parsed.format;
    }
  } else {
    sourceLatRaw = rawRow[mapping.latCol] || '';
    sourceLngRaw = rawRow[mapping.lngCol] || '';
    // Be forgiving if someone put a combined string inside the lat column
    if (sourceLatRaw && !sourceLngRaw) {
      const parsed = parseCoordinateString(sourceLatRaw);
      if (parsed) {
        sourceLat = parsed.lat;
        sourceLng = parsed.lng;
        sourceLatRaw = parsed.latStr;
        sourceLngRaw = parsed.lngStr;
      }
    } else {
      sourceLat = Number(sourceLatRaw);
      sourceLng = Number(sourceLngRaw);
    }
  }

  let address = '';
  let structuredAddress = null;
  let refLat = null;
  let refLng = null;

  if (mapping.compareMode === 'forward-single') {
    address = rawRow[mapping.addressCol] || '';
  } else if (mapping.compareMode === 'forward-multi') {
    const street = mapping.streetCol ? rawRow[mapping.streetCol] || '' : '';
    const city = mapping.cityCol ? rawRow[mapping.cityCol] || '' : '';
    const st = mapping.stateCol ? rawRow[mapping.stateCol] || '' : '';
    const zip = mapping.zipCol ? rawRow[mapping.zipCol] || '' : '';
    address = [street, city, [st, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    structuredAddress = { street, city, state: st, postalCode: zip };
  } else if (mapping.compareMode === 'direct') {
    const rLat = rawRow[mapping.refLatCol];
    const rLng = rawRow[mapping.refLngCol];
    refLat = rLat !== undefined && rLat !== '' ? Number(rLat) : null;
    refLng = rLng !== undefined && rLng !== '' ? Number(rLng) : null;
    address = mapping.addressCol ? rawRow[mapping.addressCol] || '' : '';
  }

  return {
    stopLabel,
    sourceLat,
    sourceLng,
    sourceLatRaw,
    sourceLngRaw,
    parseNote,
    address,
    structuredAddress,
    refLat,
    refLng
  };
}

function updateCsvMapperVisibility() {
  const coordMode = $('map-coord-mode').value;
  $('map-separate-coords').classList.toggle('is-hidden', coordMode !== 'separate');
  $('map-combined-coords').classList.toggle('is-hidden', coordMode !== 'combined');

  const compareMode = $('map-compare-mode').value;
  $('map-addr-single').classList.toggle('is-hidden', compareMode !== 'forward-single');
  $('map-addr-multi').classList.toggle('is-hidden', compareMode !== 'forward-multi');
  $('map-ref-coords').classList.toggle('is-hidden', compareMode !== 'direct');

  const startBtn = $('csv-start-btn');
  startBtn.textContent =
    compareMode === 'direct'
      ? `Compare ${state.csv.rawRows.length} Stops (Offline Reference)`
      : `Audit ${state.csv.rawRows.length} Stops Against HERE`;

  renderCsvPreview();
}

function renderCsvPreview() {
  const tbody = $('csv-preview-body');
  tbody.innerHTML = '';
  const mapping = getCsvMapping();
  const sample = state.csv.rawRows.slice(0, 3);

  sample.forEach((rawRow, idx) => {
    const info = extractRowInputs(rawRow, mapping, idx);
    const valid = isValidLatLng(info.sourceLat, info.sourceLng);
    let targetSummary = '';
    if (mapping.compareMode === 'reverse') {
      targetSummary = 'HERE Reverse Geocode';
    } else if (mapping.compareMode === 'direct') {
      targetSummary = isValidLatLng(info.refLat, info.refLng)
        ? `${info.refLat}, ${info.refLng}`
        : 'Missing reference coords';
    } else {
      targetSummary = info.address || 'Missing address';
    }

    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td class="mono">${idx + 1}</td>` +
      `<td>${escapeHtml(info.stopLabel)}</td>` +
      `<td class="mono">${valid ? `${escapeHtml(info.sourceLatRaw)}, ${escapeHtml(info.sourceLngRaw)}` : '<span style="color:#c93b2b">Invalid / Missing</span>'}</td>` +
      `<td>${escapeHtml(targetSummary)}</td>`;
    tbody.appendChild(tr);
  });
}

function loadCsvText(text, filename) {
  hideCsvAlert();
  const { headers, rows } = parseCsv(text);
  if (!headers.length || !rows.length) {
    showCsvAlert('CSV appears empty or could not be parsed. Ensure it has a header row and at least one data row.');
    return;
  }

  state.csv.filename = filename;
  state.csv.headers = headers;
  state.csv.rawRows = rows;
  state.csv.results = [];
  state.csv.selectedIndex = null;
  state.csv.completedCount = 0;

  $('csv-filename').textContent = filename;
  $('csv-row-summary').textContent = `${rows.length.toLocaleString()} stops · ${headers.length} columns`;
  $('nav-csv-count').textContent = String(rows.length);
  $('nav-csv-count').classList.remove('is-hidden');

  const detected = detectColumns(headers);
  populateSelect($('map-col-id'), headers, detected.id, true);
  populateSelect($('map-col-lat'), headers, detected.lat, true);
  populateSelect($('map-col-lng'), headers, detected.lng, true);
  populateSelect($('map-col-combined'), headers, detected.combinedCoords, true);
  populateSelect($('map-col-address'), headers, detected.address, true);
  populateSelect($('map-col-street'), headers, detected.address, true);
  populateSelect($('map-col-city'), headers, detected.city, true);
  populateSelect($('map-col-state'), headers, detected.state, true);
  populateSelect($('map-col-zip'), headers, detected.postalCode, true);
  populateSelect($('map-col-ref-lat'), headers, detected.refLat, true);
  populateSelect($('map-col-ref-lng'), headers, detected.refLng, true);

  // Pick smart default coordinate mode
  if (!detected.lat && !detected.lng && detected.combinedCoords) {
    $('map-coord-mode').value = 'combined';
  } else {
    $('map-coord-mode').value = 'separate';
  }

  // Pick smart default comparison mode
  if (detected.refLat && detected.refLng && !hasEffectiveApiKey()) {
    $('map-compare-mode').value = 'direct';
  } else if (detected.address) {
    $('map-compare-mode').value = 'forward-single';
  } else if (detected.city || detected.postalCode) {
    $('map-compare-mode').value = 'forward-multi';
  } else if (detected.refLat && detected.refLng) {
    $('map-compare-mode').value = 'direct';
  } else {
    $('map-compare-mode').value = 'reverse';
  }

  $('csv-dropzone').classList.add('is-hidden');
  $('csv-mapper-section').classList.remove('is-hidden');
  $('csv-results-workspace').classList.add('is-hidden');
  $('toggle-mapper-btn').classList.add('is-hidden');
  $('csv-setup-body').classList.remove('is-hidden');
  state.csv.setupCollapsed = false;

  updateCsvMapperVisibility();
}

async function processSingleBatchRow(rowEntry, mapping) {
  const { index, raw } = rowEntry;
  const inputs = extractRowInputs(raw, mapping, index);
  rowEntry.stopLabel = inputs.stopLabel;
  rowEntry.inputAddress = inputs.address;

  if (!isValidLatLng(inputs.sourceLat, inputs.sourceLng)) {
    rowEntry.status = 'error';
    rowEntry.error = `Invalid source coordinates (${inputs.sourceLatRaw || 'empty'}, ${inputs.sourceLngRaw || 'empty'})`;
    return;
  }

  const mode =
    mapping.compareMode === 'direct'
      ? 'direct'
      : mapping.compareMode === 'reverse'
        ? 'reverse'
        : 'forward';

  if (mode === 'forward' && !inputs.address) {
    rowEntry.status = 'error';
    rowEntry.error = 'Missing address for forward geocode';
    return;
  }
  if (mode === 'direct' && !isValidLatLng(inputs.refLat, inputs.refLng)) {
    rowEntry.status = 'error';
    rowEntry.error = 'Invalid or missing reference lat/lng';
    return;
  }

  const payload = {
    mode,
    sourceLat: inputs.sourceLat,
    sourceLng: inputs.sourceLng,
    sourceLatRaw: inputs.sourceLatRaw,
    sourceLngRaw: inputs.sourceLngRaw,
    address: inputs.address,
    structuredAddress: inputs.structuredAddress,
    refLat: inputs.refLat,
    refLng: inputs.refLng,
    warnMiles: state.prefs.warnMiles,
    criticalMiles: state.prefs.criticalMiles,
    useAccessPoint: state.prefs.targetPoint === 'access',
    reverseOnDrift: mapping.reverseOnDrift,
    enrichWithHere: false
  };

  if (mode === 'direct') {
    const localData = computeDirectComparisonLocal(payload);
    rowEntry.result = localData;
    rowEntry.status = 'done';
    rowEntry.error = '';
    return;
  }

  let attempts = 0;
  while (attempts < 3) {
    attempts++;
    try {
      const { resp, data } = await safeFetchJson('/api/here/compare', {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify(payload)
      });

      if (resp.status === 429 && attempts < 3) {
        const waitMs = Math.max(1000, (data.retryAfter || 2) * 1000) * attempts;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      if (!resp.ok || !data.ok) {
        rowEntry.status = 'error';
        rowEntry.error = data.error || `HTTP ${resp.status}`;
        if (resp.status === 401 || resp.status === 403) {
          // Stop batch immediately on invalid API key so we don't spam 401s
          state.csv.cancelled = true;
          showCsvAlert(data.error || 'HERE API key rejected. Check Settings.', true);
        }
        return;
      }

      rowEntry.result = data;
      rowEntry.status = data.status === 'matched' ? 'done' : 'error';
      rowEntry.error = data.status === 'matched' ? '' : data.error || 'No HERE match';
      return;
    } catch (err) {
      if (attempts >= 3) {
        rowEntry.status = 'error';
        rowEntry.error = err.message || 'Network error';
        return;
      }
      await new Promise((r) => setTimeout(r, 600 * attempts));
    }
  }
}

async function runCsvBatch({ retryErrorsOnly = false } = {}) {
  hideCsvAlert();
  const mapping = getCsvMapping();

  if (mapping.compareMode !== 'direct' && !hasEffectiveApiKey()) {
    showCsvAlert(
      'Enter your HERE API key in Settings to audit against HERE Geocoding & Search API v7 (or switch Comparison Source to Reference Lat/Lng Columns for offline diffing).',
      true
    );
    return;
  }

  if (!retryErrorsOnly) {
    state.csv.results = state.csv.rawRows.map((raw, idx) => ({
      index: idx,
      stopLabel: `Row ${idx + 1}`,
      inputAddress: '',
      raw,
      status: 'pending',
      error: '',
      result: null
    }));
    state.csv.selectedIndex = null;
  }

  const queue = state.csv.results.filter((r) =>
    retryErrorsOnly ? r.status === 'error' : r.status === 'pending'
  );
  if (!queue.length) return;

  state.csv.running = true;
  state.csv.paused = false;
  state.csv.cancelled = false;

  $('csv-results-workspace').classList.remove('is-hidden');
  $('toggle-mapper-btn').classList.remove('is-hidden');
  $('csv-start-btn').disabled = true;
  $('csv-pause-btn').classList.remove('is-hidden');
  $('csv-pause-btn').textContent = 'Pause';
  $('csv-cancel-btn').classList.remove('is-hidden');
  $('csv-retry-btn').classList.add('is-hidden');
  $('csv-progress-wrap').classList.remove('is-hidden');

  csvMap?.init();
  csvMap?.invalidateSize();

  const total = state.csv.results.length;
  let cursor = 0;
  const concurrency = Math.max(1, Math.min(8, Number(state.prefs.concurrency) || 4));

  const updateProgress = () => {
    const done = state.csv.results.filter((r) => r.status === 'done' || r.status === 'error').length;
    const pct = total ? Math.round((done / total) * 100) : 0;
    $('csv-progress-bar').style.width = `${pct}%`;
    $('csv-progress-pct').textContent = `${pct}%`;
    $('csv-progress-text').textContent = state.csv.paused
      ? `Paused (${done} / ${total})`
      : `Audited ${done.toLocaleString()} of ${total.toLocaleString()} stops`;
  };

  let lastRender = 0;
  const throttledRender = (force = false) => {
    const now = Date.now();
    if (force || now - lastRender > 120) {
      lastRender = now;
      updateProgress();
      renderCsvKpis();
      renderCsvTable();
    }
  };

  const worker = async () => {
    while (cursor < queue.length && !state.csv.cancelled) {
      while (state.csv.paused && !state.csv.cancelled) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (state.csv.cancelled) break;
      const item = queue[cursor++];
      if (!item) break;
      await processSingleBatchRow(item, mapping);
      throttledRender(false);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));

  state.csv.running = false;
  state.csv.paused = false;
  $('csv-start-btn').disabled = false;
  $('csv-pause-btn').classList.add('is-hidden');
  $('csv-cancel-btn').classList.add('is-hidden');

  const errorCount = state.csv.results.filter((r) => r.status === 'error').length;
  $('csv-retry-btn').classList.toggle('is-hidden', errorCount === 0);

  throttledRender(true);

  if (!state.csv.cancelled) {
    $('csv-progress-text').textContent = `Audit complete (${total.toLocaleString()} stops)`;
    // Collapse setup panel slightly for breathing room and select worst drift stop automatically
    const filtered = getFilteredSortedCsvRows();
    if (filtered.length > 0 && state.csv.selectedIndex === null) {
      selectCsvRow(filtered[0].index);
    } else {
      refreshCsvMap();
    }
    showToast(`Audit complete: ${total} stops checked`);
  } else {
    $('csv-progress-text').textContent = 'Audit cancelled';
  }
}

function renderCsvKpis() {
  const rows = state.csv.results.filter((r) => r.status === 'done' || r.status === 'error');
  const matched = rows.filter((r) => r.result?.comparison);

  const critical = matched.filter((r) => r.result.comparison.severity === 'critical').length;
  const warning = matched.filter((r) => r.result.comparison.severity === 'warning').length;
  const ok = matched.filter((r) => r.result.comparison.severity === 'ok').length;
  const malformed = matched.filter((r) =>
    isMalformedCode(r.result.comparison.diagnosis?.primary?.code)
  ).length;
  const maxMeters = matched.reduce((acc, r) => Math.max(acc, r.result.comparison.meters || 0), 0);

  $('kpi-total').textContent = rows.length.toLocaleString();
  $('kpi-critical').textContent = critical.toLocaleString();
  $('kpi-warning').textContent = warning.toLocaleString();
  $('kpi-ok').textContent = ok.toLocaleString();
  $('kpi-max').textContent = matched.length ? formatDistance(maxMeters, state.prefs.units) : '—';
  $('kpi-malformed').textContent = malformed.toLocaleString();

  $('kpi-crit-thresh').textContent = `≥${state.prefs.criticalMiles} mi`;
  $('kpi-warn-thresh').textContent = `≥${state.prefs.warnMiles} mi`;
}

function getFilteredSortedCsvRows() {
  const filter = state.csv.filter;
  const q = state.csv.search.trim().toLowerCase();

  const filtered = state.csv.results.filter((row) => {
    if (row.status === 'pending') return false;
    const sev = row.result?.comparison?.severity || 'error';
    const diagCode = row.result?.comparison?.diagnosis?.primary?.code || '';

    if (filter === 'critical' && sev !== 'critical') return false;
    if (filter === 'warning' && sev !== 'warning') return false;
    if (filter === 'ok' && sev !== 'ok') return false;
    if (filter === 'error' && row.status !== 'error') return false;
    if (filter === 'malformed' && !isMalformedCode(diagCode)) return false;

    if (q) {
      const hay = [
        row.stopLabel,
        row.inputAddress,
        row.result?.here?.title,
        row.result?.sourceReverse?.title,
        row.result?.comparison?.diagnosis?.primary?.label,
        row.error
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sort = state.csv.sort;
  filtered.sort((a, b) => {
    if (sort === 'row-asc') return a.index - b.index;
    if (sort === 'id-asc') return String(a.stopLabel).localeCompare(String(b.stopLabel));
    const am = a.result?.comparison?.meters ?? -1;
    const bm = b.result?.comparison?.meters ?? -1;
    return sort === 'drift-asc' ? am - bm : bm - am;
  });

  return filtered;
}

function renderCsvTable() {
  const rows = getFilteredSortedCsvRows();
  const tbody = $('csv-results-body');
  const units = state.prefs.units;

  $('csv-showing-count').textContent = `Showing ${rows.length.toLocaleString()} of ${state.csv.results.length.toLocaleString()} stops`;
  tbody.innerHTML = '';

  if (rows.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="6" style="text-align:center;color:var(--ink-muted);padding:24px;">No stops match the current filter.</td>`;
    tbody.appendChild(tr);
    return;
  }

  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.className = `result-row${row.index === state.csv.selectedIndex ? ' is-selected' : ''}`;
    tr.dataset.index = String(row.index);

    if (row.status === 'error' || !row.result?.comparison) {
      tr.innerHTML =
        `<td><div class="cell-title">${escapeHtml(row.stopLabel)}</div><div class="cell-sub">Row ${row.index + 1}</div></td>` +
        `<td><span class="severity-badge is-error">Error</span></td>` +
        `<td colspan="4" style="color:var(--source-red)">${escapeHtml(row.error || 'Comparison failed')}</td>`;
    } else {
      const c = row.result.comparison;
      const diag = c.diagnosis?.primary;
      const src = row.result.source;
      const tgt = row.result.target;
      const diagSev = diag?.severity === 'info' ? 'warning' : diag?.severity || c.severity;

      tr.innerHTML =
        `<td>` +
          `<div class="cell-title">${escapeHtml(row.stopLabel)}</div>` +
          `<div class="cell-sub">Row ${row.index + 1}</div>` +
        `</td>` +
        `<td>` +
          `<div class="mono" style="font-weight:600">${escapeHtml(formatDistance(c.meters, units))}</div>` +
          `<span class="severity-badge is-${escapeHtml(c.severity)}" style="margin-top:3px">${escapeHtml(c.bearingCardinal)}</span>` +
        `</td>` +
        `<td>` +
          `<span class="diag-chip is-${escapeHtml(diagSev)}">${escapeHtml(diag?.label || '—')}</span>` +
        `</td>` +
        `<td class="mono" style="white-space:nowrap">${src.lat.toFixed(5)}, ${src.lng.toFixed(5)}</td>` +
        `<td class="mono" style="white-space:nowrap">${tgt.lat.toFixed(5)}, ${tgt.lng.toFixed(5)}</td>` +
        `<td>` +
          `<div class="cell-sub" style="color:var(--ink-primary);font-weight:500" title="${escapeHtml(row.result.here?.title || row.inputAddress)}">${escapeHtml(row.result.here?.title || row.inputAddress || '—')}</div>` +
          (row.result.sourceReverse?.title
            ? `<div class="cell-sub" title="${escapeHtml(row.result.sourceReverse.title)}">Landed: ${escapeHtml(row.result.sourceReverse.title)}</div>`
            : '') +
        `</td>`;
    }

    tr.addEventListener('click', () => selectCsvRow(row.index));
    tbody.appendChild(tr);
  }
}

function selectCsvRow(index) {
  state.csv.selectedIndex = index;
  renderCsvTable();
  const row = state.csv.results.find((r) => r.index === index);
  renderStopInspector(row);
  refreshCsvMap();
}

function refreshCsvMap() {
  if (!csvMap) return;
  if (state.csv.mapMode === 'all') {
    csvMap.showAllVectors(getFilteredSortedCsvRows(), (idx) => {
      state.csv.mapMode = 'selected';
      $('csv-map-selected-btn').classList.add('is-active');
      $('csv-map-all-btn').classList.remove('is-active');
      selectCsvRow(idx);
    });
  } else {
    const row = state.csv.results.find((r) => r.index === state.csv.selectedIndex);
    if (row?.result) {
      csvMap.showComparison(row.result, row.stopLabel);
    }
  }
}

function renderStopInspector(row) {
  const el = $('csv-stop-inspector');
  if (!row) {
    el.innerHTML = `<div class="inspector-empty">Select any row in the audit table to inspect coordinate digit diffs, malformation diagnosis, and map links.</div>`;
    return;
  }

  if (row.status === 'error' || !row.result?.comparison) {
    el.innerHTML =
      `<div class="panel-header compact">` +
        `<h3 class="panel-title-sm">${escapeHtml(row.stopLabel)} (Row ${row.index + 1})</h3>` +
        `<span class="severity-badge is-error">Error</span>` +
      `</div>` +
      `<p class="diagnosis-detail" style="color:var(--source-red)">${escapeHtml(row.error || 'No HERE match')}</p>`;
    return;
  }

  const r = row.result;
  const c = r.comparison;
  const units = state.prefs.units;
  const diag = c.diagnosis?.primary || { severity: c.severity, label: 'Checked', detail: '' };
  const { sourceHtml, hereHtml } = renderDiffPairHtml(
    r.source.lat,
    r.source.lng,
    r.target.lat,
    r.target.lng
  );

  el.innerHTML =
    `<div class="result-hero">` +
      `<div>` +
        `<div class="result-eyebrow">${escapeHtml(row.stopLabel)} · Row ${row.index + 1}</div>` +
        `<div class="result-distance-row">` +
          `<span class="result-distance mono">${escapeHtml(formatDistance(c.meters, units))}</span>` +
          `<span class="severity-badge is-${escapeHtml(c.severity)}">${escapeHtml(severityLabel(c.severity))}</span>` +
        `</div>` +
        `<div class="result-sub mono">${escapeHtml(formatSecondaryDistance(c.meters, units))}</div>` +
      `</div>` +
      `<div class="bearing-box">` +
        `<span class="bearing-label">Offset Vector</span>` +
        `<span class="bearing-val mono">${c.bearingDeg}° ${escapeHtml(c.bearingCardinal)}</span>` +
      `</div>` +
    `</div>` +
    `<div class="diagnosis-card is-${escapeHtml(diag.severity === 'info' ? 'warning' : diag.severity)}">` +
      `<div class="diagnosis-title">${escapeHtml(diag.label)}</div>` +
      `<p class="diagnosis-detail">${escapeHtml(diag.detail)}</p>` +
    `</div>` +
    `<div class="diff-block">` +
      `<div class="diff-header">` +
        `<span>Coordinate Precision Diff</span>` +
        `<span class="muted-label">${r.source.latDecimals} / ${r.source.lngDecimals} dec</span>` +
      `</div>` +
      `<div class="diff-rows mono">` +
        `<div class="diff-row"><span class="diff-tag tag-source">Route</span><span>${sourceHtml}</span></div>` +
        `<div class="diff-row"><span class="diff-tag tag-here">HERE</span><span>${hereHtml}</span></div>` +
      `</div>` +
    `</div>` +
    `<div class="address-breakdown">` +
      (r.here?.title
        ? `<div class="addr-card"><div class="addr-card-label">HERE Official Match</div><div class="addr-card-value">${escapeHtml(r.here.title)}</div></div>`
        : row.inputAddress
          ? `<div class="addr-card"><div class="addr-card-label">Source Address</div><div class="addr-card-value">${escapeHtml(row.inputAddress)}</div></div>`
          : '') +
      (r.sourceReverse?.title
        ? `<div class="addr-card"><div class="addr-card-label">Where Route Planner Pin Landed</div><div class="addr-card-value">${escapeHtml(r.sourceReverse.title)}</div></div>`
        : '') +
    `</div>` +
    `<div class="external-links">` +
      `<a class="ext-link" href="${r.target.hereUrl}" target="_blank" rel="noopener noreferrer">HERE Pin on maps.here.com ↗</a>` +
      `<a class="ext-link" href="${r.source.hereUrl}" target="_blank" rel="noopener noreferrer">Route Pin on maps.here.com ↗</a>` +
      `<a class="ext-link" href="${r.source.googleUrl}" target="_blank" rel="noopener noreferrer">Google Maps ↗</a>` +
    `</div>`;
}

// ==================== EXPORTS ====================
function triggerDownload(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCsvAudit(flaggedOnly = false) {
  const rows = state.csv.results.filter((r) => {
    if (!flaggedOnly) return true;
    const sev = r.result?.comparison?.severity || 'error';
    return sev === 'critical' || sev === 'warning' || sev === 'error';
  });

  if (!rows.length) {
    showToast(flaggedOnly ? 'No flagged stops to export.' : 'No rows to export.');
    return;
  }

  const extraCols = [
    'here_lat',
    'here_lng',
    'here_access_lat',
    'here_access_lng',
    'here_address',
    'here_result_type',
    'here_query_score',
    'drift_miles',
    'drift_feet',
    'drift_meters',
    'drift_bearing',
    'drift_severity',
    'suspected_cause',
    'diagnosis_detail',
    'route_pin_revgeocode_address',
    'here_map_url',
    'audit_error'
  ];
  const headers = [...state.csv.headers, ...extraCols];

  const outRows = rows.map((row) => {
    const r = row.result;
    const c = r?.comparison;
    return {
      ...row.raw,
      here_lat: r?.target?.lat ?? '',
      here_lng: r?.target?.lng ?? '',
      here_access_lat: r?.here?.access?.lat ?? '',
      here_access_lng: r?.here?.access?.lng ?? '',
      here_address: r?.here?.title ?? '',
      here_result_type: r?.here?.resultType ?? '',
      here_query_score: r?.here?.scoring?.queryScore ?? '',
      drift_miles: c?.miles ?? '',
      drift_feet: c?.feet ?? '',
      drift_meters: c?.meters ?? '',
      drift_bearing: c ? `${c.bearingDeg}° ${c.bearingCardinal}` : '',
      drift_severity: c?.severity ?? (row.status === 'error' ? 'error' : ''),
      suspected_cause: c?.diagnosis?.primary?.label ?? '',
      diagnosis_detail: c?.diagnosis?.primary?.detail ?? '',
      route_pin_revgeocode_address: r?.sourceReverse?.title ?? '',
      here_map_url: r?.target?.hereUrl ?? '',
      audit_error: row.error || ''
    };
  });

  const csvContent = stringifyCsv(headers, outRows);
  const baseName = (state.csv.filename || 'route-audit').replace(/\.csv$/i, '');
  const suffix = flaggedOnly ? '-flagged-drift.csv' : '-here-audited.csv';
  triggerDownload(csvContent, `${baseName}${suffix}`, 'text/csv;charset=utf-8');
  showToast(`Exported ${outRows.length} rows to ${baseName}${suffix}`);
}

function exportJsonReport() {
  const report = {
    generatedAt: new Date().toISOString(),
    sourceFile: state.csv.filename,
    thresholds: {
      warnMiles: state.prefs.warnMiles,
      criticalMiles: state.prefs.criticalMiles
    },
    totalStops: state.csv.results.length,
    stops: state.csv.results.map((r) => ({
      row: r.index + 1,
      stopLabel: r.stopLabel,
      status: r.status,
      error: r.error || null,
      source: r.result?.source || null,
      target: r.result?.target || null,
      here: r.result?.here || null,
      sourceReverse: r.result?.sourceReverse || null,
      comparison: r.result?.comparison || null
    }))
  };
  const baseName = (state.csv.filename || 'route-audit').replace(/\.csv$/i, '');
  triggerDownload(JSON.stringify(report, null, 2), `${baseName}-audit-report.json`, 'application/json');
  showToast('Exported JSON audit report');
}

// ==================== WIRE EVENTS & INIT ====================
function setupBasemapSelect(selectEl, mapInstance) {
  selectEl.addEventListener('change', () => {
    const val = selectEl.value;
    const ok = mapInstance.setBasemap(val);
    if (!ok) {
      showToast('Enter a HERE API key in Settings to use HERE map tiles.');
      selectEl.value = 'osm';
      mapInstance.setBasemap('osm');
      openSettingsDrawer();
    }
  });
}

function wireQuickCheckerEvents() {
  // Populate quick examples dropdown
  const exSelect = $('quick-example-select');
  QUICK_CHECKER_EXAMPLES.forEach((ex, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = ex.name;
    exSelect.appendChild(opt);
  });

  exSelect.addEventListener('change', () => {
    const idx = Number(exSelect.value);
    if (!Number.isInteger(idx) || !QUICK_CHECKER_EXAMPLES[idx]) return;
    const ex = QUICK_CHECKER_EXAMPLES[idx];
    $('quick-smart-paste').value = ex.pasted;
    applyGrabbedCoords(ex.pasted, 'source');
    $('quick-address').value = ex.address;
    $('quick-ref-paste').value = ex.refPasted;
    applyGrabbedCoords(ex.refPasted, 'ref');
    // If no API key yet, switch to Direct mode so user gets an instant interactive demo!
    if (!hasEffectiveApiKey()) {
      setQuickMode('direct');
      runQuickCheck();
    } else {
      setQuickMode('forward');
    }
    exSelect.value = '';
  });

  // Smart paste box: grabs immediately on paste, input (when full pair), or Enter
  const smartInput = $('quick-smart-paste');
  smartInput.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text');
    if (text && applyGrabbedCoords(text, 'source')) {
      e.preventDefault();
      smartInput.value = text.trim();
    }
  });
  smartInput.addEventListener('input', () => {
    const val = smartInput.value.trim();
    if (val.length >= 7) {
      const parsed = parseCoordinateString(val);
      if (parsed) applyGrabbedCoords(val, 'source');
    }
  });
  smartInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyGrabbedCoords(smartInput.value, 'source');
    }
  });

  // Also intercept paste directly inside Latitude or Longitude inputs!
  for (const inputId of ['quick-lat', 'quick-lng']) {
    const el = $(inputId);
    el.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text');
      if (text && parseCoordinateString(text)) {
        e.preventDefault();
        $('quick-smart-paste').value = text.trim();
        applyGrabbedCoords(text, 'source');
      }
    });
    el.addEventListener('input', () => {
      state.quickResult = null;
      updateQuickPrecisionChip();
    });
  }

  // Same smart paste convenience for Reference Coordinate Pair
  const refPaste = $('quick-ref-paste');
  refPaste.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text');
    if (text && applyGrabbedCoords(text, 'ref')) {
      e.preventDefault();
      refPaste.value = text.trim();
    }
  });
  refPaste.addEventListener('input', () => {
    const val = refPaste.value.trim();
    if (val.length >= 7 && parseCoordinateString(val)) {
      applyGrabbedCoords(val, 'ref');
    }
  });
  for (const inputId of ['quick-ref-lat', 'quick-ref-lng']) {
    $(inputId).addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text');
      if (text && parseCoordinateString(text)) {
        e.preventDefault();
        refPaste.value = text.trim();
        applyGrabbedCoords(text, 'ref');
      }
    });
  }

  // Clipboard paste buttons
  $('quick-clipboard-btn').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        showToast('Clipboard is empty.');
        return;
      }
      $('quick-smart-paste').value = text.trim();
      applyGrabbedCoords(text, 'source');
    } catch {
      showToast('Clipboard read blocked by browser — press Ctrl/Cmd+V inside the box.');
      $('quick-smart-paste').focus();
    }
  });

  $('quick-ref-clipboard-btn').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      $('quick-ref-paste').value = text.trim();
      applyGrabbedCoords(text, 'ref');
    } catch {
      showToast('Clipboard read blocked — press Ctrl/Cmd+V inside the reference box.');
      $('quick-ref-paste').focus();
    }
  });

  // Swap, Copy, Clear
  $('quick-swap-btn').addEventListener('click', () => {
    const lat = $('quick-lat').value;
    $('quick-lat').value = $('quick-lng').value;
    $('quick-lng').value = lat;
    flashGrabbed($('quick-lat'), $('quick-lng'));
    state.quickResult = null;
    updateQuickPrecisionChip();
  });

  $('copy-lat-btn').addEventListener('click', () => copyText($('quick-lat').value.trim(), 'Latitude copied'));
  $('copy-lng-btn').addEventListener('click', () => copyText($('quick-lng').value.trim(), 'Longitude copied'));
  $('copy-pair-btn').addEventListener('click', () => {
    const lat = $('quick-lat').value.trim();
    const lng = $('quick-lng').value.trim();
    if (lat && lng) copyText(`${lat}, ${lng}`, 'Coordinates copied');
  });

  $('quick-clear-btn').addEventListener('click', () => {
    $('quick-smart-paste').value = '';
    $('quick-lat').value = '';
    $('quick-lng').value = '';
    $('quick-address').value = '';
    $('quick-ref-paste').value = '';
    $('quick-ref-lat').value = '';
    $('quick-ref-lng').value = '';
    $('quick-grab-feedback').classList.add('is-hidden');
    $('quick-result-panel').classList.add('is-hidden');
    hideQuickAlert();
    state.quickResult = null;
    quickMap?.clear();
    updateQuickPrecisionChip();
  });

  // Mode tabs
  for (const mode of ['forward', 'reverse', 'direct']) {
    $(`qmode-${mode}`).addEventListener('click', () => setQuickMode(mode));
  }

  $('quick-run-btn').addEventListener('click', runQuickCheck);
  $('quick-address').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runQuickCheck();
  });

  $('clear-history-btn').addEventListener('click', () => {
    state.quickHistory = [];
    saveQuickHistory();
    renderQuickHistory();
  });

  $('quick-fit-btn').addEventListener('click', () => quickMap?.fitBounds());
}

function wireCsvEvents() {
  const dropzone = $('csv-dropzone');
  const fileInput = $('csv-file-input');

  const handleFile = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadCsvText(String(reader.result || ''), file.name);
    reader.onerror = () => showCsvAlert('Could not read the selected file.');
    reader.readAsText(file);
  };

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    handleFile(e.dataTransfer?.files?.[0]);
  });

  fileInput.addEventListener('change', () => {
    handleFile(fileInput.files?.[0]);
    fileInput.value = '';
  });

  $('load-sample-csv-btn').addEventListener('click', () => {
    loadCsvText(SAMPLE_ROUTE_CSV, 'sample-chicago-routes.csv');
    showToast('Loaded 10-stop sample route CSV');
  });

  $('csv-reset-file-btn').addEventListener('click', () => {
    $('csv-dropzone').classList.remove('is-hidden');
    $('csv-mapper-section').classList.add('is-hidden');
    $('csv-results-workspace').classList.add('is-hidden');
    $('toggle-mapper-btn').classList.add('is-hidden');
    $('nav-csv-count').classList.add('is-hidden');
    state.csv.rawRows = [];
    state.csv.results = [];
  });

  $('toggle-mapper-btn').addEventListener('click', () => {
    state.csv.setupCollapsed = !state.csv.setupCollapsed;
    $('csv-setup-body').classList.toggle('is-hidden', state.csv.setupCollapsed);
    $('toggle-mapper-btn').textContent = state.csv.setupCollapsed ? 'Expand Setup' : 'Collapse Setup';
  });

  // Update preview whenever column mapping changes
  for (const id of [
    'map-col-id',
    'map-coord-mode',
    'map-col-lat',
    'map-col-lng',
    'map-col-combined',
    'map-compare-mode',
    'map-col-address',
    'map-col-street',
    'map-col-city',
    'map-col-state',
    'map-col-zip',
    'map-col-ref-lat',
    'map-col-ref-lng'
  ]) {
    $(id).addEventListener('change', updateCsvMapperVisibility);
  }

  $('csv-start-btn').addEventListener('click', () => runCsvBatch({ retryErrorsOnly: false }));
  $('csv-retry-btn').addEventListener('click', () => runCsvBatch({ retryErrorsOnly: true }));
  $('csv-pause-btn').addEventListener('click', () => {
    state.csv.paused = !state.csv.paused;
    $('csv-pause-btn').textContent = state.csv.paused ? 'Resume' : 'Pause';
  });
  $('csv-cancel-btn').addEventListener('click', () => {
    state.csv.cancelled = true;
  });

  // Filter pills
  document.querySelectorAll('.filter-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.csv.filter = pill.dataset.filter;
      document.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('is-active', p === pill));
      renderCsvTable();
      if (state.csv.mapMode === 'all') refreshCsvMap();
    });
  });

  $('csv-search-input').addEventListener('input', (e) => {
    state.csv.search = e.target.value;
    renderCsvTable();
  });

  $('csv-sort-select').addEventListener('change', (e) => {
    state.csv.sort = e.target.value;
    renderCsvTable();
  });

  // Audit map view toggle
  for (const btnId of ['csv-map-selected-btn', 'csv-map-all-btn']) {
    $(btnId).addEventListener('click', (e) => {
      const mode = e.currentTarget.dataset.mapmode;
      state.csv.mapMode = mode;
      $('csv-map-selected-btn').classList.toggle('is-active', mode === 'selected');
      $('csv-map-all-btn').classList.toggle('is-active', mode === 'all');
      refreshCsvMap();
    });
  }
  $('csv-fit-btn').addEventListener('click', () => csvMap?.fitBounds());

  // Exports
  $('export-all-csv-btn').addEventListener('click', () => exportCsvAudit(false));
  $('export-flagged-csv-btn').addEventListener('click', () => exportCsvAudit(true));
  $('export-json-btn').addEventListener('click', exportJsonReport);
}

function wireSettingsEvents() {
  $('open-settings-btn').addEventListener('click', openSettingsDrawer);
  $('api-status-btn').addEventListener('click', openSettingsDrawer);
  $('close-settings-btn').addEventListener('click', closeSettingsDrawer);
  $('settings-backdrop').addEventListener('click', closeSettingsDrawer);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settings-drawer').classList.contains('is-hidden')) {
      closeSettingsDrawer();
    }
  });

  $('toggle-key-vis-btn').addEventListener('click', () => {
    const input = $('settings-api-key');
    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';
    $('toggle-key-vis-btn').textContent = isPassword ? 'Hide' : 'Show';
  });

  $('save-key-btn').addEventListener('click', () => {
    saveApiKeyToStorage($('settings-api-key').value);
    showToast(state.apiKey ? 'HERE API key saved locally' : 'HERE API key cleared');
  });

  $('clear-key-btn').addEventListener('click', () => {
    $('settings-api-key').value = '';
    saveApiKeyToStorage('');
    $('settings-key-status').classList.add('is-hidden');
    showToast('HERE API key cleared');
  });

  $('test-key-btn').addEventListener('click', testHereApiKey);

  $('save-settings-btn').addEventListener('click', () => {
    saveApiKeyToStorage($('settings-api-key').value);
    const warn = Math.max(0.01, Number($('settings-warn-miles').value) || 0.25);
    const crit = Math.max(warn, Number($('settings-crit-miles').value) || 1.0);
    state.prefs = {
      units: $('settings-units').value === 'metric' ? 'metric' : 'imperial',
      targetPoint: $('settings-target-point').value === 'access' ? 'access' : 'position',
      warnMiles: warn,
      criticalMiles: crit,
      concurrency: Number($('settings-concurrency').value) || 4
    };
    savePrefsToStorage();

    // Re-classify existing batch results with new thresholds & refresh views
    for (const row of state.csv.results) {
      if (row.result?.comparison) {
        row.result.comparison.severity = classifySeverity(
          row.result.comparison.miles,
          state.prefs.warnMiles,
          state.prefs.criticalMiles
        );
      }
    }
    if (state.quickResult?.comparison) {
      state.quickResult.comparison.severity = classifySeverity(
        state.quickResult.comparison.miles,
        state.prefs.warnMiles,
        state.prefs.criticalMiles
      );
      renderQuickResult(state.quickResult);
    }
    renderQuickHistory();
    if (state.csv.results.length) {
      renderCsvKpis();
      renderCsvTable();
      const sel = state.csv.results.find((r) => r.index === state.csv.selectedIndex);
      if (sel) renderStopInspector(sel);
      refreshCsvMap();
    }

    closeSettingsDrawer();
    showToast('Preferences saved');
  });
}

async function init() {
  loadPersistedState();

  // Check if server has a default HERE_API_KEY configured via environment variable
  try {
    const resp = await fetch('/api/health');
    const health = await resp.json();
    state.serverHasDefaultKey = Boolean(health.serverHasDefaultKey);
  } catch {
    // Non-fatal
  }

  updateApiStatusUI();

  quickMap = new MapManager('quick-map', {
    getApiKey: () => state.apiKey,
    getUnits: () => state.prefs.units
  });
  quickMap.init();

  csvMap = new MapManager('csv-map', {
    getApiKey: () => state.apiKey,
    getUnits: () => state.prefs.units
  });

  setupBasemapSelect($('quick-basemap-select'), quickMap);
  setupBasemapSelect($('csv-basemap-select'), csvMap);

  $('nav-quick-btn').addEventListener('click', () => switchView('quick'));
  $('nav-csv-btn').addEventListener('click', () => switchView('csv'));

  wireQuickCheckerEvents();
  wireCsvEvents();
  wireSettingsEvents();
  renderQuickHistory();
}

init();
