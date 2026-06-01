-- AgentVault POC schema
-- Single SQLite database, default location ~/.agentvault/vault.db

CREATE TABLE IF NOT EXISTS integrations (
  id            TEXT PRIMARY KEY,            -- e.g. "github_myrepo", "mock"
  name          TEXT NOT NULL,
  executor      TEXT NOT NULL,               -- which proxy executor handles this: "github" | "mock"
  config        TEXT,                        -- JSON: non-secret executor config (e.g. {"owner":"x","repo":"y"})
  login         TEXT,                        -- non-secret login/username/email, shown in the UI list
  permissions   TEXT,                        -- JSON: high-level UI permission settings (compiled into policy_rules)
  default_rule  TEXT NOT NULL DEFAULT 'deny',-- allow | deny | require_approval
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS credentials (
  id              TEXT PRIMARY KEY,
  integration_id  TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  cred_type       TEXT NOT NULL,             -- api_key | oauth_token | bearer_token | username_password | custom
  encrypted_value BLOB NOT NULL,             -- AES-256-GCM ciphertext of JSON
  iv              BLOB NOT NULL,             -- 12-byte nonce
  auth_tag        BLOB NOT NULL,             -- 16-byte GCM auth tag
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_used_at    DATETIME
);

CREATE TABLE IF NOT EXISTS policy_rules (
  id               TEXT PRIMARY KEY,
  integration_id   TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  priority         INTEGER NOT NULL,         -- lower = evaluated first
  action_pattern   TEXT NOT NULL,            -- glob, e.g. "edit_*", "read_file", "*"
  resource_pattern TEXT,                     -- glob, e.g. "*.env", ".env*"; null = any
  condition_expr   TEXT,                     -- JSON condition; null = always
  decision         TEXT NOT NULL,            -- allow | deny | require_approval
  description      TEXT,
  created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS agents (
  id          TEXT PRIMARY KEY,              -- "ag_xx...".
  secret_hash TEXT NOT NULL,                 -- sha256 of agent secret
  name        TEXT NOT NULL,
  description TEXT,
  revoked     INTEGER NOT NULL DEFAULT 0,
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_seen   DATETIME
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id              TEXT PRIMARY KEY,          -- UUID
  agent_id        TEXT NOT NULL,
  integration_id  TEXT NOT NULL,
  action          TEXT NOT NULL,
  resource        TEXT,
  reason          TEXT,
  metadata        TEXT,                      -- JSON
  payload         TEXT,                      -- JSON: data needed to execute the action on approval
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | timeout
  decided_by      TEXT,                      -- 'policy' | 'human:<id>' | 'system'
  decided_at      DATETIME,
  human_note      TEXT,
  result          TEXT,                      -- JSON: cached executor result after execution
  executed        INTEGER NOT NULL DEFAULT 0,
  expires_at      DATETIME NOT NULL,
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp       DATETIME DEFAULT CURRENT_TIMESTAMP,
  agent_id        TEXT NOT NULL,
  integration_id  TEXT NOT NULL,
  action          TEXT NOT NULL,
  resource        TEXT,
  metadata        TEXT,
  decision        TEXT NOT NULL,             -- allow | deny | approved | timeout | error
  decided_by      TEXT NOT NULL,             -- policy | human:<id> | system
  request_id      TEXT,
  note            TEXT
);

CREATE INDEX IF NOT EXISTS idx_rules_integration ON policy_rules(integration_id, priority);
CREATE INDEX IF NOT EXISTS idx_audit_integration ON audit_log(integration_id);
CREATE INDEX IF NOT EXISTS idx_approval_status ON approval_requests(status);
