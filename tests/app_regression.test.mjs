import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const PUBLIC_DIR = path.join(process.cwd(), 'public');

function createContext() {
    const storage = new Map();
    const redirects = [];
    const toasts = [];
    const elements = new Map();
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
        crypto,
        URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
        Blob,
        localStorage: {
            getItem: (k) => storage.has(k) ? storage.get(k) : null,
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k)
        },
        navigator: { userAgent: 'node', onLine: true, standalone: false, serviceWorker: undefined },
        window: {
            location: {
                hostname: 'example.com',
                protocol: 'https:',
                search: '',
                pathname: '/',
                replace: (p) => redirects.push(p),
                reload: () => {}
            },
            history: { replaceState: () => {} },
            addEventListener: () => {},
            matchMedia: () => ({ matches: false }),
            navigator: { standalone: false },
            document: null
        },
        document: {
            addEventListener: () => {},
            getElementById: (id) => elements.get(id) || null,
            querySelector: () => null,
            createElement: () => ({
                style: {},
                classList: { add: () => {}, remove: () => {} },
                addEventListener: () => {},
                appendChild: () => {},
                click: () => {}
            }),
            body: {
                getAttribute: () => null,
                setAttribute: () => {},
                appendChild: () => {},
                removeChild: () => {}
            },
            documentElement: { setAttribute: () => {}, getAttribute: () => null }
        },
        redirects,
        toasts,
        elements
    };
    ctx.window.document = ctx.document;
    ctx.globalThis = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    return ctx;
}

function loadApp(ctx) {
    const dbCode = fs.readFileSync(path.join(PUBLIC_DIR, 'OptimizedDB.js'), 'utf8');
    vm.runInContext(dbCode, ctx, { filename: 'OptimizedDB.js' });
    vm.runInContext('globalThis.OptimizedJournalDB = OptimizedJournalDB;', ctx);
    const appCode = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    vm.runInContext(appCode, ctx, { filename: 'app.js' });
    return ctx.window.app;
}

function test(name, fn) {
    process.stdout.write(`Testing: ${name} ... `);
    return Promise.resolve().then(fn).then(() => console.log('✅ PASS'));
}

