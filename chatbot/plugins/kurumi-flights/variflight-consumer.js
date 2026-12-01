import {createRequire} from 'node:module';
import {FLIGHT_NUMBER, FlightError, chinaTime, legKey, scheduleTime} from './policy.js';

const endpoint = new URL('https://c-gw.variflight.com/chat_message/mcp/api');
const listTool = 'getFlightList';
const statusTool = 'getFlightStatus';
const sourceName = 'Variflight/consumer';
const localTime = value => scheduleTime(typeof value === 'string' ? value.replace(' ', 'T') : value, true);
const text = value => typeof value === 'string' ? value.trim() : '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function flightTime(value) {
  return value === '' ? null : localTime(value);
}

function sourceError(code) {
  if (['401', '403', 'UNAUTHORIZED', 'FORBIDDEN'].includes(String(code))) return new FlightError('upstream_access_denied');
  if (['402', 'INSUFFICIENT_CREDITS'].includes(String(code))) return new FlightError('consumer_credits_exhausted');
  if (['429', 'RATE_LIMITED'].includes(String(code))) return new FlightError('rate_limited');
  return new FlightError('upstream_unavailable');
}

function resultRows(result) {
  let data = result.structuredContent;
  if (!data) {
    const block = result.content?.find(item => item.type === 'text');
    try { data = JSON.parse(block?.text); } catch { throw new FlightError('invalid_upstream_response'); }
  }
  if (data?.error || data?.kind === 'error' || result.isError) throw sourceError(data?.error?.code ?? data?.code);
  if (data?.kind !== 'collection' || !Array.isArray(data.items) || data.items.length > 1000
    || !data.items.every(object)) throw new FlightError('invalid_upstream_response');
  return data.items;
}

async function callConsumer(key, name, args, signal) {
  // The locally pinned OpenClaw release ships the MCP transport used here.
  const sdk = createRequire(import.meta.resolve('openclaw'));
  const {Client} = sdk('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport} = sdk('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({name: 'kurumi-flights', version: '0.1.0'});
  const timeout = AbortSignal.timeout(12000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: {headers: {Authorization: 'Bearer ' + key}, redirect: 'error'},
    fetch: (url, init) => fetch(url, {...init, redirect: 'error'}),
  });
  try {
    await client.connect(transport, {signal: bounded});
    return await client.callTool({name, arguments: args}, undefined, {signal: bounded});
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new FlightError('upstream_timeout');
    throw sourceError(error?.code);
  } finally {
    await client.close();
  }
}

function normalizeFlight(row, details, catalog) {
  const origin = details ? row.FlightDepcode : row.dep;
  const destination = details ? row.FlightArrcode : row.arr;
  const flightNumber = text(details ? row.FlightNo : row.fnum);
  const departure = localTime(details ? row.FlightDeptimePlanDate : row.departurePlanTime);
  const arrival = localTime(details ? row.FlightArrtimePlanDate : row.arrivalPlanTime);
  if (!catalog.contains(origin) || !catalog.contains(destination) || origin === destination
    || !FLIGHT_NUMBER.test(flightNumber) || departure === null || arrival === null || arrival <= departure) return null;
  const date = chinaTime(departure).slice(0, 10);
  if (!details && row.date !== date) return null;
  const shared = text(row.shareFlight);
  const own = row.shareFlight === '' && (details || row.isShare === 0);
  const operatingNumber = FLIGHT_NUMBER.test(shared) ? shared : own ? flightNumber : null;
  const marketingNumbers = !details && own && Array.isArray(row.shareFlightList)
    ? row.shareFlightList.filter(number => typeof number === 'string' && FLIGHT_NUMBER.test(number)) : [];
  return {flightNumber, operatingNumber, origin, destination, date, departure, arrival, marketingNumbers, source: sourceName};
}

export function createVariflightConsumer(catalog, {key, call = callConsumer, now = Date.now, reserve, onAccessStopped} = {}) {
  if (typeof key !== 'string' || !key.trim() || /\s/u.test(key)) throw new FlightError('source_unconfigured');
  const read = async (name, args, signal) => {
    signal?.throwIfAborted();
    const period = reserve?.();
    try { return resultRows(await call(key, name, args, signal)); }
    catch (error) {
      if (error instanceof FlightError && ['consumer_credits_exhausted','upstream_access_denied'].includes(error.code)) onAccessStopped?.(period, error.code);
      throw error;
    }
  };
  return {
    id: sourceName,
    catalog,
    async lookup({date, origins, destinations, flightNumber}, signal) {
      if (!flightNumber && (origins.length > 3 || destinations.length > 3)) throw new FlightError('select_airports');
      const details = Boolean(flightNumber);
      const rows = await read(details ? statusTool : listTool, details
        ? {date, fnum: flightNumber} : {date, dep: origins.join(','), arr: destinations.join(',')}, signal);
      return {items: rows.map(row => normalizeFlight(row, details, catalog)).filter(Boolean)};
    },
    async confirmOperator(flight, signal) {
      const {date, flightNumber, origin, destination, departure} = flight;
      const rows = await read(statusTool, {date, fnum: flightNumber, dep: origin, arr: destination}, signal);
      const operators = new Set();
      for (const row of rows) {
        const leg = normalizeFlight(row, true, catalog);
        if (leg?.operatingNumber && (leg.flightNumber === flightNumber || leg.operatingNumber === flightNumber)
          && leg.origin === origin && leg.destination === destination && leg.date === date
          && Math.floor(leg.departure / 60000) === Math.floor(departure / 60000)) {
          operators.add(leg.operatingNumber);
        }
      }
      if (operators.size !== 1) throw new FlightError('flight_operator_unverified');
      return {...flight, operatingNumber: operators.values().next().value};
    },
    async observe(flight, signal) {
      const items = await read(statusTool, {
        date: flight.date, fnum: flight.operatingNumber, dep: flight.origin, arr: flight.destination,
      }, signal);
      const matches = items.filter(row => {
        const leg = normalizeFlight(row, true, catalog);
        return leg?.flightNumber === flight.operatingNumber && leg.operatingNumber === flight.operatingNumber
          && legKey(leg) === legKey(flight);
      });
      if (matches.length !== 1) throw new FlightError('dynamic_observation_unverified');
      const row = matches[0];
      const at = now();
      const actualDeparture = flightTime(row.FlightDeptimeDate);
      const actualArrival = flightTime(row.FlightArrtimeDate);
      const state = text(row.FlightState);
      const boarding = text(row.BoardState);
      const cancelled = ['取消', '提前取消'].includes(state);
      const landed = state === '到达' && actualArrival !== null && actualArrival <= at + 30000;
      const airborne = landed || state === '起飞' || (actualDeparture !== null && actualDeparture <= at + 30000);
      const preDeparture = !airborne && row.FlightDeptimeDate === '';
      return {leg: legKey(flight), at, cancelled, landed, airborne, preDeparture,
        delayed: preDeparture && state === '延误',
        boardingStarted: preDeparture && (boarding === '正在登机' || state === '正在登机')};
    },
  };
}
