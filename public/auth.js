/**
 * Authentication & Cloud Sync Manager for JournalFinance
 * Connecting to Cloudflare Workers Backend
 */

const WORKER_URL = 'https://catatan.arfan.biz.id';
const APP_HOSTNAME = window.location.hostname;

// Some networks reset HTTP/2 connections to *.workers.dev while the custom
// domain keeps working. When the app is served from a workers.dev hostname and
// same-origin API calls fail at the network level, retry against the custom
// domain and keep using it for the rest of the session (same login, same data).
const API_FALLBACK_URL = WORKER_URL;
const API_FALLBACK_STORAGE_KEY = 'jf_api_fallback';

const API_CONFIG = {
    // Logic Dual Support:
    // 1. Cloudflare / Production (custom domain or workers.dev) -> Relative Path
    // 2. Localhost -> Local Backend (8787)
    // 3. Static GitHub Pages -> Custom Worker Domain
    BASE_URL: (APP_HOSTNAME === 'localhost' || APP_HOSTNAME === '127.0.0.1')
        ? 'http://127.0.0.1:8787'
        : ((APP_HOSTNAME === 'catatan.arfan.biz.id' || APP_HOSTNAME.includes('workers.dev')) ? '' : WORKER_URL),
    TIMEOUT: 30000 // 30 seconds timeout for all requests
};

let apiFallbackActive = readApiFallbackFlag();
// A cached document can still carry an old meta CSP that does not allow the
// custom domain. Once that is detected we stop retrying for this page load.
let apiFallbackBlocked = false;

function readApiFallbackFlag() {
    try {
        return window.sessionStorage.getItem(API_FALLBACK_STORAGE_KEY) === '1';
    } catch (_e) {
        return false; // Storage unavailable: fall back to in-memory behavior
    }
}

function persistApiFallbackFlag() {
    try {
        window.sessionStorage.setItem(API_FALLBACK_STORAGE_KEY, '1');
    } catch (_e) {
        // In-memory fallback for this page load is still fine.
    }
}

function canUseApiFallback() {
    return API_CONFIG.BASE_URL === '' && APP_HOSTNAME.endsWith('.workers.dev');
}

function isNetworkFetchFailure(err) {
    if (!err || typeof err !== 'object') return false;
    const message = typeof err.message === 'string' ? err.message.toLowerCase() : '';
    return err.name === 'TypeError' &&
        (message.includes('fetch') || message.includes('network') || message.includes('load failed'));
}

function isCspRefusal(err) {
    if (!err || typeof err.message !== 'string') return false;
    const message = err.message.toLowerCase();
    return message.includes('content security policy') || message.includes('refused to connect');
}

function notifyFallbackBlocked() {
    console.warn(`Content Security Policy halaman ini memblokir ${API_FALLBACK_URL}. Buka domain tersebut secara langsung.`);
    try {
        if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
            window.dispatchEvent(new window.CustomEvent('jf:api-fallback-blocked', {
                detail: { url: API_FALLBACK_URL }
            }));
        }
    } catch (_e) {
        // Notifying the UI is best-effort only.
    }
}

function activateApiFallback() {
    if (apiFallbackActive) return;
    apiFallbackActive = true;
    persistApiFallbackFlag();
    console.warn(`API tidak terjangkau di ${APP_HOSTNAME}, beralih ke ${API_FALLBACK_URL}`);
    try {
        if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
            window.dispatchEvent(new window.CustomEvent('jf:api-fallback', {
                detail: { url: API_FALLBACK_URL }
            }));
        }
    } catch (_e) {
        // Notifying the UI is best-effort only.
    }
}

async function fetchOnce(url, options, timeout, trackConnection) {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeout);

    try {
        const res = await fetch(url, {
            ...options,
            signal: controller.signal
        });
        if (trackConnection && (res.ok || res.status === 304) &&
            typeof ConnectionMonitor !== 'undefined' && typeof ConnectionMonitor.recordSuccess === 'function') {
            ConnectionMonitor.recordSuccess();
        }
        return res;
    } catch (err) {
        let failure = err;
        if (timedOut) {
            failure = new Error(`Network timeout (${Math.round(timeout / 1000)}s exceeded)`);
            failure.name = 'AbortError';
        }
        if (trackConnection && typeof ConnectionMonitor !== 'undefined' && typeof ConnectionMonitor.recordFailure === 'function') {
            ConnectionMonitor.recordFailure(failure);
        }
        throw failure;
    } finally {
        clearTimeout(timeoutId);
    }
}

