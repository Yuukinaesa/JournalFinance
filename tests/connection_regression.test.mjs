import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const PUBLIC_DIR = path.join(process.cwd(), 'public');

function createContext(hostname = 'example.com') {
    const calls = { recordSuccess: 0, recordFailure: [], aborted: false };
    const instance = {
        recordSuccess() { calls.recordSuccess++; },
        recordFailure(err) { calls.recordFailure.push(err); }
    };
    const storage = new Map();
    const ctx = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        TextEncoder,
        TextDecoder,
        atob,
        btoa,
        AbortController,
        Uint8Array,
        Promise,
        Error,
        Date,
        Math,
        JSON,
        RegExp,
        Object,
        Array,
        Number,
        String,
        Boolean,
        Intl,
        ConnectionMonitor: instance,
        window: {
            location: { hostname, protocol: 'https:', replace: () => {} },
            addEventListener: () => {}
        },
        document: {
            addEventListener: () => {},
            getElementById: () => null,
            querySelector: () => null,
            createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} }, querySelector: () => null, addEventListener: () => {} }),
            body: { appendChild: () => {} },
            documentElement: { setAttribute: () => {}, getAttribute: () => null }
        },
        navigator: { onLine: true, userAgent: 'node', serviceWorker: undefined },
        localStorage: {
            getItem: (k) => storage.has(k) ? storage.get(k) : null,
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k)
        },
        location: { hostname, protocol: 'https:', replace: () => {} },
        fetch: null,
        calls
    };
    ctx.globalThis = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    return ctx;
}

function loadAuth(ctx) {
    const code = fs.readFileSync(path.join(PUBLIC_DIR, 'auth.js'), 'utf8');
    vm.runInContext(code, ctx, { filename: 'auth.js' });
    return vm.runInContext('fetchWithTimeout', ctx);
}

function makeAccessToken(expiresInSeconds = 3600) {
    const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '');
    const payload = btoa(JSON.stringify({
        id: 1,
        exp: Math.floor(Date.now() / 1000) + expiresInSeconds
    })).replace(/=+$/, '');
    return `${header}.${payload}.sig`;
}

function loadMonitor(ctx) {
    const code = fs.readFileSync(path.join(PUBLIC_DIR, 'ConnectionMonitor.js'), 'utf8');
    vm.runInContext(code, ctx, { filename: 'ConnectionMonitor.js' });
    return vm.runInContext('ConnectionMonitor', ctx);
}

function test(name, fn) {
    process.stdout.write(`Testing: ${name} ... `);
    return Promise.resolve().then(fn).then(() => console.log('✅ PASS'));
}

