-- Tabel Users untuk menyimpan data login
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    username TEXT UNIQUE, -- Username opsional tapi unik jika ada
    password_hash TEXT NOT NULL,
    token_version INTEGER DEFAULT 1,
    preferences TEXT, -- JSON string for user preferences (theme, etc.)
    entries_rev INTEGER NOT NULL DEFAULT 0, -- Monotonic revision for ETag invalidation
    created_at INTEGER DEFAULT (strftime('%s', 'now'))
);

-- Tabel Reset Tokens untuk Lupa Password
CREATE TABLE IF NOT EXISTS reset_tokens (
    email TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

-- Tabel Refresh Tokens untuk rotasi, pencabutan, dan deteksi reuse
CREATE TABLE IF NOT EXISTS refresh_tokens (
    jti TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    replaced_by TEXT,
    created_at INTEGER DEFAULT (strftime('%s', 'now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires_at ON refresh_tokens(expires_at);

-- Tabel Entries (Catatan Jurnal)
-- Disinkronkan dengan ID dari pengguna
CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY, -- Menggunakan ID UUID/String dari frontend agar konsisten
    user_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    amount REAL DEFAULT 0,
    reason TEXT,
    highlight BOOLEAN DEFAULT 0,
    pinned BOOLEAN DEFAULT 0,
    has_image BOOLEAN DEFAULT 0,
    image_data TEXT, -- Base64 string for cloud storage
    timestamp INTEGER,
    last_synced INTEGER DEFAULT (strftime('%s', 'now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Indeks Performa Query
CREATE INDEX IF NOT EXISTS idx_entries_user_id ON entries(user_id);
CREATE INDEX IF NOT EXISTS idx_entries_date ON entries(date);

