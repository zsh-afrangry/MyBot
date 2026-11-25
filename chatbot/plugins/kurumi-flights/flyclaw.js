import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {promisify} from 'node:util';
import {AIRPORT, FLIGHT_NUMBER, FlightError, chinaTime, scheduleTime} from './policy.js';

const runFile = promisify(execFile);
const excluded = new Set('HKG MFM TPE TSA KHH RMQ TNN CYI HUN TTT MZG KNH MFK LZN WOT GNI KYD PIF HCN HSZ TXG'.split(' '));
const normalizeName = x => typeof x === 'string' ? x.trim().toLowerCase().replace(/\s+/gu, ' ').replace(/市$/u, '') : '';
const sources = new Set(['fr24', 'google_flights', 'skiplagged']);
const catalogFilename = 'cache/airports.json';

export function airportCatalog(records, inactive = []) {
  const closed = new Set(inactive);
  const airports = new Map(Object.entries(records).filter(([iata, item]) => AIRPORT.test(iata)
    && item?.iata === iata && item.country_cn === '中国' && !excluded.has(iata) && !closed.has(iata)));
  return {
    contains: code => airports.has(code),
    describe: code => {
      const airport = airports.get(code);
      return {code, city: airport.city_cn, name: airport.name_cn};
    },
    resolve(input) {
      const key = normalizeName(input);
      if (!key || key.length > 80) throw new FlightError('unknown_mainland_airport');
      if (airports.has(key.toUpperCase())) return [key.toUpperCase()];
      const matches = [...airports].filter(([, item]) => [
        item.city_cn, item.city_en, item.name_cn, item.name_en, ...(item.aliases ?? []),
      ].some(name => key === normalizeName(name)));
      if (!matches.length || matches.length > 6) throw new FlightError('unknown_mainland_airport');
      return matches.map(([code]) => code).sort();
    },
  };
}

export function normalizeFlyClaw(row, kind, catalog) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const {origin_iata: origin, destination_iata: destination} = row;
  const flightNumber = typeof row.flight_number === 'string' && row.flight_number.toUpperCase().replace(/\s+/gu, '');
  const sourceNames = typeof row.source === 'string' ? row.source.split(',').map(x => x.trim()) : [];
  if (!sourceNames.length || !sourceNames.every(name => sources.has(name))) return null;
  const local = sourceNames.every(name => name !== 'fr24');
  const departure = scheduleTime(row.scheduled_departure, local);
  const arrival = scheduleTime(row.scheduled_arrival, local);
  if (!catalog.contains(origin) || !catalog.contains(destination) || origin === destination
    || !FLIGHT_NUMBER.test(flightNumber) || departure === null || arrival === null || arrival <= departure
    || (kind === 'route' && (row.stops !== 0 || (Array.isArray(row.segments) && row.segments.length !== 1)))) return null;
  return {
    flightNumber, operatingNumber: null, origin, destination, date: chinaTime(departure).slice(0, 10),
    departure, arrival, source: 'FlyClaw/' + sourceNames.join(','),
  };
}

function errorFromStderr(stderr) {
  if (/\b429\b|rate.limit/iu.test(stderr)) return 'rate_limited';
  if (/\b(?:401|403)\b|unauthorized|forbidden/iu.test(stderr)) return 'upstream_access_denied';
  if (/time[ -]?out|timed out/iu.test(stderr)) return 'upstream_timeout';
  if (/\b(error|warning|failed)\b/iu.test(stderr)) return 'upstream_unavailable';
  return undefined;
}

export function createFlyClaw(root, {exec = runFile} = {}) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new FlightError('source_unconfigured');
  const readCatalog = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
  const catalog = airportCatalog(readCatalog(catalogFilename), Object.keys(readCatalog('cache/inactive_airports.json').airports));
  async function request(args, signal, timeout = 24000) {
    let response;
    try {
      response = await exec(join(root, '.venv/bin/python'), [join(root, 'flyclaw.py'), ...args, '-o', 'json'], {
        cwd: root, signal, timeout: Math.min(timeout, 24000), maxBuffer: 1024 * 1024,
        env: {PATH: '/usr/bin:/bin', TZ: 'Asia/Shanghai', PYTHONUTF8: '1', PYTHONNOUSERSITE: '1'},
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw new FlightError(error.killed ? 'upstream_timeout' : 'upstream_unavailable');
    }
    let rows;
    try { rows = JSON.parse(response.stdout); } catch { throw new FlightError('invalid_upstream_response'); }
    if (!Array.isArray(rows) || rows.length > 500) throw new FlightError('invalid_upstream_response');
    if (!rows.length) throw new FlightError(errorFromStderr(response.stderr) ?? 'upstream_empty_unverified');
    return rows;
  }
  return {
    catalog,
    async lookup(query, signal) {
      if (query.flightNumber) {
        const rows = await request(['query', '--flight', query.flightNumber, '--no-relay',
          '--show-codeshare', '--return-time', '0'], signal);
        return {items: rows.map(row => normalizeFlyClaw(row, 'number', catalog)).filter(Boolean)};
      }
      const {origins, destinations, date} = query;
      const pairs = origins.flatMap(from => destinations.filter(to => to !== from).map(to => [from, to]));
      if (!pairs.length || pairs.length > 6) throw new FlightError('select_airports');
      const items = [], unavailablePairs = [];
      let capped = false;
      const deadline = Date.now() + 55000;
      for (const [from, to] of pairs) {
        try {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new FlightError('upstream_timeout');
          const rows = await request(['search', '--from', from, '--to', to, '--date', date,
            '--stops', '0', '--limit', '30', '--sort', 'departure', '--show-codeshare'], signal, remaining);
          capped ||= rows.length >= 30;
          items.push(...rows.map(row => normalizeFlyClaw(row, 'route', catalog))
            .filter(item => item?.origin === from && item.destination === to));
        } catch (error) {
          if (!(error instanceof FlightError)) throw error;
          unavailablePairs.push({origin: from, destination: to, code: error.code});
        }
      }
      if (unavailablePairs.length === pairs.length) throw new FlightError(unavailablePairs[0].code);
      return {items, unavailablePairs, capped};
    },
  };
}
