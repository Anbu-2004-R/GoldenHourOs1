'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../src/app');

const OPEN_SERVERS = [];
after(() => {
  for (const s of OPEN_SERVERS) {
    try { s.closeAllConnections(); } catch {}
    try { s.close(); } catch {}
  }
});

async function boot(opts = {}) {
  const app = createApp({ dbPath: ':memory:', ...opts });
  const server = app.listen(0);
  OPEN_SERVERS.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, { role, body, token, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(role ? { 'x-role': role } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }
  const close = () => new Promise((resolve) => {
    try { app.locals.dispose?.(); } catch {}
    try { server.closeAllConnections(); } catch {}
    server.close(() => resolve());
  });
  return { app, server, base, call, close };
}

async function demoChain(env, { eye = 3, verbal = 1, motor = 2, severeBleeding = true, noHelmetOrSeatbelt = false } = {}) {
  const created = await env.call('POST', '/incidents');
  assert.equal(created.status, 201);
  const token = created.body.incident.qrToken;
  assert.match(token, /^[a-z0-9][a-z0-9-]{3,39}$/, 'the incident carries the sticker token');
  const triaged = await env.call('POST', '/incidents/current/triage', {
    body: { token, eye, verbal, motor, severeBleeding, breathingDifficulty: false, multiplePatients: false, noHelmetOrSeatbelt, guideStepsDone: 4 }
  });
  assert.equal(triaged.status, 200);
  return triaged.body;
}

test('health endpoint answers', async () => {
  const env = await boot();
  const r = await env.call('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.service, 'golden-hour-os-backend');
  await env.close();
});

test('end-to-end demo chain: incident -> triage -> AMB-07 -> the one evidenced-capable facility -> pre-alert', async () => {
  const env = await boot();
  const body = await demoChain(env);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.incident.ambulanceId, 'AMB-07', 'nearest available ambulance goes to the scene');
  assert.equal(state.incident.destinationPending, false);
  assert.equal(state.triage.score, 6);
  assert.equal(state.triage.severity, 'CRITICAL');
  assert.equal(state.triage.redFlagOverride, true);
  assert.equal(state.routing.destination.name, 'CMC Vellore Ranipet Campus');
  assert.equal(state.routing.destination.score, 37.75);
  assert.equal(state.preAlerts.length, 1);
  assert.equal(state.preAlerts[0].hospitalId, 'arogya');
  assert.equal(state.preAlerts[0].how, 'auto-routed');
  assert.equal(state.preAlerts[0].status, 'sent');
  assert.match(state.atmist.S_signs, /GCS-style 6\/15 \(E3 V1 M2\)/);
  assert.equal(state.atmist.A_age, 'not collected (demo)', 'the demo does not invent an age');
  assert.match(state.atmist.bloodGroup, /assumed/, 'the assumed blood group says so');
  assert.match(state.atmist.allergyWarning, /no Medical ID/i);
  assert.match(state.atmist.T_treatment, /self-reported/);
  assert.equal(state.alerts.length, 2, 'family + volunteer alert fired once each');
  assert.equal(body.routing.destination.name, 'CMC Vellore Ranipet Campus', 'the bystander sees the destination name only');
  await env.close();
});

test('Section 5.3 scores reproduce exactly over the API on the measured seed: 37.75 / 39 / -106.75 / -142.25', async () => {
  const env = await boot();
  await demoChain(env);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const byId = Object.fromEntries(state.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(byId.arogya.score, 37.75);
  assert.equal(byId.district.score, 39);
  assert.equal(byId.metro.score, -106.75);
  // Kalaignar carries the demo's one stale row: excluded on freshness, and it fails the
  // surgeon gate on its own record too, so the exclusion decides nothing.
  assert.equal(byId.city.score, -142.25);
  assert.equal(byId.city.gate, 'fail');
  assert.match(byId.city.gateReason, /stale >6h/, 'the freshness rule stays visible on screen');
  assert.equal(byId.metro.gate, 'fail');
  assert.match(byId.metro.gateReason, /CT unverified/);
  assert.equal(/no CT/i.test(byId.metro.gateReason), false, 'unverified is never reported as absent');
  assert.match(byId.arogya.gateReason, /evidenced by public record/, 'the one passing row says its capability is evidenced');
  assert.match(byId.district.gateReason, /trauma surgeon unverified/,
    'Walajah is set aside for its surgeon record, the fact we can source');
  assert.equal(/stale/.test(byId.district.gateReason), false, 'and not for an age the demo invented');
  assert.equal(/CT unverified/.test(byId.city.gateReason), false, 'Kalaignar CT is evidenced, so nothing calls it unverified');
  // Ordinary auto-routed selection: the row says it is selected, and why it was eligible.
  assert.equal(byId.arogya.selected, true);
  assert.equal(byId.arogya.gatePass, true);
  assert.equal(byId.arogya.selectionKind, 'auto-routed');
  assert.equal(byId.arogya.reason, 'SELECTED — eligible · Eligible - capability evidenced by public record');
  assert.equal(byId.city.selected, false);
  assert.match(byId.city.reason, /stale >6h/);
  assert.equal(state.routing.overrideOptions.some((o) => o.hospitalId === 'city'), false,
    'the >6h stale hospital is not offered for override');
  await env.close();
});

test('bystander payload wall: no blood, no ATMIST, no breakdown, no log', async () => {
  const env = await boot();
  await demoChain(env);
  const r = await env.call('GET', '/state?role=bystander');
  assert.equal(r.status, 200);
  const text = JSON.stringify(r.body);
  assert.equal(/blood/i.test(text), false, 'the string "blood" must appear nowhere in the bystander payload');
  assert.equal(text.includes('breakdown'), false);
  assert.equal(text.includes('evaluated'), false);
  assert.equal(r.body.atmist, null);
  assert.deepEqual(r.body.preAlerts, []);
  assert.deepEqual(r.body.alerts, []);
  assert.deepEqual(r.body.apiLog, []);
  assert.equal(r.body.metrics.routed, 0);
  assert.equal(r.body.incident.bloodGroup, undefined);
  assert.deepEqual(Object.keys(r.body.routing).sort(), ['blocked', 'destination']);
  assert.deepEqual(Object.keys(r.body.routing.destination).sort(), ['etaMinutes', 'name']);
  await env.close();
});

test('the QR token writes only to its own incident', async () => {
  const env = await boot();
  const created = await env.call('POST', '/incidents');
  const token = created.body.incident.qrToken;

  const noToken = await env.call('POST', '/incidents/current/triage', { body: { eye: 3, verbal: 1, motor: 2 } });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.body.error.code, 'TOKEN_REQUIRED');

  const wrong = await env.call('POST', '/incidents/current/triage', { body: { token: 'qr-someone-else', eye: 3, verbal: 1, motor: 2 } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'TOKEN_MISMATCH');

  // A sticker from an earlier incident cannot write to the incident that is current now.
  const first = await env.call('POST', '/incidents', { body: { token: 'demo-tn-048' } });
  assert.equal(first.status, 201);
  assert.equal(first.body.incident.qrToken, 'demo-tn-048');
  const second = await env.call('POST', '/incidents', { body: { token: 'demo-tn-048' } });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.incident.qrToken, 'demo-tn-048', 'a reused sticker gets its own token');

  const stale = await env.call('POST', '/incidents/current/triage', { body: { token: 'demo-tn-048', eye: 3, verbal: 1, motor: 2 } });
  assert.equal(stale.status, 403, 'the older sticker does not overwrite the current incident');

  const good = await env.call('POST', '/incidents/current/triage', {
    body: { token: second.body.incident.qrToken, eye: 3, verbal: 1, motor: 2, severeBleeding: true }
  });
  assert.equal(good.status, 200);

  const check = await env.call('GET', '/incidents/current?token=demo-tn-048');
  assert.equal(check.status, 403);
  const own = await env.call('GET', `/incidents/current?token=${second.body.incident.qrToken}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.incident.id, second.body.incident.id);
  await env.close();
});

test('the snapshot tells the truth about being simulated, and the metrics say what they measure', async () => {
  const env = await boot();
  await demoChain(env);
  const state = (await env.call('GET', '/state?role=admin', { role: 'admin' })).body;
  assert.equal(state.simulated, true, 'the flag matches the UI: everything here is simulated');
  assert.equal(state.simulation.clockScale, 30);
  assert.match(state.simulation.capabilityData, /no facility has confirmed/, 'the capability rows say plainly that no facility confirmed them');
  assert.equal(state.metrics.clockScale, 30);
  assert.match(state.metrics.measuredIn, /real seconds/);
  assert.equal(typeof state.metrics.guidanceDemoSeconds, 'number');
  assert.equal(
    state.metrics.guidanceDemoSeconds,
    Math.round(state.metrics.guidanceSeconds * 30 * 10) / 10,
    'the demo-scaled figure is the real one times the clock scale'
  );
  // The capability board must not read as a facility report.
  for (const h of state.hospitals) {
    assert.match(h.lastConfirmedBy, /demonstration|confirmation/i);
    assert.equal(h.bloodStockPublished, false, 'blood stock is not published for any sourced row');
    assert.equal(typeof h.source, 'string', 'each row names where its capability came from');
  }
  await env.close();
});

test('a hospital can report a capability as unverified, and the router says so', async () => {
  const env = await boot();
  const patched = await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: 'unverified' } });
  assert.equal(patched.status, 200);
  const row = patched.body.hospitals.find((h) => h.id === 'arogya');
  assert.equal(row.ct, 'unverified', 'the value is stored as three-state, not coerced to false');

  await demoChain(env);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const arogya = state.routing.evaluated.find((e) => e.hospitalId === 'arogya');
  assert.equal(arogya.ctState, 'unverified');
  assert.equal(arogya.gatePass, false, 'unverified does not pass the CRITICAL hard gate');
  assert.match(arogya.gateReason, /unverified/i);
  assert.equal(/no CT/i.test(arogya.gateReason), false, 'never claims the scanner is absent');
  assert.equal(state.routing.blocked, true, 'with the only gate-passing hospital unverified, routing blocks');
  await env.close();
});

test('a favicon is served, not a JSON 404', async () => {
  const env = await boot();
  const res = await fetch(`${env.base}/favicon.ico`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /image\/svg\+xml/);
  const body = await res.text();
  assert.match(body, /^<svg/);
  await env.close();
});

test('unauthenticated dispatch calls are 403 when the demo header is off; bystander still works', async () => {
  const env = await boot({ allowDemoRoleHeader: false });
  assert.equal((await env.call('GET', '/state?role=dispatch')).status, 403);
  assert.equal((await env.call('POST', '/dispatch/assign', { body: { ambulanceId: 'AMB-07' } })).status, 403);
  assert.equal((await env.call('GET', '/state?role=bystander')).status, 200);
  await env.close();
});

test('login issues a JWT; a hospital token cannot dispatch', async () => {
  const env = await boot({ allowDemoRoleHeader: false });
  const bad = await env.call('POST', '/auth/login', { body: { username: 'dispatch', password: 'wrong' } });
  assert.equal(bad.status, 401);
  const ok = await env.call('POST', '/auth/login', { body: { username: 'dispatch', password: 'GoldenHour!Dispatch1' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.role, 'dispatch');
  assert.equal(typeof ok.body.token, 'string');
  const state = await env.call('GET', '/state?role=dispatch', { token: ok.body.token });
  assert.equal(state.status, 200);

  const hosp = await env.call('POST', '/auth/login', { body: { username: 'hospital', password: 'GoldenHour!Hospital1' } });
  assert.equal(hosp.status, 200);
  assert.equal(hosp.body.hospitalId, 'arogya');
  const denied = await env.call('POST', '/dispatch/assign', { token: hosp.body.token, body: { ambulanceId: 'AMB-07' } });
  assert.equal(denied.status, 403);

  // Role separation (Section 3): a signed-in hospital account is shaped by its own
  // token role, so it cannot read the dispatch shape by asking for it.
  await demoChain(env);
  const disguised = await env.call('GET', '/state?role=dispatch', { token: hosp.body.token });
  assert.equal(disguised.status, 200);
  const preAlerts = disguised.body.preAlerts || [];
  assert.equal(preAlerts.length > 0, true, 'its own pre-alert is still visible');
  assert.equal(preAlerts.every((p) => p.hospitalId === 'arogya'), true,
    'a hospital account only ever sees its own pre-alerts, whatever role it asks for');
  const other = disguised.body.hospitals.find((h) => h.id === 'metro');
  assert.equal('bloodStock' in other, false, 'other hospitals blood stock stays hidden');
  await env.close();
});

test('hospital role cannot dispatch even with the demo header', async () => {
  const env = await boot();
  const r = await env.call('POST', '/dispatch/assign', { role: 'hospital', body: { ambulanceId: 'AMB-07' } });
  assert.equal(r.status, 403);
  await env.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Arogya CT off mid-incident: BLOCKED, destination pending, ambulance still at scene, pre-alert cancelled', async () => {
  const env = await boot();
  await demoChain(env);
  const patch = await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });
  assert.equal(patch.status, 200);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.routing.blocked, true);
  assert.equal(state.routing.destination, null);
  assert.match(state.routing.blockedReason, /hard gate/);
  assert.equal(state.incident.destinationPending, true);
  assert.equal(state.incident.ambulanceId, 'AMB-07', 'a blocked destination never blocks scene dispatch');
  assert.equal(state.preAlerts.length, 1);
  assert.equal(state.preAlerts[0].status, 'cancelled');
  assert.equal(state.atmist, null, 'pre-alert is held until a destination exists');
  await env.close();
});

test('override to a fresh hospital works with the reason logged; >6h stale is rejected', async () => {
  const env = await boot();
  await demoChain(env);
  await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });

  const stale = await env.call('POST', '/dispatch/override', { role: 'dispatch', body: { hospitalId: 'city', reason: 'nearest' } });
  assert.equal(stale.status, 400);
  assert.equal(stale.body.error.code, 'STALE_HOSPITAL');

  const noReason = await env.call('POST', '/dispatch/override', { role: 'dispatch', body: { hospitalId: 'metro' } });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.error.code, 'REASON_REQUIRED');

  const ok = await env.call('POST', '/dispatch/override', { role: 'dispatch', body: { hospitalId: 'metro', reason: 'Dispatcher manual override (stabilise-then-transfer)' } });
  assert.equal(ok.status, 200);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.incident.destinationId, 'metro');
  assert.match(state.incident.overrideReason, /stabilise-then-transfer/);
  assert.equal(state.routing.blocked, false);
  const last = state.preAlerts[state.preAlerts.length - 1];
  assert.equal(last.hospitalId, 'metro');
  assert.equal(last.how, 'manual override');
  assert.equal(last.status, 'sent');
  assert.equal(state.apiLog[0].call, 'dispatch/override');
  // The ordinary manual-override path labels the selected row the same way.
  const metroRow = state.routing.evaluated.find((e) => e.hospitalId === 'metro');
  assert.equal(metroRow.selected, true);
  assert.equal(metroRow.gatePass, false);
  assert.equal(metroRow.selectionKind, 'manual-override');
  assert.equal(metroRow.reason, 'SELECTED — manual override (gate not passed) · Hard gate FAIL: trauma surgeon unverified, CT unverified');
  assert.equal(state.metrics.overridden, 1);
  await env.close();
});

test('escalation with no reply: supervisor alarm + labelled stabilising auto-default + pre-alert', async () => {
  const env = await boot({ escalationDeadlineMs: 120 });
  await demoChain(env);
  await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });
  const escalated = await env.call('POST', '/dispatch/escalate', { role: 'dispatch' });
  assert.equal(escalated.status, 200);
  assert.equal(escalated.body.escalation.status, 'waiting');
  assert.equal(escalated.body.escalation.deadlineMs, 120);

  await sleep(350);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.escalation.status, 'timed-out');
  assert.equal(state.supervisorAlarm, true);
  assert.match(state.incident.overrideReason, /AUTODEFAULT after escalation timeout: stabilise-then-transfer, supervisor alarmed/);
  assert.equal(state.incident.destinationId, 'district',
    'nearest fresh hospital (4.4m) is the stabilising default');
  // The selected row must say what it is; it must never read as plain 'Eligible'.
  const cityRow = state.routing.evaluated.find((e) => e.hospitalId === 'district');
  assert.equal(cityRow.selected, true);
  assert.equal(cityRow.gatePass, false);
  assert.equal(cityRow.selectionKind, 'auto-default');
  assert.equal(cityRow.selectedNotEligible, true);
  assert.equal(cityRow.gateReason, 'Hard gate FAIL: trauma surgeon unverified - no public confirmation');
  assert.equal(cityRow.reason,
    'SELECTED — auto-default, stabilise-then-transfer (gate not passed) · Hard gate FAIL: trauma surgeon unverified - no public confirmation');
  for (const row of state.routing.evaluated.filter((e) => e.selected)) {
    assert.notEqual(row.reason, 'Eligible', 'a selected row never reads as plain Eligible');
  }
  const last = state.preAlerts[state.preAlerts.length - 1];
  assert.equal(last.how, 'escalation-timeout default');
  assert.equal(last.status, 'sent');
  await env.close();
});

test('capability edit mid-incident re-routes, cancels the old pre-alert, and the hospital sees the cancellation', async () => {
  const env = await boot();
  await demoChain(env);
  await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });
  const back = await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: true } });
  assert.equal(back.status, 200);
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.incident.destinationId, 'arogya');
  assert.equal(state.preAlerts.length, 2);
  assert.equal(state.preAlerts[0].status, 'cancelled');
  assert.equal(state.preAlerts[1].status, 'sent');

  const hospital = (await env.call('GET', '/state?role=hospital', { role: 'hospital' })).body;
  assert.equal(hospital.preAlerts.length, 2);
  assert.deepEqual(hospital.preAlerts.map((p) => p.status), ['cancelled', 'sent']);
  assert.ok(hospital.atmist, 'the hospital sees the active ATMIST card');
  assert.equal(hospital.hospitals.find((h) => h.id === 'arogya').bloodStockPublished, false,
    'blood stock is not published, so it is not shown as zero');
  assert.equal(hospital.hospitals.find((h) => h.id === 'metro').bloodStockPublished, false,
    'the demo header bridge keeps the hospital selector usable');

  // A signed-in hospital account sees only its own blood stock (Section 3).
  const authed = await boot({ allowDemoRoleHeader: false });
  const login = await authed.call('POST', '/auth/login', { body: { username: 'hospital', password: 'GoldenHour!Hospital1' } });
  const scoped = await authed.call('GET', '/state?role=hospital', { token: login.body.token });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.hospitals.find((h) => h.id === 'arogya').bloodStockPublished, false,
    'its own row still reports blood stock as not published rather than as zero');
  assert.equal(scoped.body.hospitals.find((h) => h.id === 'metro').bloodStock, undefined,
    'a signed-in hospital account is stripped of other hospitals private blood stock');
  await authed.close();
  await env.close();
});

test('a cancelled pre-alert cannot be acknowledged', async () => {
  const env = await boot();
  await demoChain(env);
  await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });
  const ack = await env.call('POST', '/hospitals/arogya/pre-alert/ack', { role: 'hospital' });
  assert.equal(ack.status, 409);
  assert.equal(ack.body.error.code, 'PRE_ALERT_CANCELLED');
  await env.close();
});

test('reassign ambulance and reroute: family + volunteer alerts stay exactly once', async () => {
  const env = await boot();
  await demoChain(env);
  let state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.alerts.length, 2);

  await env.call('POST', '/dispatch/assign', { role: 'dispatch', body: { ambulanceId: 'AMB-12' } });
  state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.incident.ambulanceId, 'AMB-12');
  assert.equal(state.alerts.length, 2);

  await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });
  await env.call('POST', '/dispatch/override', { role: 'dispatch', body: { hospitalId: 'metro', reason: 'Dispatcher manual override (stabilise-then-transfer)' } });
  state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.alerts.length, 2, 'reassignment and rerouting never resend the alerts');
  assert.deepEqual(state.alerts.map((a) => a.type).sort(), ['family_sms', 'volunteer']);
  await env.close();
});

test('metrics are measured from events, not constants', async () => {
  const env = await boot();
  let state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.metrics.routed, 0);
  assert.equal(state.metrics.blocked, 0);
  assert.equal(state.metrics.overridden, 0);

  await demoChain(env);
  state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.metrics.routed, 1);
  assert.equal(typeof state.metrics.guidanceSeconds, 'number');
  assert.equal(typeof state.metrics.decisionSeconds, 'number');

  await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } });
  state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.metrics.blocked, 1);
  await env.close();
});

test('reset returns the fresh seed, the demo replays twice, and acknowledge completes the chain', async () => {
  const env = await boot();
  for (let run = 1; run <= 2; run += 1) {
    const reset = await env.call('POST', '/reset', { role: 'dispatch' });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.incident, null);
    assert.equal(reset.body.hospitals.length, 4);
    assert.equal(reset.body.ambulances.length, 3);

    await demoChain(env);
    const ack = await env.call('POST', '/hospitals/arogya/pre-alert/ack', { role: 'hospital' });
    assert.equal(ack.status, 200, `acknowledge on run ${run}`);
    const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
    assert.equal(state.incident.destinationId, 'arogya');
    assert.equal(state.incident.status, 'acknowledged');
    assert.equal(state.preAlerts[0].status, 'acknowledged');
    assert.equal(state.routing.destination.score, 37.75);
  }
  await env.close();
});

test('validation and error shape: clamped inputs, duplicate triage, unknown route', async () => {
  const env = await boot();
  const created = await env.call('POST', '/incidents');
  const token = created.body.incident.qrToken;
  const tri = await env.call('POST', '/incidents/current/triage', { body: { token, eye: 99, verbal: 0, motor: 99 } });
  assert.equal(tri.status, 200);
  assert.equal(tri.body.triage.eye, 4);
  assert.equal(tri.body.triage.verbal, 1);
  assert.equal(tri.body.triage.motor, 6);
  assert.equal(tri.body.triage.score, 11);
  assert.equal(tri.body.triage.severity, 'SERIOUS');

  const again = await env.call('POST', '/incidents/current/triage', { body: { token, eye: 3, verbal: 1, motor: 2 } });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'TRIAGE_EXISTS');

  const missing = await env.call('GET', '/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NOT_FOUND');
  assert.equal(typeof missing.body.error.message, 'string');

  const badRole = await env.call('GET', '/state?role=wizard');
  assert.equal(badRole.status, 400);

  // Section 5.1: multiple patients means an extra ambulance requested, not just a flag.
  // The single-patient path (the demo) must stay exactly as it was.
  const multi = await boot();
  const multiCreated = await multi.call('POST', '/incidents');
  const r = await multi.call('POST', '/incidents/current/triage', {
    body: { token: multiCreated.body.incident.qrToken, eye: 3, verbal: 1, motor: 2, severeBleeding: true, multiplePatients: true, guideStepsDone: 4 }
  });
  assert.equal(r.status, 200);
  // The bystander response carries the incident but no alerts, by design, so read the
  // dispatch shape for the request itself.
  const staff = (await multi.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(staff.incident.extraAmbulance, true);
  assert.equal(typeof staff.incident.extraAmbulanceId, 'string', 'a second unit is named');
  assert.notEqual(staff.incident.extraAmbulanceId, staff.incident.ambulanceId, 'a different unit from the one at the scene');
  const extraAlert = (staff.alerts || []).find((a) => a.type === 'extra_ambulance');
  assert.equal(Boolean(extraAlert), true, 'the request is recorded as an alert');
  assert.match(extraAlert.text, /Extra ambulance requested/);
  assert.equal(Boolean((staff.apiLog || []).find((l) => l.call === 'extra ambulance')), true, 'and in the audit log');
  await multi.close();

  const single = await boot();
  await demoChain(single);
  const one = (await single.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(one.incident.extraAmbulance, false, 'the single-patient demo path is untouched');
  assert.equal(one.incident.extraAmbulanceId, null);
  assert.equal((one.alerts || []).some((a) => a.type === 'extra_ambulance'), false);
  await single.close();
  await env.close();
});



test('SERIOUS through the API: gate-failing hospital is ranked, not excluded, and carries the -35', async () => {
  const env = await boot();
  await demoChain(env, { eye: 4, verbal: 2, motor: 3, severeBleeding: false });
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(state.triage.severity, 'SERIOUS');
  const byId = Object.fromEntries(state.routing.evaluated.map((e) => [e.hospitalId, e]));
  // Sourced rows on measured drives: arogya 90 - 20.9x1.5=31.35 = 58.65. Metro 15 - 35 - 48.7x1.5=73.05 = -93.05.
  assert.equal(byId.arogya.score, 58.65);
  assert.equal(byId.metro.score, -93.05);
  assert.equal(byId.metro.eligible, true);
  assert.equal(state.routing.destination.hospitalId, 'arogya');
  assert.equal(state.routing.overrideOptions.length, 3, 'fresh hospitals only, stale Kalaignar excluded');
  await env.close();
});

// ---------------------------------------------------------------------------
// A case origin. The retrospective screen has to show a real drive from a real
// crash site, so an incident can carry its own origin and the measured routing
// set for it. The demo incident must keep the seeded demonstration ETAs exactly.
// ---------------------------------------------------------------------------
test('the demo incident drives are measured from the corridor origin, and a case brings its own', async () => {
  const env = await boot();
  await demoChain(env);
  const demoState = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const demoEta = Object.fromEntries(demoState.routing.evaluated.map((e) => [e.hospitalId, e.etaMinutes]));
  assert.deepEqual(demoEta, { city: 76.9, metro: 48.7, arogya: 20.9, district: 4.4 },
    'the demo ETAs are the OSRM drives from data/routing/demo-corridor.csv, not constants');
  assert.equal(demoState.incident.routingSet, 'demo-corridor');
  assert.match(demoState.incident.routingProvenance.engine, /OSRM/);
  assert.match(demoState.incident.location, /Walajah toll plaza/, 'the row names the point the drives were measured from');

  const created = await env.call('POST', '/incidents', {
    body: {
      origin: { lat: 12.9382, lon: 79.3617, label: 'Walajah toll plaza, NH-48 (documented incident, 23 Aug 2025)' },
      routingSet: 'retro-2025-08-23-walajah-toll',
      caseRef: 'omni-bus overturn, 23 Aug 2025, Walajah toll plaza',
      freshnessBasis: 'capability ages are not known for a 2025 case: this screen assumes the record was current at the time'
    }
  });
  assert.equal(created.status, 201);
  const token = created.body.incident.qrToken;
  await env.call('POST', '/incidents/current/triage', {
    body: { token, eye: 3, verbal: 1, motor: 2, severeBleeding: true, breathingDifficulty: false, multiplePatients: true, noHelmetOrSeatbelt: false, guideStepsDone: 4 }
  });
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const byId = Object.fromEntries(state.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(byId.district.etaMinutes, 4.4, 'Walajah is 5.3 km away');
  assert.equal(byId.arogya.etaMinutes, 20.9, 'CMC Ranipet is 20.5 km down the same highway');
  assert.equal(byId.metro.etaMinutes, 48.7);
  assert.equal(byId.city.etaMinutes, 76.9);
  assert.equal(state.routing.evaluated[0].etaSource, 'measured');
  assert.equal(state.routing.destination.name, 'CMC Vellore Ranipet Campus',
    'the nearest hospital fails the gate, so the router goes to the evidenced one');
  assert.equal(state.incident.origin.lat, 12.9382);
  assert.equal(state.incident.routingSet, 'retro-2025-08-23-walajah-toll');
  assert.match(state.incident.routingProvenance.engine, /OSRM/);
  assert.match(state.incident.freshnessBasis, /assumes the record was current/);
  await env.close();
});

test('a case incident with an unknown routing set keeps the seeded ETAs rather than inventing drives', async () => {
  const env = await boot();
  const created = await env.call('POST', '/incidents', {
    body: { origin: { lat: 12.9, lon: 79.3, label: 'test origin' }, routingSet: 'no-such-set' }
  });
  assert.equal(created.status, 201);
  const token = created.body.incident.qrToken;
  await env.call('POST', '/incidents/current/triage', {
    body: { token, eye: 3, verbal: 1, motor: 2, severeBleeding: true, breathingDifficulty: false, multiplePatients: false, noHelmetOrSeatbelt: false, guideStepsDone: 4 }
  });
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const eta = Object.fromEntries(state.routing.evaluated.map((e) => [e.hospitalId, e.etaMinutes]));
  assert.deepEqual(eta, { city: 76.9, metro: 48.7, arogya: 20.9, district: 4.4 },
    'no measured drives exist for that set, so the seeded (measured) drives stand and nothing is interpolated');
  await env.close();
});

test('a bad origin is rejected rather than silently ignored', async () => {
  const env = await boot();
  const bad = await env.call('POST', '/incidents', { body: { origin: { lat: 999, lon: 79 } } });
  assert.equal(bad.status, 400);
  const badSet = await env.call('POST', '/incidents', { body: { routingSet: 'Not A Slug' } });
  assert.equal(badSet.status, 400);
  await env.close();
});

test('a historical case does not inherit the demo seed\'s invented staleness', async () => {
  const env = await boot();
  const created = await env.call('POST', '/incidents', {
    body: {
      origin: { lat: 12.9382, lon: 79.3617, label: 'Walajah toll plaza' },
      routingSet: 'retro-2025-08-23-walajah-toll',
      freshnessBasis: 'capability ages are not known for a 2025 case: assumed current as at the crash'
    }
  });
  const token = created.body.incident.qrToken;
  await env.call('POST', '/incidents/current/triage', {
    body: { token, eye: 3, verbal: 1, motor: 2, severeBleeding: true, breathingDifficulty: false, multiplePatients: true, noHelmetOrSeatbelt: false, guideStepsDone: 4 }
  });
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const byId = Object.fromEntries(state.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(byId.district.staleExcluded, false, 'Walajah is not excluded for an age nobody knows');
  assert.equal(/stale/i.test(byId.district.reason), false);
  assert.equal(byId.district.etaMinutes, 4.4);
  assert.equal(byId.district.gatePass, false, 'it still fails the gate on the surgeon row, which is the real finding');
  assert.match(byId.district.reason, /trauma surgeon unverified/);
  assert.equal(state.routing.destination.name, 'CMC Vellore Ranipet Campus');
  await env.close();
});

// ---------------------------------------------------------------------------
// The retrospective case. Read-only, public, and its numbers must agree with
// what the live router computes from the same pins and the same weights.
// ---------------------------------------------------------------------------
test('the Walajah case is served read-only, with the gate - not the score - choosing the destination', async () => {
  const env = await boot();
  const r = await env.call('GET', '/cases/walajah-2025');
  assert.equal(r.status, 200);
  assert.equal(r.body.routing.selected.hospitalId, 'arogya');
  assert.equal(r.body.routing.hospitals.length, 4);
  const byId = Object.fromEntries(r.body.routing.hospitals.map((h) => [h.id, h]));
  assert.equal(byId.district.eligible, false);
  assert.match(byId.district.gateReason, /trauma surgeon/);
  assert.ok(byId.district.score > byId.arogya.score,
    'the gate-failed hospital scores higher than the selected one: the gate made the decision, not the score');
  assert.equal(byId.district.score, 39.0);
  assert.equal(byId.arogya.score, 37.75);
  assert.equal(r.body.routing.deltaMinutes, 16.5);
  assert.match(r.body.label, /RETROSPECTIVE/);
  assert.match(r.body.label, /NO ONE USED THE SYSTEM IN THIS INCIDENT/);
  const body = JSON.stringify(r.body).toLowerCase();
  for (const forbidden of ['should have', 'failed to', 'mistake', 'error']) {
    assert.equal(body.includes(forbidden), false, `the case must not say "${forbidden}"`);
  }
  assert.equal((await env.call('GET', '/cases/unknown')).status, 404);
  assert.equal((await env.call('GET', '/cases/Not%20A%20Case')).status, 404);
  await env.close();
});

test('the case numbers are the same ones the live router computes from those pins', async () => {
  const env = await boot();
  const fixture = (await env.call('GET', '/cases/walajah-2025')).body;
  const origin = fixture.incident.origin;
  await env.call('POST', '/incidents', {
    body: {
      origin: { lat: origin.lat, lon: origin.lon, label: 'Walajah toll plaza' },
      routingSet: 'retro-2025-08-23-walajah-toll',
      freshnessBasis: fixture.freshnessLine
    }
  });
  const st = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const token = st.incident.qrToken;
  await env.call('POST', '/incidents/current/triage', {
    body: { token, eye: 3, verbal: 1, motor: 2, severeBleeding: true, breathingDifficulty: false, multiplePatients: true, noHelmetOrSeatbelt: false, guideStepsDone: 4 }
  });
  const state = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  const live = Object.fromEntries(state.routing.evaluated.map((e) => [e.hospitalId, e]));
  for (const h of fixture.routing.hospitals) {
    assert.equal(live[h.id].etaMinutes, h.etaMinutes, `${h.id} ETA matches the fixture`);
    assert.equal(live[h.id].score, h.score, `${h.id} score matches the fixture`);
    assert.equal(live[h.id].gatePass, h.eligible, `${h.id} gate result matches the fixture`);
  }
  assert.equal(state.routing.destination.hospitalId, fixture.routing.selected.hospitalId);
  await env.close();
});

test('demo age edit: the selected record goes past 6h, the destination is withdrawn, and confirming brings it back', async () => {
  const env = await boot();
  await demoChain(env);
  const before = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(before.routing.destination.hospitalId, 'arogya', 'the evidenced hospital is selected first');

  const aged = await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { demoAgeHours: 7 } });
  assert.equal(aged.status, 200);
  const state = aged.body;
  assert.equal(state.routing.destination, null, 'a record past six hours cannot hold the destination');
  assert.equal(state.incident.destinationPending, true, 'the case goes back to PENDING for a human');
  assert.equal(state.incident.ambulanceId, 'AMB-07', 'the ambulance still rolls');
  assert.equal(state.preAlerts[0].status, 'cancelled', 'the previous pre-alert is cancelled first');
  const row = state.routing.evaluated.find((e) => e.hospitalId === 'arogya');
  assert.match(row.gateReason, /stale >6h/);
  assert.ok(state.apiLog.some((l) => /DEMO set the record 7h old/.test(l.summary)), 'the audit log records the demo action, not a facility confirmation');

  const confirmed = await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: {} });
  assert.equal(confirmed.body.routing.destination.hospitalId, 'arogya', 'confirming the record brings the destination back');
  await env.close();
});

test('Item 1: hospital ack records numeric acknowledgedAt on dispatch snapshot, and reroute clears old acknowledgement', async () => {
  const env = await boot();
  await demoChain(env);
  const preAck = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(typeof preAck.incident.ambulanceDispatchedAt, 'number');
  assert.equal(preAck.incident.preAlertAck, null);
  assert.equal(preAck.preAlerts[0].acknowledgedAt, null);

  const ack = await env.call('POST', '/hospitals/arogya/pre-alert/ack', { role: 'hospital' });
  assert.equal(ack.status, 200);
  const afterAck = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(typeof afterAck.preAlerts[0].acknowledgedAt, 'number');
  assert.ok(afterAck.preAlerts[0].acknowledgedAt > 0);
  assert.equal(afterAck.preAlerts[0].hospitalName, 'CMC Vellore Ranipet Campus');
  assert.deepEqual(afterAck.incident.preAlertAck, {
    hospitalId: 'arogya',
    hospitalName: 'CMC Vellore Ranipet Campus',
    acknowledgedAt: afterAck.preAlerts[0].acknowledgedAt
  });
  assert.equal(afterAck.atmist.allergyWarning, 'Not known (no Medical ID in this demo)');

  // Reroute to metro: old acknowledgement must be cleared and metro starts in waiting state.
  const rerouted = await env.call('POST', '/dispatch/override', {
    role: 'dispatch',
    body: { hospitalId: 'metro', reason: 'Transfer to Sriperumbudur for capacity' }
  });
  assert.equal(rerouted.status, 200);
  const afterReroute = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(afterReroute.incident.destinationId, 'metro');
  assert.equal(afterReroute.incident.preAlertAck, null, 'old acknowledgement cleared on reroute');
  assert.equal(afterReroute.preAlerts.length, 2);
  assert.equal(afterReroute.preAlerts[0].status, 'cancelled');
  assert.equal(afterReroute.preAlerts[0].acknowledgedAt, null);
  assert.equal(afterReroute.preAlerts[1].hospitalId, 'metro');
  assert.equal(afterReroute.preAlerts[1].status, 'sent');
  assert.equal(afterReroute.preAlerts[1].acknowledgedAt, null);
  await env.close();
});

test('Item 2: forged X-Role rejected in production mode, /auth/demo issues scoped JWTs, hospital isolation enforced', async () => {
  const env = await boot({ allowDemoRoleHeader: false });

  // Forged X-Role headers must return 403 on all staff endpoints.
  assert.equal((await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).status, 403);
  assert.equal((await env.call('POST', '/reset', { role: 'dispatch' })).status, 403);
  assert.equal((await env.call('POST', '/dispatch/override', { role: 'dispatch', body: { hospitalId: 'metro', reason: 'forged' } })).status, 403);
  assert.equal((await env.call('PATCH', '/hospitals/arogya/capability', { role: 'hospital', body: { ct: false } })).status, 403);

  // /auth/demo rejects invalid role or unknown hospital.
  assert.equal((await env.call('POST', '/auth/demo', { body: { role: 'wizard' } })).status, 400);
  assert.equal((await env.call('POST', '/auth/demo', { body: { role: 'hospital', hospitalId: 'nope' } })).status, 404);

  // Mint real JWTs via /auth/demo.
  const dispAuth = await env.call('POST', '/auth/demo', { body: { role: 'dispatch' } });
  assert.equal(dispAuth.status, 200);
  assert.equal(dispAuth.body.role, 'dispatch');
  assert.equal(typeof dispAuth.body.token, 'string');

  const hospAuth = await env.call('POST', '/auth/demo', { body: { role: 'hospital', hospitalId: 'arogya' } });
  assert.equal(hospAuth.status, 200);
  assert.equal(hospAuth.body.role, 'hospital');
  assert.equal(hospAuth.body.hospitalId, 'arogya');

  // Dispatch token works on protected routes and exposes ETA provenance.
  assert.equal((await env.call('POST', '/reset', { token: dispAuth.body.token })).status, 200);
  await demoChain(env);
  const dispState = await env.call('GET', '/state?role=dispatch', { token: dispAuth.body.token });
  assert.equal(dispState.status, 200);
  assert.equal(dispState.body.routing.evaluated[0].etaSource, 'measured');
  assert.equal(dispState.body.routing.evaluated[0].etaEngine, 'OSRM /route/v1/driving');
  assert.equal(dispState.body.routing.evaluated[0].etaRetrievedAt, '2026-12-21');

  // Hospital token cannot edit another hospital, ack another hospital, or see another hospital's blood stock.
  const hospState = await env.call('GET', '/state?role=hospital', { token: hospAuth.body.token });
  assert.equal(hospState.status, 200);
  assert.ok(hospState.body.hospitals.find((h) => h.id === 'arogya').bloodStock);
  assert.equal('bloodStock' in hospState.body.hospitals.find((h) => h.id === 'metro'), false);
  assert.equal((await env.call('PATCH', '/hospitals/metro/capability', { token: hospAuth.body.token, body: { ct: true } })).status, 403);
  assert.equal((await env.call('POST', '/hospitals/metro/pre-alert/ack', { token: hospAuth.body.token })).status, 403);
  assert.equal((await env.call('POST', '/hospitals/arogya/pre-alert/ack', { token: hospAuth.body.token })).status, 200);
  await env.close();
});

test('Item 7: unauthenticated POST /incidents and GET /incidents/current return bystander shape only', async () => {
  const env = await boot({ allowDemoRoleHeader: false });

  // Unauthenticated (or forged X-Role) POST /incidents must return bystander payload only.
  const created = await env.call('POST', '/incidents', { role: 'dispatch' });
  assert.equal(created.status, 201);
  assert.equal(created.body.incident.bloodGroup, undefined);
  assert.equal(created.body.incident.bloodGroupAssumed, undefined);
  assert.equal(created.body.incident.provenance, undefined);
  assert.equal(created.body.incident.preAlertAck, undefined);
  assert.equal(created.body.atmist, null);
  assert.deepEqual(created.body.preAlerts, []);
  assert.deepEqual(created.body.apiLog, []);
  assert.equal(/blood/i.test(JSON.stringify(created.body)), false);

  const token = created.body.incident.qrToken;
  await env.call('POST', '/incidents/current/triage', {
    body: { token, eye: 3, verbal: 1, motor: 2, severeBleeding: true, guideStepsDone: 2 }
  });

  // Unauthenticated GET /incidents/current (even with forged X-Role) strips sensitive incident fields.
  const curUnauth = await env.call('GET', '/incidents/current', { role: 'dispatch' });
  assert.equal(curUnauth.status, 200);
  assert.equal(curUnauth.body.incident.bloodGroup, undefined);
  assert.equal(curUnauth.body.incident.bloodGroupAssumed, undefined);
  assert.equal(curUnauth.body.incident.provenance, undefined);
  assert.equal(curUnauth.body.incident.preAlertAck, undefined);

  // Authenticated dispatch JWT receives full dispatch shape on both endpoints.
  const dispAuth = await env.call('POST', '/auth/demo', { body: { role: 'dispatch' } });
  const curAuthed = await env.call('GET', '/incidents/current', { token: dispAuth.body.token });
  assert.equal(curAuthed.status, 200);
  assert.equal(curAuthed.body.incident.bloodGroup, 'O+');
  assert.ok(curAuthed.body.incident.provenance);

  const createdAuthed = await env.call('POST', '/incidents', { token: dispAuth.body.token });
  assert.equal(createdAuthed.status, 201);
  assert.equal(createdAuthed.body.incident.bloodGroup, 'O+');
  assert.ok(createdAuthed.body.apiLog.length > 0);
  await env.close();
});

test('geolocation: valid GPS coordinates stored with accuracy, timestamp, mapUrl, and preserved privacy', async () => {
  const env = await boot({ allowDemoRoleHeader: false });
  const fixTs = Date.now() - 2000;
  const created = await env.call('POST', '/incidents', {
    body: {
      token: 'gps-valid-01',
      latitude: 13.08268,
      longitude: 80.27072,
      accuracy: 18.4,
      timestamp: fixTs
    }
  });
  assert.equal(created.status, 201);
  // Bystander response includes real GPS metadata without leaking blood or staff-only fields.
  assert.equal(created.body.incident.locationSource, 'gps');
  assert.equal(created.body.incident.locationStatus, 'ok');
  assert.equal(created.body.incident.isRealGps, true);
  assert.equal(created.body.incident.isApproximate, false);
  assert.equal(created.body.incident.isSimulatedLocation, false);
  assert.equal(created.body.incident.origin.lat, 13.08268);
  assert.equal(created.body.incident.origin.lon, 80.27072);
  assert.equal(created.body.incident.locationAccuracyM, 18.4);
  assert.equal(created.body.incident.locationTimestamp, fixTs);
  assert.equal(created.body.incident.routingSet, null, 'demo Walajah OSRM drives are not attached to real GPS coords');
  assert.match(created.body.incident.mapUrl, /^https:\/\/www\.google\.com\/maps\?q=13\.08268%2C80\.27072$/);
  assert.equal(/blood/i.test(JSON.stringify(created.body)), false, 'bystander wall still blocks blood fields');

  // Triage succeeds immediately with existing routing rules intact.
  const tri = await env.call('POST', '/incidents/current/triage', {
    body: { token: 'gps-valid-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true, guideStepsDone: 2 }
  });
  assert.equal(tri.status, 200);
  assert.equal(tri.body.routing.destination.name, 'CMC Vellore Ranipet Campus');

  // Dispatch sees full location, accuracy, timestamp, provenance, and map link.
  const dispAuth = await env.call('POST', '/auth/demo', { body: { role: 'dispatch' } });
  const dispState = await env.call('GET', '/state?role=dispatch', { token: dispAuth.body.token });
  assert.equal(dispState.status, 200);
  assert.equal(dispState.body.incident.locationSource, 'gps');
  assert.equal(dispState.body.incident.locationAccuracyM, 18.4);
  assert.equal(dispState.body.incident.locationTimestamp, fixTs);
  assert.equal(dispState.body.incident.origin.lat, 13.08268);
  assert.equal(dispState.body.incident.origin.lon, 80.27072);
  assert.match(dispState.body.incident.provenance.location, /real browser GPS fix/);
  assert.match(dispState.body.incident.mapUrl, /^https:\/\/www\.google\.com\/maps\?q=13\.08268%2C80\.27072$/);
  assert.equal(dispState.body.incident.ambulanceId, 'AMB-07');
  await env.close();
});

test('geolocation: poor accuracy GPS is marked approximate and accepts a landmark without dropping coordinates', async () => {
  const env = await boot();
  const created = await env.call('POST', '/incidents', {
    body: {
      token: 'gps-poor-01',
      latitude: 12.9685,
      longitude: 79.9479,
      accuracy: 420,
      timestamp: Date.now()
    }
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.incident.locationSource, 'gps_approximate');
  assert.equal(created.body.incident.locationStatus, 'poor_accuracy');
  assert.equal(created.body.incident.isRealGps, true);
  assert.equal(created.body.incident.isApproximate, true);
  assert.equal(created.body.incident.locationAccuracyM, 420);

  // Enriching with a manual landmark keeps the approximate GPS coordinates.
  const enriched = await env.call('PATCH', '/incidents/current/location', {
    body: { token: 'gps-poor-01', manualLandmark: 'Near Sriperumbudur toll gate', locationSource: 'manual' }
  });
  assert.equal(enriched.status, 200);
  assert.equal(enriched.body.incident.locationSource, 'gps_approximate');
  assert.equal(enriched.body.incident.origin.lat, 12.9685);
  assert.equal(enriched.body.incident.manualLandmark, 'Near Sriperumbudur toll gate');
  assert.match(enriched.body.incident.location, /Near Sriperumbudur toll gate/);
  await env.close();
});

test('geolocation: denied/unavailable fallback never uses simulated Walajah origin and never blocks triage', async () => {
  const env = await boot();
  const created = await env.call('POST', '/incidents', {
    body: {
      token: 'gps-denied-01',
      locationSource: 'manual',
      locationStatus: 'permission_denied',
      manualLandmark: 'Opposite Kanchipuram bypass junction, NH-48'
    }
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.incident.locationSource, 'manual');
  assert.equal(created.body.incident.locationStatus, 'permission_denied');
  assert.equal(created.body.incident.isRealGps, false);
  assert.equal(created.body.incident.isApproximate, true);
  assert.equal(created.body.incident.isSimulatedLocation, false);
  assert.equal(created.body.incident.origin, null, 'must never fake Walajah demo coordinates');
  assert.equal(created.body.incident.routingSet, null);
  assert.equal(created.body.incident.manualLandmark, 'Opposite Kanchipuram bypass junction, NH-48');
  assert.match(created.body.incident.mapUrl, /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/);

  // Triage proceeds immediately without GPS.
  const tri = await env.call('POST', '/incidents/current/triage', {
    body: { token: 'gps-denied-01', eye: 4, verbal: 2, motor: 3, severeBleeding: false, guideStepsDone: 1 }
  });
  assert.equal(tri.status, 200);
  assert.equal(tri.body.triage.severity, 'SERIOUS');
  assert.equal(tri.body.incident.ambulanceId, 'AMB-07');

  // Demo incident without GPS/manual fields still keeps simulated Walajah fallback clearly labelled.
  const demo = await env.call('POST', '/incidents', { body: { token: 'demo-fallback-01' } });
  assert.equal(demo.status, 201);
  assert.equal(demo.body.incident.locationSource, 'simulated');
  assert.equal(demo.body.incident.locationStatus, 'simulated_fallback');
  assert.equal(demo.body.incident.isSimulatedLocation, true);
  assert.equal(demo.body.incident.isRealGps, false);
  assert.match(demo.body.incident.location, /Walajah toll plaza/);
  await env.close();
});

test('geolocation: invalid coordinates, accuracy, timestamp, and mismatched token updates are rejected', async () => {
  const env = await boot();
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: 91, longitude: 80.2 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: 13.0, longitude: -181 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: 13.0 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: '13.0', longitude: 80.2 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: null, longitude: 80.2 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: 13.0, longitude: 80.2, accuracy: -5 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: 13.0, longitude: 80.2, accuracy: 'bad' } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { latitude: 13.0, longitude: 80.2, accuracy: 10, timestamp: -100 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { accuracy: 10 } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { locationSource: 'telepathy' } })).status, 400);
  assert.equal((await env.call('POST', '/incidents', { body: { origin: { lat: '', lon: 79 } } })).status, 400);

  // Late non-blocking GPS update enforces QR token ownership and coordinate validation.
  const pending = await env.call('POST', '/incidents', {
    body: { token: 'late-gps-01', locationSource: 'manual', locationStatus: 'pending' }
  });
  assert.equal(pending.status, 201);
  assert.equal((await env.call('PATCH', '/incidents/current/location', { body: { latitude: 13.0, longitude: 80.2, accuracy: 12 } })).status, 401);
  assert.equal((await env.call('PATCH', '/incidents/current/location', { body: { token: 'wrong-qr', latitude: 13.0, longitude: 80.2, accuracy: 12 } })).status, 403);
  assert.equal((await env.call('PATCH', '/incidents/current/location', { body: { token: 'late-gps-01', latitude: 200, longitude: 80.2, accuracy: 12 } })).status, 400);

  const updated = await env.call('PATCH', '/incidents/current/location', {
    body: { token: 'late-gps-01', latitude: 12.95, longitude: 79.94, accuracy: 25, timestamp: Date.now() }
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.incident.locationSource, 'gps');
  assert.equal(updated.body.incident.origin.lat, 12.95);
  assert.equal(updated.body.incident.origin.lon, 79.94);
  assert.equal(updated.body.incident.locationAccuracyM, 25);
  assert.equal(/blood/i.test(JSON.stringify(updated.body)), false);
  await env.close();
});

// ---------------------------------------------------------------------------
// Live OSRM Table API ETAs from actual bystander GPS coordinates
// ---------------------------------------------------------------------------
const geo = require('../src/geo');

function makeOsrmMock(durationsById, distancesById = {}) {
  const dests = geo.getRealHospitalCoords();
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          code: 'Ok',
          durations: [dests.map((d) => durationsById[d.id] ?? null)],
          distances: [dests.map((d) => distancesById[d.id] ?? null)]
        };
      }
    };
  };
  return { fetchFn, calls, dests };
}

test('live OSRM ETAs replace fixed Walajah demo ETAs for a non-Walajah origin, cache per rounded origin, and recompute on material move', async () => {
  const mock = makeOsrmMock(
    { city: 600, metro: 2100, district: 5400, arogya: 2400 },
    { city: 5200, metro: 31800, district: 84200, arogya: 38400 }
  );
  const env = await boot({ allowDemoRoleHeader: false, osrmFetch: mock.fetchFn, osrmTimeoutMs: 1000 });

  // Verify sourced coordinates come from data/corridor_facilities_real.csv (+ arogya OSM node).
  const byCoordId = Object.fromEntries(mock.dests.map((d) => [d.id, d]));
  assert.equal(byCoordId.city.lat, 13.0147972);
  assert.equal(byCoordId.city.lon, 80.2156772);
  assert.equal(byCoordId.city.coordSource, 'data/corridor_facilities_real.csv');
  assert.equal(byCoordId.metro.lat, 12.9567121);
  assert.equal(byCoordId.district.lat, 12.9261259);
  assert.equal(byCoordId.arogya.lat, 12.9376308);

  const created = await env.call('POST', '/incidents', {
    body: {
      token: 'osrm-live-01',
      latitude: 13.05001,
      longitude: 80.22001,
      accuracy: 42,
      timestamp: Date.now()
    }
  });
  assert.equal(created.status, 201);
  await env.app.locals.waitForPendingEtas();

  assert.equal(mock.calls.length, 1, 'OSRM Table API called once for incident creation');
  assert.match(mock.calls[0].url, /\/table\/v1\/driving\/80\.22001,13\.05001;/);
  assert.match(mock.calls[0].url, /sources=0&destinations=1;2;3;4&annotations=duration,distance/);

  await env.call('POST', '/incidents/current/triage', {
    body: { token: 'osrm-live-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true, guideStepsDone: 2 }
  });

  const dispAuth = await env.call('POST', '/auth/demo', { body: { role: 'dispatch' } });
  const s1 = (await env.call('GET', '/state?role=dispatch', { token: dispAuth.body.token })).body;
  const s2 = (await env.call('GET', '/state?role=dispatch', { token: dispAuth.body.token })).body;
  assert.equal(mock.calls.length, 1, 'normal page refreshes must not repeatedly call OSRM');

  assert.equal(s1.incident.liveEtaStatus, 'osrm_live');
  assert.ok(s1.incident.liveEtaRetrievedAt, 'retrieval timestamp is exposed for live OSRM ETAs');
  const byId = Object.fromEntries(s1.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(byId.city.etaMinutes, 10);
  assert.equal(byId.city.etaKm, 5.2);
  assert.equal(byId.city.etaSource, 'osrm_live');
  assert.ok(byId.city.etaRetrievedAt);
  assert.equal(byId.metro.etaMinutes, 35);
  assert.equal(byId.metro.etaKm, 31.8);
  assert.equal(byId.arogya.etaMinutes, 40);
  assert.equal(byId.arogya.etaKm, 38.4);
  assert.equal(byId.district.etaMinutes, 90);
  assert.equal(byId.district.etaKm, 84.2);
  assert.notEqual(byId.arogya.etaMinutes, 20.9, 'live ETA differs from fixed Walajah demo ETA');
  assert.equal(s1.routing.destination.hospitalId, 'arogya', 'arogya still wins inside 45m ceiling');
  assert.equal(s2.routing.evaluated[0].etaMinutes, 10);

  // Bystander privacy wall must remain intact with live OSRM ETAs.
  const byst = (await env.call('GET', '/state?role=bystander')).body;
  const bystText = JSON.stringify(byst);
  assert.equal(/blood/i.test(bystText), false);
  assert.equal(bystText.includes('breakdown'), false);
  assert.equal(bystText.includes('evaluated'), false);
  assert.equal(byst.atmist, null);
  assert.deepEqual(byst.apiLog, []);
  assert.deepEqual(Object.keys(byst.routing).sort(), ['blocked', 'destination']);
  assert.deepEqual(Object.keys(byst.routing.destination).sort(), ['etaMinutes', 'name']);
  assert.equal(byst.routing.destination.etaMinutes, 40);

  // Tiny GPS jitter (<50m) must reuse cached ETAs without calling OSRM again.
  await env.call('PATCH', '/incidents/current/location', {
    body: { token: 'osrm-live-01', latitude: 13.05008, longitude: 80.22005, accuracy: 35, timestamp: Date.now() }
  });
  await env.app.locals.waitForPendingEtas();
  assert.equal(mock.calls.length, 1, 'minor jitter must not trigger a new OSRM call');

  // Material move (>=50m, different rounded origin) triggers recomputation.
  await env.call('PATCH', '/incidents/current/location', {
    body: { token: 'osrm-live-01', latitude: 13.08268, longitude: 80.27072, accuracy: 30, timestamp: Date.now() }
  });
  await env.app.locals.waitForPendingEtas();
  assert.equal(mock.calls.length, 2, 'material location change recomputes OSRM ETAs');
  await env.close();
});

test('live OSRM accuracy tiers: 100-1000m is labelled approximate OSRM, and >1000m skips OSRM and uses demo fallback', async () => {
  const mock = makeOsrmMock(
    { city: 900, metro: 1800, district: 4800, arogya: 2400 },
    { city: 7500, metro: 22100, district: 78000, arogya: 39000 }
  );
  const env = await boot({ osrmFetch: mock.fetchFn, osrmTimeoutMs: 1000 });

  // >1000m must NOT call OSRM and must keep demo fallback clearly labelled.
  const coarse = await env.call('POST', '/incidents', {
    body: { token: 'gps-coarse-01', latitude: 13.08268, longitude: 80.27072, accuracy: 1500, timestamp: Date.now() }
  });
  assert.equal(coarse.status, 201);
  await env.app.locals.waitForPendingEtas();
  assert.equal(mock.calls.length, 0, 'accuracy >1000m must never call OSRM');

  await env.call('POST', '/incidents/current/triage', {
    body: { token: 'gps-coarse-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true }
  });
  const coarseState = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(coarseState.incident.liveEtaStatus, 'too_approximate');
  assert.match(coarseState.incident.liveEtaReason, /1000 m/);
  const coarseById = Object.fromEntries(coarseState.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(coarseById.arogya.etaMinutes, 20.9, 'falls back to seeded demo ETA');
  assert.equal(coarseById.arogya.etaSource, 'demo_fallback');
  assert.equal(coarseById.arogya.etaKm, null, 'demo fallback does not report fake km from GPS');
  assert.equal(coarseById.arogya.etaRetrievedAt, null);

  // 100-1000m calls OSRM and labels every ETA approximate OSRM.
  const mid = await env.call('POST', '/incidents', {
    body: { token: 'gps-mid-01', latitude: 12.9666, longitude: 79.9458, accuracy: 450, timestamp: Date.now() }
  });
  assert.equal(mid.status, 201);
  await env.app.locals.waitForPendingEtas();
  assert.equal(mock.calls.length, 1);

  await env.call('POST', '/incidents/current/triage', {
    body: { token: 'gps-mid-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true }
  });
  const midState = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(midState.incident.liveEtaStatus, 'osrm_approximate');
  const midById = Object.fromEntries(midState.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(midById.metro.etaMinutes, 30);
  assert.equal(midById.metro.etaKm, 22.1);
  assert.equal(midById.metro.etaSource, 'osrm_approximate');
  assert.ok(midById.metro.etaRetrievedAt);
  await env.close();
});

test('OSRM timeout or failure never blocks triage, ambulance assignment, routing, or pre-alert and labels demo fallback', async () => {
  // Slow/hanging mock that ignores AbortSignal — must still time out cleanly at osrmTimeoutMs.
  const hangingFetch = () => new Promise(() => {});
  const envTimeout = await boot({ osrmFetch: hangingFetch, osrmTimeoutMs: 80 });

  const created = await envTimeout.call('POST', '/incidents', {
    body: { token: 'osrm-timeout-01', latitude: 13.08268, longitude: 80.27072, accuracy: 20, timestamp: Date.now() }
  });
  assert.equal(created.status, 201);

  // Triage succeeds immediately without waiting for OSRM timeout.
  const tri = await envTimeout.call('POST', '/incidents/current/triage', {
    body: { token: 'osrm-timeout-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true }
  });
  assert.equal(tri.status, 200);
  assert.equal(tri.body.incident.ambulanceId, 'AMB-07');
  assert.equal(tri.body.routing.destination.name, 'CMC Vellore Ranipet Campus');

  await envTimeout.app.locals.waitForPendingEtas();
  const afterTimeout = (await envTimeout.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(afterTimeout.incident.liveEtaStatus, 'fallback');
  assert.match(afterTimeout.incident.liveEtaReason, /timed out/i);
  assert.equal(afterTimeout.preAlerts.length, 1);
  assert.equal(afterTimeout.preAlerts[0].status, 'sent');
  assert.equal(afterTimeout.routing.evaluated.every((e) => e.etaSource === 'demo_fallback'), true);
  assert.equal(afterTimeout.routing.evaluated.every((e) => e.etaKm === null), true);
  await envTimeout.close();

  // HTTP 500 error also falls back gracefully without blocking.
  const errorFetch = async () => ({ ok: false, status: 503, async json() { return {}; } });
  const envErr = await boot({ osrmFetch: errorFetch, osrmTimeoutMs: 500 });
  await envErr.call('POST', '/incidents', {
    body: { token: 'osrm-err-01', latitude: 13.08268, longitude: 80.27072, accuracy: 20, timestamp: Date.now() }
  });
  await envErr.call('POST', '/incidents/current/triage', {
    body: { token: 'osrm-err-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true }
  });
  await envErr.app.locals.waitForPendingEtas();
  const afterErr = (await envErr.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(afterErr.incident.liveEtaStatus, 'fallback');
  assert.match(afterErr.incident.liveEtaReason, /503/);
  assert.equal(afterErr.incident.ambulanceId, 'AMB-07');
  assert.equal(afterErr.preAlerts.length, 1);
  assert.equal(afterErr.routing.evaluated.every((e) => e.etaSource === 'demo_fallback'), true);
  await envErr.close();
});

test('CRITICAL hard-gate and 45m ETA ceiling apply when live OSRM ETAs arrive after triage, cancelling previous pre-alert', async () => {
  // Release OSRM response manually AFTER triage has already dispatched and sent a pre-alert.
  let releaseOsrm;
  const gatePromise = new Promise((resolve) => { releaseOsrm = resolve; });
  const dests = geo.getRealHospitalCoords();
  const durationsById = { city: 480, metro: 2700, district: 6720, arogya: 7680 }; // 8m, 45m, 112m, 128m
  const distancesById = { city: 4200, metro: 36100, district: 88500, arogya: 102400 };
  const delayedFetch = async () => {
    await gatePromise;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          code: 'Ok',
          durations: [dests.map((d) => durationsById[d.id])],
          distances: [dests.map((d) => distancesById[d.id])]
        };
      }
    };
  };

  const env = await boot({ osrmFetch: delayedFetch, osrmTimeoutMs: 2000 });
  await env.call('POST', '/incidents', {
    body: { token: 'osrm-ceil-01', latitude: 13.08268, longitude: 80.27072, accuracy: 15, timestamp: Date.now() }
  });
  await env.call('POST', '/incidents/current/triage', {
    body: { token: 'osrm-ceil-01', eye: 3, verbal: 1, motor: 2, severeBleeding: true }
  });

  // Before live ETAs arrive: AMB-07 is already dispatched and fallback pre-alert was issued.
  const before = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(before.incident.ambulanceId, 'AMB-07');
  assert.equal(before.incident.liveEtaStatus, 'pending');
  assert.equal(before.preAlerts.length, 1);
  assert.equal(before.preAlerts[0].hospitalId, 'arogya');
  assert.equal(before.preAlerts[0].status, 'sent');

  // Now live OSRM ETAs arrive showing arogya is 128m (>45m ceiling), while closer hospitals fail the hard gate.
  releaseOsrm();
  await env.app.locals.waitForPendingEtas();

  const after = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(after.incident.liveEtaStatus, 'osrm_live');
  assert.equal(after.routing.blocked, true, 'routing blocks when only gate-passing hospital exceeds 45m ceiling');
  assert.equal(after.routing.destination, null);
  assert.equal(after.routing.ceiling.exceeded, true);
  assert.match(after.routing.blockedReason, /ETA ceiling/);
  assert.equal(after.incident.destinationPending, true);
  assert.equal(after.incident.ambulanceId, 'AMB-07', 'ambulance stays dispatched to scene');
  assert.equal(after.preAlerts[0].status, 'cancelled', 'previous pre-alert is cancelled when live ETAs invalidate destination');
  assert.equal(after.routing.overrideOptions.some((o) => o.hospitalId === 'city'), false, 'stale >6h hospital still excluded from override');

  const byId = Object.fromEntries(after.routing.evaluated.map((e) => [e.hospitalId, e]));
  assert.equal(byId.city.etaMinutes, 8);
  assert.equal(byId.city.gatePass, false, 'nearest hospital fails CRITICAL hard gate + freshness');
  assert.equal(byId.arogya.etaMinutes, 128);
  assert.equal(byId.arogya.etaKm, 102.4);
  assert.equal(byId.arogya.pastCeiling, true);
  assert.ok(after.apiLog.some((l) => l.call === 'router reroute'), 'reroute is recorded in audit log');

  // Manual override uses the live OSRM ETA for the chosen fresh hospital (metro: 45m, not demo 48.7m).
  const ov = await env.call('POST', '/dispatch/override', {
    role: 'dispatch',
    body: { hospitalId: 'metro', reason: 'Stabilise-then-transfer: only fresh hospital inside 45m ceiling' }
  });
  assert.equal(ov.status, 200);
  const afterOv = (await env.call('GET', '/state?role=dispatch', { role: 'dispatch' })).body;
  assert.equal(afterOv.incident.destinationId, 'metro');
  assert.equal(afterOv.routing.destination.etaMinutes, 45);
  assert.equal(afterOv.preAlerts[1].hospitalId, 'metro');
  assert.equal(afterOv.preAlerts[1].status, 'sent');
  assert.equal(afterOv.preAlerts[1].atmist.etaMinutes, 45);
  await env.close();
});

// ---------------------------------------------------------------------------
// Security hardening: CORS allowlist, IP rate limiting, headers, body limits
// ---------------------------------------------------------------------------
test('CORS: allows no-origin, same-origin, and CORS_ORIGINS; rejects disallowed and null origins', async () => {
  const env = await boot({ corsOrigins: 'https://partner.example.org, https://dispatch.example.org/' });

  // No Origin header (health check / server-to-server) succeeds.
  const noOrigin = await fetch(`${env.base}/health`);
  assert.equal(noOrigin.status, 200);
  assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);

  // Same-origin succeeds and echoes origin.
  const sameOrigin = await fetch(`${env.base}/health`, { headers: { Origin: env.base } });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get('access-control-allow-origin'), env.base);
  assert.equal(sameOrigin.headers.get('vary'), 'Origin');

  // Allowlisted origin succeeds (including OPTIONS preflight).
  const allowed = await fetch(`${env.base}/api/health`, { headers: { Origin: 'https://partner.example.org' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://partner.example.org');

  const preflight = await fetch(`${env.base}/api/auth/demo`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://dispatch.example.org', 'Access-Control-Request-Method': 'POST' }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://dispatch.example.org');

  // Disallowed origin rejected with JSON error and no ACAO header.
  const evil = await fetch(`${env.base}/api/health`, { headers: { Origin: 'https://evil.example.net' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const evilBody = await evil.json();
  assert.equal(evilBody.error.code, 'CORS_FORBIDDEN');
  assert.equal(typeof evilBody.error.message, 'string');

  // Opaque "null" origin rejected.
  const nullOrigin = await fetch(`${env.base}/health`, { headers: { Origin: 'null' } });
  assert.equal(nullOrigin.status, 403);
  assert.equal(nullOrigin.headers.get('access-control-allow-origin'), null);
  await env.close();
});

test('rate limit: login and demo-token share 20 req/IP/15m limit and return 429 with Retry-After', async () => {
  const env = await boot({ allowDemoRoleHeader: false });
  for (let i = 0; i < 10; i += 1) {
    const d = await env.call('POST', '/auth/demo', { body: { role: 'dispatch' } });
    assert.equal(d.status, 200, `demo call ${i + 1} should succeed`);
  }
  for (let i = 0; i < 10; i += 1) {
    const l = await env.call('POST', '/auth/login', { body: { username: 'dispatch', password: 'wrong' } });
    assert.equal(l.status, 401, `login call ${i + 1} should return 401 before limit`);
  }
  const limitedRes = await fetch(`${env.base}/api/auth/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'dispatch' })
  });
  assert.equal(limitedRes.status, 429);
  const retryAfter = Number(limitedRes.headers.get('retry-after'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 900, 'Retry-After header is set in seconds');
  const limitedBody = await limitedRes.json();
  assert.equal(limitedBody.error.code, 'RATE_LIMITED');
  assert.equal(typeof limitedBody.error.message, 'string');
  await env.close();
});

