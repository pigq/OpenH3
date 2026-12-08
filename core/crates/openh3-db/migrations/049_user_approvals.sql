-- Authorizations bind to the approving principal. Unlike workspace content they
-- must never be adopted into a different account at first external login.
CREATE TABLE IF NOT EXISTS user_approvals (
    id TEXT PRIMARY KEY NOT NULL,
    principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (principal_id, scope)
);

CREATE TABLE IF NOT EXISTS approval_decisions (
    principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    backend TEXT NOT NULL,
    request_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
    scope TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (principal_id, conversation_id, backend, request_key),
    CHECK (allowed = 1 OR scope IS NULL),
    FOREIGN KEY (principal_id, scope) REFERENCES user_approvals(principal_id, scope) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_approval_decisions_conversation ON approval_decisions(conversation_id);
CREATE INDEX IF NOT EXISTS idx_approval_decisions_grant ON approval_decisions(principal_id, scope);
