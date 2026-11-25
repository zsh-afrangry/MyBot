import {createHash} from 'node:crypto';

export const TOOL = 'kurumi_flights';
export const TIMEZONE = 'Asia/Shanghai';
export const FLIGHT_NUMBER = /^[A-Z0-9]{2}[0-9]{1,4}[A-Z]?$/u;
export const AIRPORT = /^[A-Z]{3}$/u;

const format = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export const chinaTime = value => format.format(value).replace(' ', 'T');
export const digest = value => createHash('sha256').update(value).digest('hex');

export class FlightError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function dateInput(value) {
  if (typeof value !== 'string' || !/^20\d\d-\d\d-\d\d$/u.test(value)) throw new FlightError('invalid_date');
  const at = Date.parse(value);
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) throw new FlightError('invalid_date');
  return value;
}

export function scheduleTime(value, local = false) {
  if (typeof value !== 'string') return null;
  const m = /^(20\d\d-\d\d-\d\d)T(\d\d:\d\d)(?::(\d\d))?(Z|[+-]\d\d:\d\d)?$/u.exec(value);
  if (!m || (!m[4] && !local) || m[2] >= '24:' || (m[3] && m[3] > '59')) return null;
  try { dateInput(m[1]); } catch { return null; }
  const at = Date.parse(m[1] + 'T' + m[2] + ':' + (m[3] ?? '00') + (m[4] ?? '+08:00'));
  return Number.isFinite(at) ? at : null;
}

export function legKey({date, operatingNumber, flightNumber, origin, destination}) {
  return [date, operatingNumber ?? flightNumber, origin, destination].join('/');
}
