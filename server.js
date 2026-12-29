import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  haversineMeters,
  calculateBearing,
  bearingToCardinal,
  distanceBreakdown,
  classifySeverity,
  hereWeGoUrl,
  googleMapsUrl
} from './public/js/geo.js';
import { isValidLatLng, countDecimals } from './public/js/coordParser.js';
import { diagnoseCoordinateDrift } from './public/js/diagnostics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HERE_GEOCODE_URL = 'https://geocode.search.hereapi.com/v1/geocode';
const HERE_REVGEOCODE_URL = 'https://revgeocode.search.hereapi.com/v1/revgeocode';

/**
 * Resolve HERE API key from request header (user Settings) or optional server env var.
 * Never logged or persisted by the server.
 */
function resolveApiKey(req) {
  const fromHeader = req.get('x-here-api-key');
  if (fromHeader && fromHeader.trim()) return fromHeader.trim();
  if (process.env.HERE_API_KEY && process.env.HERE_API_KEY.trim()) {
    return process.env.HERE_API_KEY.trim();
  }
  return '';
}

/**
 * Call a HERE Search v7 endpoint with timeout and structured error reporting.
 */
async function callHereApi(baseUrl, params, apiKey) {
  const url = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  url.searchParams.set('apiKey', apiKey);

  let resp;
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const e = new Error(
      isTimeout
        ? 'HERE API request timed out after 12 seconds.'
        : `Could not reach HERE API: ${err?.message || 'Network error'}`
    );
    e.statusCode = 504;
    e.code = isTimeout ? 'HERE_TIMEOUT' : 'HERE_NETWORK_ERROR';
    throw e;
  }

  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }

  if (!resp.ok) {
    const detail = body?.error_description || body?.cause || body?.title || resp.statusText;
    let message = `HERE API error (${resp.status}): ${detail}`;
    if (resp.status === 401) {
      message = 'HERE API rejected this key (401 Unauthorized). Check your API key in Settings.';
    } else if (resp.status === 403) {
      message = 'HERE API key lacks permission for Geocoding & Search v7 (403 Forbidden).';
    } else if (resp.status === 429) {
      message = 'HERE API rate limit reached (429 Too Many Requests). Slowing down automatically.';
    }
    const e = new Error(message);
    e.statusCode = resp.status;
    e.code = `HERE_HTTP_${resp.status}`;
    e.retryAfter = Number(resp.headers.get('retry-after')) || undefined;
    throw e;
  }

  return body;
}

/**
 * Normalize a HERE v7 item into a compact, consistent shape.
 */
