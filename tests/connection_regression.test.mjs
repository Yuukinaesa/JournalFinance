import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const PUBLIC_DIR = path.join(process.cwd(), 'public');

function createContext() {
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
            location: { hostname: 'example.com', protocol: 'https:', replace: () => {} },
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
        location: { hostname: 'example.com', protocol: 'https:', replace: () => {} },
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

    console.log('\n🎉 Connection Regression Suite: all passed');
}

run().catch((err) => {
    console.error('\n❌ Connection Regression Suite failed:', err);
    process.exit(1);
});
