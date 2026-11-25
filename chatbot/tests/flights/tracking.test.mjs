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
    assert.equal(store.reserveQuery(1), true);
    assert.equal(store.reserveQuery(1), false);
    store.db.prepare('INSERT INTO flight_subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
      .run('sub', owner, legKey(flight), JSON.stringify(flight), 'active', now, '{}', 'hash', source);
    const [row] = store.due(source, now, now + 7200000, 4);
    store.addEvent(row.id, 'delayed', 'preexisting', now);
    store.observe(row, {events: ['delayed', 'boarding']}, now + 60000);
    assert.equal(store.pending(source)[0].event, 'boarding');
    store.close();
    store = new FlightStore(root, () => now);
    assert.equal(store.reserveQuery(1), false);
    assert.deepEqual(store.due(source, now, now + 7200000, 4), []);
    store.finishEvent(row.id, 'boarding', 'unresolved');
    store.observe(row, {events: ['delayed', 'boarding', 'landed'], landed: true}, now + 60000);
    assert.deepEqual(store.status(row.id, owner).events.map(event => [event.event, event.state]),
      [['delayed', 'preexisting'], ['boarding', 'unresolved'], ['landed', 'pending']]);
    store.end(row.id, owner);
    assert.deepEqual(store.pending(source), []);
  } finally {
    store?.close();
    rmSync(root, {recursive: true, force: true});
  }
});

test('a missing qualified source cannot create a tracking proposal', () => {
  const tracking = createFlightTracking({});
  assert.throws(() => tracking.propose(flight, owner), {code: 'dynamic_source_unqualified'});
});
