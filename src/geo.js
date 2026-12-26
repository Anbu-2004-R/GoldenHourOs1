'use strict';
// Routing input for a case: where the crash is, and what the road engine says about the
// drive from there to each hospital.
//
// Two rules shape this file.
//
// 1. A number is only ever reported with the engine and the run that produced it. The app
//    never interpolates a duration from a straight line or scales a seeded figure: an ETA
//    is either a measured drive from the case origin or it is absent, and the screen says
//    which.
// 2. The demo incident is measured too. Its four ETAs come from data/routing/demo-corridor.csv,
//    a run from the point named in DEMO_ORIGIN below, so no screen shows a constant dressed
//    up as a drive. A hospital the set does not cover reports no measured drive at all.

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data', 'routing');

// One row per (routing set, hospital): the drive measured from that set's origin.
// Columns: hospital_id,duration_s,distance_m,engine,retrieved_at,note
const cache = new Map();

function loadSet(setId) {
  if (cache.has(setId)) return cache.get(setId);
  const file = path.join(DATA_DIR, `${setId}.csv`);
  let parsed = null;
  if (fs.existsSync(file)) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const header = lines.shift().split(',');
    parsed = { setId, rows: {} };
    for (const line of lines) {
      const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
      const row = Object.fromEntries(header.map((h, i) => [h.trim(), (cells[i] || '').trim()]));
      parsed.rows[row.hospital_id] = {
        minutes: Math.round((Number(row.duration_s) / 60) * 10) / 10,
        km: Math.round(Number(row.distance_m) / 100) / 10,
        engine: row.engine || 'OSRM /route/v1/driving',
        retrievedAt: row.retrieved_at || null,
        note: row.note || null
      };
    }
  }
  cache.set(setId, parsed);
  return parsed;
}

// The ETAs the router should use for this incident, or null when the case carries no
// measured routing. A null result is not a fallback to a guess: callers keep the seeded
// demonstration ETAs and the row says they are demonstration values.
function etasForSet(setId) {
  if (!setId) return null;
  const set = loadSet(setId);
  if (!set || Object.keys(set.rows).length === 0) return null;
  return set.rows;
}

// Provenance for the screen: which engine produced these drives and when.
function provenanceForSet(setId) {
  if (!setId) return null;
  const set = loadSet(setId);
  if (!set) return null;
  const first = Object.values(set.rows)[0];
  return first ? { engine: first.engine, retrievedAt: first.retrievedAt, hospitals: Object.keys(set.rows).length } : null;
}

// The demo incident's origin: one real point on NH-48, and the routing set measured from
// it. The seeded demonstration ETAs are read from that set, so the live router table shows
// drives a reader can re-run rather than four constants. Swapping the point is a one-line
// change here, and data/routing/demo-corridor.csv must be re-measured from the new point.
const DEMO_ORIGIN = {
  lat: 12.9108435,
  lon: 79.4010784,
  label: 'NH-48, Walajah toll plaza (simulated GPS point)',
  routingSet: 'demo-corridor',
  pins: {
    origin: 'OSM node 2288704055, barrier=toll_booth, name=Walajapet Toll',
    walajah: '12.926180, 79.356932',
    cmc: '12.9376308, 79.2357002 (OSM hospital node)',
    sriperumbudur: '12.9567121, 79.9449356',
    kalaignar: '13.0147972, 80.2156772'
  }
};

// The one place a case origin lives. Swapping the coordinate is a one-line change here,
// and the routing set in data/routing/ must be re-run against the same point or the drives
// no longer describe this origin.
const CASE_ORIGINS = {
  '2025-08-23-walajah': {
    lat: 12.9108435,
    lon: 79.4010784,
    label: 'Walajah toll plaza, NH-48 (documented incident, 23 August 2025)',
    routingSet: 'retro-2025-08-23-walajah-toll',
    // Pins are the published OSM nodes: origin is the Walajapet toll booth, and the CMC
    // pin is the OSM hospital node, replacing the village centroid that was 700 m off.
    pins: {
      origin: 'OSM node 2288704055, barrier=toll_booth, name=Walajapet Toll',
      walajah: '12.926180, 79.356932',
      cmc: '12.9376308, 79.2357002 (OSM hospital node, replaces the village centroid)'
    }
  }
};

// Screen copy for a retrospective, kept next to the data it describes so the words and the
// numbers travel together. No ages are shown for a historical case: the line says what the
// capability states are and what they are not.
const CASE_COPY = {
  freshness: 'Capability states are taken from public records, not from a facility record made on 23 August 2025. Each documented capability is treated as current for this case; everything else is marked unverified.',
  outcome: '24 injured were taken to Walajah, about a kilometre away. For walking wounded that was a reasonable call. This is a different question: where the rule sends one critical casualty.',
  label: 'Retrospective: a documented incident, replayed through the router. Not part of the live demo.'
};

const REAL_FACILITIES_CSV = path.join(__dirname, '..', 'data', 'corridor_facilities_real.csv');
const OSRM_BASE_URL = 'https://router.project-osrm.org';
const OSRM_ENGINE = 'OSRM /table/v1/driving';
const OSRM_TIMEOUT_MS = 3000;
const OSRM_USER_AGENT = 'golden-hour-os-live-eta/1.0';

function parseCsvRows(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const header = lines.shift().split(',').map((h) => h.trim());
  return lines.map((line) => {
    const cells = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { cur += '"'; i += 1; continue; }
        quoted = !quoted;
        continue;
      }
      if (ch === ',' && !quoted) { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    return Object.fromEntries(header.map((h, i) => [h, (cells[i] || '').trim()]));
  });
}

