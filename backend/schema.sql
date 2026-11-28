
CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    name TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0
        CHECK(email_verified IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active', 'suspended')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS websites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    subdomain TEXT NOT NULL COLLATE NOCASE UNIQUE,
    visibility TEXT NOT NULL DEFAULT 'public'
        CHECK(visibility IN ('public', 'private')),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active', 'suspended')),
    current_version_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_renamed_at TEXT,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY(current_version_id)
        REFERENCES website_versions(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS website_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    website_id INTEGER NOT NULL,
    version_number INTEGER NOT NULL,
    storage_bytes INTEGER NOT NULL DEFAULT 0
        CHECK(storage_bytes >= 0),
    release_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(website_id, version_number),
    FOREIGN KEY(website_id) REFERENCES websites(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS reserved_subdomains (
    subdomain TEXT PRIMARY KEY COLLATE NOCASE,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_websites_user_id
ON websites(user_id);

CREATE INDEX IF NOT EXISTS idx_website_versions_website_id
ON website_versions(website_id);

CREATE INDEX IF NOT EXISTS idx_websites_status
ON websites(status);

INSERT OR IGNORE INTO schema_version (version)
VALUES (1);
