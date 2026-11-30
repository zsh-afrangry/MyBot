import {DatabaseSync} from 'node:sqlite';
import {schema} from './schema.js';


export function createMediaStore(path) {
  const db = new DatabaseSync(path, {timeout: 5000});
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    if (!db.prepare('PRAGMA table_info(media_interaction)').all().some(column => column.name === 'text_hash')) {
      db.exec('ALTER TABLE media_interaction ADD COLUMN text_hash TEXT');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const claim = db.prepare('INSERT OR IGNORE INTO media_window VALUES (?, ?)');
  const receipt = db.prepare('SELECT state AS status, comment_id AS commentId FROM media_interaction WHERE account=? AND operation=?');
  const count = db.prepare('SELECT count(*) AS total FROM media_interaction WHERE account=? AND day=?');
  const floorReceipt = db.prepare("SELECT state AS status, comment_id AS commentId FROM media_interaction WHERE account=? AND action='reply' AND video=? AND parent=? LIMIT 1");
  const reserve = db.prepare(`INSERT INTO media_interaction
    (account,operation,window_start,day,action,video,parent,state,text_hash)
    VALUES (?,?,?,?,?,?,?,'unknown',?)`);
  const pending = db.prepare(`SELECT operation, video AS id, parent, comment_id AS commentId, text_hash AS textHash FROM media_interaction
    WHERE account=? AND action IN (SELECT value FROM json_each(?)) AND video IN (SELECT value FROM json_each(?))
    AND state IN ('unknown', 'accepted', 'pending_review') AND comment_id IS NOT NULL AND text_hash IS NOT NULL
    ORDER BY window_start DESC LIMIT 2`);
  const update = db.prepare(`UPDATE media_interaction SET state=?, comment_id=coalesce(?,comment_id)
    WHERE account=? AND operation=? AND state<>'visible'`);
  return {
    claimWindow: (account, windowStart) => claim.run(account, windowStart).changes === 1,
    reserve({account, operation, windowStart, day, action, id, parent, dailyLimit, textHash}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = receipt.get(account, operation) ?? (action === 'reply' && floorReceipt.get(account, id, parent));
        const result = existing ? {status: 'duplicate', receipt: existing}
          : count.get(account, day).total >= dailyLimit ? {status: 'rate_limited'} : {status: 'reserved'};
        if (result.status === 'reserved') reserve.run(account, operation, windowStart, day, action, id, parent, textHash ?? null);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    pendingReadbacks: (account, ids, actions) => pending.all(account, JSON.stringify(actions), JSON.stringify(ids)),
    finish(account, operation, result) {
      update.run(result.status, result.commentId ?? null, account, operation);
    },
    close: () => db.close(),
  };
}
