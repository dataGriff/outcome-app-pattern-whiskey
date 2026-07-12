-- Operational store for the whiskey domain (D1/SQLite). IDs and timestamps are
-- app-supplied: D1 batch statements cannot read each other's results, so the
-- request handler is the one clock both rows share.

-- The shared catalogue: readable by every authenticated caller, writable only
-- by admins (the ADMIN_EMAILS allowlist — enforced in the API, not here).
CREATE TABLE IF NOT EXISTS whiskeys (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    distillery  TEXT NOT NULL,
    region      TEXT,
    type        TEXT NOT NULL,
    abv         REAL,
    age_years   INTEGER,
    description TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS whiskeys_created_idx
    ON whiskeys (created_at DESC);

-- Reviews: shared reads, owner-scoped writes. Each row is owned by a user
-- (the Cloudflare Access `sub` claim) and every write is scoped
-- WHERE whiskey_id = ? AND user_id = ?; the UNIQUE pair is the one-review-
-- per-user-per-whiskey rule (the PUT upsert), which keeps averages honest.
CREATE TABLE IF NOT EXISTS reviews (
    id         TEXT PRIMARY KEY,
    whiskey_id TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    rating     INTEGER NOT NULL,
    notes      TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (whiskey_id, user_id)
);

CREATE INDEX IF NOT EXISTS reviews_whiskey_idx
    ON reviews (whiskey_id, created_at DESC);

CREATE INDEX IF NOT EXISTS reviews_user_idx
    ON reviews (user_id, created_at DESC);

-- Transactional outbox: written in the same atomic batch as the mutation
-- above, drained to the events queue by the relay. This is what removes the
-- dual-write.
CREATE TABLE IF NOT EXISTS outbox (
    id           TEXT PRIMARY KEY,
    subject      TEXT NOT NULL,
    payload      TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    published_at TEXT
);

CREATE INDEX IF NOT EXISTS outbox_unpublished_idx
    ON outbox (created_at)
    WHERE published_at IS NULL;