function normalizeHereItem(item) {
  if (!item) return null;
  const pos = item.position || null;
  const access = Array.isArray(item.access) && item.access.length > 0 ? item.access[0] : null;
  return {
    id: item.id || null,
    title: item.title || item.address?.label || '',
    resultType: item.resultType || null,
    houseNumberType: item.houseNumberType || null,
    address: item.address || null,
    position: pos ? { lat: Number(pos.lat), lng: Number(pos.lng) } : null,
    access: access ? { lat: Number(access.lat), lng: Number(access.lng) } : null,
    scoring: item.scoring || null,
    distanceMetersFromQuery: typeof item.distance === 'number' ? item.distance : null
  };
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // Serve Leaflet locally so interactive maps never break if external CDNs are unavailable
  app.use(
    '/vendor/leaflet',
    express.static(path.join(__dirname, 'node_modules', 'leaflet', 'dist'), {
      maxAge: '7d'
    })
  );

  // Serve static frontend assets
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'whereishere',
      serverHasDefaultKey: Boolean(process.env.HERE_API_KEY)
    });
  });

  // Validate a HERE API key via a lightweight forward geocode test
  app.post('/api/here/test', async (req, res) => {
    const apiKey = resolveApiKey(req);
    if (!apiKey) {
      return res.status(400).json({
        ok: false,
        code: 'MISSING_API_KEY',
        error: 'Enter your HERE API key in Settings first.'
      });
    }

    try {
      const data = await callHereApi(
        HERE_GEOCODE_URL,
        { q: '425 W Randolph St, Chicago, IL 60606', limit: 1 },
        apiKey
      );
      const item = normalizeHereItem(data?.items?.[0]);
      return res.json({
        ok: true,
        message: 'Connected to HERE Geocoding & Search API v7.',
        sample: item
      });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        ok: false,
        code: err.code || 'HERE_ERROR',
        error: err.message
      });
    }
  });

  // Direct Forward Geocode proxy
  app.post('/api/here/geocode', async (req, res) => {
    const apiKey = resolveApiKey(req);
    if (!apiKey) {
      return res.status(400).json({
        ok: false,
        code: 'MISSING_API_KEY',
        error: 'HERE API key required. Open Settings to add your key.'
      });
    }

    const { q, qq, limit = 3, in: inFilter } = req.body || {};
    if (!q && !qq) {
      return res.status(400).json({
        ok: false,
        code: 'MISSING_QUERY',
        error: 'Provide an address query (q or qq).'
      });
    }

    try {
      const data = await callHereApi(HERE_GEOCODE_URL, { q, qq, limit, in: inFilter }, apiKey);
      const items = (data?.items || []).map(normalizeHereItem);
      return res.json({ ok: true, items });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        ok: false,
        code: err.code || 'HERE_ERROR',
        retryAfter: err.retryAfter,
        error: err.message
      });
    }
  });

  // Direct Reverse Geocode proxy
  app.post('/api/here/revgeocode', async (req, res) => {
    const apiKey = resolveApiKey(req);
    if (!apiKey) {
      return res.status(400).json({
        ok: false,
        code: 'MISSING_API_KEY',
        error: 'HERE API key required. Open Settings to add your key.'
      });
    }

    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    const limit = Math.min(10, Math.max(1, Number(req.body?.limit) || 3));

    if (!isValidLatLng(lat, lng)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_COORDINATES',
        error: 'Valid WGS84 latitude (-90..90) and longitude (-180..180) are required.'
      });
    }

    try {
      const data = await callHereApi(
        HERE_REVGEOCODE_URL,
        { at: `${lat},${lng}`, limit },
        apiKey
      );
      const items = (data?.items || []).map(normalizeHereItem);
      return res.json({ ok: true, items });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        ok: false,
        code: err.code || 'HERE_ERROR',
        retryAfter: err.retryAfter,
        error: err.message
      });
    }
  });

  /**
   * Unified Geocode Drift Comparison endpoint.
   * Supports three comparison modes:
   *  - 'forward': address + sourceLat/sourceLng -> forward geocode address via HERE & compare
   *  - 'reverse': sourceLat/sourceLng only -> reverse geocode via HERE & measure snap offset
   *  - 'direct':  sourceLat/sourceLng + refLat/refLng -> direct geodesic diff (optional HERE enrich)
   */
  app.post('/api/here/compare', async (req, res) => {
    const body = req.body || {};
    const sourceLat = Number(body.sourceLat);
    const sourceLng = Number(body.sourceLng);
    const sourceLatRaw = body.sourceLatRaw ?? String(body.sourceLat ?? '');
    const sourceLngRaw = body.sourceLngRaw ?? String(body.sourceLng ?? '');
    const address = typeof body.address === 'string' ? body.address.trim() : '';
    const structuredAddress = body.structuredAddress || null;
    const hasRefCoords =
      body.refLat !== undefined &&
      body.refLat !== null &&
      body.refLat !== '' &&
      body.refLng !== undefined &&
      body.refLng !== null &&
      body.refLng !== '';
    const refLat = hasRefCoords ? Number(body.refLat) : null;
    const refLng = hasRefCoords ? Number(body.refLng) : null;

    const warnMiles = Number(body.warnMiles) > 0 ? Number(body.warnMiles) : 0.25;
    const criticalMiles = Number(body.criticalMiles) > 0 ? Number(body.criticalMiles) : 1.0;
    const useAccessPoint = Boolean(body.useAccessPoint);
    const reverseOnDrift = body.reverseOnDrift !== false;

    if (!isValidLatLng(sourceLat, sourceLng)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_SOURCE_COORDS',
        error: 'Source latitude/longitude must be valid WGS84 coordinates.'
      });
    }

    // Decide comparison mode
    let mode = body.mode;
    if (!mode) {
      if (hasRefCoords && isValidLatLng(refLat, refLng) && !address) {
        mode = 'direct';
      } else if (address || structuredAddress) {
        mode = 'forward';
      } else {
        mode = 'reverse';
      }
    }

    const apiKey = resolveApiKey(req);
    if ((mode === 'forward' || mode === 'reverse') && !apiKey) {
      return res.status(400).json({
        ok: false,
        code: 'MISSING_API_KEY',
        error: 'HERE API key required for live HERE lookup. Open Settings to configure your key.'
      });
    }

    try {
      let hereMatch = null;
      let hereCandidates = [];
      let sourceReverse = null;
      let targetLat = null;
      let targetLng = null;
      let targetPointType = 'position';

      if (mode === 'direct') {
        if (!isValidLatLng(refLat, refLng)) {
          return res.status(400).json({
            ok: false,
            code: 'INVALID_REF_COORDS',
            error: 'Reference latitude/longitude must be valid WGS84 coordinates.'
          });
        }
        targetLat = refLat;
        targetLng = refLng;
        targetPointType = 'reference';

        // Optional enrichment if key present & requested
        if (apiKey && body.enrichWithHere) {
          try {
            const [refRev, srcRev] = await Promise.all([
              callHereApi(HERE_REVGEOCODE_URL, { at: `${refLat},${refLng}`, limit: 1 }, apiKey),
              callHereApi(HERE_REVGEOCODE_URL, { at: `${sourceLat},${sourceLng}`, limit: 1 }, apiKey)
            ]);
            hereMatch = normalizeHereItem(refRev?.items?.[0]);
            sourceReverse = normalizeHereItem(srcRev?.items?.[0]);
          } catch {
            // Non-fatal in direct mode
          }
        }
      } else if (mode === 'forward') {
        const params = { limit: 3 };
        if (address) {
          params.q = address;
        }
        if (structuredAddress && typeof structuredAddress === 'object') {
          const parts = [];
          if (structuredAddress.street) parts.push(`street=${structuredAddress.street}`);
          if (structuredAddress.city) parts.push(`city=${structuredAddress.city}`);
          if (structuredAddress.state) parts.push(`state=${structuredAddress.state}`);
          if (structuredAddress.postalCode) parts.push(`postalCode=${structuredAddress.postalCode}`);
          if (structuredAddress.country) parts.push(`country=${structuredAddress.country}`);
          if (parts.length > 0 && !params.q) {
            params.qq = parts.join(';');
          }
        }

        const geoData = await callHereApi(HERE_GEOCODE_URL, params, apiKey);
        hereCandidates = (geoData?.items || []).map(normalizeHereItem).filter((i) => i?.position);
        hereMatch = hereCandidates[0] || null;

        if (!hereMatch || !hereMatch.position) {
          return res.json({
            ok: true,
            mode,
            status: 'not_found',
            error: 'HERE returned no geocode match for this address.',
            source: {
              lat: sourceLat,
              lng: sourceLng,
              latDecimals: countDecimals(sourceLatRaw),
              lngDecimals: countDecimals(sourceLngRaw),
              hereUrl: hereWeGoUrl(sourceLat, sourceLng),
              googleUrl: googleMapsUrl(sourceLat, sourceLng)
            },
            here: null,
            sourceReverse: null,
            comparison: null
          });
        }

        if (useAccessPoint && hereMatch.access) {
          targetLat = hereMatch.access.lat;
          targetLng = hereMatch.access.lng;
          targetPointType = 'access';
        } else {
          targetLat = hereMatch.position.lat;
          targetLng = hereMatch.position.lng;
          targetPointType = 'position';
        }
      } else if (mode === 'reverse') {
        const revData = await callHereApi(
          HERE_REVGEOCODE_URL,
          { at: `${sourceLat},${sourceLng}`, limit: 3 },
          apiKey
        );
        hereCandidates = (revData?.items || []).map(normalizeHereItem).filter((i) => i?.position);
        hereMatch = hereCandidates[0] || null;

        if (!hereMatch || !hereMatch.position) {
          return res.json({
            ok: true,
            mode,
            status: 'not_found',
            error: 'HERE found no nearby address or road segment for these coordinates.',
            source: {
              lat: sourceLat,
              lng: sourceLng,
              latDecimals: countDecimals(sourceLatRaw),
              lngDecimals: countDecimals(sourceLngRaw),
              hereUrl: hereWeGoUrl(sourceLat, sourceLng),
              googleUrl: googleMapsUrl(sourceLat, sourceLng)
            },
            here: null,
            sourceReverse: null,
            comparison: null
          });
        }

        if (useAccessPoint && hereMatch.access) {
          targetLat = hereMatch.access.lat;
          targetLng = hereMatch.access.lng;
          targetPointType = 'access';
        } else {
          targetLat = hereMatch.position.lat;
          targetLng = hereMatch.position.lng;
          targetPointType = 'position';
        }
      }

      const meters = haversineMeters(sourceLat, sourceLng, targetLat, targetLng);
      const dist = distanceBreakdown(meters);
      const bearingDeg = Number(calculateBearing(targetLat, targetLng, sourceLat, sourceLng).toFixed(1));
      const bearingCardinal = bearingToCardinal(bearingDeg);
      const severity = classifySeverity(dist.miles, warnMiles, criticalMiles);

      // Access point distance if HERE returned both position & access
      let accessDistance = null;
      if (hereMatch?.access) {
        const am = haversineMeters(sourceLat, sourceLng, hereMatch.access.lat, hereMatch.access.lng);
        accessDistance = distanceBreakdown(am);
      }

      // If forward mode found significant drift, optionally reverse-geocode the source point
      // so the analyst knows WHERE the route planner coordinate actually landed!
      if (mode === 'forward' && reverseOnDrift && dist.miles >= warnMiles && apiKey) {
        try {
          const srcRevData = await callHereApi(
            HERE_REVGEOCODE_URL,
            { at: `${sourceLat},${sourceLng}`, limit: 1 },
            apiKey
          );
          sourceReverse = normalizeHereItem(srcRevData?.items?.[0]);
        } catch {
          // Best effort — don't fail the primary comparison if secondary reverse lookup fails
        }
      }

      const diagnosis = diagnoseCoordinateDrift({
        sourceLat,
        sourceLng,
        sourceLatRaw,
        sourceLngRaw,
        hereLat: hereMatch?.position?.lat ?? targetLat,
        hereLng: hereMatch?.position?.lng ?? targetLng,
        hereAccessLat: hereMatch?.access?.lat ?? null,
        hereAccessLng: hereMatch?.access?.lng ?? null,
        hereResultType: hereMatch?.resultType ?? null,
        hereHouseNumberType: hereMatch?.houseNumberType ?? null
      });

      return res.json({
        ok: true,
        mode,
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
          lat: targetLat,
          lng: targetLng,
          pointType: targetPointType,
          hereUrl: hereWeGoUrl(targetLat, targetLng),
          googleUrl: googleMapsUrl(targetLat, targetLng)
        },
        here: hereMatch,
        candidates: hereCandidates.slice(0, 3),
        sourceReverse,
        comparison: {
          ...dist,
          deltaLat: Number((sourceLat - targetLat).toFixed(7)),
          deltaLng: Number((sourceLng - targetLng).toFixed(7)),
          bearingDeg,
          bearingCardinal,
          severity,
          accessDistance,
          diagnosis
        }
      });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        ok: false,
        code: err.code || 'HERE_ERROR',
        retryAfter: err.retryAfter,
        error: err.message
      });
    }
  });

  // Fallback to index.html for any unmatched non-API route
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  return app;
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const PORT = Number(process.env.PORT) || 8080;
  const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
  const app = createApp();
  app.listen(PORT, HOST, () => {
    console.log(`WhereIsHere listening at http://localhost:${PORT}`);
  });
}
