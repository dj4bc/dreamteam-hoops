-- DreamTeam Hoops online features: players, friends, trades.
-- Option A ("trust friends"): collections live in each player's browser.
-- The server only knows who is friends with whom, a showcase copy of each
-- player's cards (so friends can pick cards to ask for), and trade escrow.

CREATE TABLE players (
  id           TEXT PRIMARY KEY,
  friend_code  TEXT NOT NULL UNIQUE,
  nickname     TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  showcase     TEXT NOT NULL DEFAULT '[]',   -- JSON array of cards
  lineup_ovr   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL
);

-- Stored in both directions (a->b and b->a) to keep lookups simple.
CREATE TABLE friendships (
  player_id  TEXT NOT NULL,
  friend_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (player_id, friend_id)
);

CREATE TABLE friend_requests (
  id         TEXT PRIMARY KEY,
  from_id    TEXT NOT NULL,
  to_id      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (from_id, to_id)
);
CREATE INDEX idx_friend_requests_to ON friend_requests (to_id);

-- status: pending | accepted | declined | cancelled
CREATE TABLE trades (
  id          TEXT PRIMARY KEY,
  from_id     TEXT NOT NULL,
  to_id       TEXT NOT NULL,
  give_cards  TEXT NOT NULL,   -- JSON: cards the sender gives (held in escrow)
  give_mt     INTEGER NOT NULL DEFAULT 0,
  want_cards  TEXT NOT NULL,   -- JSON: cards the sender asks for
  want_mt     INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'pending',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_trades_from ON trades (from_id, status);
CREATE INDEX idx_trades_to ON trades (to_id, status);

-- Cards/MT waiting to be added to a player's browser save.
CREATE TABLE deliveries (
  id          TEXT PRIMARY KEY,
  player_id   TEXT NOT NULL,
  cards       TEXT NOT NULL DEFAULT '[]',
  mt          INTEGER NOT NULL DEFAULT 0,
  reason      TEXT NOT NULL,
  trade_id    TEXT,
  created_at  INTEGER NOT NULL,
  claimed_at  INTEGER
);
CREATE INDEX idx_deliveries_player ON deliveries (player_id, claimed_at);

-- Simple per-IP limit on new player sign-ups (IP stored hashed).
CREATE TABLE signups (
  ip_hash    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_signups_ip ON signups (ip_hash, created_at);
