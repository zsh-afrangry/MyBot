import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {FlightStore} from '../../plugins/kurumi-flights/store.js';
import {normalizeObservation, createFlightTracking} from '../../plugins/kurumi-flights/tracking.js';
import {legKey} from '../../plugins/kurumi-flights/policy.js';

const now = Date.parse('2026-11-26T23:00Z');
const flight = {date: '2026-11-27', departure: now + 600000, arrival: now + 7200000,
  origin: 'SHA', destination: 'PEK', flightNumber: 'MU5101', operatingNumber: 'MU5101'};
const owner = '651001';
const source = 'fixture-qualified';

test('explicit fresh and matching dynamic events only, with baseline suppression', () => {
  const base = {leg: legKey(flight), at: now};
  const normalize = fields => normalizeObservation(flight, {...base, ...fields}, now);
  assert.deepEqual(normalize({delayed: true, gate: 'E20', estimatedBoarding: now}).events, []);
  assert.deepEqual(normalize({preDeparture: true, delayed: true, boardingStarted: true}).events, ['delayed', 'boarding']);
  assert.deepEqual(normalize({airborne: true, delayed: true, boardingStarted: true}).events, []);
  assert.deepEqual([...normalize({landed: true}).seen], ['landed', 'delayed', 'boarding']);
  assert.throws(() => normalize({leg: 'wrong', landed: true}), {code: 'dynamic_observation_unverified'});
  assert.throws(() => normalize({at: now - 130000, landed: true}), {code: 'dynamic_observation_unverified'});
});

test('persisted observations, outbox and budgets survive reopening without duplicate events', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'flight-store-')));
  let store;
  try {
    store = new FlightStore(root, () => now);
    assert.equal(store.reserveQuery(1), '2026-11-27');
    assert.throws(() => store.reserveQuery(1), {code: 'consumer_budget_exhausted'});
    store.db.prepare('INSERT INTO flight_subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
      .run('sub', owner, legKey(flight), JSON.stringify(flight), 'active', now, '{}', 'hash', source);
    const [row] = store.due(source, now, now + 7200000, 4);
    store.addEvent(row.id, 'delayed', 'preexisting', now);
    store.observe(row, {events: ['delayed', 'boarding'], seen: new Set(['delayed', 'boarding'])}, now + 60000);
    assert.equal(store.pending(source)[0].event, 'boarding');
    store.close();
    store = new FlightStore(root, () => now);
    assert.throws(() => store.reserveQuery(1), {code: 'consumer_budget_exhausted'});
    assert.deepEqual(store.due(source, now, now + 7200000, 4), []);
    store.finishEvent(row.id, 'boarding', 'unresolved');
    store.observe(row, normalizeObservation(flight, {leg: row.leg, at: now, landed: true}, now), now + 60000);
    assert.deepEqual(store.status(row.id, owner).events.map(event => [event.event, event.state]),
      [['delayed', 'preexisting'], ['boarding', 'unresolved'], ['landed', 'pending']]);
    store.end(row.id, owner);
    assert.deepEqual(store.pending(source), []);
  } finally {
    store?.close();
    rmSync(root, {recursive: true, force: true});
  }
});

test('cumulative credit ceilings and provider holds persist across days and restart', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'flight-budget-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  let time = Date.parse('2026-11-26T15:59:59Z');
  let store = new FlightStore(root, () => time);
  try {
    // Earlier daily-only reservations count toward a subsequently configured ceiling.
    assert.equal(store.reserveQuery(1), '2026-11-26');
    assert.throws(() => store.reserveQuery(1, 2), {code: 'consumer_budget_exhausted'});
    time += 1000;
    const finite = store.reserveQuery(1, 2);
    assert.equal(finite, 'total:2');
    store.holdConsumerCredits(finite);
    store.close();
    store = new FlightStore(root, () => time);
    time += 86400000;
    assert.throws(() => store.reserveQuery(1, 2), {code: 'consumer_credits_exhausted'});
    assert.equal(store.reserveQuery(1, 3), 'total:3');
    time += 86400000;
    assert.throws(() => store.reserveQuery(1, 3), {code: 'consumer_budget_exhausted'});
    const daily = store.reserveQuery(1);
    store.holdConsumerCredits(daily);
    assert.throws(() => store.reserveQuery(2), {code: 'consumer_credits_exhausted'});
    time += 86400000;
    assert.equal(store.reserveQuery(1), '2026-11-30');
  } finally {
    store.close();
  }
});

test('authentication holds retain their real reason after reopening the ledger',t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'flight-access-hold-')));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 let store=new FlightStore(root,()=>now);
 const period=store.reserveQuery(100,100);store.holdConsumerCredits(period,'upstream_access_denied');store.close();
 store=new FlightStore(root,()=>now);
 try{assert.throws(()=>store.reserveQuery(100,100),{code:'upstream_access_denied'});}
 finally{store.close();}
});

test('stale pre-departure flags cannot produce new notices after takeoff was observed', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'flight-airborne-')));
  const store = new FlightStore(root, () => now);
  t.after(() => {
    store.close();
    rmSync(root, {recursive: true, force: true});
  });
  const leg = legKey(flight);
  store.db.prepare('INSERT INTO flight_subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run('sub', owner, leg, JSON.stringify(flight), 'active', now, '{}', 'hash', source);
  const [row] = store.due(source, now, now + 7200000, 4);
  const observe = flags => store.observe(row, normalizeObservation(flight, {leg, at: now, ...flags}, now), now);
  observe({airborne: true});
  observe({preDeparture: true, delayed: true, boardingStarted: true});
  assert.deepEqual(store.pending(source), []);
  assert.deepEqual(store.status(row.id, owner).events.map(event => [event.event, event.state]),
    [['delayed', 'missed'], ['boarding', 'missed']]);
});

test('a missing qualified source cannot create a tracking proposal', async () => {
  const tracking = createFlightTracking({});
  await assert.rejects(tracking.propose(flight, owner), {code: 'dynamic_source_unqualified'});
});
