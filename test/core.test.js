import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCoordinateString, countDecimals, isValidLatLng } from '../public/js/coordParser.js';
import { haversineMeters, distanceBreakdown, calculateBearing, bearingToCardinal, classifySeverity } from '../public/js/geo.js';
import { diagnoseCoordinateDrift, diffCoordinateStrings } from '../public/js/diagnostics.js';
import { parseCsv, detectColumns, stringifyCsv } from '../public/js/csv.js';
import { SAMPLE_ROUTE_CSV } from '../public/js/sampleData.js';

test('parseCoordinateString handles comma, space, tab, parentheses, JSON, and labeled strings', () => {
  const cases = [
    ['41.878876, -87.635915', 41.878876, -87.635915],
    ['41.878876\t-87.635915', 41.878876, -87.635915],
    ['(41.878876, -87.635915)', 41.878876, -87.635915],
    ['41.878876 -87.635915', 41.878876, -87.635915],
    ['lat: 41.878876, lng: -87.635915', 41.878876, -87.635915],
    ['{"latitude": 41.878876, "longitude": -87.635915}', 41.878876, -87.635915],
    ['41.878876° N, 87.635915° W', 41.878876, -87.635915]
  ];

  for (const [input, expectedLat, expectedLng] of cases) {
    const res = parseCoordinateString(input);
    assert.ok(res, `Expected match for ${input}`);
    assert.ok(Math.abs(res.lat - expectedLat) < 1e-6, `Lat mismatch for ${input}`);
    assert.ok(Math.abs(res.lng - expectedLng) < 1e-6, `Lng mismatch for ${input}`);
  }
});

test('parseCoordinateString parses DMS and mapping service URLs', () => {
  const dms = parseCoordinateString(`41°52'43.9"N 87°38'09.3"W`);
  assert.ok(dms);
  assert.ok(Math.abs(dms.lat - 41.878861) < 0.0001);
  assert.ok(Math.abs(dms.lng - -87.635917) < 0.0001);

  const gmaps = parseCoordinateString('https://www.google.com/maps/place/Willis/@41.878876,-87.635915,17z');
  assert.equal(gmaps?.lat, 41.878876);
  assert.equal(gmaps?.lng, -87.635915);

  const gmapsPin = parseCoordinateString('https://www.google.com/maps/place/X/@41.0,-87.0,15z/data=!3d41.88846!4d-87.63544');
  assert.equal(gmapsPin?.lat, 41.88846);
  assert.equal(gmapsPin?.lng, -87.63544);

  const hereUrl = parseCoordinateString('https://wego.here.com/?map=41.88846,-87.63544,16,normal');
  assert.equal(hereUrl?.lat, 41.88846);
  assert.equal(hereUrl?.lng, -87.63544);
  assert.equal(hereUrl?.format, 'HERE Maps URL');

  const osmUrl = parseCoordinateString('https://www.openstreetmap.org/#map=16/41.8788/-87.6359');
  assert.equal(osmUrl?.lat, 41.8788);
  assert.equal(osmUrl?.lng, -87.6359);
});

test('parseCoordinateString auto-swaps obvious lng/lat pairs when first value exceeds 90', () => {
  const res = parseCoordinateString('-122.419416, 37.774929');
  assert.ok(res);
  assert.equal(res.lat, 37.774929);
  assert.equal(res.lng, -122.419416);
  assert.equal(res.swappedHint, true);
});

test('countDecimals and isValidLatLng validate precision and bounds', () => {
  assert.equal(countDecimals('41.88'), 2);
  assert.equal(countDecimals('-87.635915'), 6);
  assert.equal(countDecimals('41'), 0);
  assert.equal(isValidLatLng(41.88, -87.63), true);
  assert.equal(isValidLatLng(95, -87.63), false);
  assert.equal(isValidLatLng(41.88, -190), false);
});

