/**
 * Geodesic distance, bearing, unit formatting, and external map link helpers.
 */

const EARTH_RADIUS_METERS = 6371008.8;
const METERS_PER_MILE = 1609.344;
const FEET_PER_METER = 3.280839895;

const toRad = (deg) => (deg * Math.PI) / 180;
const toDeg = (rad) => (rad * 180) / Math.PI;

/**
 * Calculate great-circle Haversine distance in meters between two WGS84 points.
 */
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Calculate initial compass bearing (0-360 degrees) from point 1 (HERE/valid)
 * to point 2 (Route Planner/drifted) so analysts know which direction the drift went.
 */
export function calculateBearing(fromLat, fromLng, toLat, toLng) {
  const phi1 = toRad(fromLat);
  const phi2 = toRad(toLat);
  const dLambda = toRad(toLng - fromLng);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const brng = (toDeg(Math.atan2(y, x)) + 360) % 360;
  return brng;
}

export function bearingToCardinal(deg) {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round(deg / 45) % 8];
}

/**
 * Convert meters into all common distance units.
 */
export function distanceBreakdown(meters) {
  const m = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  return {
    meters: Number(m.toFixed(2)),
    kilometers: Number((m / 1000).toFixed(4)),
    feet: Number((m * FEET_PER_METER).toFixed(1)),
    miles: Number((m / METERS_PER_MILE).toFixed(4))
  };
}

/**
 * Human-readable distance string in imperial or metric units.
 * @param {number} meters
 * @param {'imperial'|'metric'} units
 */
export function formatDistance(meters, units = 'imperial') {
  if (!Number.isFinite(meters)) return '—';
  if (units === 'metric') {
    if (meters < 1000) return `${Math.round(meters).toLocaleString()} m`;
    const km = meters / 1000;
    return `${km < 10 ? km.toFixed(2) : km.toFixed(1)} km`;
  }
  const miles = meters / METERS_PER_MILE;
  const feet = meters * FEET_PER_METER;
  if (miles < 0.1) {
    return `${Math.round(feet).toLocaleString()} ft`;
  }
  return `${miles < 10 ? miles.toFixed(2) : miles.toFixed(1)} mi`;
}

export function formatSecondaryDistance(meters, units = 'imperial') {
  if (!Number.isFinite(meters)) return '';
  if (units === 'metric') {
    const miles = meters / METERS_PER_MILE;
    return `${miles.toFixed(2)} mi`;
  }
  const feet = meters * FEET_PER_METER;
  const km = meters / 1000;
  if (meters < 160.934) {
    return `${Math.round(meters).toLocaleString()} m`;
  }
  return `${Math.round(feet).toLocaleString()} ft (${km.toFixed(2)} km)`;
}

/**
 * Classify drift severity against thresholds (in miles).
 */
export function classifySeverity(miles, warnMiles = 0.25, criticalMiles = 1.0) {
  if (!Number.isFinite(miles)) return 'error';
  if (miles >= criticalMiles) return 'critical';
  if (miles >= warnMiles) return 'warning';
  return 'ok';
}

export function hereWeGoUrl(lat, lng, zoom = 16) {
  return `https://wego.here.com/?map=${encodeURIComponent(lat)},${encodeURIComponent(lng)},${zoom},normal`;
}

export function googleMapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${encodeURIComponent(lat)},${encodeURIComponent(lng)}`;
}
