PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  tg_id INTEGER PRIMARY KEY,
  scan_count INTEGER NOT NULL DEFAULT 0,
  vip_tier TEXT,
  vip_expires_at INTEGER NOT NULL DEFAULT 0,
  ad_bonus_today INTEGER NOT NULL DEFAULT 0,
  ad_bonus_date TEXT NOT NULL DEFAULT '',
  ad_last_reward_at INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  chain TEXT NOT NULL,
  ca TEXT NOT NULL,
  pair_address TEXT NOT NULL,
  symbol TEXT NOT NULL,
  alert_type TEXT NOT NULL,
  target_high REAL NOT NULL,
  target_low REAL,
  status TEXT NOT NULL,
  cadence INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  send_attempts INTEGER NOT NULL DEFAULT 0,
  last_triggered_price REAL,
  fires_today INTEGER NOT NULL DEFAULT 0,
  fires_date TEXT NOT NULL DEFAULT '',
  miss_since INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS pending_actions (
  tg_id INTEGER PRIMARY KEY,
  action_type TEXT NOT NULL,
  chain TEXT NOT NULL,
  ca TEXT NOT NULL,
  pair_address TEXT NOT NULL,
  symbol TEXT NOT NULL,
  step TEXT NOT NULL,
  temp_low REAL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS token_cache (
  chain_ca TEXT PRIMARY KEY,
  security_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_intents (
  purchase_id TEXT PRIMARY KEY,
  tg_id INTEGER NOT NULL,
  tier TEXT NOT NULL,
  stars_amount INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payments (
  charge_id TEXT PRIMARY KEY,
  tg_id INTEGER NOT NULL,
  tier TEXT NOT NULL,
  stars_amount INTEGER NOT NULL,
  granted_days INTEGER NOT NULL,
  granted INTEGER NOT NULL DEFAULT 0,
  refunded_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS cron_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_alerts_eval ON alerts(cadence, chain, pair_address, id) WHERE status IN ('armed', 'triggered_waiting_deadband');
CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(tg_id);
CREATE INDEX IF NOT EXISTS idx_alerts_lease ON alerts(lease_until) WHERE status IN ('sending', 'delivery_unknown');
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_dedup ON alerts(tg_id, chain, ca, alert_type, target_high, IFNULL(target_low, 0));
CREATE INDEX IF NOT EXISTS idx_users_vip ON users(vip_expires_at) WHERE vip_tier IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_bonus ON users(ad_bonus_date) WHERE ad_bonus_today > 0;
CREATE INDEX IF NOT EXISTS idx_intents_exp ON purchase_intents(expires_at);
CREATE INDEX IF NOT EXISTS idx_cache_exp ON token_cache(fetched_at);
