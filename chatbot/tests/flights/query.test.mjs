import assert from 'node:assert/strict';
import test from 'node:test';
import {airportCatalog, normalizeFlyClaw} from '../../plugins/kurumi-flights/flyclaw.js';
import {createFlightQuery} from '../../plugins/kurumi-flights/query.js';

const catalog = airportCatalog(Object.fromEntries([
  ['SHA', '上海', '虹桥'], ['PVG', '上海', '浦东'], ['PEK', '北京', '首都'],
  ['PKX', '北京', '大兴'], ['HKG', '香港', '赤鱲角'], ['TPE', '台北', '桃园'],
].map(([iata, city_cn, name_cn]) => [iata, {iata, city_cn, name_cn, country_cn: '中国'}])));
const date = '2026-11-27';
const check = () => {};
const upstream = {
  source: 'fr24', flight_number: 'MU5101', origin_iata: 'SHA', destination_iata: 'PEK',
  scheduled_departure: '2026-11-26T18:00:00Z', scheduled_arrival: '2026-11-26T20:10:00Z',
};
const early = normalizeFlyClaw(upstream, 'number', catalog);

test('normalizes local departure date, checks both airport regions and rejects ambiguous timestamps', () => {
  assert.equal(early.date, date);
  assert.equal(early.operatingNumber, null);
  for (const destination_iata of ['HKG', 'TPE', 'LAX']) {
    assert.equal(normalizeFlyClaw({...upstream, destination_iata}, 'number', catalog), null);
  }
  assert.equal(normalizeFlyClaw({...upstream, scheduled_departure: '2026-11-26T18:00:00'}, 'number', catalog), null);
  assert.deepEqual(catalog.resolve('上海市'), ['PVG', 'SHA']);
  assert.throws(() => catalog.resolve('香港'), {code: 'unknown_mainland_airport'});
});

test('filters wrong dates and airports, and surfaces a shared flight and multiple same-number legs', async () => {
  const shared = {...early, flightNumber: 'FM9001', operatingNumber: early.flightNumber};
  const second = {...early, destination: 'PKX'};
  const query = createFlightQuery({catalog, lookup: async () => ({items: [
    early, shared, second, {...early, origin: 'HKG'}, {...early, date: '2026-11-26'},
  ]})}, () => Date.parse('2026-11-26T15:00Z'));
  const result = await query.lookup({date, origin: '上海', destination: '北京', fromTime: '01:00'}, 'owner', undefined, check);
  assert.equal(result.needsSelection, true);
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items[0].marketingNumbers, ['MU5101', 'FM9001']);
  assert.equal(result.items[0].departure, date + 'T02:00:00+08:00');
  assert.throws(() => query.find(result.items[0].candidateId, 'different'), {code: 'candidate_expired'});
  assert.equal((await query.lookup({date, flightNumber: 'MU5101', fromTime: '03:00'}, 'owner', undefined, check)).status, 'no_matching_leg');
  await assert.rejects(query.lookup({date: '2026-02-30', flightNumber: 'MU5101'}, 'owner', undefined, check), {code: 'invalid_date'});
});

test('prepares explicit offsets and wall times for the existing reminder confirmation contract', async () => {
  const query = createFlightQuery({catalog, lookup: async () => ({items: [early]})},
    () => Date.parse('2026-11-26T15:00Z'));
  const {items: [{candidateId}]} = await query.lookup({date, flightNumber: 'MU5101'}, 'owner', undefined, check);
  const leave = query.reminder({candidateId, kind: 'leave', minutesBefore: 150}, 'owner').reminder;
  assert.deepEqual(leave, {schema_version: 1, request: {
    kind: 'reminder.create', content: '出门 · MU5101 · SHA→PEK · 2026-11-27 02:00 计划起飞',
    schedule: {local_date_time: '2026-11-26T23:30', timezone: 'Asia/Shanghai'},
  }});
  assert.equal(query.reminder({candidateId, kind: 'checkin', localTime: '2026-11-27T00:21'}, 'owner')
    .reminder.request.schedule.local_date_time, '2026-11-27T00:21');
  for (const args of [{minutesBefore: 200}, {minutesBefore: 30, localTime: '2026-11-27T00:21'},
    {localTime: '2026-11-27T02:01'}, {localTime: '2026-02-30T01:00'}]) {
    assert.throws(() => query.reminder({candidateId, kind: 'leave', ...args}, 'owner'), {code: 'invalid_reminder_time'});
  }
});
