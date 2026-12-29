/**
 * RFC-4180 compliant CSV parser, column auto-detector, and CSV exporter.
 * Handles quoted commas, embedded newlines, escaped quotes (""), BOM,
 * and automatic detection of lat/lng, combined coords, and address columns.
 */

export function parseCsv(text) {
  if (!text) return { headers: [], rows: [] };
  // Strip UTF-8 BOM
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field);
        records.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field);
        records.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  // Drop trailing completely empty rows
  const nonEmpty = records.filter((r) => r.some((cell) => cell.trim() !== ''));
  if (nonEmpty.length === 0) return { headers: [], rows: [] };

  const headers = nonEmpty[0].map((h, idx) => h.trim() || `Column_${idx + 1}`);
  const rows = nonEmpty.slice(1).map((cells, rowIdx) => {
    const obj = { __rowIndex: rowIdx + 1 };
    headers.forEach((h, i) => {
      obj[h] = (cells[i] ?? '').trim();
    });
    return obj;
  });

  return { headers, rows };
}

/**
 * Heuristically detect coordinate, address, and ID columns from CSV headers.
 */
export function detectColumns(headers) {
  const find = (patterns) => {
    for (const pat of patterns) {
      const match = headers.find((h) => pat.test(h.trim()));
      if (match) return match;
    }
    return '';
  };

  const lat = find([
    /^(?:src_|source_|route_|rp_|stop_)?lat(?:itude)?$/i,
    /latitude/i,
    /\blat\b/i
  ]);
  const lng = find([
    /^(?:src_|source_|route_|rp_|stop_)?(?:lng|lon|long|longitude)$/i,
    /longitude/i,
    /\b(?:lng|lon|long)\b/i
  ]);
  const combinedCoords = !lat || !lng
    ? find([/coord/i, /lat.*(?:lng|lon)/i, /geo(?:code|loc|pos)/i, /location/i])
    : '';

  const address = find([
    /^(?:full_?)?address$/i,
    /street_?address/i,
    /address_?1/i,
    /\baddress\b/i,
    /\bstreet\b/i
  ]);
  const city = find([/^city$/i, /municipality/i, /town/i]);
  const state = find([/^state$/i, /province/i, /region/i]);
  const postalCode = find([/^zip/i, /postal/i, /postcode/i]);
  const country = find([/^country$/i]);

  const id = find([
    /^(?:stop_?|route_?|order_?|delivery_?)?id$/i,
    /^stop(?:_?num|_?name|_?no)?$/i,
    /^route$/i,
    /^name$/i,
    /^label$/i
  ]);

  const refLat = find([/^(?:ref|here|valid|expected|target)[a-z0-9_]*lat/i]);
  const refLng = find([/^(?:ref|here|valid|expected|target)[a-z0-9_]*(?:lng|lon)/i]);

  return {
    id,
    lat,
    lng,
    combinedCoords,
    address,
    city,
    state,
    postalCode,
    country,
    refLat,
    refLng
  };
}

/**
 * Escape a value for RFC-4180 CSV serialization.
 */
function csvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize headers + row objects back into a CSV string.
 */
export function stringifyCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvCell(row[h])).join(','));
  }
  return lines.join('\r\n');
}
