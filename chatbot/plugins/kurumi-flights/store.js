import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {checkApprovalGrant, createNaturalConfirmationBackend, ensureConfirmationGateSchema,
  markConfirmationProposalCommitted, registerConfirmationProposal} from '../../packages/confirmation-core/dist/index.js';
import {digest, FlightError, legKey, chinaTime} from './policy.js';

const domain = 'flights';
const parse = row => row && ({...row, flight: JSON.parse(row.flight), correlation: JSON.parse(row.correlation)});
const seconds = ms => Math.floor(ms / 1000);

export class FlightStore {
  constructor(root, now = Date.now) {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    if (fs.realpathSync(root) !== root) throw new FlightError('invalid_tracking_store');
    const file = path.join(root, 'flights.sqlite');
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new FlightError('invalid_tracking_store');
    this.db = new DatabaseSync(file);
    this.now = now;
    try {
      fs.chmodSync(file, 0o600);
      this.db.exec(`
        PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS flight_subscriptions (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, leg TEXT NOT NULL, flight TEXT NOT NULL,
          state TEXT NOT NULL, created_at INTEGER NOT NULL, correlation TEXT NOT NULL,
          payload_hash TEXT NOT NULL, source TEXT NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS flight_active_owner_leg
          ON flight_subscriptions(owner,leg) WHERE state='active';
        CREATE TABLE IF NOT EXISTS flight_observations (
          source TEXT NOT NULL, leg TEXT NOT NULL, next_at INTEGER NOT NULL, failures INTEGER NOT NULL,
          last_error TEXT, PRIMARY KEY(source,leg)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS flight_events (
          subscription_id TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL,
          observed_at INTEGER NOT NULL, message_id TEXT, PRIMARY KEY(subscription_id,event)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS flight_poll_budget (
          day TEXT PRIMARY KEY, calls INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS flight_consumer_credit_holds (
          period TEXT PRIMARY KEY
        ) STRICT;`);
      ensureConfirmationGateSchema(this.db);
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('flight_consumer_credit_holds') WHERE name='reason'").get()) {
        this.db.exec("ALTER TABLE flight_consumer_credit_holds ADD COLUMN reason TEXT NOT NULL DEFAULT 'consumer_credits_exhausted'");
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }
  natural() { return createNaturalConfirmationBackend(this.db, {subjectId: 'owner', domains: [domain], now: () => seconds(this.now())}); }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  propose(owner, flight, source, scope, correlation) {
    const id = randomUUID();
    const leg = legKey(flight);
    const now = this.now();
    const expiresAtUtc = seconds(now) + 300;
    const payloadHash = digest(JSON.stringify({id, owner, flight, source}));
    this.transaction(() => {
      if (this.active(owner, leg)) throw new FlightError('already_tracking');
      registerConfirmationProposal(this.db, {proposalId: id, payloadHash, domain,
        actionKind: 'flight.track', subjectId: 'owner', scope, createdAtUtc: seconds(now), expiresAtUtc});
      this.db.prepare('INSERT INTO flight_subscriptions VALUES (?,?,?,?,?,?,?,?,?)').run(
        id, owner, leg, JSON.stringify(flight), 'pending', now, JSON.stringify(correlation), payloadHash, source);
    });
    return {proposalId: id, payloadHash, domain, expiresAtUtc};
  }

  get(id, owner) {
    const row = parse(this.db.prepare('SELECT * FROM flight_subscriptions WHERE id=? AND owner=?').get(id, owner));
    if (!row) throw new FlightError('subscription_not_found');
    return row;
  }

  active(owner, leg) {
    return this.db.prepare("SELECT id FROM flight_subscriptions WHERE owner=? AND leg=? AND state='active'").get(owner, leg);
  }

  list(owner) {
    return this.db.prepare("SELECT * FROM flight_subscriptions WHERE owner=? AND state<>'pending' ORDER BY created_at DESC LIMIT 30")
      .all(owner).map(parse);
  }

  verifyGrant(row, scope, consume) {
    if (row.state !== 'pending') throw new FlightError('subscription_already_submitted');
    if (this.active(row.owner, row.leg)) throw new FlightError('already_tracking');
    const approval = checkApprovalGrant(this.db, {proposalId: row.id, domain, subjectId: 'owner',
      scope, payloadHash: row.payload_hash, nowUtc: seconds(this.now()), consume});
    if (!approval.ok) throw new FlightError(approval.code);
  }

  activate(id, owner, scope, baseline, correlation) {
    return this.transaction(() => {
      const row = this.get(id, owner);
      this.verifyGrant(row, scope, true);
      const now = this.now();
      markConfirmationProposalCommitted(this.db, {proposalId: id, subjectId: 'owner', atUtc: seconds(now)});
      this.db.prepare('UPDATE flight_subscriptions SET state=?,correlation=? WHERE id=?')
        .run(baseline.landed ? 'completed' : 'active', JSON.stringify(correlation), id);
      for (const event of baseline.seen) {
        this.addEvent(id, event, baseline.events.includes(event) ? 'preexisting' : 'missed', now);
      }
      return this.get(id, owner);
    });
  }

  end(id, owner, state = 'cancelled') {
    const row = this.get(id, owner);
    if (row.state === 'pending' || row.state === 'active' || row.state === 'completed' && state === 'cancelled') {
      this.db.prepare('UPDATE flight_subscriptions SET state=? WHERE id=?').run(state, id);
      if (state === 'cancelled' || state === 'revoked') {
        this.db.prepare("UPDATE flight_events SET state='cancelled' WHERE subscription_id=? AND state='pending'").run(id);
      }
    }
    return this.get(id, owner);
  }

  due(source, lower, upper, limit) {
    return this.db.prepare(`
      SELECT s.*, COALESCE(o.failures,0) AS failures FROM flight_subscriptions s
      LEFT JOIN flight_observations o ON o.leg=s.leg AND o.source=s.source
      WHERE s.state='active' AND s.source=? AND COALESCE(o.next_at,0)<=?
        AND CAST(json_extract(s.flight, '$.departure') AS INTEGER) BETWEEN ? AND ?
      GROUP BY s.leg ORDER BY COALESCE(o.next_at,0),s.created_at LIMIT ?`)
      .all(source, this.now(), lower, upper, limit).map(parse);
  }

  expire(source, before) {
    this.db.prepare(`UPDATE flight_subscriptions SET state='expired' WHERE source=? AND state='active'
      AND CAST(json_extract(flight, '$.departure') AS INTEGER) < ?`).run(source, before);
  }

  reserveQuery(dailyLimit, totalLimit = null) {
    const day = chinaTime(this.now()).slice(0, 10);
    const period = totalLimit === null ? day : 'total:' + totalLimit;
    return this.transaction(() => {
      const hold = this.db.prepare('SELECT reason FROM flight_consumer_credit_holds WHERE period=?').get(period);
      if (hold) {
        throw new FlightError(hold.reason);
      }
      const reserved = this.db.prepare(`INSERT INTO flight_poll_budget (day,calls)
        SELECT ?,1 WHERE ? IS NULL OR (SELECT COALESCE(SUM(calls),0) FROM flight_poll_budget) < ?
        ON CONFLICT(day) DO UPDATE SET calls=calls+1 WHERE calls<?`).run(day, totalLimit, totalLimit, dailyLimit);
      if (reserved.changes !== 1) throw new FlightError('consumer_budget_exhausted');
      return period;
    });
  }

  holdConsumerCredits(period, reason = 'consumer_credits_exhausted') {
    if (!['consumer_credits_exhausted','upstream_access_denied'].includes(reason)) throw new FlightError('invalid_consumer_hold');
    this.db.prepare('INSERT OR IGNORE INTO flight_consumer_credit_holds (period,reason) VALUES (?,?)').run(period, reason);
  }

  defer(row, nextAt, failures, code = null) {
    this.db.prepare(`INSERT INTO flight_observations VALUES (?,?,?,?,?)
      ON CONFLICT(source,leg) DO UPDATE SET next_at=excluded.next_at, failures=excluded.failures, last_error=excluded.last_error`)
      .run(row.source, row.leg, nextAt, failures, code);
  }

  addEvent(id, event, state, now) {
    this.db.prepare('INSERT OR IGNORE INTO flight_events VALUES (?,?,?,?,NULL)').run(id, event, state, now);
  }

  observe(row, observation, nextAt) {
    this.transaction(() => {
      this.defer(row, nextAt, 0);
      const subscriptions = this.db.prepare("SELECT id FROM flight_subscriptions WHERE leg=? AND source=? AND state='active'")
        .all(row.leg, row.source);
      for (const {id} of subscriptions) {
        for (const event of observation.seen) {
          this.addEvent(id, event, observation.events.includes(event) ? 'pending' : 'missed', this.now());
        }
        if (observation.landed || observation.cancelled) this.db.prepare('UPDATE flight_subscriptions SET state=? WHERE id=?')
          .run(observation.landed ? 'completed' : 'flight_cancelled', id);
      }
    });
  }

  pending(source) {
    return this.db.prepare(`SELECT s.*,e.event FROM flight_events e JOIN flight_subscriptions s ON s.id=e.subscription_id
      WHERE e.state='pending' AND s.source=? AND s.state IN ('active','completed','expired','flight_cancelled')
      ORDER BY e.observed_at,e.rowid LIMIT 20`).all(source).map(parse);
  }

  finishEvent(id, event, state, messageId = null) {
    this.db.prepare("UPDATE flight_events SET state=?,message_id=? WHERE subscription_id=? AND event=? AND state='pending'")
      .run(state, messageId, id, event);
  }

  status(id, owner) {
    const row = this.get(id, owner);
    const observation = this.db.prepare('SELECT next_at,failures,last_error FROM flight_observations WHERE source=? AND leg=?')
      .get(row.source,row.leg);
    return {...row, observation, events: this.db.prepare(`SELECT event,state,observed_at,message_id FROM flight_events
      WHERE subscription_id=? ORDER BY observed_at,rowid`).all(id)};
  }
}