test('rate limit: incident creation and location updates share 120 req/IP/15m limit and return 429 with Retry-After', async () => {
  const env = await boot({ osrmFetch: async () => ({ ok: false, status: 503, async json() { return {}; } }) });
  const created = await env.call('POST', '/incidents', {
    body: { token: 'rate-loc-01', locationSource: 'manual', locationStatus: 'pending' }
  });
  assert.equal(created.status, 201);
  for (let i = 0; i < 119; i += 1) {
    const upd = await env.call('PATCH', '/incidents/current/location', {
      body: { token: 'rate-loc-01', manualLandmark: `Landmark ${i}`, locationSource: 'manual' }
    });
    assert.equal(upd.status, 200, `location update ${i + 1} should succeed`);
  }
  const limitedRes = await fetch(`${env.base}/api/incidents/current/location`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'rate-loc-01', manualLandmark: 'One too many', locationSource: 'manual' })
  });
  assert.equal(limitedRes.status, 429);
  const retryAfter = Number(limitedRes.headers.get('retry-after'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 900);
  const body = await limitedRes.json();
  assert.equal(body.error.code, 'RATE_LIMITED');
  await env.close();
});

test('security headers are present on API, HTML, and asset responses with no frame-blocking headers', async () => {
  const env = await boot();
  const assetFiles = fs.readdirSync(path.join(__dirname, '..', 'public', 'team', 'assets'));
  const jsFile = assetFiles.find((f) => f.endsWith('.js'));
  const cssFile = assetFiles.find((f) => f.endsWith('.css'));
  assert.ok(jsFile && cssFile, 'built JS and CSS assets exist');

  for (const p of ['/health', '/api/health', '/', '/qr/demo-tn-048', '/dispatch', `/assets/${jsFile}`, `/assets/${cssFile}`]) {
    const res = await fetch(`${env.base}${p}`);
    assert.equal(res.status, 200, `${p}: status 200`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${p}: nosniff`);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${p}: no-referrer`);
    assert.equal(res.headers.get('x-frame-options'), null, `${p}: X-Frame-Options absent`);
    assert.equal(res.headers.get('content-security-policy'), null, `${p}: Content-Security-Policy absent`);
    assert.equal(res.headers.get('x-powered-by'), null, `${p}: x-powered-by removed`);
    const pp = res.headers.get('permissions-policy') || '';
    assert.match(pp, /geolocation=\(self\)/, `${p}: geolocation allowed for self`);
    assert.match(pp, /camera=\(\)/, `${p}: camera disabled`);
    assert.match(pp, /microphone=\(\)/, `${p}: microphone disabled`);
  }

  // Static module assets still load if a reverse proxy rewrites Host relative to Origin,
  // while API endpoints continue to reject disallowed origins with 403.
  const assetCross = await fetch(`${env.base}/assets/${jsFile}`, {
    headers: { Origin: 'https://preview-host.example.test' }
  });
  assert.equal(assetCross.status, 200, 'public JS asset is not blocked by CORS');
  await env.close();
});

