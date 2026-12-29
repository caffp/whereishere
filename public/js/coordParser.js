/**
 * Smart coordinate parser ("Grab & Split") for WhereIsHere.
 * Accepts raw clipboard text from mapping services, spreadsheets, JSON,
 * DMS/DDM notation, or plain decimal pairs and returns normalized lat/lng
 * plus metadata about detected format and decimal precision.
 */

/**
 * Count decimal places in a numeric string representation.
 * @param {string|number} raw
 * @returns {number}
 */
export function countDecimals(raw) {
  const s = String(raw ?? '').trim().replace(/[°'"NSEW\s]+$/gi, '').replace(/^[NSEW\s]+/gi, '');
  const match = s.match(/\.(\d+)/);
  return match ? match[1].length : 0;
}

/**
 * Validate WGS84 bounds.
 * @param {number} lat
 * @param {number} lng
 * @returns {boolean}
 */
export function isValidLatLng(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Convert DMS or DDM parts to decimal degrees.
 */
function dmsToDecimal(deg, min = 0, sec = 0, hemi = '') {
  const sign = /^[SW]/i.test(hemi) || deg < 0 ? -1 : 1;
  const absDeg = Math.abs(Number(deg));
  const dec = absDeg + Number(min || 0) / 60 + Number(sec || 0) / 3600;
  return Number((sign * dec).toFixed(7));
}

/**
 * Attempt to extract lat/lng from a mapping service URL.
 * Supports Google Maps, HERE WeGo (wego.here.com / maps.here.com),
 * OpenStreetMap, Apple Maps, Bing Maps, and geo: URIs.
 * @param {string} text
 */
function parseMapUrl(text) {
  const trimmed = text.trim();

  // geo: URI (geo:37.7749,-122.4194)
  let m = trimmed.match(/^geo:\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)/i);
  if (m) {
    return buildResult(m[1], m[2], 'geo: URI');
  }

  if (!/^https?:\/\//i.test(trimmed) && !/(google\.com\/maps|here\.com|openstreetmap\.org|maps\.apple\.com|bing\.com\/maps)/i.test(trimmed)) {
    return null;
  }

  // Google Maps exact pin (!3dLAT!4dLNG) takes priority over viewport @lat,lng
  m = trimmed.match(/!3d([+-]?\d+\.\d+)!4d([+-]?\d+\.\d+)/);
  if (m) {
    return buildResult(m[1], m[2], 'Google Maps Pin URL');
  }

  // HERE WeGo / maps.here.com: ?map=lat,lng,zoom or /lat,lng or #map=
  if (/here\.com/i.test(trimmed)) {
    m = trimmed.match(/[?&#]map=([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)/i);
    if (m) return buildResult(m[1], m[2], 'HERE Maps URL');

    m = trimmed.match(/\/([+-]?\d+\.\d+),([+-]?\d+\.\d+)/);
    if (m) return buildResult(m[1], m[2], 'HERE Maps URL');
  }

  // OpenStreetMap: #map=zoom/lat/lng or mlat=...&mlon=...
  if (/openstreetmap\.org/i.test(trimmed)) {
    m = trimmed.match(/mlat=([+-]?\d+(?:\.\d+)?)&mlon=([+-]?\d+(?:\.\d+)?)/i);
    if (m) return buildResult(m[1], m[2], 'OpenStreetMap Pin URL');

    m = trimmed.match(/#map=\d+(?:\.\d+)?\/([+-]?\d+(?:\.\d+)?)\/([+-]?\d+(?:\.\d+)?)/i);
    if (m) return buildResult(m[1], m[2], 'OpenStreetMap URL');
  }

  // Google Maps @lat,lng,zoom
  m = trimmed.match(/@([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)/);
  if (m) {
    return buildResult(m[1], m[2], 'Google Maps URL');
  }

  // Query param ?q=lat,lng or ?ll=lat,lng or ?center=lat,lng or ?cp=lat~lng
  m = trimmed.match(/[?&](?:q|ll|sll|center|query|destination)=([+-]?\d+(?:\.\d+)?)(?:%2C|,|\s)+([+-]?\d+(?:\.\d+)?)/i);
  if (m) {
    const source = /apple\.com/i.test(trimmed)
      ? 'Apple Maps URL'
      : /google\./i.test(trimmed)
        ? 'Google Maps URL'
        : 'Map URL';
    return buildResult(m[1], m[2], source);
  }

  // Bing Maps cp=lat~lng
  m = trimmed.match(/[?&]cp=([+-]?\d+(?:\.\d+)?)~([+-]?\d+(?:\.\d+)?)/i);
  if (m) {
    return buildResult(m[1], m[2], 'Bing Maps URL');
  }

  return null;
}

function buildResult(rawLat, rawLng, format, extra = {}) {
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!isValidLatLng(lat, lng)) return null;
  const latStr = typeof rawLat === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(rawLat.trim()) ? rawLat.trim() : String(lat);
  const lngStr = typeof rawLng === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(rawLng.trim()) ? rawLng.trim() : String(lng);
  return {
    lat,
    lng,
    latStr,
    lngStr,
    latDecimals: countDecimals(latStr),
    lngDecimals: countDecimals(lngStr),
    format,
    ...extra
  };
}

/**
 * Parse a combined coordinate string in nearly any common human or machine format.
 * @param {string} input
 * @returns {{
 *   lat: number,
 *   lng: number,
 *   latStr: string,
 *   lngStr: string,
 *   latDecimals: number,
 *   lngDecimals: number,
 *   format: string,
 *   swappedHint?: boolean
 * } | null}
 */
export function parseCoordinateString(input) {
  if (input == null) return null;
  const text = String(input).trim();
  if (!text) return null;

  // 1. Mapping service URLs
  const urlMatch = parseMapUrl(text);
  if (urlMatch) return urlMatch;

  // 2. JSON object: {"lat": 37.7749, "lng": -122.4194} or {latitude, longitude}
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const obj = JSON.parse(text);
      const rawLat = obj.lat ?? obj.latitude ?? obj.Latitude ?? obj.LAT;
      const rawLng = obj.lng ?? obj.lon ?? obj.long ?? obj.longitude ?? obj.Longitude ?? obj.LNG ?? obj.LON;
      if (rawLat !== undefined && rawLng !== undefined) {
        const res = buildResult(String(rawLat), String(rawLng), 'JSON Object');
        if (res) return res;
      }
    } catch {
      // Fall through to regexes
    }
  }

  // 3. Labeled key-value: "lat: 37.7749, lng: -122.4194" or "Latitude=37.7749 Longitude=-122.4194"
  const latLabel = text.match(/(?:^|[\s,{;(])(?:lat|latitude)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i);
  const lngLabel = text.match(/(?:^|[\s,{;(])(?:lng|lon|long|longitude)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i);
  if (latLabel && lngLabel) {
    const res = buildResult(latLabel[1], lngLabel[1], 'Labeled Lat/Lng');
    if (res) return res;
  }

  // 4. DMS: 37°46'29.6"N 122°25'09.8"W (or spaces / d m s)
  const dmsRegex =
    /([NS])?\s*(\d{1,2})\s*[°d]\s*(\d{1,2})\s*['′m]\s*(\d{1,2}(?:\.\d+)?)\s*["″s]?\s*([NS])?[\s,;/|]+([EW])?\s*(\d{1,3})\s*[°d]\s*(\d{1,2})\s*['′m]\s*(\d{1,2}(?:\.\d+)?)\s*["″s]?\s*([EW])?/i;
  const dmsMatch = text.match(dmsRegex);
  if (dmsMatch) {
    const latHemi = dmsMatch[1] || dmsMatch[5] || '';
    const lngHemi = dmsMatch[6] || dmsMatch[10] || '';
    const lat = dmsToDecimal(dmsMatch[2], dmsMatch[3], dmsMatch[4], latHemi);
    const lng = dmsToDecimal(dmsMatch[7], dmsMatch[8], dmsMatch[9], lngHemi);
    const res = buildResult(String(lat), String(lng), 'DMS (Deg/Min/Sec)');
    if (res) return res;
  }

  // 5. DDM: 37° 46.494' N, 122° 25.164' W
  const ddmRegex =
    /([NS])?\s*(\d{1,2})\s*[°d]\s*(\d{1,2}(?:\.\d+)?)\s*['′m]?\s*([NS])?[\s,;/|]+([EW])?\s*(\d{1,3})\s*[°d]\s*(\d{1,2}(?:\.\d+)?)\s*['′m]?\s*([EW])?/i;
  const ddmMatch = text.match(ddmRegex);
  if (ddmMatch && (ddmMatch[1] || ddmMatch[4] || ddmMatch[5] || ddmMatch[8] || /°/.test(text))) {
    const latHemi = ddmMatch[1] || ddmMatch[4] || '';
    const lngHemi = ddmMatch[5] || ddmMatch[8] || '';
    const lat = dmsToDecimal(ddmMatch[2], ddmMatch[3], 0, latHemi);
    const lng = dmsToDecimal(ddmMatch[6], ddmMatch[7], 0, lngHemi);
    const res = buildResult(String(lat), String(lng), 'DDM (Deg/Dec Min)');
    if (res) return res;
  }

  // 6. Decimal with N/S/E/W hemispheres: 37.7749° N, 122.4194° W or N37.7749 W122.4194
  const hemiRegex =
    /([NS])?\s*([+-]?\d{1,2}(?:\.\d+)?)\s*°?\s*([NS])?[\s,;/|]+([EW])?\s*([+-]?\d{1,3}(?:\.\d+)?)\s*°?\s*([EW])?/i;
  const hemiMatch = text.match(hemiRegex);
  if (hemiMatch && (hemiMatch[1] || hemiMatch[3] || hemiMatch[4] || hemiMatch[6])) {
    const latHemi = hemiMatch[1] || hemiMatch[3] || '';
    const lngHemi = hemiMatch[4] || hemiMatch[6] || '';
    const rawLat = Math.abs(Number(hemiMatch[2])) * (/^S/i.test(latHemi) ? -1 : 1);
    const rawLng = Math.abs(Number(hemiMatch[5])) * (/^W/i.test(lngHemi) ? -1 : 1);
    const res = buildResult(
      (/^S/i.test(latHemi) ? '-' : '') + hemiMatch[2].replace(/^[+-]/, ''),
      (/^W/i.test(lngHemi) ? '-' : '') + hemiMatch[5].replace(/^[+-]/, ''),
      'Decimal + Hemisphere'
    );
    if (res) {
      res.lat = rawLat;
      res.lng = rawLng;
      return res;
    }
  }

  // 7. Plain pair wrapped in optional brackets/parens/quotes and separated by comma, tab, space, semicolon, slash, or pipe
  const cleaned = text
    .replace(/^[\s([{"']+/, '')
    .replace(/[\s)\]}"']+$/, '')
    .replace(/°/g, '');

  const pairMatch = cleaned.match(
    /^([+-]?\d{1,3}(?:\.\d+)?)\s*(?:[,;\t/|]|\s+)\s*([+-]?\d{1,3}(?:\.\d+)?)$/
  );
  if (pairMatch) {
    const a = Number(pairMatch[1]);
    const b = Number(pairMatch[2]);
    const sep = /[\t]/.test(cleaned)
      ? 'Tab-Separated Pair'
      : /,/.test(cleaned)
        ? 'Comma-Separated Pair'
        : /;/.test(cleaned)
          ? 'Semicolon-Separated Pair'
          : 'Space-Separated Pair';

    if (isValidLatLng(a, b)) {
      return buildResult(pairMatch[1], pairMatch[2], sep);
    }
    // Check if lng, lat were swapped (e.g. GeoJSON [lng, lat] where |a| > 90)
    if (isValidLatLng(b, a)) {
      return buildResult(pairMatch[2], pairMatch[1], `${sep} (Auto-Swapped Lng/Lat)`, {
        swappedHint: true
      });
    }
  }

  // 8. Fallback: extract first two decimal-looking numbers from messy pasted text
  // (e.g. "Coordinates: 37.774929, -122.419416 (San Francisco)")
  const nums = text.match(/[+-]?\d{1,3}\.\d+/g);
  if (nums && nums.length === 2) {
    const a = Number(nums[0]);
    const b = Number(nums[1]);
    if (isValidLatLng(a, b)) {
      return buildResult(nums[0], nums[1], 'Extracted from Text');
    }
    if (isValidLatLng(b, a)) {
      return buildResult(nums[1], nums[0], 'Extracted (Auto-Swapped Lng/Lat)', {
        swappedHint: true
      });
    }
  }

  return null;
}

/**
 * Approximate ground resolution in feet for a given number of decimal places
 * at latitude ~38° (typical US mid-latitude).
 * @param {number} decimals
 * @returns {string}
 */
export function describePrecision(decimals) {
  const d = Math.max(0, Math.min(8, Math.floor(decimals)));
  const table = [
    '~69 mi (degree-only)',
    '~6.9 mi (severe truncation)',
    '~0.69 mi (city-block / mile drift risk)',
    '~360 ft (street level)',
    '~36 ft (parcel level)',
    '~3.6 ft (rooftop precision)',
    '~4.3 in (survey precision)',
    '~0.4 in (high precision)',
    'sub-inch'
  ];
  return table[d] || 'high precision';
}