function parsePinCoord(pinText) {
  const m = String(pinText || '').match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return null;
  }
  return { lat, lon };
}

let realHospitalCoordsCache = null;
function getRealHospitalCoords() {
  if (realHospitalCoordsCache) return realHospitalCoordsCache;
  const rows = parseCsvRows(REAL_FACILITIES_CSV);
  const list = [];
  const seen = new Set();
  for (const r of rows) {
    const lat = Number(r.lat);
    const lon = Number(r.lon);
    if (!r.hospital_id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    list.push({
      id: r.hospital_id,
      name: r.name || r.hospital_id,
      lat,
      lon,
      coordSource: 'data/corridor_facilities_real.csv'
    });
    seen.add(r.hospital_id);
  }
  // data/corridor_facilities_real.csv covers the 3 corridor facilities (city, metro, district).
  // arogya (CMC Vellore Ranipet Campus) uses its existing sourced OSM hospital node recorded in
  // DEMO_ORIGIN.pins.cmc and data/routing/demo-corridor.csv — no coordinate is invented or changed.
  if (!seen.has('arogya')) {
    const cmc = parsePinCoord(DEMO_ORIGIN.pins && DEMO_ORIGIN.pins.cmc);
    if (cmc) {
      list.push({
        id: 'arogya',
        name: 'CMC Vellore Ranipet Campus',
        lat: cmc.lat,
        lon: cmc.lon,
        coordSource: 'src/geo.js DEMO_ORIGIN.pins.cmc (OSM hospital node)'
      });
    }
  }
  realHospitalCoordsCache = list;
  return list;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function roundedOriginKey(lat, lon) {
  return `${(Math.round(lat * 10000) / 10000).toFixed(4)},${(Math.round(lon * 10000) / 10000).toFixed(4)}`;
}

function buildOsrmTableUrl(origin, destinations, baseUrl = OSRM_BASE_URL) {
  const coords = [
    `${origin.lon},${origin.lat}`,
    ...destinations.map((d) => `${d.lon},${d.lat}`)
  ].join(';');
  const destIdx = destinations.map((_, i) => i + 1).join(';');
  return `${String(baseUrl || OSRM_BASE_URL).replace(/\/+$/, '')}/table/v1/driving/${coords}`
    + `?sources=0&destinations=${destIdx}&annotations=duration,distance`;
}

async function fetchOsrmTable(origin, destinations, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is not available');
  }
  if (!destinations || !destinations.length) {
    throw new Error('no hospital destinations configured');
  }
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : OSRM_TIMEOUT_MS;
  const url = buildOsrmTableUrl(origin, destinations, opts.baseUrl || OSRM_BASE_URL);
  const controller = new AbortController();
  const externalSignal = opts.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      const err = new Error(`OSRM timed out after ${timeoutMs}ms`);
      err.name = 'AbortError';
      reject(err);
    }, timeoutMs);
    if (typeof timeoutId.unref === 'function') timeoutId.unref();
  });

  try {
    const requestPromise = (async () => {
      const res = await fetchFn(url, {
        headers: { 'user-agent': OSRM_USER_AGENT },
        signal: controller.signal
      });
      if (!res || !res.ok) {
        throw new Error(`OSRM HTTP ${res ? res.status : 'error'}`);
      }
      const body = await res.json();
      if (!body || body.code !== 'Ok' || !Array.isArray(body.durations) || !Array.isArray(body.durations[0])) {
        throw new Error(`OSRM invalid response${body && body.code ? ` (${body.code})` : ''}`);
      }
      return body;
    })();
    // Prevent unhandled rejections if the timeout wins the race.
    requestPromise.catch(() => {});

    const body = await Promise.race([requestPromise, timeoutPromise]);
    const rows = {};
    let validCount = 0;
    const durRow = body.durations[0];
    const distRow = Array.isArray(body.distances) && Array.isArray(body.distances[0]) ? body.distances[0] : null;
    for (let i = 0; i < destinations.length; i += 1) {
      const dest = destinations[i];
      const dur = durRow[i];
      if (typeof dur !== 'number' || !Number.isFinite(dur) || dur < 0) continue;
      const dist = distRow ? distRow[i] : null;
      rows[dest.id] = {
        minutes: Math.round((dur / 60) * 10) / 10,
        km: typeof dist === 'number' && Number.isFinite(dist) && dist >= 0
          ? Math.round(dist / 100) / 10
          : null,
        durationS: Math.round(dur),
        distanceM: typeof dist === 'number' && Number.isFinite(dist) && dist >= 0 ? Math.round(dist) : null,
        engine: OSRM_ENGINE
      };
      validCount += 1;
    }
    if (validCount === 0) {
      throw new Error('OSRM returned no valid road durations');
    }
    return {
      rows,
      engine: OSRM_ENGINE,
      retrievedAt: new Date().toISOString(),
      partial: validCount < destinations.length
    };
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

module.exports = {
  etasForSet,
  provenanceForSet,
  DATA_DIR,
  CASE_ORIGINS,
  CASE_COPY,
  DEMO_ORIGIN,
  OSRM_BASE_URL,
  OSRM_ENGINE,
  OSRM_TIMEOUT_MS,
  getRealHospitalCoords,
  haversineMeters,
  roundedOriginKey,
  buildOsrmTableUrl,
  fetchOsrmTable
};
