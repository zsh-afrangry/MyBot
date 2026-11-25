CREATE TABLE IF NOT EXISTS media_window (
  account TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  PRIMARY KEY (account, window_start)
) STRICT;
CREATE TABLE IF NOT EXISTS media_interaction (
  account TEXT NOT NULL,
  operation TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  day TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('comment', 'reply')),
  video TEXT NOT NULL,
  parent TEXT,
  state TEXT NOT NULL CHECK (state IN ('unknown', 'accepted', 'visible', 'pending_review', 'failed')),
  comment_id TEXT,
  PRIMARY KEY (account, operation)
) STRICT;
CREATE INDEX IF NOT EXISTS media_interaction_budget ON media_interaction(account, day);