test('oversized and malformed JSON return safe JSON errors, and audit logs omit GPS coordinates and secrets', async () => {
  const env = await boot({
    allowDemoRoleHeader: false,
    osrmFetch: async () => ({ ok: false, status: 503, async json() { return {}; } })
  });

  // Oversized JSON (>100kb) returns 413 BODY_TOO_LARGE without stack trace.
  const huge = JSON.stringify({ manualLandmark: 'A'.repeat(110 * 1024) });
  const bigRes = await fetch(`${env.base}/api/incidents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: huge
  });
  assert.equal(bigRes.status, 413);
  const bigBody = await bigRes.json();
  assert.equal(bigBody.error.code, 'BODY_TOO_LARGE');
  assert.equal('stack' in bigBody, false);
  assert.equal('stack' in bigBody.error, false);

  // Malformed JSON returns 400 BAD_JSON without stack trace.
  const badRes = await fetch(`${env.base}/api/incidents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"latitude": 13.0,'
  });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.equal(badBody.error.code, 'BAD_JSON');
  assert.equal('stack' in badBody, false);
  assert.equal('stack' in badBody.error, false);

  // Login failure with non-string username returns 400; audit log never stores passwords or exact GPS coords.
  const nonStr = await env.call('POST', '/auth/login', { body: { username: { $gt: '' }, password: 'secret-password-value' } });
  assert.equal(nonStr.status, 400);
  await env.call('POST', '/auth/login', { body: { username: 'dispatch', password: 'wrong-secret-password' } });

  const gpsInc = await env.call('POST', '/incidents', {
    body: { token: 'audit-priv-01', latitude: 13.08268, longitude: 80.27072, accuracy: 22, timestamp: Date.now() }
  });
  assert.equal(gpsInc.status, 201);
  await env.call('PATCH', '/incidents/current/location', {
    body: { token: 'audit-priv-01', latitude: 13.08291, longitude: 80.27115, accuracy: 18, timestamp: Date.now() }
  });
  await env.app.locals.waitForPendingEtas();

  const dispAuth = await env.call('POST', '/auth/demo', { body: { role: 'dispatch' } });
  const state = (await env.call('GET', '/state?role=dispatch', { token: dispAuth.body.token })).body;
  const logText = JSON.stringify(state.apiLog);
  assert.equal(logText.includes('wrong-secret-password'), false, 'password never in audit log');
  assert.equal(logText.includes('13.08268'), false, 'exact latitude never in audit log');
  assert.equal(logText.includes('80.27072'), false, 'exact longitude never in audit log');
  assert.equal(logText.includes('13.08291'), false, 'updated latitude never in audit log');
  assert.equal(logText.includes('80.27115'), false, 'updated longitude never in audit log');
  await env.close();
});

