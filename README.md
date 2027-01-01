# WhereIsHere

**WhereIsHere** is a route-planner geocode drift & malformation auditor built to compare source lat/long coordinates against **HERE's official Geocoding & Search API v7** (`maps.here.com`).

## What It Does

1. **Quick Checker (Smart Clipboard "Grab & Split")**
   - Paste any combined coordinate string (`41.88, -87.63`, tab-separated spreadsheet cells, `lat: ... lng: ...`, JSON, DMS `41°52'43.9"N 87°38'09.3"W`, or full `maps.here.com` / `wego.here.com` / Google Maps / OpenStreetMap URLs) into the Quick Paste field, or directly into either Latitude or Longitude, and it automatically grabs and splits them into separate validated values.
   - Compare against HERE using **HERE Address Lookup** (forward geocode), **HERE Reverse Lookup** (coords only), or **2nd Coordinate Pair** (instant geodesic diff even without an API key).
   - Displays exact drift distance (`mi`/`ft` or `km`/`m`), compass offset vector, digit-by-digit coordinate diff highlighting, where the drifted route planner pin actually landed (via reverse geocode), and clickable links to `maps.here.com` and Google Maps.

2. **CSV Batch Auditor**
   - Upload any route CSV with separate Lat/Lng columns **or** a single combined coordinate column, plus single or multi-column addresses (Street/City/State/Zip).
   - Audits every stop against HERE with live progress, pause/resume/cancel, automatic HTTP 429 rate-limit backoff, and interactive map drift vectors (inspect individual stops or view all drift vectors at once).
   - Automatically flags probable coordinate malformations:
     - Precision truncation/rounding (e.g., 2-decimal truncation causing ~0.7 mi drift)
     - Swapped Lat/Lng
     - Missing negative sign (hemisphere flip)
     - DMS-stored-as-decimal-degrees errors
     - Single-axis (latitude-only or longitude-only) corruption
     - Null Island `(0, 0)` or ZIP/city centroid fallback (> 1 mi drift)
     - Rooftop `position` vs navigation `access` point offsets
   - Export **Enriched CSV**, **Flagged-Only CSV** (ready for vendor bug tickets), or a **JSON Audit Report**.

3. **Settings & HERE API Key**
   - Click **Settings** in the top bar to enter your HERE REST API key (free developer tier includes 250,000 transactions/month at [platform.here.com](https://platform.here.com)).
   - Your key is stored locally in your browser (`localStorage`) and forwarded per-request to HERE via `X-Here-Api-Key`; never logged or persisted by the server. You can also test your key live directly inside Settings.

## Running Locally

```bash
npm install
npm start
```

Then open `http://localhost:8080`.

To run the test suite:

```bash
npm test
```