async function run() {
    await test('fetchWithTimeout aborts stalled fetch and reports timeout', async () => {
        const ctx = createContext();
        let sawAbort = false;
        ctx.fetch = (_url, options) => new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
                sawAbort = true;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            });
        });
        const fetchWithTimeout = loadAuth(ctx);
        const started = Date.now();
        await assert.rejects(
            () => fetchWithTimeout('http://example.com/api/health', {}, 25),
            (err) => err.name === 'AbortError' && /Network timeout/.test(err.message)
        );
        assert.ok(sawAbort, 'underlying fetch must receive abort signal');
        assert.ok(Date.now() - started < 1000, 'must reject promptly at timeout');
        assert.equal(ctx.calls.recordFailure.length, 1);
        assert.equal(ctx.calls.recordFailure[0].name, 'AbortError');
    });

    await test('Non-critical requests do not alter connection state', async () => {
        const ctx = createContext();
        ctx.fetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
        const fetchWithTimeout = loadAuth(ctx);
        const res = await fetchWithTimeout('http://example.com/api/user/preferences', {}, 1000, false);
        assert.equal(res.status, 200);
        assert.equal(ctx.calls.recordSuccess, 0, 'trackConnection=false must not record success');
        ctx.fetch = async () => { throw new TypeError('Failed to fetch'); };
        await assert.rejects(() => fetchWithTimeout('http://example.com/api/user/preferences', {}, 1000, false));
        assert.equal(ctx.calls.recordFailure.length, 0, 'trackConnection=false must not record failure');
    });

    await test('ConnectionMonitor retry loop finishes in error state (no stuck reconnecting)', async () => {
        const ctx = createContext();
        const monitor = loadMonitor(ctx);
        const banners = [];
        monitor.showBanner = (type) => { banners.push(type); };
        monitor.hideBanner = () => {};
        monitor.checkAPIConnection = async () => false;
        monitor.baseDelay = 2;
        monitor.maxRetries = 3;
        monitor.recordFailure(new TypeError('Failed to fetch'));
        // recordFailure schedules silent recovery; cancel before driving explicit retry
        monitor.cancelAutoRetry();
        await monitor.startAutoRetry();
        assert.equal(monitor._isRetrying, false);
        assert.equal(banners[banners.length - 1], 'error');
        assert.equal(monitor.retryCount, monitor.maxRetries);
    });

    await test('ConnectionMonitor success cancels retries and hides banner', async () => {
        const ctx = createContext();
        const monitor = loadMonitor(ctx);
        let hidden = 0;
        monitor.showBanner = () => {};
        monitor.hideBanner = () => { hidden++; };
        monitor.recordFailure(new Error('Network timeout (30s exceeded)'));
        assert.equal(monitor._lastFailureType, 'slow');
        assert.ok(monitor._recoveryTimerId !== null);
        monitor.recordSuccess();
        assert.equal(monitor._recoveryTimerId, null);
        assert.equal(monitor.retryCount, 0);
        assert.equal(monitor.isConnectedToAPI, true);
        assert.equal(hidden, 1);
    });

    await test('isNetworkError is null-safe and timeout-aware', async () => {
        const ctx = createContext();
        const monitor = loadMonitor(ctx);
        assert.equal(monitor.isNetworkError(null), false);
        assert.equal(monitor.isNetworkError(undefined), false);
        assert.equal(monitor.isNetworkError('oops'), false);
        const timeoutErr = new Error('Network timeout (30s exceeded)');
        assert.equal(monitor.isNetworkError(timeoutErr), true);
        assert.equal(monitor.isNetworkError(new TypeError('Failed to fetch')), true);
    });

    await test('refreshSession uses Web Locks and reuses token refreshed by another tab', async () => {
        const ctx = createContext();
        let lockName = null;
        const freshToken = makeAccessToken(3600);
        ctx.navigator.locks = {
            request: async (name, cb) => {
                lockName = name;
                // Simulate another tab finishing its refresh while we waited.
                ctx.localStorage.setItem('auth_token', freshToken);
                return cb();
            }
        };
        ctx.localStorage.setItem('auth_token', makeAccessToken(-60));
        ctx.localStorage.setItem('auth_refresh_token', 'refresh-token-old');
        let fetchCalls = 0;
        ctx.fetch = async () => {
            fetchCalls++;
            return new Response(JSON.stringify({ success: true }), { status: 200 });
        };
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        const token = await Auth.refreshSession();
        assert.equal(lockName, 'journal-finance-auth-refresh');
        assert.equal(token, freshToken);
        assert.equal(fetchCalls, 0, 'fresh token from another tab must not trigger a second rotation');
    });

    await test('refreshSession rotates token inside Web Lock and stores new pair', async () => {
        const ctx = createContext();
        let lockCalls = 0;
        ctx.navigator.locks = {
            request: async (_name, cb) => {
                lockCalls++;
                return cb();
            }
        };
        const oldAccess = makeAccessToken(-60);
        const newAccess = makeAccessToken(3600);
        ctx.localStorage.setItem('auth_token', oldAccess);
        ctx.localStorage.setItem('auth_refresh_token', 'old-refresh');
        const requests = [];
        ctx.fetch = async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify({ token: newAccess, refreshToken: 'new-refresh' }), { status: 200 });
        };
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        const token = await Auth.refreshSession();
        assert.equal(lockCalls, 1);
        assert.equal(token, newAccess);
        assert.equal(ctx.localStorage.getItem('auth_token'), newAccess);
        assert.equal(ctx.localStorage.getItem('auth_refresh_token'), 'new-refresh');
        assert.equal(requests.length, 1);
        assert.match(requests[0].url, /\/api\/auth\/refresh$/);
        assert.deepEqual(JSON.parse(requests[0].options.body), { refreshToken: 'old-refresh' });
    });

    await test('refreshSession falls back to direct refresh when lock acquisition fails', async () => {
        const ctx = createContext();
        ctx.navigator.locks = {
            request: async () => { throw new Error('Lock API unavailable'); }
        };
        const newAccess = makeAccessToken(3600);
        ctx.localStorage.setItem('auth_token', makeAccessToken(-60));
        ctx.localStorage.setItem('auth_refresh_token', 'old-refresh');
        let fetchCalls = 0;
        ctx.fetch = async () => {
            fetchCalls++;
            return new Response(JSON.stringify({ token: newAccess, refreshToken: 'new-refresh' }), { status: 200 });
        };
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        const token = await Auth.refreshSession();
        assert.equal(fetchCalls, 1);
        assert.equal(token, newAccess);
        assert.equal(ctx.localStorage.getItem('auth_refresh_token'), 'new-refresh');
    });

    await test('logoutSession clears local session and revokes refresh token server-side', async () => {
        const ctx = createContext();
        ctx.localStorage.setItem('auth_token', makeAccessToken(3600));
        ctx.localStorage.setItem('auth_refresh_token', 'refresh-to-revoke');
        ctx.localStorage.setItem('auth_user', JSON.stringify({ id: 1, email: 'a@b.com' }));
        const requests = [];
        ctx.fetch = async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify({ success: true }), { status: 200 });
        };
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        await Auth.logoutSession();
        assert.equal(ctx.localStorage.getItem('auth_token'), null);
        assert.equal(ctx.localStorage.getItem('auth_refresh_token'), null);
        assert.equal(ctx.localStorage.getItem('auth_user'), null);
        assert.equal(requests.length, 1);
        assert.match(requests[0].url, /\/api\/auth\/logout$/);
        assert.equal(requests[0].options.method, 'POST');
        assert.equal(requests[0].options.keepalive, true);
        assert.deepEqual(JSON.parse(requests[0].options.body), { refreshToken: 'refresh-to-revoke' });

        // Network failure must not prevent local logout.
        ctx.localStorage.setItem('auth_refresh_token', 'refresh-offline');
        ctx.fetch = async () => { throw new TypeError('Failed to fetch'); };
        const originalWarn = console.warn;
        console.warn = () => {};
        try {
            await Auth.logoutSession();
        } finally {
            console.warn = originalWarn;
        }
        assert.equal(ctx.localStorage.getItem('auth_refresh_token'), null);
    });

    await test('fetchEntries expires session instead of returning empty cloud list when unauthenticated', async () => {
        const ctx = createContext();
        const redirects = [];
        ctx.window.location.replace = (path) => redirects.push(path);
        let fetchCalls = 0;
        ctx.fetch = async () => {
            fetchCalls++;
            return new Response('[]', { status: 200 });
        };
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        await assert.rejects(
            () => Auth.fetchEntries(),
            (err) => err && err.isAuthError === true && /Session expired/.test(err.message)
        );
        assert.equal(fetchCalls, 0);
        assert.deepEqual(redirects, ['login.html']);
    });

    await test('fetchPreferences expires session on 401 while keeping other failures non-fatal', async () => {
        const ctx = createContext();
        const redirects = [];
        ctx.window.location.replace = (path) => redirects.push(path);
        ctx.localStorage.setItem('auth_token', makeAccessToken(3600));
        ctx.localStorage.setItem('auth_refresh_token', 'r');
        ctx.fetch = async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        await assert.rejects(
            () => Auth.fetchPreferences(),
            (err) => err && err.isAuthError === true
        );
        assert.deepEqual(redirects, ['login.html']);

        // Non-auth failures still return null (non-fatal background sync)
        ctx.localStorage.setItem('auth_token', makeAccessToken(3600));
        ctx.localStorage.setItem('auth_refresh_token', 'r');
        ctx.fetch = async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
        const originalWarn = console.warn;
        console.warn = () => {};
        try {
            assert.equal(await Auth.fetchPreferences(), null);
        } finally {
            console.warn = originalWarn;
        }
    });

    await test('custom domain is primary API and same-origin; GitHub Pages uses it', async () => {
        const ctx = createContext('catatan.arfan.biz.id');
        loadAuth(ctx);
        const Auth = ctx.window.Auth;
        assert.equal(Auth.getBaseUrl(), '');
        const API_CONFIG = vm.runInContext('API_CONFIG', ctx);
        assert.equal(API_CONFIG.BASE_URL, '');

        const monitorCtx = createContext('catatan.arfan.biz.id');
        const monitorCode = fs.readFileSync(path.join(PUBLIC_DIR, 'ConnectionMonitor.js'), 'utf8');
        monitorCtx.window.Auth = Auth;
        monitorCtx.Auth = Auth;
        vm.runInContext(monitorCode, monitorCtx, { filename: 'ConnectionMonitor.js' });
        const monitor = vm.runInContext('ConnectionMonitor', monitorCtx);
        assert.equal(monitor.API_URL, '');

        // Worker-hosted legacy domain keeps same-origin API behavior.
        const workerCtx = createContext('catatan.arfan-hidayat-priyantono.workers.dev');
        loadAuth(workerCtx);
        assert.equal(workerCtx.window.Auth.getBaseUrl(), '');

        // GitHub Pages static frontend calls the custom domain (not workers.dev).
        const pagesCtx = createContext('yuukinaesa.github.io');
        loadAuth(pagesCtx);
        assert.equal(pagesCtx.window.Auth.getBaseUrl(), 'https://catatan.arfan.biz.id');
    });

    await test('workers.dev network failures retry on the custom domain and stay sticky', async () => {
        const ctx = createContext('catatan.arfan-hidayat-priyantono.workers.dev');
        const requests = [];
        ctx.fetch = async (url) => {
            requests.push(url);
            if (url.startsWith('/')) throw new TypeError('Failed to fetch');
            return new Response(JSON.stringify({ success: true }), { status: 200 });
        };
        const fetchWithTimeout = loadAuth(ctx);

        const res = await fetchWithTimeout('/api/entries');
        assert.equal(res.status, 200);
        assert.deepEqual(requests, [
            '/api/entries',
            'https://catatan.arfan.biz.id/api/entries'
        ]);

        const Auth = ctx.window.Auth;
        assert.equal(Auth.getBaseUrl(), '', 'static config stays same-origin');
        assert.equal(Auth.getEffectiveBaseUrl(), 'https://catatan.arfan.biz.id');

        // Subsequent calls go straight to the custom domain (no extra failed attempt).
        await fetchWithTimeout('/api/health');
        assert.equal(requests.length, 3);
        assert.equal(requests[2], 'https://catatan.arfan.biz.id/api/health');

        const monitor = loadMonitor(ctx);
        assert.equal(monitor.API_URL, 'https://catatan.arfan.biz.id');
    });

    await test('fallback never applies on the custom domain or GitHub Pages', async () => {
        for (const hostname of ['catatan.arfan.biz.id', 'yuukinaesa.github.io']) {
            const ctx = createContext(hostname);
            const requests = [];
            ctx.fetch = async (url) => {
                requests.push(url);
                throw new TypeError('Failed to fetch');
            };
            const fetchWithTimeout = loadAuth(ctx);
            await assert.rejects(() => fetchWithTimeout('/api/entries'));
            assert.equal(requests.length, 1, `${hostname} must not retry the fallback`);
            assert.equal(ctx.window.Auth.getEffectiveBaseUrl(), ctx.window.Auth.getBaseUrl());
        }
    });

    await test('workers.dev timeouts do not trigger the domain fallback', async () => {
        const ctx = createContext('catatan.arfan-hidayat-priyantono.workers.dev');
        let calls = 0;
        ctx.fetch = (_url, options) => new Promise((_resolve, reject) => {
            calls++;
            options.signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            });
        });
        const fetchWithTimeout = loadAuth(ctx);
        await assert.rejects(() => fetchWithTimeout('/api/entries', {}, 25));
        assert.equal(calls, 1, 'a timeout is not a workers.dev block signal');
    });

    await test('CSP-blocked fallback stops retrying and reports the block', async () => {
        const ctx = createContext('catatan.arfan-hidayat-priyantono.workers.dev');
        const requests = [];
        ctx.fetch = async (url) => {
            requests.push(url);
            if (url.startsWith('/')) throw new TypeError('Failed to fetch');
            throw new TypeError("Failed to fetch. Refused to connect because it violates the document's Content Security Policy.");
        };
        const fetchWithTimeout = loadAuth(ctx);

        await assert.rejects(() => fetchWithTimeout('/api/entries'));
        assert.deepEqual(requests, [
            '/api/entries',
            'https://catatan.arfan.biz.id/api/entries'
        ]);
        assert.equal(vm.runInContext('apiFallbackBlocked', ctx), true);
        assert.equal(ctx.window.Auth.getEffectiveBaseUrl(), '', 'blocked fallback must not be advertised');

        // Later requests do not attempt the blocked cross-origin URL again.
        await assert.rejects(() => fetchWithTimeout('/api/health'));
        assert.deepEqual(requests, [
            '/api/entries',
            'https://catatan.arfan.biz.id/api/entries',
            '/api/health'
        ]);
    });

    await test('sticky fallback blocked by CSP reports once and reverts to same-origin', async () => {
        const ctx = createContext('catatan.arfan-hidayat-priyantono.workers.dev');
        // Simulate a previous page in this tab having activated the fallback.
        ctx.window.sessionStorage = { getItem: () => '1', setItem: () => {} };
        const requests = [];
        ctx.fetch = async (url) => {
            requests.push(url);
            if (url.startsWith('https://catatan.arfan.biz.id')) {
                throw new TypeError("Failed to fetch. Refused to connect because it violates the document's Content Security Policy.");
            }
            throw new TypeError('Failed to fetch');
        };
        const fetchWithTimeout = loadAuth(ctx);

        await assert.rejects(() => fetchWithTimeout('/api/auth/login'));
        assert.deepEqual(requests, ['https://catatan.arfan.biz.id/api/auth/login']);
        assert.equal(vm.runInContext('apiFallbackBlocked', ctx), true);

        // The blocked cross-origin URL is not retried for later requests.
        await assert.rejects(() => fetchWithTimeout('/api/health'));
        assert.deepEqual(requests, [
            'https://catatan.arfan.biz.id/api/auth/login',
            '/api/health'
        ]);
    });

    console.log('\n🎉 Connection Regression Suite: all passed');
}

run().catch((err) => {
    console.error('\n❌ Connection Regression Suite failed:', err);
    process.exit(1);
});
