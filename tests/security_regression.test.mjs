import worker from '../backend/worker.js';
import assert from 'node:assert/strict';

globalThis.rateLimiter = new Map();
globalThis.rateLimiterLastCleanup = Date.now();

class MockD1Database {
    constructor() {
        this.users = [];
        this.entries = [];
        this.refreshTokens = [];
        this.lastId = 0;
        this.clock = 1700000000000;
    }
    prepare(query) {
        return new MockStatement(this, query);
    }
    async batch(stmts) {
        // D1 batches are transactional; mirror rollback-on-error for regression tests.
        const snapshot = {
            users: this.users.map(u => ({ ...u })),
            entries: this.entries.map(e => ({ ...e })),
            refreshTokens: this.refreshTokens.map(t => ({ ...t })),
            lastId: this.lastId,
            clock: this.clock
        };
        const results = [];
        try {
            for (const stmt of stmts) results.push(await stmt.run());
            return results;
        } catch (err) {
            this.users = snapshot.users;
            this.entries = snapshot.entries;
            this.refreshTokens = snapshot.refreshTokens;
            this.lastId = snapshot.lastId;
            this.clock = snapshot.clock;
            throw err;
        }
    }
    _execute(sql, bindings, mode) {
        const lowerSql = sql.toLowerCase().trim().replace(/\s+/g, ' ');

        if (lowerSql.startsWith('insert into users')) {
            const [email, username, password_hash] = bindings;
            if (this.users.find(u => u.username === username)) throw new Error('UNIQUE constraint failed: users.username');
            if (this.users.find(u => u.email === email)) throw new Error('UNIQUE constraint failed: users.email');
            const id = ++this.lastId;
            const newUser = { id, email, username, password_hash, token_version: 1, preferences: null, entries_rev: 0 };
            this.users.push(newUser);
            return { meta: { last_row_id: id } };
        }

        if (lowerSql.startsWith('select') && lowerSql.includes('from users')) {
            let user = null;
            if (lowerSql.includes('where id =')) {
                user = this.users.find(u => u.id === bindings[0]);
            } else if (lowerSql.includes('where email =')) {
                user = this.users.find(u => u.email === bindings[0]);
            } else if (lowerSql.includes('where username =')) {
                user = this.users.find(u => u.username === bindings[0]);
            }
            if (mode === 'first') return user || null;
            return { results: [user].filter(Boolean) };
        }

        if (lowerSql.startsWith('update users')) {
            const id = bindings[bindings.length - 1];
            const user = this.users.find(u => u.id === id);
            if (user) {
                if (lowerSql.includes('entries_rev')) user.entries_rev = (user.entries_rev || 0) + 1;
                if (lowerSql.includes('token_version')) user.token_version = (user.token_version || 1) + 1;
                if (lowerSql.includes('password_hash')) user.password_hash = bindings[0];
                if (lowerSql.includes('json_patch')) {
                    let base = {};
                    try {
                        const parsed = user.preferences ? JSON.parse(user.preferences) : {};
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
                    } catch { base = {}; }
                    const patch = JSON.parse(bindings[0]);
                    user.preferences = JSON.stringify({ ...base, ...patch });
                }
            }
            return { meta: { changes: user ? 1 : 0 } };
        }

        if (lowerSql.startsWith('delete from refresh_tokens')) {
            const cutoff = bindings[0];
            const initialLen = this.refreshTokens.length;
            this.refreshTokens = this.refreshTokens.filter(t => typeof t.expires_at !== 'number' || t.expires_at > cutoff);
            return { meta: { changes: initialLen - this.refreshTokens.length } };
        }

        if (lowerSql.startsWith('insert into refresh_tokens')) {
            if (lowerSql.includes('where exists')) {
                const [jti, user_id, token_hash, expires_at, checkJti, checkReplacedBy] = bindings;
                const consumed = this.refreshTokens.find(t =>
                    t.jti === checkJti && t.revoked === 1 && t.replaced_by === checkReplacedBy
                );
                if (!consumed) return { meta: { changes: 0 } };
                this.refreshTokens.push({ jti, user_id, token_hash, expires_at, revoked: 0, replaced_by: null });
                return { meta: { changes: 1 } };
            }
            const [jti, user_id, token_hash, expires_at] = bindings;
            this.refreshTokens.push({ jti, user_id, token_hash, expires_at, revoked: 0, replaced_by: null });
            return { meta: { changes: 1 } };
        }

        if (lowerSql.startsWith('select') && lowerSql.includes('from refresh_tokens')) {
            const row = this.refreshTokens.find(t => t.jti === bindings[0]) || null;
            return mode === 'first' ? row : { results: row ? [row] : [] };
        }

        if (lowerSql.startsWith('update refresh_tokens')) {
            if (lowerSql.includes('where jti =')) {
                let row;
                if (lowerSql.includes('replaced_by = ?')) {
                    const [newJti, oldJti] = bindings;
                    row = this.refreshTokens.find(t => t.jti === oldJti && !t.revoked);
                    if (row) row.replaced_by = newJti;
                } else {
                    row = this.refreshTokens.find(t => t.jti === bindings[0] && !t.revoked);
                }
                if (!row) return { meta: { changes: 0 } };
                row.revoked = 1;
                return { meta: { changes: 1 } };
            }
            if (lowerSql.includes('where user_id =')) {
                const userId = bindings[0];
                let changes = 0;
                for (const row of this.refreshTokens) {
                    if (row.user_id === userId && !row.revoked) {
                        row.revoked = 1;
                        changes++;
                    }
                }
                return { meta: { changes } };
            }
            return { meta: { changes: 0 } };
        }

        if (lowerSql.startsWith('insert or ignore into entries')) {
            const [id, user_id, date, title, type, amount, reason, highlight, pinned, has_image, image_data, timestamp] = bindings;
            if (!this.entries.find(e => e.id === id)) {
                this.entries.push({
                    id, user_id, date, title, type, amount, reason,
                    highlight, pinned, has_image, image_data, timestamp,
                    last_synced: ++this.clock
                });
                return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
        }

        if (lowerSql.startsWith('select') && lowerSql.includes('from entries')) {
            if (lowerSql.includes('max(last_synced)')) {
                const userId = bindings[0];
                const userEntries = this.entries.filter(e => e.user_id === userId);
                const latestSync = userEntries.reduce((max, e) => Math.max(max, e.last_synced || 0), 0);
                const stat = { latest_sync: latestSync, total: userEntries.length };
                return mode === 'first' ? stat : { results: [stat] };
            }
            let results = this.entries;
            if (bindings.length === 2) {
                results = results.filter(e => e.id === bindings[0] && e.user_id === bindings[1]);
            } else if (bindings.length === 1) {
                results = results.filter(e => e.user_id === bindings[0]);
            }
            if (mode === 'first') return results[0] || null;
            return { results };
        }

        if (lowerSql.startsWith('update entries')) {
            const userId = bindings[bindings.length - 1];
            const id = bindings[bindings.length - 2];
            const entry = this.entries.find(e => e.id === id && e.user_id === userId);
            if (entry) {
                entry.date = bindings[0];
                entry.title = bindings[1];
                entry.type = bindings[2];
                entry.amount = bindings[3];
                entry.reason = bindings[4];
                entry.highlight = bindings[5];
                entry.pinned = bindings[6];
                if (lowerSql.includes('image_data=?')) {
                    // Update-with-image: highlight, pinned, has_image, image_data, timestamp
                    entry.has_image = bindings[7];
                    entry.image_data = bindings[8];
                    entry.timestamp = bindings[9];
                } else {
                    // Metadata-only update: highlight, pinned, timestamp; has_image derived from stored image_data
                    entry.timestamp = bindings[7];
                    entry.has_image = entry.image_data ? 1 : 0;
                }
                entry.last_synced = ++this.clock;
            }
            return { meta: { changes: entry ? 1 : 0 } };
        }

        if (lowerSql.startsWith('delete from entries')) {
            const initialLen = this.entries.length;
            if (lowerSql.includes('where id =')) {
                this.entries = this.entries.filter(e => !(e.id === bindings[0] && e.user_id === bindings[1]));
            } else if (lowerSql.includes('where user_id =')) {
                this.entries = this.entries.filter(e => e.user_id !== bindings[0]);
            }
            return { meta: { changes: initialLen - this.entries.length } };
        }

        return { meta: { changes: 0 } };
    }
}

class MockStatement {
    constructor(db, sql, bindings = []) {
        this.db = db;
        this.sql = sql;
        this.bindings = bindings;
    }
    bind(...args) {
        return new MockStatement(this.db, this.sql, args);
    }
    async first() { return this.db._execute(this.sql, this.bindings, 'first'); }
    async all() { return this.db._execute(this.sql, this.bindings, 'all'); }
    async run() { return this.db._execute(this.sql, this.bindings, 'run'); }
}

function makeEnv(assetsOverride = null) {
    return {
        DB: new MockD1Database(),
        JWT_SECRET: 'regression-secret-key-123',
        ALLOWED_ORIGIN: 'https://qa.journalfinance.com',
        ASSETS: assetsOverride || {
            fetch: async (req) => {
                if (req.url.endsWith('404.html')) return new Response('Not found page', { status: 200 });
                return new Response('asset', { status: 200, headers: { 'Content-Type': 'text/plain' } });
            }
        }
    };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
let ipCounter = 10;
const nextIp = () => `10.0.0.${++ipCounter}`;

function req(method, path, body = null, headers = {}) {
    return new Request(`http://localhost${path}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': nextIp(),
            ...headers
        },
        body: body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body))
    });
}

async function registerAndLogin(env, email, username) {
    const password = 'StrongPass123';
    const ip = nextIp();
    const reg = await worker.fetch(req('POST', '/api/auth/register', { email, username, password }, { 'CF-Connecting-IP': ip }), env, ctx);
    assert.equal(reg.status, 200, 'register should succeed');
    const login = await worker.fetch(req('POST', '/api/auth/login', { email, password }, { 'CF-Connecting-IP': ip }), env, ctx);
    assert.equal(login.status, 200, 'login should succeed');
    const data = await login.json();
    return { token: data.accessToken, refreshToken: data.refreshToken, userId: data.user.id };
}

async function test(name, fn) {
    process.stdout.write(`Testing: ${name} ... `);
    await fn();
    console.log('✅ PASS');
}

async function run() {
    if (globalThis.rateLimiter) globalThis.rateLimiter.clear();
    if (globalThis.authRateLimiter) globalThis.authRateLimiter.clear();

    await test('Static assets do not consume API rate limit', async () => {
        const env = makeEnv();
        if (globalThis.rateLimiter) globalThis.rateLimiter.clear();
        const ip = '9.9.9.9';
        for (let i = 0; i < 120; i++) {
            const res = await worker.fetch(req('GET', '/favicon.png', null, { 'CF-Connecting-IP': ip }), env, ctx);
            assert.equal(res.status, 200);
        }
        const health = await worker.fetch(req('GET', '/api/health', null, { 'CF-Connecting-IP': ip }), env, ctx);
        assert.equal(health.status, 200, 'static asset burst must not exhaust API quota');

        let blocked = false;
        for (let i = 0; i < 105; i++) {
            const res = await worker.fetch(req('GET', '/api/health', null, { 'CF-Connecting-IP': ip }), env, ctx);
            if (res.status === 429) { blocked = true; break; }
        }
        assert.ok(blocked, 'API burst must still be rate limited');
    });

    await test('CORS preflight allows ETag sync headers', async () => {
        const env = makeEnv();
        const res = await worker.fetch(new Request('http://localhost/api/entries', {
            method: 'OPTIONS',
            headers: { Origin: 'https://qa.journalfinance.com' }
        }), env, ctx);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://qa.journalfinance.com');
        assert.match(res.headers.get('Access-Control-Allow-Headers') || '', /If-None-Match/);
        assert.match(res.headers.get('Access-Control-Expose-Headers') || '', /ETag/);

        // GitHub Pages frontend must be an allowed origin (was causing "Failed to fetch").
        const pages = await worker.fetch(new Request('http://localhost/api/entries', {
            method: 'OPTIONS',
            headers: { Origin: 'https://yuukinaesa.github.io' }
        }), env, ctx);
        assert.equal(pages.status, 200);
        assert.equal(pages.headers.get('Access-Control-Allow-Origin'), 'https://yuukinaesa.github.io');
    });

    await test('ETag 304 response includes ETag and succeeds cross-origin', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'etag@example.com', 'etaguser');
        const list = await worker.fetch(req('GET', '/api/entries', null, {
            Authorization: `Bearer ${token}`,
            Origin: 'https://qa.journalfinance.com'
        }), env, ctx);
        assert.equal(list.status, 200);
        const etag = list.headers.get('ETag');
        assert.ok(etag);
        const notModified = await worker.fetch(req('GET', '/api/entries', null, {
            Authorization: `Bearer ${token}`,
            'If-None-Match': etag
        }), env, ctx);
        assert.equal(notModified.status, 304);
        assert.equal(notModified.headers.get('ETag'), etag);
    });

    await test('Null/array/malformed JSON payloads return 4xx (never 500)', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'json@example.com', 'jsonuser');

        const loginNull = await worker.fetch(req('POST', '/api/auth/login', 'null'), env, ctx);
        assert.equal(loginNull.status, 401);

        const regNull = await worker.fetch(req('POST', '/api/auth/register', 'null'), env, ctx);
        assert.equal(regNull.status, 400);

        const entryNull = await worker.fetch(req('POST', '/api/entries', 'null', { Authorization: `Bearer ${token}` }), env, ctx);
        assert.equal(entryNull.status, 400);

        const syncNull = await worker.fetch(req('POST', '/api/data/sync', 'null', { Authorization: `Bearer ${token}` }), env, ctx);
        assert.equal(syncNull.status, 400);

        const prefArray = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: [1, 2] }, { Authorization: `Bearer ${token}` }), env, ctx);
        assert.equal(prefArray.status, 400);

        const malformed = await worker.fetch(req('POST', '/api/auth/login', '{bad json'), env, ctx);
        assert.equal(malformed.status, 400);
        assert.equal((await malformed.json()).error, 'Malformed JSON payload');
    });

    await test('Bulk sync skips impossible dates and nested garbage', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'sync@example.com', 'syncuser');
        const payload = {
            entries: [
                null,
                'not-an-object',
                { id: 'bad_date', date: '2026-02-31', title: 'Bad', type: 'saham', amount: 10, timestamp: Date.now() },
                { id: 'good_1', date: '2026-02-28', title: 'Valid', type: 'saham', amount: 100, timestamp: Date.now() }
            ]
        };
        const res = await worker.fetch(req('POST', '/api/data/sync', payload, { Authorization: `Bearer ${token}` }), env, ctx);
        assert.equal(res.status, 200);
        assert.ok(env.DB.entries.find(e => e.id === 'good_1'));
        assert.equal(env.DB.entries.find(e => e.id === 'bad_date'), undefined);
    });

    await test('JWT signing handles UTF-8 and rejects missing expiration', async () => {
        const secret = 'jwt-utf8-secret';
        const token = await worker.signToken({ id: 1, email: 'üser@example.com', username: 'user', v: 1 }, secret, 'access');
        const payload = await worker.verifyToken(token, secret);
        assert.equal(payload.email, 'üser@example.com');

        // Hand-craft a correctly signed token WITHOUT exp
        const header = worker.base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
        const body = worker.base64UrlEncode(JSON.stringify({ id: 1, email: 'a@b.com' }));
        const signature = await worker.hmacSha256(`${header}.${body}`, secret);
        await assert.rejects(() => worker.verifyToken(`${header}.${body}.${signature}`, secret), /Invalid token expiration/);

        // Hand-craft alg:none token
        const noneHeader = worker.base64UrlEncode(JSON.stringify({ alg: 'none', typ: 'JWT' }));
        await assert.rejects(() => worker.verifyToken(`${noneHeader}.${body}.${signature}`, secret), /Invalid token header/);
    });

    await test('Malformed stored password hashes fail closed', async () => {
        const validSalt = 'a'.repeat(32);
        const validHash = 'b'.repeat(64);
        const cases = [
            'pbkdf2$abc$zz$zz',
            'pbkdf2$100$nothex$nothex',
            `pbkdf2$100$${validSalt}`,
            `pbkdf2$100abc$${validSalt}$${validHash}`,
            '',
            null,
            undefined
        ];
        for (const hash of cases) {
            assert.equal(await worker.verifyPassword('password123', hash), false);
        }
    });

    await test('Legacy SHA-256 password logs in and upgrades to PBKDF2', async () => {
        const env = makeEnv();
        const password = 'LegacyPass123';
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
        const legacyHash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
        env.DB.users.push({
            id: ++env.DB.lastId,
            email: 'legacy@example.com',
            username: 'legacyuser',
            password_hash: legacyHash,
            token_version: 1,
            preferences: null
        });

        // Wrong password must still fail on legacy path
        const bad = await worker.fetch(req('POST', '/api/auth/login', {
            email: 'legacy@example.com',
            password: 'WrongLegacy123'
        }), env, ctx);
        assert.equal(bad.status, 401);

        const good = await worker.fetch(req('POST', '/api/auth/login', {
            email: 'legacy@example.com',
            password
        }), env, ctx);
        assert.equal(good.status, 200);
        const stored = env.DB.users.find(u => u.email === 'legacy@example.com');
        assert.ok(stored.password_hash.startsWith('pbkdf2$'), 'legacy hash must upgrade to PBKDF2');
    });

    await test('Corrupted stored preferences degrade to empty object', async () => {
        const env = makeEnv();
        const { token, userId } = await registerAndLogin(env, 'corruptprefs@example.com', 'corruptuser');
        const user = env.DB.users.find(u => u.id === userId);
        user.preferences = '{not valid json';
        const res = await worker.fetch(req('GET', '/api/user/preferences', null, {
            Authorization: `Bearer ${token}`
        }), env, ctx);
        assert.equal(res.status, 200);
        assert.deepEqual((await res.json()).preferences, {});
    });

    await test('ETag changes when an entry is updated', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'etagwrite@example.com', 'etagwriteuser');
        const auth = { Authorization: `Bearer ${token}` };
        const baseEntry = { id: 'etag_entry_1', date: '2026-06-01', type: 'saham', amount: 0, title: 'Versi 1', reason: '', highlight: false, pinned: false, timestamp: Date.now() };

        const create = await worker.fetch(req('POST', '/api/entries', baseEntry, auth), env, ctx);
        assert.equal(create.status, 200);

        const first = await worker.fetch(req('GET', '/api/entries', null, auth), env, ctx);
        assert.equal(first.status, 200);
        const firstEtag = first.headers.get('ETag');
        assert.ok(firstEtag);

        const update = await worker.fetch(req('POST', '/api/entries', { ...baseEntry, title: 'Versi 2' }, auth), env, ctx);
        assert.equal(update.status, 200);

        const second = await worker.fetch(req('GET', '/api/entries', null, {
            ...auth,
            'If-None-Match': firstEtag
        }), env, ctx);
        assert.equal(second.status, 200, 'stale ETag must not produce 304 after write');
        const secondEtag = second.headers.get('ETag');
        assert.ok(secondEtag);
        assert.notEqual(secondEtag, firstEtag);
        const body = await second.json();
        assert.equal(body.data.find(e => e.id === 'etag_entry_1').title, 'Versi 2');
    });

    await test('Duplicate username registration reports username conflict', async () => {
        const env = makeEnv();
        await registerAndLogin(env, 'first@example.com', 'sameuser');
        const res = await worker.fetch(req('POST', '/api/auth/register', {
            email: 'second@example.com',
            username: 'sameuser',
            password: 'StrongPass123'
        }), env, ctx);
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error, 'Username already taken');
    });

    await test('Base64 image validation checks the entire payload', async () => {
        assert.equal(worker.isValidBase64Image('data:image/png;base64,' + btoa('hello')), true);
        assert.equal(worker.isValidBase64Image('data:image/jpeg;base64,' + btoa('hello world')), true);
        // Garbage in the middle (previously only first/last chars were checked)
        assert.equal(worker.isValidBase64Image('data:image/png;base64,AAAA$AAA'), false);
        assert.equal(worker.isValidBase64Image('data:image/png;base64,AAA AAAA'), false);
        // Data after padding
        assert.equal(worker.isValidBase64Image('data:image/png;base64,AA==AAAA'), false);
        // Too much padding
        assert.equal(worker.isValidBase64Image('data:image/png;base64,AAAA===='), false);
        // Invalid length
        assert.equal(worker.isValidBase64Image('data:image/png;base64,AAAAA'), false);
        // Unsupported mime prefix
        assert.equal(worker.isValidBase64Image('data:image/svg+xml;base64,AAAA'), false);
    });

    await test('Entry image flag stays consistent with image data', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'img@example.com', 'imguser');
        const auth = { Authorization: `Bearer ${token}` };
        const baseEntry = { id: 'img_entry_1', date: '2026-05-01', type: 'saham', amount: 0, title: 'Foto', reason: '', highlight: false, pinned: false, timestamp: Date.now() };

        // Phantom flag: hasImage=true with no image data -> server must store has_image=0
        const phantom = await worker.fetch(req('POST', '/api/entries', {
            ...baseEntry,
            id: 'img_entry_phantom',
            hasImage: true
        }, auth), env, ctx);
        assert.equal(phantom.status, 200);
        const phantomStored = env.DB.entries.find(e => e.id === 'img_entry_phantom');
        assert.equal(phantomStored.has_image, 0);
        assert.equal(phantomStored.image_data, null);

        // Provide image data while claiming hasImage=false -> server must store has_image=1
        const create = await worker.fetch(req('POST', '/api/entries', {
            ...baseEntry,
            hasImage: false,
            imageData: 'data:image/png;base64,' + btoa('hello')
        }, auth), env, ctx);
        assert.equal(create.status, 200);
        let stored = env.DB.entries.find(e => e.id === 'img_entry_1');
        assert.equal(stored.has_image, 1);
        assert.ok(stored.image_data);

        // Explicitly clear image with stale hasImage=true -> server must store has_image=0 and null data
        const clear = await worker.fetch(req('POST', '/api/entries', {
            ...baseEntry,
            hasImage: true,
            imageData: null
        }, auth), env, ctx);
        assert.equal(clear.status, 200);
        stored = env.DB.entries.find(e => e.id === 'img_entry_1');
        assert.equal(stored.has_image, 0);
        assert.equal(stored.image_data, null);
    });

    await test('Preferences reject invalid JSON before writing', async () => {
        const env = makeEnv();
        const { token, userId } = await registerAndLogin(env, 'prefs@example.com', 'prefsuser');
        const auth = { Authorization: `Bearer ${token}` };
        const userBefore = env.DB.users.find(u => u.id === userId);

        // Malformed string must be rejected and must not overwrite stored preferences
        const badString = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: '{bad json' }, auth), env, ctx);
        assert.equal(badString.status, 400);
        assert.equal(userBefore.preferences, null);
        const getAfterBad = await worker.fetch(req('GET', '/api/user/preferences', null, auth), env, ctx);
        assert.equal(getAfterBad.status, 200);
        assert.deepEqual((await getAfterBad.json()).preferences, {});

        // JSON primitive is not a preferences object
        const primitive = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: '123' }, auth), env, ctx);
        assert.equal(primitive.status, 400);
        assert.equal(userBefore.preferences, null);

        // Valid object persists and round-trips
        const good = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: { theme: 'dark', excludedTxts: ['a'] } }, auth), env, ctx);
        assert.equal(good.status, 200);
        assert.deepEqual((await good.json()).preferences, { theme: 'dark', excludedTxts: ['a'] });
        const getGood = await worker.fetch(req('GET', '/api/user/preferences', null, auth), env, ctx);
        assert.deepEqual((await getGood.json()).preferences, { theme: 'dark', excludedTxts: ['a'] });
    });

    await test('Preferences merge per key across devices (no lost updates)', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'multidevice@example.com', 'multidevice');
        const auth = { Authorization: `Bearer ${token}` };

        // Device A changes theme
        const a = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: { theme: 'dark' } }, auth), env, ctx);
        assert.equal(a.status, 200);
        assert.deepEqual((await a.json()).preferences, { theme: 'dark' });

        // Device B only sends its own changed key (excludedExports)
        const b = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: { excludedExports: ['entry_1'] } }, auth), env, ctx);
        assert.equal(b.status, 200);
        const merged = (await b.json()).preferences;
        assert.deepEqual(merged, { theme: 'dark', excludedExports: ['entry_1'] });

        // Device A later changes another key; earlier keys stay intact
        const c = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: { excludedTxts: ['entry_2'] } }, auth), env, ctx);
        assert.equal(c.status, 200);
        assert.deepEqual((await c.json()).preferences, {
            theme: 'dark',
            excludedExports: ['entry_1'],
            excludedTxts: ['entry_2']
        });
        const get = await worker.fetch(req('GET', '/api/user/preferences', null, auth), env, ctx);
        assert.deepEqual((await get.json()).preferences, {
            theme: 'dark',
            excludedExports: ['entry_1'],
            excludedTxts: ['entry_2']
        });
    });

    await test('Refresh token rotation detects reuse and revokes session family', async () => {
        const env = makeEnv();
        const { refreshToken, token } = await registerAndLogin(env, 'rotation@example.com', 'rotationuser');

        // Normal rotation succeeds and returns a new refresh token
        const first = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        assert.equal(first.status, 200);
        const rotated = await first.json();
        assert.ok(rotated.refreshToken);
        assert.notEqual(rotated.refreshToken, refreshToken);
        assert.equal(env.DB.refreshTokens.filter(t => !t.revoked).length, 1);

        // Old access token still valid until token version changes
        const beforeReuse = await worker.fetch(req('GET', '/api/entries', null, { Authorization: `Bearer ${rotated.accessToken}` }), env, ctx);
        assert.equal(beforeReuse.status, 200);

        // Reusing the old token is rejected and kills the whole session family
        const reuse = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        assert.equal(reuse.status, 401);
        assert.equal(env.DB.refreshTokens.filter(t => !t.revoked).length, 0);
        assert.equal(env.DB.users.find(u => u.email === 'rotation@example.com').token_version, 2);

        // Newly rotated refresh token and access token are now invalidated
        const afterReuseRefresh = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken: rotated.refreshToken }), env, ctx);
        assert.equal(afterReuseRefresh.status, 401);
        const afterReuseAccess = await worker.fetch(req('GET', '/api/entries', null, { Authorization: `Bearer ${rotated.accessToken}` }), env, ctx);
        assert.equal(afterReuseAccess.status, 401);

        // Original pre-rotation token is also invalid
        const oldAccess = await worker.fetch(req('GET', '/api/entries', null, { Authorization: `Bearer ${token}` }), env, ctx);
        assert.equal(oldAccess.status, 401);
    });

    await test('Bulk sync derives has_image from actual image data', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'syncimg@example.com', 'syncimguser');
        const auth = { Authorization: `Bearer ${token}` };
        const now = Date.now();

        const first = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [
                { id: 'sync_phantom', date: '2026-01-01', title: 'Phantom', type: 'saham', amount: 0, hasImage: true, timestamp: now },
                { id: 'sync_with_img', date: '2026-01-02', title: 'With Image', type: 'saham', amount: 0, hasImage: false, imageData: 'data:image/png;base64,' + btoa('hello'), timestamp: now }
            ]
        }, auth), env, ctx);
        assert.equal(first.status, 200);

        let phantom = env.DB.entries.find(e => e.id === 'sync_phantom');
        let withImg = env.DB.entries.find(e => e.id === 'sync_with_img');
        assert.equal(phantom.has_image, 0);
        assert.equal(phantom.image_data, null);
        assert.equal(withImg.has_image, 1);
        assert.ok(withImg.image_data);

        // Metadata-only update must preserve image_data and keep coherent has_image
        const second = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [
                { id: 'sync_phantom', date: '2026-01-03', title: 'Phantom Updated', type: 'saham', amount: 0, hasImage: true, timestamp: now + 1 },
                { id: 'sync_with_img', date: '2026-01-04', title: 'Image Updated', type: 'saham', amount: 0, hasImage: false, timestamp: now + 2 }
            ]
        }, auth), env, ctx);
        assert.equal(second.status, 200);

        phantom = env.DB.entries.find(e => e.id === 'sync_phantom');
        withImg = env.DB.entries.find(e => e.id === 'sync_with_img');
        assert.equal(phantom.has_image, 0);
        assert.equal(phantom.title, 'Phantom Updated');
        assert.equal(withImg.has_image, 1, 'stored image must stay flagged after metadata-only sync');
        assert.ok(withImg.image_data, 'stored image_data must be preserved');
        assert.equal(withImg.title, 'Image Updated');
    });

    await test('Bulk sync clears image only on explicit null and preserves it on invalid payloads', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'syncnull@example.com', 'syncnulluser');
        const auth = { Authorization: `Bearer ${token}` };
        const now = Date.now();
        const img = 'data:image/png;base64,' + btoa('hello');

        const seed = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [
                { id: 'sync_clearable', date: '2026-01-01', title: 'Clearable', type: 'saham', amount: 0, imageData: img, timestamp: now },
                { id: 'sync_keepable', date: '2026-01-02', title: 'Keepable', type: 'saham', amount: 0, imageData: img, timestamp: now }
            ]
        }, auth), env, ctx);
        assert.equal(seed.status, 200);
        assert.equal(env.DB.entries.find(e => e.id === 'sync_clearable').has_image, 1);
        assert.equal(env.DB.entries.find(e => e.id === 'sync_keepable').has_image, 1);

        // Explicit null clears image data and flag while updating metadata.
        const clear = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [{ id: 'sync_clearable', date: '2026-01-03', title: 'Cleared', type: 'saham', amount: 0, imageData: null, timestamp: now + 1 }]
        }, auth), env, ctx);
        assert.equal(clear.status, 200);
        const clearable = env.DB.entries.find(e => e.id === 'sync_clearable');
        assert.equal(clearable.has_image, 0);
        assert.equal(clearable.image_data, null);
        assert.equal(clearable.title, 'Cleared');

        // Missing imageData preserves the stored image.
        const missing = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [{ id: 'sync_keepable', date: '2026-01-04', title: 'Kept Missing', type: 'saham', amount: 0, timestamp: now + 2 }]
        }, auth), env, ctx);
        assert.equal(missing.status, 200);
        let keepable = env.DB.entries.find(e => e.id === 'sync_keepable');
        assert.equal(keepable.has_image, 1);
        assert.ok(keepable.image_data);
        assert.equal(keepable.title, 'Kept Missing');

        // Invalid image payload is ignored and must not wipe the stored image.
        const invalid = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [{ id: 'sync_keepable', date: '2026-01-05', title: 'Kept Invalid', type: 'saham', amount: 0, imageData: 'not-an-image', timestamp: now + 3 }]
        }, auth), env, ctx);
        assert.equal(invalid.status, 200);
        keepable = env.DB.entries.find(e => e.id === 'sync_keepable');
        assert.equal(keepable.has_image, 1);
        assert.ok(keepable.image_data);
        assert.equal(keepable.title, 'Kept Invalid');
    });

    await test('Entry creation rejects IDs owned by another user without touching their data', async () => {
        const env = makeEnv();
        const owner = await registerAndLogin(env, 'idowner@example.com', 'idowner');
        const intruder = await registerAndLogin(env, 'idintruder@example.com', 'idintruder');
        const authOwner = { Authorization: `Bearer ${owner.token}` };
        const authIntruder = { Authorization: `Bearer ${intruder.token}` };

        const create = await worker.fetch(req('POST', '/api/entries', {
            id: 'shared_entry_id', date: '2026-02-01', title: 'Owner Title', type: 'saham', amount: 0, timestamp: Date.now()
        }, authOwner), env, ctx);
        assert.equal(create.status, 200);

        // Owner can still update their own entry.
        const ownUpdate = await worker.fetch(req('POST', '/api/entries', {
            id: 'shared_entry_id', date: '2026-02-02', title: 'Owner Updated', type: 'saham', amount: 0, timestamp: Date.now()
        }, authOwner), env, ctx);
        assert.equal(ownUpdate.status, 200);

        // Another user cannot hijack the ID or alter the owner's row.
        const hijack = await worker.fetch(req('POST', '/api/entries', {
            id: 'shared_entry_id', date: '2026-02-03', title: 'Hijacked', type: 'kripto', amount: 0, imageData: null, timestamp: Date.now()
        }, authIntruder), env, ctx);
        assert.equal(hijack.status, 409);
        const stored = env.DB.entries.find(e => e.id === 'shared_entry_id');
        assert.equal(stored.user_id, owner.userId);
        assert.equal(stored.title, 'Owner Updated');
        assert.equal(stored.date, '2026-02-02');
        assert.equal(stored.type, 'saham');

        const listOwner = await worker.fetch(req('GET', '/api/entries', null, authOwner), env, ctx);
        assert.equal((await listOwner.json()).data.length, 1);
        const listIntruder = await worker.fetch(req('GET', '/api/entries', null, authIntruder), env, ctx);
        assert.deepEqual((await listIntruder.json()).data, []);
    });

    await test('Refresh rejects deleted user and rotated tokens uniformly', async () => {
        const env = makeEnv();
        const { refreshToken, userId } = await registerAndLogin(env, 'deletedrefresh@example.com', 'deletedrefresh');
        const originalWarn = console.warn;
        const warnings = [];
        console.warn = (...args) => warnings.push(args.join(' '));

        // Missing user must return the same 401 contract as any invalid refresh token
        env.DB.users = env.DB.users.filter(u => u.id !== userId);
        const deletedRes = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        assert.equal(deletedRes.status, 401);
        assert.equal((await deletedRes.json()).error, 'Invalid or expired refresh token');

        // Malformed token must not leak internal parser details in logs
        const malformedRes = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken: 'not.a.jwt' }), env, ctx);
        assert.equal(malformedRes.status, 401);
        for (const line of warnings) {
            assert.ok(!line.includes('not.a.jwt'));
            assert.ok(!line.includes('Malformed'));
        }
        console.warn = originalWarn;
    });

    await test('Token version zero is treated as an invalid version, not legacy', async () => {
        const env = makeEnv();
        const { userId } = await registerAndLogin(env, 'vzero@example.com', 'vzerouser');
        const forged = await worker.signToken({
            id: userId, email: 'vzero@example.com', username: 'vzerouser', v: 0
        }, env.JWT_SECRET, 'access');
        const res = await worker.fetch(req('GET', '/api/entries', null, {
            Authorization: `Bearer ${forged}`
        }), env, ctx);
        assert.equal(res.status, 401);

        // logout-all rotates version and invalidates the refresh token
        const second = await registerAndLogin(env, 'rotate@example.com', 'rotateuser');
        const logoutAll = await worker.fetch(req('POST', '/api/auth/logout-all', null, {
            Authorization: `Bearer ${second.token}`
        }), env, ctx);
        assert.equal(logoutAll.status, 200);
        const rotated = await worker.fetch(req('POST', '/api/auth/refresh', {
            refreshToken: second.refreshToken
        }), env, ctx);
        assert.equal(rotated.status, 401);
    });

    await test('Static 404 fallback preserves 404 status', async () => {
        const env = makeEnv({
            fetch: async (request) => {
                const url = typeof request === 'string' ? request : (request.url || String(request));
                if (url.endsWith('404.html')) return new Response('Not found page', { status: 200 });
                return new Response('missing', { status: 404 });
            }
        });
        const res = await worker.fetch(req('GET', '/does-not-exist'), env, ctx);
        assert.equal(res.status, 404);
        assert.equal(await res.text(), 'Not found page');
    });

    await test('Refresh and preferences distinguish malformed JSON, DB errors, and auth errors', async () => {
        const env = makeEnv();
        const { token, refreshToken } = await registerAndLogin(env, 'errors@example.com', 'errorsuser');
        const auth = { Authorization: `Bearer ${token}` };

        // Malformed JSON payloads must be 400 with the standard error contract
        const badRefresh = await worker.fetch(req('POST', '/api/auth/refresh', '{bad json'), env, ctx);
        assert.equal(badRefresh.status, 400);
        assert.equal((await badRefresh.json()).error, 'Malformed JSON payload');

        const badPrefs = await worker.fetch(req('PUT', '/api/user/preferences', '{bad json', auth), env, ctx);
        assert.equal(badPrefs.status, 400);
        assert.equal((await badPrefs.json()).error, 'Malformed JSON payload');

        // Database outage during refresh must be a 500, not 401 (client would log out on 4xx)
        const originalExecute = env.DB._execute.bind(env.DB);
        env.DB._execute = (sql, bindings, mode) => {
            if (sql.toLowerCase().includes('refresh_tokens')) throw new Error('D1 unavailable');
            return originalExecute(sql, bindings, mode);
        };
        const originalError = console.error;
        console.error = () => {};
        const refreshOutage = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        assert.equal(refreshOutage.status, 500);
        assert.equal((await refreshOutage.json()).error, 'Internal Server Error');

        // Database outage during preferences update must be a 500, not a 400 validation error
        env.DB._execute = (sql, bindings, mode) => {
            if (sql.toLowerCase().includes('json_patch')) throw new Error('D1 unavailable');
            return originalExecute(sql, bindings, mode);
        };
        const prefsOutage = await worker.fetch(req('PUT', '/api/user/preferences', { preferences: { theme: 'dark' } }, auth), env, ctx);
        assert.equal(prefsOutage.status, 500);
        assert.equal((await prefsOutage.json()).error, 'Internal Server Error');
        env.DB._execute = originalExecute;
        console.error = originalError;

        // Invalid token remains a 401 auth error
        const invalidRefresh = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken: 'not.a.valid.token' }), env, ctx);
        assert.equal(invalidRefresh.status, 401);
    });

    await test('Expired refresh tokens are pruned on login and refresh', async () => {
        const env = makeEnv();
        const { refreshToken, userId } = await registerAndLogin(env, 'prune@example.com', 'pruneuser');
        const nowSec = Math.floor(Date.now() / 1000);

        env.DB.refreshTokens.push(
            { jti: 'expired-row', user_id: userId, token_hash: 'dead', expires_at: nowSec - 60, revoked: 1, replaced_by: null },
            { jti: 'future-row', user_id: userId, token_hash: 'live', expires_at: nowSec + 3600, revoked: 1, replaced_by: null }
        );

        const refresh = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        assert.equal(refresh.status, 200);
        assert.ok(!env.DB.refreshTokens.some(t => t.jti === 'expired-row'), 'expired token row should be pruned');
        assert.ok(env.DB.refreshTokens.some(t => t.jti === 'future-row'), 'unexpired token row must be kept');

        env.DB.refreshTokens.push(
            { jti: 'expired-row-2', user_id: userId, token_hash: 'dead2', expires_at: nowSec - 10, revoked: 1, replaced_by: null }
        );
        const login = await worker.fetch(req('POST', '/api/auth/login', { email: 'prune@example.com', password: 'StrongPass123' }), env, ctx);
        assert.equal(login.status, 200);
        assert.ok(!env.DB.refreshTokens.some(t => t.jti === 'expired-row-2'), 'login should prune expired token rows');
    });

    await test('Login returns null preferences for corrupted or non-object stored JSON', async () => {
        const env = makeEnv();
        await registerAndLogin(env, 'prefslogin@example.com', 'prefslogin');
        const user = env.DB.users.find(u => u.email === 'prefslogin@example.com');

        for (const raw of ['{corrupt', '[1,2,3]', '"just-a-string"', '42']) {
            user.preferences = raw;
            const res = await worker.fetch(req('POST', '/api/auth/login', { email: 'prefslogin@example.com', password: 'StrongPass123' }), env, ctx);
            assert.equal(res.status, 200);
            assert.equal((await res.json()).user.preferences, null, `preferences should be null for ${raw}`);
        }

        user.preferences = '{"theme":"dark"}';
        const valid = await worker.fetch(req('POST', '/api/auth/login', { email: 'prefslogin@example.com', password: 'StrongPass123' }), env, ctx);
        assert.equal(valid.status, 200);
        assert.deepEqual((await valid.json()).user.preferences, { theme: 'dark' });
    });

    await test('Worker 500 responses do not leak internal error details', async () => {
        const env = makeEnv({
            fetch: async () => { throw new Error('secret-internal-detail'); }
        });
        const res = await worker.fetch(req('GET', '/index.html'), env, ctx);
        assert.equal(res.status, 500);
        const text = await res.text();
        assert.ok(!text.includes('secret-internal-detail'));
    });

    await test('Refresh rotation is atomic when storing the replacement fails', async () => {
        const env = makeEnv();
        const { refreshToken } = await registerAndLogin(env, 'atomic@example.com', 'atomicuser');
        const originalExecute = env.DB._execute.bind(env.DB);
        env.DB._execute = (sql, bindings, mode) => {
            if (sql.toLowerCase().includes('insert into refresh_tokens')) throw new Error('D1 write failed');
            return originalExecute(sql, bindings, mode);
        };
        const originalError = console.error;
        console.error = () => {};
        const failed = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        env.DB._execute = originalExecute;
        console.error = originalError;

        assert.equal(failed.status, 500);
        // Rotation must have rolled back: old token still active, version unchanged.
        assert.equal(env.DB.refreshTokens.filter(t => !t.revoked).length, 1);
        assert.equal(env.DB.users.find(u => u.email === 'atomic@example.com').token_version, 1);

        const retry = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken }), env, ctx);
        assert.equal(retry.status, 200);
        const rotated = await retry.json();
        assert.ok(rotated.refreshToken && rotated.refreshToken !== refreshToken);
    });

    await test('Auth verification DB outage returns 500 instead of 401', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'authdb@example.com', 'authdbuser');
        const originalExecute = env.DB._execute.bind(env.DB);
        env.DB._execute = (sql, bindings, mode) => {
            if (sql.toLowerCase().includes('from users')) throw new Error('D1 unavailable');
            return originalExecute(sql, bindings, mode);
        };
        const originalError = console.error;
        console.error = () => {};
        const res = await worker.fetch(req('GET', '/api/entries', null, {
            Authorization: `Bearer ${token}`
        }), env, ctx);
        env.DB._execute = originalExecute;
        console.error = originalError;

        assert.equal(res.status, 500);
        assert.equal((await res.json()).error, 'Internal Server Error');

        // Invalid bearer token remains a 401 without hitting the DB.
        const invalid = await worker.fetch(req('GET', '/api/entries', null, {
            Authorization: 'Bearer not.a.token'
        }), env, ctx);
        assert.equal(invalid.status, 401);
    });

    await test('Single-session logout revokes only the current refresh token', async () => {
        const env = makeEnv();
        const sessionA = await registerAndLogin(env, 'logout@example.com', 'logoutuser');
        const loginB = await worker.fetch(req('POST', '/api/auth/login', {
            email: 'logout@example.com',
            password: 'StrongPass123'
        }), env, ctx);
        assert.equal(loginB.status, 200);
        const sessionB = await loginB.json();

        const badJson = await worker.fetch(req('POST', '/api/auth/logout', '{bad json'), env, ctx);
        assert.equal(badJson.status, 400);
        assert.equal((await badJson.json()).error, 'Malformed JSON payload');
        const missing = await worker.fetch(req('POST', '/api/auth/logout', {}), env, ctx);
        assert.equal(missing.status, 400);

        // Invalid tokens are a no-op (idempotent logout) and must not affect sessions.
        const garbage = await worker.fetch(req('POST', '/api/auth/logout', { refreshToken: 'not.a.token' }), env, ctx);
        assert.equal(garbage.status, 200);
        assert.deepEqual(await garbage.json(), { success: true });

        const logoutA = await worker.fetch(req('POST', '/api/auth/logout', { refreshToken: sessionA.refreshToken }), env, ctx);
        assert.equal(logoutA.status, 200);

        // Logging out an already-revoked token is idempotent (no reuse-family wipe).
        const logoutAgain = await worker.fetch(req('POST', '/api/auth/logout', { refreshToken: sessionA.refreshToken }), env, ctx);
        assert.equal(logoutAgain.status, 200);
        assert.equal(env.DB.users.find(u => u.email === 'logout@example.com').token_version, 1);

        // Session B is a separate login and must still rotate normally.
        const refreshB = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken: sessionB.refreshToken }), env, ctx);
        assert.equal(refreshB.status, 200);
        assert.ok((await refreshB.json()).refreshToken);

        // The logged-out token itself is rejected (reuse detection then kills the family).
        const refreshA = await worker.fetch(req('POST', '/api/auth/refresh', { refreshToken: sessionA.refreshToken }), env, ctx);
        assert.equal(refreshA.status, 401);
    });

    await test('Legacy refresh token logout invalidates untracked tokens', async () => {
        const env = makeEnv();
        const { userId, token } = await registerAndLogin(env, 'legacylogout@example.com', 'legacylogout');
        const legacyRefresh = await worker.signToken({
            id: userId, email: 'legacylogout@example.com', username: 'legacylogout', v: 1
        }, env.JWT_SECRET, 'refresh');

        const logout = await worker.fetch(req('POST', '/api/auth/logout', { refreshToken: legacyRefresh }), env, ctx);
        assert.equal(logout.status, 200);
        assert.equal(env.DB.users.find(u => u.id === userId).token_version, 2);
        assert.equal(env.DB.refreshTokens.filter(t => !t.revoked).length, 0);

        const after = await worker.fetch(req('GET', '/api/entries', null, {
            Authorization: `Bearer ${token}`
        }), env, ctx);
        assert.equal(after.status, 401);
    });

    await test('Logout database failure returns 500', async () => {
        const env = makeEnv();
        const { refreshToken } = await registerAndLogin(env, 'logoutdb@example.com', 'logoutdbuser');
        const originalExecute = env.DB._execute.bind(env.DB);
        env.DB._execute = (sql, bindings, mode) => {
            if (sql.toLowerCase().includes('refresh_tokens')) throw new Error('D1 unavailable');
            return originalExecute(sql, bindings, mode);
        };
        const originalError = console.error;
        console.error = () => {};
        const res = await worker.fetch(req('POST', '/api/auth/logout', { refreshToken }), env, ctx);
        env.DB._execute = originalExecute;
        console.error = originalError;

        assert.equal(res.status, 500);
        assert.equal((await res.json()).error, 'Internal Server Error');
    });

    await test('Malformed JSON bodies return 400 on register, login, sync and entries', async () => {
        const env = makeEnv();
        for (const path of ['/api/auth/register', '/api/auth/login']) {
            const res = await worker.fetch(req('POST', path, '{not-json'), env, ctx);
            assert.equal(res.status, 400, `${path} must reject malformed JSON with 400`);
            assert.equal((await res.json()).error, 'Malformed JSON payload');
        }

        const { token } = await registerAndLogin(env, 'json-body@example.com', 'jsonbody');
        for (const path of ['/api/data/sync', '/api/entries']) {
            const res = await worker.fetch(
                req('POST', path, '{not-json', { Authorization: `Bearer ${token}` }),
                env,
                ctx
            );
            assert.equal(res.status, 400, `${path} must reject malformed JSON with 400`);
            assert.equal((await res.json()).error, 'Malformed JSON payload');
        }
    });

    await test('PBKDF2 hashes below the current iteration count upgrade on login', async () => {
        const env = makeEnv();
        const password = 'UpgradePass123';
        const salt = 'ab'.repeat(16);
        const saltBytes = new Uint8Array(salt.match(/.{1,2}/g).map((b) => parseInt(b, 16)));
        const keyMaterial = await crypto.subtle.importKey(
            'raw', new TextEncoder().encode(password), { name: 'PBKDF2' }, false, ['deriveBits']
        );
        const bits = await crypto.subtle.deriveBits(
            { name: 'PBKDF2', salt: saltBytes, iterations: 1000, hash: 'SHA-256' }, keyMaterial, 256
        );
        const hashHex = Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, '0')).join('');
        env.DB.users.push({
            id: ++env.DB.lastId,
            email: 'weak-pbkdf2@example.com',
            username: 'weakpbkdf2',
            password_hash: `pbkdf2$1000$${salt}$${hashHex}`,
            token_version: 1,
            preferences: null
        });

        const login = await worker.fetch(req('POST', '/api/auth/login', {
            email: 'weak-pbkdf2@example.com',
            password
        }), env, ctx);
        assert.equal(login.status, 200);

        const stored = env.DB.users.find((u) => u.email === 'weak-pbkdf2@example.com');
        const iterations = parseInt(stored.password_hash.split('$')[1], 10);
        assert.ok(iterations >= 100000, `weak hash must be upgraded, got ${iterations}`);

        // The upgraded hash still authenticates.
        const again = await worker.fetch(req('POST', '/api/auth/login', {
            email: 'weak-pbkdf2@example.com',
            password
        }), env, ctx);
        assert.equal(again.status, 200);
    });

    await test('Rate-limited responses advertise Retry-After', async () => {
        const env = makeEnv();
        const ip = { 'CF-Connecting-IP': '203.0.113.77' };
        let limited = null;
        for (let i = 0; i < 8; i++) {
            const res = await worker.fetch(
                req('POST', '/api/auth/login', { email: 'nobody@example.com', password: 'WrongPass123' }, ip),
                env,
                ctx
            );
            if (res.status === 429) { limited = res; break; }
        }
        assert.ok(limited, 'auth rate limiter must kick in');
        assert.equal(limited.headers.get('Retry-After'), '60');
        assert.equal(await limited.json().then((d) => d.error), 'Too Many Auth Attempts. Try again later.');
    });

    await test('Entry metadata update preserves stored image without reading the blob', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'imgpreserve@example.com', 'imgpreserve');
        const auth = { Authorization: `Bearer ${token}` };
        const image = 'data:image/png;base64,' + btoa('preserved-image');
        const base = {
            id: 'img_preserve_1', date: '2026-05-01', type: 'saham', amount: 0,
            title: 'With image', reason: '', highlight: false, pinned: false,
            timestamp: Date.now(), imageData: image
        };
        const create = await worker.fetch(req('POST', '/api/entries', base, auth), env, ctx);
        assert.equal(create.status, 200);

        const queries = [];
        const originalPrepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            queries.push(sql);
            return originalPrepare(sql);
        };
        const update = await worker.fetch(req('POST', '/api/entries', {
            ...base, title: 'Metadata only', imageData: undefined
        }, auth), env, ctx);
        env.DB.prepare = originalPrepare;

        assert.equal(update.status, 200);
        assert.ok(
            !queries.some(q => q.trim().toLowerCase().startsWith('select') && q.toLowerCase().includes('image_data')),
            'metadata-only update must not SELECT the image blob'
        );
        const stored = env.DB.entries.find(e => e.id === 'img_preserve_1');
        assert.equal(stored.title, 'Metadata only');
        assert.equal(stored.image_data, image);
        assert.equal(stored.has_image, 1);

        const clear = await worker.fetch(req('POST', '/api/entries', { ...base, imageData: null }, auth), env, ctx);
        assert.equal(clear.status, 200);
        const cleared = env.DB.entries.find(e => e.id === 'img_preserve_1');
        assert.equal(cleared.image_data, null);
        assert.equal(cleared.has_image, 0);
    });

    await test('Entry validation rejects spoofed Content-Type and partial numeric strings', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'strictnum@example.com', 'strictnum');
        const auth = { Authorization: `Bearer ${token}` };
        const base = {
            id: 'strict_num_1', date: '2026-07-01', type: 'saham', amount: 10,
            title: 'Strict', reason: '', highlight: false, pinned: false, timestamp: Date.now()
        };

        const spoofed = await worker.fetch(req('POST', '/api/entries', base, {
            ...auth, 'Content-Type': 'text/plain; application/json'
        }), env, ctx);
        assert.equal(spoofed.status, 400);
        assert.equal((await spoofed.json()).error, 'Invalid Content-Type');

        const spoofedSync = await worker.fetch(req('POST', '/api/data/sync', { entries: [base] }, {
            ...auth, 'Content-Type': 'text/plain; application/json'
        }), env, ctx);
        assert.equal(spoofedSync.status, 400);

        const charsetOk = await worker.fetch(req('POST', '/api/entries', {
            ...base, id: 'strict_num_ok', amount: '1234.56789123'
        }, { ...auth, 'Content-Type': 'application/json; charset=utf-8' }), env, ctx);
        assert.equal(charsetOk.status, 200);
        assert.equal(env.DB.entries.find(e => e.id === 'strict_num_ok').amount, 1234.5679);

        for (const badAmount of ['12abc', '0x10', [10], { value: 10 }, true, '']) {
            const res = await worker.fetch(req('POST', '/api/entries', {
                ...base, id: 'strict_num_bad', amount: badAmount
            }, auth), env, ctx);
            assert.equal(res.status, 400, `amount ${JSON.stringify(badAmount)} must be rejected`);
        }

        const maxOk = await worker.fetch(req('POST', '/api/entries', {
            ...base, id: 'strict_max', amount: 1000000000000,
            timestamp: '1700000000000abc', highlight: 'false'
        }, auth), env, ctx);
        assert.equal(maxOk.status, 200);
        const savedMax = env.DB.entries.find(e => e.id === 'strict_max');
        assert.equal(savedMax.amount, 1000000000000);
        assert.equal(savedMax.highlight, 0, '"false" must not coerce to true');
        assert.ok(Math.abs(savedMax.timestamp - Date.now()) < 5000, 'partial timestamp string must fall back to now');

        const over = await worker.fetch(req('POST', '/api/entries', {
            ...base, id: 'strict_over', amount: 1000000000001
        }, auth), env, ctx);
        assert.equal(over.status, 400);
    });

    await test('ETag revision invalidates on delete, bulk sync and reset', async () => {
        const env = makeEnv();
        const { token } = await registerAndLogin(env, 'etagrev@example.com', 'etagrev');
        const auth = { Authorization: `Bearer ${token}` };
        const entry = {
            id: 'etag_rev_1', date: '2026-06-01', type: 'saham', amount: 1,
            title: 'One', reason: '', highlight: false, pinned: false, timestamp: Date.now()
        };
        assert.equal((await worker.fetch(req('POST', '/api/entries', entry, auth), env, ctx)).status, 200);

        const getEtag = async (extra = {}) => {
            const res = await worker.fetch(req('GET', '/api/entries', null, { ...auth, ...extra }), env, ctx);
            return { status: res.status, etag: res.headers.get('ETag') };
        };

        const first = await getEtag();
        assert.equal(first.status, 200);
        const del = await worker.fetch(req('DELETE', '/api/entries/etag_rev_1', null, auth), env, ctx);
        assert.equal(del.status, 200);
        const afterDelete = await getEtag({ 'If-None-Match': first.etag });
        assert.equal(afterDelete.status, 200, 'delete must invalidate ETag');
        assert.notEqual(afterDelete.etag, first.etag);

        const sync = await worker.fetch(req('POST', '/api/data/sync', {
            entries: [{ ...entry, id: 'etag_rev_2' }]
        }, auth), env, ctx);
        assert.equal(sync.status, 200);
        const syncEtag = sync.headers.get('ETag');
        assert.ok(syncEtag && syncEtag !== afterDelete.etag);
        const afterSync = await getEtag({ 'If-None-Match': syncEtag });
        assert.equal(afterSync.status, 304, 'sync ETag must match the next GET');

        const reset = await worker.fetch(req('DELETE', '/api/data/reset', null, auth), env, ctx);
        assert.equal(reset.status, 200);
        const afterReset = await getEtag({ 'If-None-Match': syncEtag });
        assert.equal(afterReset.status, 200, 'reset must invalidate ETag');
        assert.notEqual(afterReset.etag, syncEtag);
    });

    console.log('\n🎉 Security Regression Suite: all passed');
}

run().catch((err) => {
    console.error('\n❌ Security Regression Suite failed:', err);
    process.exit(1);
});
