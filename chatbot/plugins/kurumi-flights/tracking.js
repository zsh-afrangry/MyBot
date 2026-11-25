import {activeSubject} from '../../packages/access-control/index.js';
import {sendPayload} from '../../packages/qq-delivery/index.js';
import {FlightError, chinaTime, legKey} from './policy.js';

const HOUR = 3600000;
const labels = {delayed: '起飞前延误', boarding: '开始登机', landed: '已落地'};
const flightText = flight => [flight.operatingNumber ?? flight.flightNumber, flight.origin + '→' + flight.destination,
  chinaTime(flight.departure).slice(0, 16).replace('T', ' ') + ' 北京时间'].join(' · ');
const publicSub = row => ({subscriptionId: row.id, state: row.state, flight: flightText(row.flight), source: row.source});

export function normalizeObservation(flight, status, now) {
  if (!status || status.leg !== legKey(flight)
    || !Number.isFinite(status.at) || status.at > now + 30000 || status.at < now - 120000) {
    throw new FlightError('dynamic_observation_unverified');
  }
  const airborne = status.airborne === true || status.landed === true;
  if (status.cancelled === true) return {events: [], seen: new Set(), landed: false, cancelled: true};
  const events = [];
  if (!airborne && status.preDeparture === true && status.delayed === true) events.push('delayed');
  if (!airborne && status.boardingStarted === true) events.push('boarding');
  if (status.landed === true) events.push('landed');
  const seen = new Set(events);
  if (airborne) {
    seen.add('delayed');
    seen.add('boarding');

  }
  return {events, seen, landed: status.landed === true, cancelled: status.cancelled === true};
}

// The injected source must be qualified for every event and provide trustworthy
// explicit states. The production plugin deliberately supplies no dynamic adapter.
export function createFlightTracking({store, source, config, emit, now = Date.now,
  interval = 60000, dailyBudget = 48, deliver = sendPayload}) {
  let timer, running;
  const controller = new AbortController();
  const authorize = owner => {
    for (const permission of ['chat.use', 'flights.track', 'qq.notify']) activeSubject(config(), owner, permission);
  };
  const requireSource = () => {
    if (!source) throw new FlightError('dynamic_source_unqualified');
  };
  const record = (row, kind, data, event) => emit({
    source: 'flights', kind, correlation: {...row.correlation, proposalId: row.id,
      eventKey: event ? 'flight:' + row.id + ':' + event : row.id}, data,
  });
  async function observe(flight, signal) {
    signal?.throwIfAborted();
    if (!store.reserveQuery(dailyBudget)) throw new FlightError('dynamic_budget_exhausted');
    const bounded = AbortSignal.any([controller.signal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
    const status = await source.observe(flight, bounded);
    bounded.throwIfAborted();
    return normalizeObservation(flight, status, now());
  }
  async function poll() {
    store.expire(source.id, now() - 18 * HOUR);
    for (const row of store.due(source.id, now() - 18 * HOUR, now() + 4 * HOUR, 4)) {
      controller.signal.throwIfAborted();
      try { authorize(row.owner); }
      catch { store.end(row.id, row.owner, 'revoked'); continue; }
      try {
        const observation = await observe(row.flight, controller.signal);
        controller.signal.throwIfAborted();
        store.observe(row, observation, now() + interval);
        record(row, 'flights.observation', {events: observation.events, status: 'observed'});
      } catch (error) {
        controller.signal.throwIfAborted();
        const code = error instanceof FlightError ? error.code : 'dynamic_source_unavailable';
        const failures = Math.min(8, row.failures + 1);
        store.defer(row, now() + Math.min(HOUR, interval * 2 ** failures), failures, code);
        record(row, 'flights.observation', {status: 'failed', code});
      }
    }
    for (const row of store.pending(source.id)) {
      controller.signal.throwIfAborted();
      const key = 'flight:' + row.id + ':' + row.event;
      const check = () => {
        controller.signal.throwIfAborted();
        authorize(row.owner);
        if (store.get(row.id, row.owner).state === 'cancelled') throw new FlightError('subscription_cancelled');
      };
      try { check(); } catch {
        store.finishEvent(row.id, row.event, 'cancelled');
        continue;
      }
      try {
        const receipt = await deliver({cfg: config(), to: 'user:' + row.owner,
          text: flightText(row.flight) + ' · ' + labels[row.event], key, signal: controller.signal,
          assertDirectAdapterHandoff: check});
        if (!receipt?.messageId) throw new FlightError('missing_qq_receipt');
        store.finishEvent(row.id, row.event, 'sent', receipt.messageId);
        record(row, 'flights.delivery', {status: 'sent', messageId: receipt.messageId}, row.event);
      } catch (error) {
        if (controller.signal.aborted) throw error; // Reconcile with the QQ ledger at restart.
        store.finishEvent(row.id, row.event, 'unresolved');
        record(row, 'flights.delivery', {status: 'unresolved'}, row.event);
      }
    }
  }
  return {
    start() {
      if (!source) return;
      timer = setInterval(() => this.tick().catch(() => {
        if (!controller.signal.aborted) emit({source:'flights',kind:'flights.poll',data:{status:'failed'}});
      }), interval);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      controller.abort();
      await running?.catch(() => {});
    },
    tick() {
      if (!source || controller.signal.aborted) return Promise.resolve();
      running ??= poll().finally(() => { running = undefined; });
      return running;
    },
    propose(flight, owner, scope, correlation) {
      requireSource();
      authorize(owner);
      if (!flight.operatingNumber || flight.departure < now() - 18 * HOUR || flight.departure > now() + 4 * HOUR) {
        throw new FlightError('flight_tracking_window_or_operator_unknown');
      }
      const preview = store.propose(owner, flight, source.id, scope, correlation);
      const previewText = '接机跟踪 · ' + flightText(flight) + ' · 起飞前延误、开始登机、落地时通知';
      record({id: preview.proposalId, correlation}, 'flights.proposal', {status: 'pending'});
      return {ok: true, status: 'pending', ...preview, previewText, presentationFacts: [previewText]};
    },
    async commit(id, owner, scope, correlation, signal, check) {
      requireSource();
      authorize(owner);
      const row = store.get(id, owner);
      if (row.source !== source.id) throw new FlightError('dynamic_source_changed');
      store.verifyGrant(row, scope, false);
      const baseline = await observe(row.flight, signal);
      controller.signal.throwIfAborted();
      check();
      authorize(owner);
      if (baseline.cancelled) throw new FlightError('flight_cancelled');
      const result = store.activate(id, owner, scope, baseline, correlation);
      record(result, 'flights.subscription', {status: result.state});
      return {ok: true, ...publicSub(result)};
    },
    list(owner) { return {ok: true, items: store.list(owner).map(publicSub)}; },
    status(id, owner) {
      const row = store.status(id, owner);
      return {ok: true, ...publicSub(row), observation: row.observation, events: row.events};
    },
    cancel(id, owner) {
      const row = store.end(id, owner);
      record(row, 'flights.subscription', {status: row.state});
      return {ok: true, ...publicSub(row)};
    },
  };
}
