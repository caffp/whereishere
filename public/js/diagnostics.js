/**
 * Malformation & drift root-cause diagnostics.
 * Helps route analysts verify whether Route Planner coordinates were
 * truncated, sign-flipped, swapped, DMS-misparsed, centroid-fallback,
 * or corrupted after receiving valid data from HERE.
 */

import { haversineMeters, distanceBreakdown } from './geo.js';
import { countDecimals } from './coordParser.js';

/**
 * Convert true decimal degrees into the mistaken "DD.MMSS" value that happens
 * when a system formats DMS digits directly into a decimal float (e.g., 37°45'00" -> 37.45).
 */
function decimalToMistakenDmsFloat(dec) {
  const sign = dec < 0 ? -1 : 1;
  const abs = Math.abs(dec);
  const d = Math.floor(abs);
  const mFloat = (abs - d) * 60;
  const m = Math.floor(mFloat);
  const s = (mFloat - m) * 60;
  return sign * (d + m / 100 + s / 10000);
}

/**
 * Convert mistaken DD.MM back to true decimal degrees to check the reverse error.
 */
function mistakenDdmToDecimal(val) {
  const sign = val < 0 ? -1 : 1;
  const abs = Math.abs(val);
  const d = Math.floor(abs);
  const m = (abs - d) * 100;
  if (m >= 60) return null;
  return sign * (d + m / 60);
}

function truncateTo(num, decimals) {
  const factor = 10 ** decimals;
  return Math.trunc(num * factor) / factor;
}

/**
 * Analyze a source (Route Planner) coordinate against a valid HERE coordinate.
 * @param {{
 *   sourceLat: number,
 *   sourceLng: number,
 *   sourceLatRaw?: string,
 *   sourceLngRaw?: string,
 *   hereLat: number,
 *   hereLng: number,
 *   hereAccessLat?: number | null,
 *   hereAccessLng?: number | null,
 *   hereResultType?: string | null,
 *   hereHouseNumberType?: string | null
 * }} params
 */