async function fetchWithTimeout(url, options = {}, timeout = API_CONFIG.TIMEOUT, trackConnection = true) {
    const isRelative = typeof url === 'string' && url.startsWith('/');
    // Once the fallback is active, talk to the custom domain directly.
    const target = (apiFallbackActive && !apiFallbackBlocked && canUseApiFallback() && isRelative)
        ? API_FALLBACK_URL + url
        : url;

    try {
        return await fetchOnce(target, options, timeout, trackConnection);
    } catch (err) {
        // A cached page can enforce an old CSP that blocks the custom domain.
        // Report it once and stop using the blocked URL for this page load.
        if (!apiFallbackBlocked && target !== url && isCspRefusal(err)) {
            apiFallbackBlocked = true;
            notifyFallbackBlocked();
        }
        if (apiFallbackActive || apiFallbackBlocked || !canUseApiFallback() || !isRelative || !isNetworkFetchFailure(err)) {
            throw err;
        }
        // workers.dev is unreachable on this network: retry on the custom domain.
        activateApiFallback();
        try {
            return await fetchOnce(API_FALLBACK_URL + url, options, timeout, trackConnection);
        } catch (retryErr) {
            if (isCspRefusal(retryErr)) {
                apiFallbackBlocked = true;
                notifyFallbackBlocked();
            }
            throw retryErr;
        }
    }
}

class Auth {
    static getToken() {
        return localStorage.getItem('auth_token');
    }

    // Expose the resolved base URL for other modules (e.g., ConnectionMonitor).
    // An empty string means same-origin (relative URLs).
    static getBaseUrl() {
        return API_CONFIG.BASE_URL;
    }

    // Effective base URL, including the automatic custom-domain fallback that
    // kicks in when *.workers.dev is blocked by the user's network.
    static getEffectiveBaseUrl() {
        return (apiFallbackActive && !apiFallbackBlocked && canUseApiFallback()) ? API_FALLBACK_URL : API_CONFIG.BASE_URL;
    }

    static getUser() {
        try {
            const user = localStorage.getItem('auth_user');
            return user ? JSON.parse(user) : null;
        } catch (e) {
            console.warn('Corrupted auth_user in localStorage:', e);
            localStorage.removeItem('auth_user');
            return null;
        }
    }

    static isAuthenticated() {
        const token = this.getToken();
        if (!token) return false;

        if (this.isTokenExpired(token)) {
            // Do not call logout() immediately if we have a refresh token available.
            // ensureToken() will attempt to refresh the session asynchronously.
            if (this.getRefreshToken()) {
                return true;
            }
            this.logout();
            return false;
        }

        return true;
    }

    static isTokenExpired(token) {
        try {
            if (!token || typeof token !== 'string') return true;
            const parts = token.split('.');
            if (parts.length !== 3) return true;

            const base64Url = parts[1];
            let base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
            // Restore base64 padding
            const padLength = (4 - (base64.length % 4)) % 4;
            base64 += '='.repeat(padLength);

            const jsonPayload = decodeURIComponent(atob(base64).split('').map(function (c) {
                return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
            }).join(''));

            const payload = JSON.parse(jsonPayload);

            // Check if expired (exp is in seconds). Fail closed when exp is missing/invalid.
            if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return true;
            
            // Add a 60-second buffer to account for clock skew and network latency
            const bufferMs = 60 * 1000;
            return Date.now() + bufferMs >= payload.exp * 1000;
        } catch (e) {
            console.warn('Error checking token expiry:', e);
            return true; // Assume expired on error
        }
    }

