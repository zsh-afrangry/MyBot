import {AIRPORT, FLIGHT_NUMBER, FlightError, chinaTime, dateInput, digest, legKey, reminderRequest, scheduleTime} from './policy.js';

const candidateLifetime = 30 * 60000;
const minuteInput = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value);
const show = flight => ({
  date: flight.date, flightNumber: flight.flightNumber, operatingNumber: flight.operatingNumber,
  origin: flight.origin, destination: flight.destination,
  departure: chinaTime(flight.departure) + '+08:00', arrival: chinaTime(flight.arrival) + '+08:00', source: flight.source,
});

export function createFlightQuery(source, now = Date.now) {
  const candidates = new Map();
  const find = (id, owner) => {
    const entry = candidates.get(id);
    if (!entry || entry.owner !== owner || entry.expiresAt <= now()) throw new FlightError('candidate_expired');
    return entry.flight;
  };
  return {
    find,
    reminder(args, owner) {
      const flight = find(args.candidateId, owner);
      return {ok: true, flight: show(flight), reminder: reminderRequest(flight, args, now())};
    },
    async lookup(args, owner, signal, check) {
      if (!source) throw new FlightError('source_unconfigured');
      const {catalog} = source;
      const date = dateInput(args.date);
      const flightNumber = typeof args.flightNumber === 'string' ? args.flightNumber.trim().toUpperCase() : undefined;
      const route = args.origin !== undefined || args.destination !== undefined;
      if (route === (flightNumber !== undefined) || (flightNumber !== undefined && !FLIGHT_NUMBER.test(flightNumber))) {
        throw new FlightError('invalid_query');
      }
      const origins = route ? catalog.resolve(args.origin) : undefined;
      const destinations = route ? catalog.resolve(args.destination) : undefined;
      const {fromTime, toTime} = args;
      if (fromTime !== undefined && !minuteInput(fromTime) || toTime !== undefined && !minuteInput(toTime)
        || fromTime && toTime && fromTime > toTime) throw new FlightError('invalid_time_window');
      const earliest = fromTime ? scheduleTime(date + 'T' + fromTime, true) : -Infinity;
      const latest = toTime ? scheduleTime(date + 'T' + toTime, true) + 59999 : Infinity;
      const result = await source.lookup({date, origins, destinations, flightNumber}, signal);
      check();
      const legs = new Map();
      for (const flight of result.items) {
        if (!AIRPORT.test(flight.origin) || !AIRPORT.test(flight.destination) || flight.origin === flight.destination
          || !catalog.contains(flight.origin) || !catalog.contains(flight.destination)
          || !FLIGHT_NUMBER.test(flight.flightNumber)
          || (flight.operatingNumber != null && !FLIGHT_NUMBER.test(flight.operatingNumber))
          || !Number.isFinite(flight.departure) || !Number.isFinite(flight.arrival) || flight.arrival <= flight.departure
          || chinaTime(flight.departure).slice(0, 10) !== date || flight.date !== date
          || flight.departure < earliest || flight.departure > latest) continue;
        if (route ? !origins.includes(flight.origin) || !destinations.includes(flight.destination)
          : flight.flightNumber !== flightNumber && flight.operatingNumber !== flightNumber) continue;
        const key = legKey(flight) + '/' + flight.departure;
        const current = legs.get(key);
        const numbers = [flight.flightNumber, ...(flight.marketingNumbers ?? [])];
        if (current) {
          for (const number of numbers) current.marketingNumbers.add(number);
          continue;
        }
        legs.set(key, {flight, marketingNumbers: new Set(numbers)});
      }
      for (const [id, entry] of candidates) if (entry.expiresAt <= now()) candidates.delete(id);
      const ordered = [...legs.values()].sort((a, b) => a.flight.departure - b.flight.departure);
      const items = ordered.slice(0, 30).map(({flight, marketingNumbers}) => {
        const candidateId = digest(JSON.stringify([owner, flight])).slice(0, 32);
        while (candidates.size >= 512) candidates.delete(candidates.keys().next().value);
        candidates.set(candidateId, {flight, owner, expiresAt: now() + candidateLifetime});
        return {candidateId, ...show(flight), marketingNumbers: [...marketingNumbers],
          originAirport: catalog.describe(flight.origin), destinationAirport: catalog.describe(flight.destination)};
      });
      return {ok: true, status: items.length ? 'candidates' : 'no_matching_leg', date, timezone: 'Asia/Shanghai',
        ...(route && {originAirports: origins.map(catalog.describe), destinationAirports: destinations.map(catalog.describe)}),
        needsSelection: items.length > 1, capped: ordered.length > items.length || result.capped === true,
        items, unavailablePairs: result.unavailablePairs ?? []};
    },
  };
}