export function diagnoseCoordinateDrift({
  sourceLat,
  sourceLng,
  sourceLatRaw,
  sourceLngRaw,
  hereLat,
  hereLng,
  hereAccessLat = null,
  hereAccessLng = null,
  hereResultType = null,
  hereHouseNumberType = null
}) {
  const findings = [];
  const distMeters = haversineMeters(sourceLat, sourceLng, hereLat, hereLng);
  const distMiles = distanceBreakdown(distMeters).miles;
  const latDec = countDecimals(sourceLatRaw ?? sourceLat);
  const lngDec = countDecimals(sourceLngRaw ?? sourceLng);
  const minDec = Math.min(latDec, lngDec);

  // 1. Null Island / Zero coordinate
  if (Math.abs(sourceLat) < 0.0001 && Math.abs(sourceLng) < 0.0001) {
    findings.push({
      code: 'NULL_ISLAND',
      severity: 'critical',
      label: 'Null Island (0, 0)',
      detail: 'Route planner stored zeroed coordinates instead of a valid geocode.'
    });
    return { primary: findings[0], findings };
  }

  // 2. Swapped Lat / Lng
  if (Math.abs(sourceLng) <= 90 && Math.abs(sourceLat) <= 180) {
    const swappedDist = haversineMeters(sourceLng, sourceLat, hereLat, hereLng);
    if (distMeters > 500 && swappedDist < 250) {
      findings.push({
        code: 'SWAPPED_LAT_LNG',
        severity: 'critical',
        label: 'Swapped Lat / Lng',
        detail: `Reversing latitude and longitude brings the point within ${Math.round(swappedDist)} m of HERE.`
      });
    }
  }

  // 3. Sign flip (missing minus on longitude or latitude)
  const flippedLngDist = haversineMeters(sourceLat, -sourceLng, hereLat, hereLng);
  const flippedLatDist = haversineMeters(-sourceLat, sourceLng, hereLat, hereLng);
  if (distMeters > 500 && flippedLngDist < 250) {
    findings.push({
      code: 'SIGN_FLIP_LNG',
      severity: 'critical',
      label: 'Missing Longitude Sign',
      detail: `Negating longitude (${-sourceLng}) matches HERE within ${Math.round(flippedLngDist)} m.`
    });
  } else if (distMeters > 500 && flippedLatDist < 250) {
    findings.push({
      code: 'SIGN_FLIP_LAT',
      severity: 'critical',
      label: 'Missing Latitude Sign',
      detail: `Negating latitude (${-sourceLat}) matches HERE within ${Math.round(flippedLatDist)} m.`
    });
  }

  // 4. Precision truncation or rounding (2 or 3 decimal places)
  if (distMeters > 30 && minDec <= 3) {
    const matchTrunc =
      Math.abs(sourceLat - truncateTo(hereLat, latDec)) < 10 ** (-latDec) * 1.05 &&
      Math.abs(sourceLng - truncateTo(hereLng, lngDec)) < 10 ** (-lngDec) * 1.05;
    const matchRound =
      Math.abs(sourceLat - Number(hereLat.toFixed(latDec))) < 10 ** (-latDec) * 1.05 &&
      Math.abs(sourceLng - Number(hereLng.toFixed(lngDec))) < 10 ** (-lngDec) * 1.05;

    if (matchTrunc || matchRound) {
      findings.push({
        code: 'PRECISION_TRUNCATION',
        severity: distMiles >= 0.25 ? 'critical' : 'warning',
        label: `Truncated to ${minDec} Decimal${minDec === 1 ? '' : 's'}`,
        detail: `Source coordinates match HERE when ${matchTrunc ? 'truncated' : 'rounded'} to ${minDec} decimal places, causing a ${distMiles.toFixed(2)} mi shift.`
      });
    } else if (minDec <= 2) {
      findings.push({
        code: 'LOW_PRECISION',
        severity: 'warning',
        label: `Low Precision (${minDec} dec)`,
        detail: `Coordinates only carry ${minDec} decimal places (~0.69 mi grid quantization).`
      });
    }
  }

  // 5. DMS / DDM misparsed as decimal degrees
  if (distMeters > 400) {
    const mistakenLat = decimalToMistakenDmsFloat(hereLat);
    const mistakenLng = decimalToMistakenDmsFloat(hereLng);
    const dmsErrDist = haversineMeters(sourceLat, sourceLng, mistakenLat, mistakenLng);
    const ddmBackLat = mistakenDdmToDecimal(sourceLat);
    const ddmBackLng = mistakenDdmToDecimal(sourceLng);
    const ddmErrDist =
      ddmBackLat !== null && ddmBackLng !== null
        ? haversineMeters(ddmBackLat, ddmBackLng, hereLat, hereLng)
        : Infinity;

    if (dmsErrDist < 500 || ddmErrDist < 500) {
      findings.push({
        code: 'DMS_DECIMAL_CONFUSION',
        severity: 'critical',
        label: 'DMS / Decimal Mismatch',
        detail: 'Coordinates look like degrees-minutes were stored directly as decimal degrees.'
      });
    }
  }

  // 6. Navigation Access Point vs Rooftop Display Position
  if (hereAccessLat != null && hereAccessLng != null && distMeters > 15) {
    const accessDist = haversineMeters(sourceLat, sourceLng, hereAccessLat, hereAccessLng);
    if (accessDist < 20 && accessDist < distMeters * 0.4) {
      findings.push({
        code: 'ACCESS_VS_ROOFTOP',
        severity: 'ok',
        label: 'Matches HERE Access Point',
        detail: `Source aligns with HERE's road access point (${Math.round(accessDist)} m) rather than rooftop position (${Math.round(distMeters)} m).`
      });
    }
  }

  // 7. Single-axis drift (lat matches closely, only lng drifted, or vice versa)
  const latDiff = Math.abs(sourceLat - hereLat);
  const lngDiff = Math.abs(sourceLng - hereLng);
  if (distMeters > 200 && findings.length === 0) {
    if (latDiff < 0.0005 && lngDiff > 0.005) {
      findings.push({
        code: 'LONGITUDE_CORRUPTION',
        severity: distMiles >= 1 ? 'critical' : 'warning',
        label: 'Longitude-Only Drift',
        detail: `Latitude matches HERE closely (Δ${latDiff.toFixed(5)}°), while longitude shifted by Δ${lngDiff.toFixed(5)}° (typical of string/digit corruption).`
      });
    } else if (lngDiff < 0.0005 && latDiff > 0.005) {
      findings.push({
        code: 'LATITUDE_CORRUPTION',
        severity: distMiles >= 1 ? 'critical' : 'warning',
        label: 'Latitude-Only Drift',
        detail: `Longitude matches HERE closely (Δ${lngDiff.toFixed(5)}°), while latitude shifted by Δ${latDiff.toFixed(5)}° (typical of string/digit corruption).`
      });
    }
  }

  // 8. Street interpolation / non-rooftop HERE result notice
  if (hereResultType && hereResultType !== 'houseNumber' && hereResultType !== 'place') {
    findings.push({
      code: 'HERE_NON_ROOFTOP',
      severity: 'info',
      label: `HERE Matched ${hereResultType}`,
      detail: `HERE returned a ${hereResultType} match rather than a specific house number.`
    });
  } else if (hereHouseNumberType === 'interpolated' && distMeters > 80) {
    findings.push({
      code: 'HERE_INTERPOLATED',
      severity: 'info',
      label: 'HERE Interpolated Address',
      detail: 'HERE geocoded this address by street-range interpolation rather than a Point Address (PA).'
    });
  }

  // 9. General unexplained major drift (likely centroid fallback or stale/malformed geocode)
  if (findings.length === 0) {
    if (distMiles >= 1.0) {
      findings.push({
        code: 'MAJOR_GEOCODE_DRIFT',
        severity: 'critical',
        label: 'Severe Drift (> 1 mi)',
        detail: 'Significant offset with no simple sign/swap pattern; likely a ZIP/city centroid fallback or corrupted pipeline mapping.'
      });
    } else if (distMiles >= 0.25) {
      findings.push({
        code: 'MODERATE_DRIFT',
        severity: 'warning',
        label: 'Moderate Geocode Drift',
        detail: 'Route planner coordinate diverges noticeably from HERE official geocode.'
      });
    } else {
      findings.push({
        code: 'MATCH',
        severity: 'ok',
        label: 'Aligned with HERE',
        detail: 'Route planner coordinates closely match HERE official mapping data.'
      });
    }
  }

  return {
    primary: findings[0],
    findings
  };
}

/**
 * Produce digit-by-digit comparison segments between two coordinate strings
 * so the UI can visually highlight the exact character where drift starts.
 */
export function diffCoordinateStrings(sourceNum, hereNum, decimals = 6) {
  const s = Number(sourceNum).toFixed(decimals);
  const h = Number(hereNum).toFixed(decimals);
  let commonLen = 0;
  while (commonLen < s.length && commonLen < h.length && s[commonLen] === h[commonLen]) {
    commonLen++;
  }
  return {
    sourcePrefix: s.slice(0, commonLen),
    sourceDiff: s.slice(commonLen),
    herePrefix: h.slice(0, commonLen),
    hereDiff: h.slice(commonLen)
  };
}