    static async register(email, password, username = null) {
        try {
            const body = { email, password };
            if (username) body.username = username;

            const response = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/auth/register`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });

            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                const message = typeof data.error === 'string' && data.error
                    ? data.error
                    : (response.status === 429 ? 'Terlalu banyak percobaan. Coba lagi sebentar lagi.' : 'Registrasi gagal');
                throw new Error(message);
            }
            return data;
        } catch (e) {
            console.error('Register Error:', e);
            throw e;
        }
    }

    static async login(email, password) {
        try {
            const response = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });

            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                const message = typeof data.error === 'string' && data.error
                    ? data.error
                    : (response.status === 429 ? 'Terlalu banyak percobaan. Coba lagi sebentar lagi.' : 'Login gagal');
                throw new Error(message);
            }
            if (!data.token) {
                throw new Error('Login gagal');
            }

            // Save Session
            localStorage.setItem('auth_token', data.token);
            if (typeof data.refreshToken === 'string' && data.refreshToken) {
                localStorage.setItem('auth_refresh_token', data.refreshToken);
            } else {
                localStorage.removeItem('auth_refresh_token');
            }
            localStorage.setItem('auth_user', JSON.stringify(data.user));

            return data;
        } catch (e) {
            console.error('Login Error:', e);
            throw e;
        }
    }


    static logout() {
        localStorage.removeItem('auth_token');
        localStorage.removeItem('auth_refresh_token');
        localStorage.removeItem('auth_user');
        // Redirect handled by caller or window location reload
    }

    /**
     * Clear the local session immediately, then best-effort revoke the current
     * refresh token server-side so a copied token cannot be replayed after logout.
     */
    static async logoutSession() {
        const refreshToken = this.getRefreshToken();
        this.logout();
        if (!refreshToken) return;
        try {
            await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/auth/logout`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refreshToken }),
                keepalive: true
            }, 4000, false);
        } catch (e) {
            // Local logout already succeeded; a server outage must not block it.
            console.warn('Server logout revocation failed:', e && e.message ? e.message : e);
        }
    }

    /**
     * Invalidate local session, redirect to login, and return a tagged error.
     * Callers must NOT continue with destructive cache/sync operations after this.
     */
    static _expireSession() {
        this.logout();
        window.location.replace('login.html');
        const err = new Error('Session expired');
        err.isAuthError = true;
        return err;
    }

    static async logoutAll() {
        await this.ensureToken();
        if (!this.isAuthenticated()) return { success: false, error: 'Not authenticated' };
        try {
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/auth/logout-all`, {
                method: 'POST',
                headers: this.getHeaders()
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.error || 'Server returned ' + res.status);
            }
            return { success: true };
        } catch (e) {
            console.error('Logout All Failed:', e);
            return { success: false, error: e.message };
        }
    }

    static getHeaders() {
        const token = this.getToken();
        return {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
        };
    }

    // --- REFRESH TOKEN LOGIC ---

    static _refreshPromise = null; // Mutex: prevent concurrent refresh calls
    static _prefUpdateQueue = null; // Serialize preference updates (no lost merges)

    static getRefreshToken() {
        return localStorage.getItem('auth_refresh_token');
    }

    static async refreshSession() {
        // SECURITY: Prevent concurrent refresh calls (race condition fix)
        if (this._refreshPromise) return this._refreshPromise;

        this._refreshPromise = this._withRefreshLock();
        try {
            return await this._refreshPromise;
        } finally {
            this._refreshPromise = null;
        }
    }

    static async _withRefreshLock() {
        // Serialize rotation across tabs so two tabs never present the same
        // single-use refresh token (which the server treats as token reuse).
        if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
            let entered = false;
            try {
                return await navigator.locks.request('journal-finance-auth-refresh', async () => {
                    entered = true;
                    // Another tab may have completed the refresh while we waited.
                    const currentToken = this.getToken();
                    if (currentToken && !this.isTokenExpired(currentToken)) {
                        return currentToken;
                    }
                    return this._doRefreshSession();
                });
            } catch (e) {
                // Only fall back when acquiring the lock itself failed; never retry a
                // refresh that already reached the network (avoids double rotation).
                if (entered || (e && e.isAuthError)) throw e;
            }
        }
        return this._doRefreshSession();
    }

    static async _doRefreshSession() {
        const refreshToken = this.getRefreshToken();
        if (!refreshToken) {
            const err = new Error('No refresh token available');
            err.isAuthError = true;
            throw err;
        }

        let res;
        try {
            res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/auth/refresh`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refreshToken })
            });
        } catch (e) {
            // Network/timeout error - do NOT call logout() here to preserve offline state
            console.warn('Network/timeout error during session refresh:', e);
            throw e;
        }

        if (!res.ok) {
            // Only treat 4xx errors (except 429 rate limit) as definitive auth/validation failures.
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
                const err = new Error('Session expired or invalid');
                err.isAuthError = true;
                this.logout();
                throw err;
            } else {
                throw new Error(`Server returned error status: ${res.status}`);
            }
        }

        try {
            const data = await res.json();
            if (!data || typeof data.token !== 'string' || !data.token) {
                throw new Error('Invalid refresh response');
            }
            localStorage.setItem('auth_token', data.token); // Update Access Token
            // SECURITY: Always update refresh token (rotation)
            if (typeof data.refreshToken === 'string' && data.refreshToken) {
                localStorage.setItem('auth_refresh_token', data.refreshToken);
            }

            return data.token;
        } catch (e) {
            console.error('Failed to parse refresh response:', e);
            throw e;
        }
    }

    static async ensureToken() {
        const token = this.getToken();
        if (!token) {
            // If access token is missing but refresh token exists, attempt session recovery
            const refreshToken = this.getRefreshToken();
            if (refreshToken) {
                try {
                    await this.refreshSession();
                    return;
                } catch (e) {
                    if (e.isAuthError) {
                        throw this._expireSession();
                    }
                    throw e;
                }
            }
            return; // Let downstream handle missing token (401)
        }

        if (this.isTokenExpired(token)) {
            // Token expired, try refresh
            const refreshToken = this.getRefreshToken();
            if (refreshToken) {
                try {
                    await this.refreshSession();
                } catch (e) {
                    // Only logout and redirect if it's a definitive authentication error.
                    // If it's a network error/timeout, do NOT log out (so offline mode remains functional).
                    if (e.isAuthError) {
                        throw this._expireSession();
                    } else {
                        console.warn('Silent refresh network failure (keeping session):', e);
                        throw e;
                    }
                }
            } else {
                // No refresh token available, session is fully expired
                throw this._expireSession();
            }
        }
    }

    // --- FULL CLOUD API ---

    static async fetchEntries(etag = null, trackConnection = true) {
        await this.ensureToken();
        // Never treat a missing/expired session as an empty cloud dataset:
        // callers like performSync would otherwise wipe the local cache.
        if (!this.isAuthenticated()) throw this._expireSession();
        try {
            const headers = this.getHeaders();
            if (etag) {
                headers['If-None-Match'] = etag;
            }
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/entries`, {
                headers
            }, API_CONFIG.TIMEOUT, trackConnection);

            if (res.status === 304) {
                const empty = [];
                empty.notModified = true;
                empty.etag = etag;
                return empty;
            }

            if (res.status === 401) {
                throw this._expireSession();
            }
            if (!res.ok) throw new Error('Failed to fetch entries');
            const json = await res.json();
            const list = json.success ? json.data : [];
            list.notModified = false;
            list.etag = res.headers.get('ETag') || null;
            return list;
        } catch (e) {
            console.error('Fetch Entries Error:', e);
            throw e;
        }
    }

    static async fetchImage(id) {
        await this.ensureToken();
        if (!this.isAuthenticated()) return null;
        // SECURITY: Sanitize ID to prevent path injection
        const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
        if (!safeId) return null;
        try {
            // Lazy image loading is non-critical: don't raise the global connection banner for it.
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/entries/${safeId}/image`, {
                headers: this.getHeaders()
            }, API_CONFIG.TIMEOUT, false);
            if (!res.ok) return null;
            const json = await res.json();
            return json.success ? json.imageData : null;
        } catch {
            return null;
        }
    }

    static async saveEntry(entry) {
        await this.ensureToken();
        if (!this.isAuthenticated()) throw new Error('Unauthorized');
        try {
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/entries`, {
                method: 'POST',
                headers: this.getHeaders(),
                body: JSON.stringify(entry)
            });

            if (res.status === 401) {
                throw this._expireSession();
            }

            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.error || 'Failed to save');
            }
            return await res.json();
        } catch (e) {
            console.error('Save Entry Error:', e);
            throw e;
        }
    }

    static async deleteEntry(id) {
        await this.ensureToken();
        if (!this.isAuthenticated()) throw new Error('Unauthorized');
        // SECURITY: Sanitize ID to prevent path injection
        const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
        if (!safeId) throw new Error('Invalid entry ID');
        try {
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/entries/${safeId}`, {
                method: 'DELETE',
                headers: this.getHeaders()
            });

            if (res.status === 401) {
                throw this._expireSession();
            }

            if (!res.ok) throw new Error('Failed to delete');
            return true;
        } catch (e) {
            console.error('Delete Entry Error:', e);
            throw e;
        }
    }

    // Serialize preference updates to avoid lost merges from concurrent toggles.
    static updatePreferences(preferences) {
        if (!this._prefUpdateQueue) this._prefUpdateQueue = Promise.resolve();
        const task = this._prefUpdateQueue.then(() => this._doUpdatePreferences(preferences));
        this._prefUpdateQueue = task.catch(() => { /* keep queue alive */ });
        return task;
    }

    static async _doUpdatePreferences(preferences) {
        await this.ensureToken();
        if (!this.isAuthenticated()) return;
        try {
            // Merge with existing preferences so we don't overwrite
            // Send only the partial patch; the server merges atomically per key across devices.
            const mergedPrefs = { ...preferences };

            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/user/preferences`, {
                method: 'PUT',
                headers: this.getHeaders(),
                body: JSON.stringify({ preferences: mergedPrefs })
            }, API_CONFIG.TIMEOUT, false);

            if (res.status === 401) {
                throw this._expireSession();
            }
            if (!res.ok) throw new Error('Failed to update preferences');
            const json = await res.json();

            // Update local user object
            const updatedUser = this.getUser();
            if (updatedUser) {
                updatedUser.preferences = json.preferences;
                localStorage.setItem('auth_user', JSON.stringify(updatedUser));
            }
            return json.preferences;
        } catch (e) {
            console.error('Update Preferences Error:', e);
            throw e;
        }
    }

    /**
     * FETCH PREFERENCES FROM CLOUD (Real-time Sync)
     * Called during every sync cycle to get the latest preferences from the server.
     * This ensures cross-device changes are picked up even without re-login.
     */
    static async fetchPreferences() {
        await this.ensureToken();
        if (!this.isAuthenticated()) return null;
        try {
            // Background preference sync is non-fatal; core sync handles connection banners.
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/user/preferences`, {
                method: 'GET',
                headers: this.getHeaders()
            }, API_CONFIG.TIMEOUT, false);

            if (res.status === 401) {
                throw this._expireSession();
            }
            if (!res.ok) throw new Error('Failed to fetch preferences');
            const json = await res.json();

            if (json.success && json.preferences) {
                // Update local user cache with fresh preferences
                const user = this.getUser();
                if (user) {
                    user.preferences = json.preferences;
                    localStorage.setItem('auth_user', JSON.stringify(user));
                }
                return json.preferences;
            }
            return null;
        } catch (e) {
            if (e && e.isAuthError) throw e;
            console.warn('Fetch Preferences Error (non-fatal):', e);
            return null; // Non-fatal: fallback to cached preferences
        }
    }

    static async syncWithCloud(entries) {
        await this.ensureToken();
        if (!this.isAuthenticated()) throw this._expireSession();
        try {
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/data/sync`, {
                method: 'POST',
                headers: this.getHeaders(),
                body: JSON.stringify({ entries })
            });

            if (res.status === 401) {
                throw this._expireSession();
            }

            if (!res.ok) throw new Error('Sync failed');
            const json = await res.json();
            return json.success ? json.entries : [];
        } catch (e) {
            console.error('Sync Error:', e);
            throw e;
        }
    }

    static async resetCloud() {
        await this.ensureToken();
        if (!this.isAuthenticated()) throw this._expireSession();
        try {
            const res = await fetchWithTimeout(`${API_CONFIG.BASE_URL}/api/data/reset`, {
                method: 'DELETE',
                headers: this.getHeaders()
            });

            if (res.status === 401) {
                throw this._expireSession();
            }

            if (!res.ok) throw new Error('Gagal menghapus data cloud');
            return await res.json();
        } catch (e) {
            console.error('Reset Cloud Error:', e);
            throw e;
        }
    }
}


// Global expose
window.Auth = Auth;
