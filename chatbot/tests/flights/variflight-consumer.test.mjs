import assert from 'node:assert/strict';
import test from 'node:test';
import {createFlightQuery} from '../../plugins/kurumi-flights/query.js';
import {normalizeObservation} from '../../plugins/kurumi-flights/tracking.js';
import {createVariflightConsumer} from '../../plugins/kurumi-flights/variflight-consumer.js';

const date = '2026-11-26';
const now = Date.parse(date + 'T08:35:00+08:00');
const domestic = new Set(['SHA', 'PVG', 'PEK', 'PKX']);
const catalog = {
  contains: code => domestic.has(code),
  describe: code => ({code}),
  resolve: place => ({上海: ['SHA', 'PVG'], 北京: ['PEK', 'PKX']})[place],
};
const route = {
  fnum: 'MU5101', date, dep: 'SHA', arr: 'PEK', isShare: 0, shareFlight: '',
  shareFlightList: ['HO5324'], departurePlanTime: date + ' 08:00:00', arrivalPlanTime: date + ' 10:15:00',
};
const flight = {
  date, flightNumber: 'MU5101', operatingNumber: 'MU5101', origin: 'SHA', destination: 'PEK',
};
const detail = {
  FlightNo: 'MU5101', FlightDepcode: 'SHA', FlightArrcode: 'PEK', shareFlight: '',
  FlightDeptimePlanDate: route.departurePlanTime, FlightArrtimePlanDate: route.arrivalPlanTime,
  FlightDeptimeDate: '', FlightArrtimeDate: '', FlightState: '计划', BoardState: '', BoardGate: '46',
};
const reply = items => ({structuredContent: {kind: 'collection', items}});
const create = call => createVariflightConsumer(catalog, {key: 'fixture-key', now: () => now, call});

test('consumer lookup sends one multi-airport query and resolves the codeshare number', async () => {
  const calls = [];
  const source = create(async (_key, name, args) => {
    calls.push({name, args});
    return name === 'getFlightList'
      ? reply([route, {...route, arr: 'HKG'}])
      : reply([{...detail, FlightNo: 'HO5324', shareFlight: 'MU5101'}]);
  });
  const query = createFlightQuery(source, () => now);
  const result = await query.lookup({date, origin: '上海', destination: '北京'}, 'owner', undefined, () => {});
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0].marketingNumbers, ['MU5101', 'HO5324']);
  const number = await query.lookup({date, flightNumber: 'HO5324'}, 'owner', undefined, () => {});
  assert.equal(number.items[0].operatingNumber, 'MU5101');
  assert.deepEqual(calls, [
    {name: 'getFlightList', args: {date, dep: 'SHA,PVG', arr: 'PEK,PKX'}},
    {name: 'getFlightStatus', args: {date, fnum: 'HO5324'}},
  ]);
});

test('consumer observations require explicit matching evidence for each event', async () => {
  let items = [detail];
  const source = create(async (_key, name, args) => {
    assert.equal(name, 'getFlightStatus');
    assert.deepEqual(args, {date, fnum: 'MU5101', dep: 'SHA', arr: 'PEK'});
    return reply(items);
  });
  const events = async () => normalizeObservation(flight, await source.observe(flight), now).events;
  assert.deepEqual(await events(), []);
  items = [{...detail, FlightState: '延误', BoardState: '正在登机'}];
  assert.deepEqual(await events(), ['delayed', 'boarding']);
  items = [{...detail, FlightState: '到达', FlightDeptimeDate: date + ' 08:03:00'}];
  assert.deepEqual(await events(), []);
  items = [{...items[0], FlightArrtimeDate: date + ' 08:34:00', BoardState: '正在登机'}];
  assert.deepEqual(await events(), ['landed']);
  items = [{...detail, FlightArrcode: 'PKX'}];
  await assert.rejects(source.observe(flight), {code: 'dynamic_observation_unverified'});
  items = [detail, detail];
  await assert.rejects(source.observe(flight), {code: 'dynamic_observation_unverified'});
});

test('consumer distinguishes exhausted quota from an empty result', async () => {
  const args = {date, flightNumber: 'MU5101'};
  const source = create(async () => ({isError: true, structuredContent: {error: {code: 'INSUFFICIENT_CREDITS'}}}));
  await assert.rejects(source.lookup(args), {code: 'consumer_credits_exhausted'});
  const limited = create(async () => ({isError: true, structuredContent: {error: {code: 'RATE_LIMITED'}}}));
  await assert.rejects(limited.lookup(args), {code: 'rate_limited'});
  const empty = create(async () => ({content: [{type: 'text', text: JSON.stringify(reply([]).structuredContent)}]}));
  assert.deepEqual(await empty.lookup(args), {items: []});
});

test('access denial holds further calls without claiming the balance is exhausted', async()=>{
 const holds=[];const source=createVariflightConsumer(catalog,{key:'fixture-key',reserve:()=> 'total:100',
  call:async()=>({isError:true,structuredContent:{error:{code:403}}}),onAccessStopped:(...args)=>holds.push(args)});
 await assert.rejects(source.lookup({date,flightNumber:'MU5101'}),{code:'upstream_access_denied'});
 assert.deepEqual(holds,[['total:100','upstream_access_denied']]);
});

test('operator confirmation is confined to the selected marketing number, airports and departure minute', async () => {
  const candidate = {...flight, flightNumber: 'HO5324', operatingNumber: null,
    departure: Date.parse(date + 'T08:00+08:00')};
  const shared = {...detail, FlightNo: 'HO5324', shareFlight: 'MU5101'};
  const wrongTime = {...shared, shareFlight: 'MU5201', FlightDeptimePlanDate: date + ' 08:05:00'};
  let items = [shared, wrongTime, {...shared, shareFlight: 'MU5202', FlightArrcode: 'PKX'}];
  const source = create(async (_key, name, args) => {
    assert.equal(name, 'getFlightStatus');
    assert.deepEqual(args, {date, fnum: 'HO5324', dep: 'SHA', arr: 'PEK'});
    return reply(items);
  });
  assert.deepEqual(await source.confirmOperator(candidate), {...candidate, operatingNumber: 'MU5101'});
  items = [wrongTime];
  await assert.rejects(source.confirmOperator(candidate), {code: 'flight_operator_unverified'});
  items = [shared, {...shared, shareFlight: 'MU5301'}];
  await assert.rejects(source.confirmOperator(candidate), {code: 'flight_operator_unverified'});
});
