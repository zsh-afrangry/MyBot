import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export function createMediaStore(path) {
  const db = new DatabaseSync(path, {timeout: 5000});
  db.exec(schema);
  const claim = db.prepare('INSERT OR IGNORE INTO media_window VALUES (?, ?)');
  const receipt = db.prepare('SELECT state AS status, comment_id AS commentId FROM media_interaction WHERE account=? AND operation=?');
  const count = db.prepare('SELECT count(*) AS total FROM media_interaction WHERE account=? AND day=?');
  const reserve = db.prepare(`INSERT INTO media_interaction
    (account,operation,window_start,day,action,video,parent,state)
    VALUES (?,?,?,?,?,?,?,'unknown')`);
  const update = db.prepare('UPDATE media_interaction SET state=?, comment_id=? WHERE account=? AND operation=?');
  return {
    claimWindow: (account, windowStart) => claim.run(account, windowStart).changes === 1,
    reserve({account, operation, windowStart, day, action, id, parent, dailyLimit}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = receipt.get(account, operation);
        const result = existing ? {status: 'duplicate', receipt: existing}
          : count.get(account, day).total >= dailyLimit ? {status: 'rate_limited'} : {status: 'reserved'};
        if (result.status === 'reserved') reserve.run(account, operation, windowStart, day, action, id, parent);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    finish(account, operation, result) {
      update.run(result.status, result.commentId ?? null, account, operation);
    },
    close: () => db.close(),
  };
}
