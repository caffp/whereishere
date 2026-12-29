import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

function startTestServer() {
  return new Promise((resolve) => {
    const app = createApp();
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('GET /api/health returns service status', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const resp = await fetch(`${baseUrl}/api/health`);
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.ok, true);
    assert.equal(data.service, 'whereishere');
  } finally {
    server.close();
  }
});

test('POST /api/here/compare works in direct mode without API key and returns diagnostics', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const resp = await fetch(`${baseUrl}/api/here/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'direct',
        sourceLat: 41.88,
        sourceLng: -87.63,
        sourceLatRaw: '41.88',
        sourceLngRaw: '-87.63',
        refLat: 41.88846,
        refLng: -87.63544
      })
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.ok, true);
    assert.equal(data.status, 'matched');
    assert.equal(data.comparison.diagnosis.primary.code, 'PRECISION_TRUNCATION');
    assert.ok(data.comparison.miles > 0.6 && data.comparison.miles < 0.7);
  } finally {
    server.close();
  }
});

test('POST /api/here/compare rejects forward mode when API key is missing', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const resp = await fetch(`${baseUrl}/api/here/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'forward',
        sourceLat: 41.88,
        sourceLng: -87.63,
        address: '233 S Wacker Dr, Chicago, IL 60606'
      })
    });
    assert.equal(resp.status, 400);
    const data = await resp.json();
    assert.equal(data.ok, false);
    assert.equal(data.code, 'MISSING_API_KEY');
  } finally {
    server.close();
  }
});
