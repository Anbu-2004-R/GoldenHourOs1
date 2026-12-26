'use strict';
// Static checks on what the service serves: the team's built bundle at /, our
// own page under /app, and the fact that the contract is mounted at both the
// root and /api.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const ownPage = fs.readFileSync(path.join(root, 'public', 'app', 'index.html'), 'utf8');
const teamIndex = fs.readFileSync(path.join(root, 'public', 'team', 'index.html'), 'utf8');

test('the team bundle is served from the app root with its assets', () => {
  assert.ok(teamIndex.includes('<div id="root">'), 'React mount point present');
  assert.match(teamIndex, /src="\/assets\/index-[A-Za-z0-9_-]+\.js"/, 'built script is referenced');
  const assets = fs.readdirSync(path.join(root, 'public', 'team', 'assets'));
  const jsFiles = assets.filter((f) => f.endsWith('.js'));
  assert.ok(jsFiles.length > 0, 'bundle js exists');
  assert.ok(assets.some((f) => f.endsWith('.css')), 'bundle css exists');
  const bundleJs = jsFiles.map((f) => fs.readFileSync(path.join(root, 'public', 'team', 'assets', f), 'utf8')).join('\n');
  assert.ok(bundleJs.includes('/api/auth/demo'), 'frontend uses /auth/demo endpoint for JWTs');
  assert.ok(bundleJs.includes('acknowledged — trauma team preparing'), 'dispatch renders ack banner text');
  assert.ok(bundleJs.includes('Not known (no Medical ID in this demo)'), 'updated allergy warning text present');
  assert.equal(bundleJs.includes('None recorded (this demo has no Medical ID)'), false, 'old allergy warning removed');
  assert.ok(bundleJs.includes('OSRM driving'), 'ETA source formatting present');
  assert.ok(bundleJs.includes('Allow location access so the ambulance can find you'), 'English geolocation prompt present');
  assert.ok(bundleJs.includes('ஆம்புலன்ஸுக்காக உங்கள் இடத்தைப் பகிர அனுமதி வழங்கவும்'), 'Tamil geolocation prompt present');
  assert.ok(bundleJs.includes('/api/incidents/current/location'), 'frontend syncs late/manual location via PATCH endpoint');
  assert.ok(bundleJs.includes('SIMULATED DEMO FALLBACK'), 'simulated demo fallback clearly labelled');
  assert.ok(bundleJs.includes('MANUAL / APPROXIMATE'), 'manual/approximate location clearly labelled');
  assert.ok(bundleJs.includes('Open map for '), 'dispatch ambulance map link present');
  assert.ok(bundleJs.includes('live OSRM'), 'live OSRM ETA source label present');
  assert.ok(bundleJs.includes('approximate OSRM'), 'approximate OSRM ETA source label present');
  assert.ok(bundleJs.includes('demo fallback'), 'demo fallback ETA source label present');
  assert.ok(bundleJs.includes('GPS accuracy is too approximate (>1000 m)'), 'too-approximate GPS ETA notice present');
});

test('our own page still speaks the Section 11 contract', () => {
  assert.equal(ownPage.includes('/api/'), false, 'no calls to the old /api/ paths');
  for (const p of ['/state?role=', '/incidents', '/incidents/current/triage', '/dispatch/assign',
    '/dispatch/override', '/dispatch/escalate', '/hospitals/', '/pre-alert/ack', '/reset']) {
    assert.ok(ownPage.includes(p), `page calls ${p}`);
  }
  assert.ok(ownPage.includes('X-Role'), 'demo role header is sent');
  assert.ok(ownPage.includes('X-Hospital-Id'), 'hospital role names its hospital');
  assert.ok(ownPage.includes('href="tel:112"'), 'Call 112 is a real tel link');
  assert.ok(ownPage.includes('IS_QR_ROUTE'), 'the QR route is handled');
  assert.ok(/simulated/i.test(ownPage), 'simulated elements are labelled');
  assert.equal(/Flask/.test(ownPage), false, 'the page no longer claims a Flask backend');
});