test('haversineMeters and bearing compute accurate distances', () => {
  // 1 degree of latitude is ~111.195 km (~69.09 mi)
  const meters = haversineMeters(40.0, -87.0, 41.0, -87.0);
  const d = distanceBreakdown(meters);
  assert.ok(d.miles > 68.9 && d.miles < 69.3, `Expected ~69.1 mi, got ${d.miles}`);

  const brng = calculateBearing(40.0, -87.0, 41.0, -87.0);
  assert.equal(bearingToCardinal(brng), 'N');

  assert.equal(classifySeverity(0.05, 0.25, 1.0), 'ok');
  assert.equal(classifySeverity(0.65, 0.25, 1.0), 'warning');
  assert.equal(classifySeverity(1.42, 0.25, 1.0), 'critical');
});

test('diagnoseCoordinateDrift detects truncation, sign flip, swap, longitude corruption, and DMS error', () => {
  // 2-decimal truncation
  const trunc = diagnoseCoordinateDrift({
    sourceLat: 41.88,
    sourceLng: -87.63,
    sourceLatRaw: '41.88',
    sourceLngRaw: '-87.63',
    hereLat: 41.88846,
    hereLng: -87.63544
  });
  assert.equal(trunc.primary.code, 'PRECISION_TRUNCATION');

  // Swapped lat/lng
  const swapped = diagnoseCoordinateDrift({
    sourceLat: -87.61698,
    sourceLng: 41.85119,
    hereLat: 41.85119,
    hereLng: -87.61698
  });
  assert.equal(swapped.primary.code, 'SWAPPED_LAT_LNG');

  // Missing longitude negative sign
  const signFlip = diagnoseCoordinateDrift({
    sourceLat: 41.7868,
    sourceLng: 87.7522,
    hereLat: 41.78678,
    hereLng: -87.75219
  });
  assert.equal(signFlip.primary.code, 'SIGN_FLIP_LNG');

  // Longitude-only digit shift
  const lngCorrupt = diagnoseCoordinateDrift({
    sourceLat: 41.89171,
    sourceLng: -87.65842,
    hereLat: 41.89171,
    hereLng: -87.60842
  });
  assert.equal(lngCorrupt.primary.code, 'LONGITUDE_CORRUPTION');

  // DMS stored as decimal
  const dmsErr = diagnoseCoordinateDrift({
    sourceLat: 41.5844,
    sourceLng: -87.5417,
    hereLat: 41.97416,
    hereLng: -87.90732
  });
  assert.equal(dmsErr.primary.code, 'DMS_DECIMAL_CONFUSION');

  // Digit-by-digit diff highlighting
  const diff = diffCoordinateStrings(41.88, 41.88846, 6);
  assert.equal(diff.sourcePrefix, '41.88');
  assert.equal(diff.sourceDiff, '0000');
  assert.equal(diff.hereDiff, '8460');
});

test('parseCsv, detectColumns, and stringifyCsv handle quoted addresses cleanly', () => {
  const { headers, rows } = parseCsv(SAMPLE_ROUTE_CSV);
  assert.equal(headers.length, 8);
  assert.equal(rows.length, 10);
  assert.equal(rows[0].address, '233 S Wacker Dr, Chicago, IL 60606');
  assert.equal(rows[0].route_lat, '41.878876');

  const detected = detectColumns(headers);
  assert.equal(detected.id, 'stop_id');
  assert.equal(detected.lat, 'route_lat');
  assert.equal(detected.lng, 'route_lng');
  assert.equal(detected.address, 'address');
  assert.equal(detected.refLat, 'ref_here_lat');
  assert.equal(detected.refLng, 'ref_here_lng');

  const out = stringifyCsv(['a', 'b'], [{ a: 'hello, world', b: 'quote"test' }]);
  const reparsed = parseCsv(out);
  assert.equal(reparsed.rows[0].a, 'hello, world');
  assert.equal(reparsed.rows[0].b, 'quote"test');
});