async function run() {
    await test('entries fingerprint detects amount-only cloud changes', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        const base = {
            id: 'e1', title: 'T', date: '2026-01-01', type: 'saham', amount: 100,
            reason: '', highlight: false, pinned: false, hasImage: false, timestamp: 123
        };
        const cloud = [{ ...base, amount: 250 }];
        const local = [{ ...base, amount: 100 }];
        assert.notEqual(app.buildEntriesFingerprint(cloud), app.buildEntriesFingerprint(local));
        assert.equal(
            app.buildEntriesFingerprint([{ ...base, amount: '100' }]),
            app.buildEntriesFingerprint([{ ...base, amount: 100 }])
        );
        const a = { ...base, id: 'a' };
        const b = { ...base, id: 'b' };
        assert.equal(
            app.buildEntriesFingerprint([a, b]),
            app.buildEntriesFingerprint([b, a])
        );
    });

    await test('handleImagePreview rejects oversized and non-image files before reading', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        app.showToast = (msg) => ctx.toasts.push(msg);
        let readCalls = 0;
        ctx.FileReader = class {
            readAsDataURL() { readCalls++; }
        };

        const bigInput = {
            files: [{ name: 'big.png', type: 'image/png', size: 11 * 1024 * 1024 }],
            value: 'C:\\fakepath\\big.png'
        };
        app.handleImagePreview(bigInput);
        assert.equal(bigInput.value, '');
        assert.equal(readCalls, 0);
        assert.match(ctx.toasts[ctx.toasts.length - 1], /terlalu besar/i);

        const wrongTypeInput = {
            files: [{ name: 'doc.pdf', type: 'application/pdf', size: 100 }],
            value: 'C:\\fakepath\\doc.pdf'
        };
        app.handleImagePreview(wrongTypeInput);
        assert.equal(wrongTypeInput.value, '');
        assert.equal(readCalls, 0);
        assert.match(ctx.toasts[ctx.toasts.length - 1], /Hanya file gambar/i);
    });

    await test('confirmLogout revokes server session, guards double-click, and redirects', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        let logoutCalls = 0;
        let release;
        ctx.Auth = {
            logoutSession: () => {
                logoutCalls++;
                return new Promise((resolve) => { release = resolve; });
            }
        };
        const btn = {
            disabled: false,
            attrs: {},
            setAttribute(k, v) { this.attrs[k] = v; }
        };
        ctx.elements.set('btnConfirmLogout', btn);
        app.syncIntervalId = 999;

        const first = app.confirmLogout();
        const second = app.confirmLogout();
        release();
        await Promise.all([first, second]);

        assert.equal(logoutCalls, 1);
        assert.equal(app.syncIntervalId, null);
        assert.equal(btn.disabled, true);
        assert.equal(btn.attrs['aria-busy'], 'true');
        assert.deepEqual(ctx.redirects, ['login.html']);
    });

    await test('confirmLogout clears local auth keys if server logout throws', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        ctx.Auth = {
            logoutSession: async () => { throw new Error('boom'); }
        };
        ctx.localStorage.setItem('auth_token', 't');
        ctx.localStorage.setItem('auth_refresh_token', 'r');
        ctx.localStorage.setItem('auth_user', '{}');
        const originalError = console.error;
        console.error = () => {};
        try {
            await app.confirmLogout();
        } finally {
            console.error = originalError;
        }
        assert.equal(ctx.localStorage.getItem('auth_token'), null);
        assert.equal(ctx.localStorage.getItem('auth_refresh_token'), null);
        assert.equal(ctx.localStorage.getItem('auth_user'), null);
        assert.deepEqual(ctx.redirects, ['login.html']);
    });

    await test('PWA shortcut ?action=new is consumed once and the URL is cleaned', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        const cleaned = [];
        ctx.window.history.replaceState = (_state, _title, url) => cleaned.push(url);

        ctx.window.location.search = '?action=new&t=123';
        assert.equal(app.consumeLaunchAction(), 'new');
        assert.deepEqual(cleaned, ['/']);

        // Second call has nothing left to consume and does not touch history.
        ctx.window.location.search = '';
        assert.equal(app.consumeLaunchAction(), null);
        assert.equal(cleaned.length, 1);

        // Other params are still cleaned without inventing an action.
        ctx.window.location.search = '?t=999';
        assert.equal(app.consumeLaunchAction(), null);
        assert.deepEqual(cleaned, ['/', '/']);

        // Malformed percent escapes do not throw.
        ctx.window.location.search = '?action=%E0%A4%A';
        assert.equal(app.consumeLaunchAction(), '%E0%A4%A');
    });

    await test('restore remaps excluded IDs via Map and never resolves hostile ids to Object.prototype', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        app.db = {
            saveRestorePoint: async () => {},
            deleteRestorePoint: async () => {}
        };
        app.showProgress = () => {};
        app.updateProgressUI = () => {};
        app.hideProgress = () => {};
        app.handleSuccess = () => {};
        app.initPreferences = () => {};

        const uploaded = [];
        let capturedPreferences = null;
        ctx.Auth = {
            resetCloud: async () => {},
            syncWithCloud: async (chunk) => { uploaded.push(...chunk); },
            updatePreferences: async (prefs) => { capturedPreferences = prefs; }
        };

        await app.processRestoreMain({
            version: 2,
            entries: [
                { id: 'old-1', date: '2026-01-02', title: 'A', type: 'saham', amount: 1, reason: '' },
                { id: '__proto__', date: '2026-01-03', title: 'B', type: 'saham', amount: 2, reason: '' }
            ],
            preferences: { excludedExports: ['old-1', '__proto__', 'constructor'] }
        });

        assert.equal(uploaded.length, 2);
        assert.ok(uploaded.every((e) => /^[0-9a-f-]{36}$/.test(e.id)), 'entry ids must be regenerated UUIDs');
        assert.deepEqual(
            capturedPreferences.excludedExports,
            [uploaded[0].id, uploaded[1].id],
            'real ids (even "__proto__") are remapped; "constructor" is dropped'
        );
        assert.ok(capturedPreferences.excludedExports.every((id) => typeof id === 'string'));
    });

    await test('action button lookup uses static selectors and matches dataset ids safely', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        const selectors = [];
        const toggled = [];
        const match = {
            dataset: { id: 'entry_1' },
            classList: { toggle: (cls, on) => toggled.push([cls, on]) }
        };
        ctx.document.querySelectorAll = (selector) => {
            selectors.push(selector);
            return selector === 'button[data-action="toggle-export"]' ? [match] : [];
        };
        ctx.Auth = { updatePreferences: async () => ({}) };

        // Hostile id must never be interpolated into a CSS selector.
        assert.equal(app._findActionButton('highlight', 'x"] , button[data-id="y'), null);
        assert.equal(selectors[0], 'button[data-action="highlight"]');

        app.toggleExportSelection('entry_1');
        assert.ok(selectors.includes('button[data-action="toggle-export"]'));
        assert.deepEqual(toggled, [['excluded', true]]);
        assert.ok(app.excludedExportIds.has('entry_1'));
    });

    await test('migrateFromLocalStorage skips malformed legacy items and keeps them for retry', async () => {
        const ctx = createContext();
        const app = loadApp(ctx);
        app.showProgress = () => {};
        app.updateProgressUI = () => {};
        app.hideProgress = () => {};
        app.renderList = () => {};
        app.showToast = (msg) => ctx.toasts.push(msg);

        const legacy = [
            { id: 'legacy_ok', date: '2026-01-01', type: 'saham', amount: 50, title: 'Legacy Valid', reason: '' },
            null,
            42
        ];
        ctx.localStorage.setItem(app.STORAGE_KEY, JSON.stringify(legacy));

        const saved = [];
        ctx.Auth = {
            saveEntry: async (entry) => {
                saved.push(entry);
                return { success: true };
            },
            fetchEntries: async () => Object.assign([{ ...saved[0] }], { etag: 'etag-1' })
        };

        const originalError = console.error;
        console.error = () => {};
        try {
            await app.migrateFromLocalStorage();
        } finally {
            console.error = originalError;
        }

        assert.equal(saved.length, 1);
        assert.equal(saved[0].id, 'legacy_ok');
        assert.deepEqual(JSON.parse(ctx.localStorage.getItem(app.STORAGE_KEY)), [null, 42]);
        assert.ok(ctx.toasts.some(t => t.includes('1/3')));
        assert.equal(app.lastSyncETag, 'etag-1');
    });

    console.log('\n🎉 App Regression Suite: all passed');
}

run().catch((err) => {
    console.error('\n❌ App Regression Suite failed:', err);
    process.exit(1);
});
