/**
 * Cloudflare Worker Backend for JournalFinance
 * SERVING API + STATIC ASSETS (Hybrid Mode)
 */

// ============================================================
// CONFIGURATION CONSTANTS
// ============================================================
const CONSTANTS = {
    // Rate Limiting
    RATE_LIMIT_MAX_REQUESTS: 100,           // Max requests per window
    RATE_LIMIT_WINDOW_MS: 60000,            // 60 seconds
    RATE_LIMIT_CLEANUP_INTERVAL_MS: 300000, // 5 minutes
    RATE_LIMIT_MAX_IPS: 1000,               // Max IPs to track
    RATE_LIMIT_EVICTION_PERCENT: 0.2,       // Evict 20% when full

    // JWT Token Expiration
    JWT_ACCESS_TOKEN_EXPIRE_SEC: 900,       // 15 minutes (short-lived for security)
    JWT_REFRESH_TOKEN_EXPIRE_SEC: 7776000,  // 90 days (long-lived for UX)

    // Password Security
    // OWASP recommends 600,000 iterations for PBKDF2-HMAC-SHA256, but the
    // Cloudflare Workers WebCrypto implementation rejects anything above
    // 100,000 ("Pbkdf2 failed: iteration counts above 100000 are not supported"),
    // so 100,000 is the strongest setting this platform can run.
    PBKDF2_ITERATIONS: 100000,              // Platform maximum (Workers WebCrypto cap)
    PBKDF2_KEY_LENGTH: 256,                 // 256 bits
    PBKDF2_SALT_LENGTH: 16,                 // 16 bytes (128 bits)

    // Validation Limits
    MAX_ENTRY_ID_LENGTH: 50,
    MAX_TITLE_LENGTH: 200,
    MAX_REASON_LENGTH: 5000,
    MAX_EMAIL_LENGTH: 255,
    MAX_PASSWORD_LENGTH: 128,
    MIN_PASSWORD_LENGTH: 8,
    MAX_USERNAME_LENGTH: 30,
    MIN_USERNAME_LENGTH: 3,
    MAX_IMAGE_SIZE_BYTES: 10 * 1024 * 1024, // 10MB
    MAX_AMOUNT_VALUE: 1e12,                  // 1 trillion
    MIN_AMOUNT_VALUE: -1e12,
    MAX_FUTURE_TIMESTAMP_MS: 86400000,       // 24 hours clock skew tolerance
};

const DUMMY_PASSWORD_HASH = `pbkdf2$${CONSTANTS.PBKDF2_ITERATIONS}$${'0'.repeat(32)}$${'0'.repeat(64)}`;
// Millisecond-precision sync marker. The schema historically stored seconds,
// which made ETags collide when two writes happened within the same second.
const SQL_NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

/**
 * Parse a JSON request body without throwing.
 * Returns { ok: true, body } on success or { ok: false } for malformed JSON,
 * so callers can answer 400 instead of leaking an internal 500 error.
 */
async function readJsonBody(request) {
    try {
        return { ok: true, body: await request.json() };
    } catch {
        return { ok: false, body: null };
    }
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Parse a numeric input strictly. Only finite JSON numbers or plain decimal
 * strings are accepted; booleans, arrays, objects and partial strings like
 * "12abc" or "0x10" return NaN.
 */
function parseStrictNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) return NaN;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
}

/**
 * Parse a millisecond timestamp strictly. Partial numeric strings and floats
 * are rejected so callers can fall back deterministically.
 */
function parseStrictTimestamp(value) {
    if (typeof value === 'number') {
        return Number.isInteger(value) && value >= 0 ? value : NaN;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^\d+$/.test(trimmed)) return NaN;
        return Number(trimmed);
    }
    return NaN;
}

function parseBooleanFlag(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * Round to 4 decimal places without overflowing JS safe integers at large
 * magnitudes (amount * 10000 exceeds 2^53 near 1e12).
 */
function roundFinancialAmount(amount) {
    return Number(amount.toFixed(4));
}

function isJsonContentType(headerValue) {
    if (typeof headerValue !== 'string') return false;
    return headerValue.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

export default {
    async fetch(request, env, _ctx) {
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;

        // SECURITY: Strict CORS - Restrict to specific origins
        // In production, set env.ALLOWED_ORIGIN to your production domain
        const requestOrigin = request.headers.get('Origin');
        const allowedOrigins = [
            'https://catatan.arfan.biz.id', // Custom domain (primary)
            'https://catatan.arfan-hidayat-priyantono.workers.dev',
            'https://journal-finance.pages.dev', // Cloudflare Pages
            'https://yuukinaesa.github.io', // GitHub Pages (frontend)
            env.ALLOWED_ORIGIN // Custom origin from environment variable
        ].filter(Boolean); // Remove undefined values

        let corsOrigin = requestOrigin && allowedOrigins.includes(requestOrigin)
            ? requestOrigin
            : allowedOrigins[0]; // Default to first allowed origin

        // For local development ONLY, allow localhost (strict check)
        if (requestOrigin && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
            if (requestOrigin === 'http://localhost:8787' || requestOrigin === 'http://127.0.0.1:8787' ||
                requestOrigin === 'http://localhost:3000' || requestOrigin === 'http://127.0.0.1:3000') {
                corsOrigin = requestOrigin;
            }
        }

        // Dynamic connect-src to support local development connections and WS/HMR
        const localConnect = (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
            ? " http://127.0.0.1:8787 ws://127.0.0.1:8787 http://localhost:8787 ws://localhost:8787 http://localhost:3000 ws://localhost:3000 http://127.0.0.1:3000 ws://127.0.0.1:3000"
            : "";
        const cspHeader = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' https://catatan.arfan.biz.id https://catatan.arfan-hidayat-priyantono.workers.dev${localConnect}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests;`;

        // CORS Headers - NOW RESTRICTED
        const corsHeaders = {
            'Access-Control-Allow-Origin': corsOrigin,
            'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS, DELETE',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-None-Match',
            'Access-Control-Expose-Headers': 'ETag',
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store', // SECURITY: Prevent caching of authenticated responses
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': cspHeader,
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
            'Vary': 'Origin' // Important for caching correctness
        };

        if (method === 'OPTIONS') {
            return new Response(null, { headers: corsHeaders });
        }

        // --- SECURITY: RATE LIMITING (Memory-based for Hot Isolate) ---
        // 100 requests per minute per IP with LRU eviction to prevent memory leak
        const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
        const currentTime = Date.now();

        if (!globalThis.rateLimiter) {
            globalThis.rateLimiter = new Map();
            globalThis.rateLimiterLastCleanup = currentTime;
        }
        const limiter = globalThis.rateLimiter;

        // Only count API traffic. Static assets (run_worker_first = true) are
        // normally served/cached by Cloudflare and must not burn the API quota.
        if (path.startsWith('/api/')) {
            const limitData = limiter.get(clientIp) || { count: 0, lastReset: currentTime };

            // Reset every 60 seconds
            if (currentTime - limitData.lastReset > CONSTANTS.RATE_LIMIT_WINDOW_MS) {
                limitData.count = 0;
                limitData.lastReset = currentTime;
            }

            limitData.count++;
            limiter.set(clientIp, limitData);

            if (limitData.count > CONSTANTS.RATE_LIMIT_MAX_REQUESTS) {
                console.warn(JSON.stringify({ event: 'RATE_LIMIT_EXCEEDED', ip: this.maskIP(clientIp), path, count: limitData.count, timestamp: currentTime }));
                return new Response(JSON.stringify({ error: 'Too Many Requests (Rate Limit Exceeded)' }), {
                    status: 429,
                    headers: { ...corsHeaders, 'Retry-After': '60' }
                });
            }
        }

        // --- AUTH SPECIFIC RATE LIMITING ---
        // Brute-force protection for login and registration endpoints (max 5 attempts/min per IP)
        if (path === '/api/auth/login' || path === '/api/auth/register') {
            if (!globalThis.authRateLimiter) globalThis.authRateLimiter = new Map();
            const authLimiter = globalThis.authRateLimiter;
            const authLimitData = authLimiter.get(clientIp) || { count: 0, lastReset: currentTime };
            if (currentTime - authLimitData.lastReset > 60000) { // 1 minute
                authLimitData.count = 0;
                authLimitData.lastReset = currentTime;
            }
            authLimitData.count++;
            authLimiter.set(clientIp, authLimitData);
            if (authLimitData.count > 5) { // Max 5 auth attempts per minute
                console.warn(JSON.stringify({ event: 'AUTH_RATE_LIMIT_EXCEEDED', ip: this.maskIP(clientIp), path, count: authLimitData.count, timestamp: currentTime }));
                return new Response(JSON.stringify({ error: 'Too Many Auth Attempts. Try again later.' }), {
                    status: 429,
                    headers: { ...corsHeaders, 'Retry-After': '60' }
                });
            }
            // Secure cleanup: Evict oldest 20% of entries instead of clearing all (prevents rate-limit reset bypass)
            if (authLimiter.size > 1000) {
                const entriesToRemove = 200;
                const iterator = authLimiter.keys();
                for (let i = 0; i < entriesToRemove; i++) {
                    const key = iterator.next().value;
                    if (key) authLimiter.delete(key);
                }
            }
        }
        // -----------------------------------------------------------

        // MEMORY LEAK FIX: Periodic cleanup of old entries (every 5 minutes)
        // This prevents unbounded growth from unique IPs
        if (currentTime - globalThis.rateLimiterLastCleanup > CONSTANTS.RATE_LIMIT_CLEANUP_INTERVAL_MS) {
            const maxEntries = CONSTANTS.RATE_LIMIT_MAX_IPS; // Keep at most 1000 IPs in memory
            if (limiter.size > maxEntries) {
                // Remove oldest 20% of entries (simple LRU)
                const entriesToRemove = Math.floor(limiter.size * CONSTANTS.RATE_LIMIT_EVICTION_PERCENT);
                const iterator = limiter.keys();
                for (let i = 0; i < entriesToRemove; i++) {
                    const key = iterator.next().value;
                    if (key) limiter.delete(key);
                }
            }
            globalThis.rateLimiterLastCleanup = currentTime;
        }
        // -----------------------------------------------------------

        try {
            // 1. API ROUTES
            if (path.startsWith('/api/')) {
                // Health Check (for ConnectionMonitor)
                if (path === '/api/health' && method === 'GET') {
                    return new Response(JSON.stringify({
                        status: 'ok',
                        timestamp: Date.now(),
                        version: '2.1.0'
                    }), {
                        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
                    });
                }

                // Auth Routes
                if (path === '/api/auth/register' && method === 'POST') return await this.register(request, env, corsHeaders);
                if (path === '/api/auth/login' && method === 'POST') return await this.login(request, env, corsHeaders);

                // REFRESH TOKEN ENDPOINT - Rotating refresh token with reuse detection
                if (path === '/api/auth/refresh' && method === 'POST') {
                    let body;
                    try {
                        body = await request.json();
                    } catch {
                        return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), {
                            status: 400,
                            headers: corsHeaders
                        });
                    }
                    const refreshToken = body && typeof body === 'object' && !Array.isArray(body) ? body.refreshToken : null;

                    if (typeof refreshToken !== 'string' || !refreshToken) {
                        return new Response(JSON.stringify({ error: 'Refresh token required' }), {
                            status: 400,
                            headers: corsHeaders
                        });
                    }

                    if (!env.JWT_SECRET) {
                        console.error(JSON.stringify({ event: 'AUTH_REFRESH_FAILED', reason: 'Server configuration error', timestamp: Date.now() }));
                        return new Response(JSON.stringify({ error: 'Server configuration error' }), {
                            status: 500,
                            headers: corsHeaders
                        });
                    }

                    // Only token parsing/verification failures are auth errors (401).
                    // Unexpected DB/infrastructure errors bubble up as 500 so clients keep sessions.
                    let payload;
                    try {
                        payload = await this.verifyToken(refreshToken, env.JWT_SECRET);
                    } catch {
                        console.warn(JSON.stringify({ event: 'AUTH_REFRESH_FAILED', reason: 'Invalid or expired refresh token', timestamp: Date.now() }));
                        return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                            status: 401,
                            headers: corsHeaders
                        });
                    }

                    // Ensure it's actually a refresh token
                    if (!payload || typeof payload !== 'object' || payload.type !== 'refresh') {
                        return new Response(JSON.stringify({ error: 'Invalid token type' }), {
                            status: 403,
                            headers: corsHeaders
                        });
                    }

                        // Check token version (logout-all invalidation)
                        const user = await env.DB.prepare('SELECT id, email, username, token_version FROM users WHERE id = ?').bind(payload.id).first();
                        if (!user) {
                            // Same generic response as other invalid refresh attempts
                            return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                status: 401,
                                headers: corsHeaders
                            });
                        }

                        const currentVersion = user.token_version || 1;
                        if (payload.v !== currentVersion) {
                            return new Response(JSON.stringify({ error: 'Token invalidated (logged out)' }), {
                                status: 401,
                                headers: corsHeaders
                            });
                        }

                        const nowSec = Math.floor(Date.now() / 1000);
                        const tokenHash = await this.sha256Hex(refreshToken);
                        const oldJti = typeof payload.jti === 'string' && payload.jti ? payload.jti : null;

                        // Rotating tokens issued after migration have a jti row. Legacy tokens without
                        // jti are accepted once and rotated into the tracked system.
                        if (oldJti) {
                            const stored = await env.DB.prepare(
                                'SELECT jti, user_id, token_hash, expires_at, revoked, replaced_by FROM refresh_tokens WHERE jti = ?'
                            ).bind(oldJti).first();

                            if (!stored) {
                                return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                    status: 401,
                                    headers: corsHeaders
                                });
                            }

                            if (stored.user_id !== user.id) {
                                return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                    status: 401,
                                    headers: corsHeaders
                                });
                            }

                            const hashMatches = this.constantTimeCompare(stored.token_hash, tokenHash);
                            if (!hashMatches) {
                                return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                    status: 401,
                                    headers: corsHeaders
                                });
                            }

                            if (stored.revoked) {
                                // Reuse of an already-rotated/revoked token: assume theft, kill the session family.
                                await env.DB.batch([
                                    env.DB.prepare('UPDATE users SET token_version = IFNULL(token_version, 1) + 1 WHERE id = ?').bind(user.id),
                                    env.DB.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0').bind(user.id)
                                ]);
                                console.warn(JSON.stringify({
                                    event: 'AUTH_REFRESH_REUSE_DETECTED',
                                    userId: user.id,
                                    email: this.maskEmail(user.email),
                                    timestamp: Date.now()
                                }));
                                return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                    status: 401,
                                    headers: corsHeaders
                                });
                            }

                            if (typeof stored.expires_at !== 'number' || stored.expires_at <= nowSec) {
                                return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                    status: 401,
                                    headers: corsHeaders
                                });
                            }
                        }

                        // Issue new access token + rotated refresh token
                        const newJti = crypto.randomUUID();
                        const newTokenPayload = {
                            id: user.id,
                            email: user.email,
                            username: user.username,
                            v: currentVersion
                        };
                        const newAccessToken = await this.signToken(newTokenPayload, env.JWT_SECRET, 'access');
                        const newRefreshToken = await this.signToken({ ...newTokenPayload, jti: newJti }, env.JWT_SECRET, 'refresh');
                        const newHash = await this.sha256Hex(newRefreshToken);
                        const newExpiresAt = nowSec + CONSTANTS.JWT_REFRESH_TOKEN_EXPIRE_SEC;

                        // Atomically consume the old token and store the replacement in a
                        // single D1 transaction. The guarded INSERT only writes when the old
                        // row was consumed by this exact rotation, so a transient INSERT
                        // failure rolls the rotation back instead of locking the user out.
                        if (oldJti) {
                            const rotateResults = await env.DB.batch([
                                env.DB.prepare(
                                    'UPDATE refresh_tokens SET revoked = 1, replaced_by = ? WHERE jti = ? AND revoked = 0'
                                ).bind(newJti, oldJti),
                                env.DB.prepare(`
                                    INSERT INTO refresh_tokens (jti, user_id, token_hash, expires_at, revoked)
                                    SELECT ?, ?, ?, ?, 0
                                    WHERE EXISTS (
                                        SELECT 1 FROM refresh_tokens
                                        WHERE jti = ? AND revoked = 1 AND replaced_by = ?
                                    )
                                `).bind(newJti, user.id, newHash, newExpiresAt, oldJti, newJti)
                            ]);
                            const consumed = rotateResults && rotateResults[0];
                            if (!consumed || !consumed.meta || consumed.meta.changes !== 1) {
                                await env.DB.batch([
                                    env.DB.prepare('UPDATE users SET token_version = IFNULL(token_version, 1) + 1 WHERE id = ?').bind(user.id),
                                    env.DB.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0').bind(user.id)
                                ]);
                                console.warn(JSON.stringify({
                                    event: 'AUTH_REFRESH_REUSE_DETECTED',
                                    userId: user.id,
                                    email: this.maskEmail(user.email),
                                    timestamp: Date.now()
                                }));
                                return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
                                    status: 401,
                                    headers: corsHeaders
                                });
                            }
                        } else {
                            await env.DB.prepare(
                                'INSERT INTO refresh_tokens (jti, user_id, token_hash, expires_at, revoked) VALUES (?, ?, ?, ?, 0)'
                            ).bind(newJti, user.id, newHash, newExpiresAt).run();
                        }
                        await this.cleanupExpiredRefreshTokens(env, nowSec);

                        console.log(JSON.stringify({ event: 'AUTH_REFRESH_SUCCESS', userId: user.id, email: this.maskEmail(user.email), timestamp: Date.now() }));
                        return new Response(JSON.stringify({
                            success: true,
                            accessToken: newAccessToken,
                            token: newAccessToken, // Backward compatibility
                            refreshToken: newRefreshToken, // SECURITY: Rotate refresh token
                            expiresIn: CONSTANTS.JWT_ACCESS_TOKEN_EXPIRE_SEC
                        }), { headers: corsHeaders });
                }

                // SINGLE-SESSION LOGOUT - Revoke only the presented refresh token
                if (path === '/api/auth/logout' && method === 'POST') {
                    let body;
                    try {
                        body = await request.json();
                    } catch {
                        return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), {
                            status: 400,
                            headers: corsHeaders
                        });
                    }
                    const refreshToken = body && typeof body === 'object' && !Array.isArray(body) ? body.refreshToken : null;
                    if (typeof refreshToken !== 'string' || !refreshToken) {
                        return new Response(JSON.stringify({ error: 'Refresh token required' }), {
                            status: 400,
                            headers: corsHeaders
                        });
                    }
                    if (!env.JWT_SECRET) {
                        console.error(JSON.stringify({ event: 'AUTH_LOGOUT_FAILED', reason: 'Server configuration error', timestamp: Date.now() }));
                        return new Response(JSON.stringify({ error: 'Server configuration error' }), {
                            status: 500,
                            headers: corsHeaders
                        });
                    }

                    let payload = null;
                    try {
                        payload = await this.verifyToken(refreshToken, env.JWT_SECRET);
                    } catch {
                        payload = null;
                    }

                    // Idempotent logout: invalid/expired tokens are already unusable.
                    if (!payload || typeof payload !== 'object' || payload.type !== 'refresh' ||
                        payload.id === undefined || payload.id === null) {
                        return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
                    }

                    const logoutJti = typeof payload.jti === 'string' && payload.jti ? payload.jti : null;
                    if (logoutJti) {
                        const stored = await env.DB.prepare(
                            'SELECT jti, user_id, token_hash FROM refresh_tokens WHERE jti = ?'
                        ).bind(logoutJti).first();
                        if (stored && stored.user_id === payload.id) {
                            const presentedHash = await this.sha256Hex(refreshToken);
                            if (this.constantTimeCompare(stored.token_hash, presentedHash)) {
                                await env.DB.prepare(
                                    'UPDATE refresh_tokens SET revoked = 1 WHERE jti = ? AND revoked = 0'
                                ).bind(logoutJti).run();
                            }
                        }
                    } else {
                        // Legacy tokens have no tracked row; invalidate this account's tokens once.
                        const user = await env.DB.prepare(
                            'SELECT id, token_version FROM users WHERE id = ?'
                        ).bind(payload.id).first();
                        const currentVersion = user ? (user.token_version || 1) : null;
                        if (user && payload.v === currentVersion) {
                            await env.DB.batch([
                                env.DB.prepare('UPDATE users SET token_version = IFNULL(token_version, 1) + 1 WHERE id = ?').bind(user.id),
                                env.DB.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0').bind(user.id)
                            ]);
                        }
                    }

                    console.log(JSON.stringify({ event: 'AUTH_LOGOUT_SUCCESS', userId: payload.id, timestamp: Date.now() }));
                    return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
                }

                if (path === '/api/auth/logout-all' && method === 'POST') {
                    const user = await this.verifyAuth(request, env);
                    if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });

                    await env.DB.batch([
                        env.DB.prepare('UPDATE users SET token_version = IFNULL(token_version, 1) + 1 WHERE id = ?').bind(user.id),
                        env.DB.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0').bind(user.id)
                    ]);
                    console.log(JSON.stringify({ event: 'AUTH_LOGOUT_ALL', userId: user.id, email: this.maskEmail(user.email), timestamp: Date.now() }));
                    return new Response(JSON.stringify({ success: true, message: 'All sessions invalidated' }), { headers: corsHeaders });
                }

                // User Preferences - GET (Fetch latest from cloud)
                if (path === '/api/user/preferences' && method === 'GET') {
                    const user = await this.verifyAuth(request, env);
                    if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });

                    try {
                        const row = await env.DB.prepare('SELECT preferences FROM users WHERE id = ?')
                            .bind(user.id)
                            .first();

                        const preferences = this.parsePreferencesObject(row && row.preferences, {});
                        return new Response(JSON.stringify({ success: true, preferences }), { headers: corsHeaders });
                    } catch {
                        return new Response(JSON.stringify({ error: 'Failed to fetch preferences' }), { status: 500, headers: corsHeaders });
                    }
                }

                // User Preferences - PUT (Update)
                if (path === '/api/user/preferences' && method === 'PUT') {
                    const user = await this.verifyAuth(request, env);
                    if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });

                    let body;
                    try {
                        body = await request.json();
                    } catch {
                        return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), { status: 400, headers: corsHeaders });
                    }
                    const preferences = body && typeof body === 'object' && !Array.isArray(body) ? body.preferences : null;
                    if (!preferences) return new Response(JSON.stringify({ error: 'Preferences required' }), { status: 400, headers: corsHeaders });
                    if (typeof preferences !== 'string' && (typeof preferences !== 'object' || Array.isArray(preferences))) {
                        return new Response(JSON.stringify({ error: 'Invalid preferences format' }), { status: 400, headers: corsHeaders });
                    }

                    // Ensure it's a valid JSON string or object
                    const prefString = typeof preferences === 'string' ? preferences : JSON.stringify(preferences);

                    // SECURITY: Limit preferences size to prevent storage abuse
                    if (prefString.length > 50000) {
                        return new Response(JSON.stringify({ error: 'Preferences too large (max 50KB)' }), { status: 400, headers: corsHeaders });
                    }

                    // VALIDATE BEFORE WRITE: never persist unparseable or non-object preferences
                    let parsedPreferences;
                    try {
                        parsedPreferences = JSON.parse(prefString);
                    } catch {
                        return new Response(JSON.stringify({ error: 'Invalid preferences format' }), { status: 400, headers: corsHeaders });
                    }
                    if (!parsedPreferences || typeof parsedPreferences !== 'object' || Array.isArray(parsedPreferences)) {
                        return new Response(JSON.stringify({ error: 'Invalid preferences format' }), { status: 400, headers: corsHeaders });
                    }

                    // SERVER-SIDE MERGE: partial preference updates from multiple devices are
                    // applied atomically with json_patch so devices cannot overwrite each other's keys.
                    const mergePatch = JSON.stringify(parsedPreferences);
                    await env.DB.prepare(`
                        UPDATE users SET preferences = json_patch(
                            CASE
                                WHEN json_valid(preferences) THEN
                                    CASE WHEN json_type(preferences) = 'object' THEN preferences ELSE '{}' END
                                ELSE '{}'
                            END,
                            ?
                        ) WHERE id = ?
                    `).bind(mergePatch, user.id).run();

                    let mergedPreferences = parsedPreferences;
                    try {
                        const updated = await env.DB.prepare('SELECT preferences FROM users WHERE id = ?')
                            .bind(user.id)
                            .first();
                        mergedPreferences = this.parsePreferencesObject(updated && updated.preferences, parsedPreferences);
                    } catch {
                        // Fallback to client patch if read-back fails; write already succeeded.
                        mergedPreferences = parsedPreferences;
                    }

                    return new Response(JSON.stringify({ success: true, preferences: mergedPreferences }), { headers: corsHeaders });
                }

                // Protected Data Routes
                if (path.startsWith('/api/data') || path.startsWith('/api/entries')) {
                    const user = await this.verifyAuth(request, env);
                    if (!user) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });

                    // 1. GET ALL ENTRIES (Lightweight - No Images) + ETag Quota Optimization
                    if (path === '/api/entries' && method === 'GET') {
                        // CLOUDFLARE QUOTA OPTIMIZATION: per-user monotonic revision
                        // read from a single users row; avoids scanning entries on 304.
                        const etag = await this.getEntriesEtag(env, user.id);

                        const clientEtag = request.headers.get('If-None-Match');
                        if (clientEtag && clientEtag === etag) {
                            return new Response(null, {
                                status: 304,
                                headers: {
                                    ...corsHeaders,
                                    'ETag': etag,
                                    'Cache-Control': 'no-cache'
                                }
                            });
                        }

                        // Select everything EXCEPT image_data to save bandwidth
                        const { results } = await env.DB.prepare('SELECT id, user_id, date, title, type, amount, reason, highlight, pinned, has_image, timestamp, last_synced FROM entries WHERE user_id = ? ORDER BY date DESC, timestamp DESC').bind(user.id).all();

                        const normalized = results.map(e => ({
                            ...e,
                            highlight: !!e.highlight,
                            pinned: !!e.pinned,
                            hasImage: !!e.has_image
                        }));
                        return new Response(JSON.stringify({ success: true, data: normalized }), {
                            headers: {
                                ...corsHeaders,
                                'ETag': etag,
                                'Cache-Control': 'no-cache'
                            }
                        });
                    }

                    // 2. GET SINGLE ENTRY / IMAGE
                    // Pattern: /api/entries/IMAGE_ID/image (strict route matching)
                    const imageMatch = path.match(/^\/api\/entries\/([a-zA-Z0-9_-]+)\/image$/);
                    if (imageMatch && method === 'GET') {
                        const entryId = imageMatch[1];
                        if (entryId.length > CONSTANTS.MAX_ENTRY_ID_LENGTH) {
                            return new Response(JSON.stringify({ error: 'Invalid entry ID' }), { status: 400, headers: corsHeaders });
                        }
                        const entry = await env.DB.prepare('SELECT image_data FROM entries WHERE id = ? AND user_id = ?').bind(entryId, user.id).first();

                        if (entry && entry.image_data) {
                            return new Response(JSON.stringify({ success: true, imageData: entry.image_data }), { headers: corsHeaders });
                        }
                        return new Response(JSON.stringify({ success: false, error: 'Not found' }), { status: 404, headers: corsHeaders });
                    }

                    // 3. CREATE / UPDATE ENTRY (Upsert) - WITH COMPREHENSIVE VALIDATION
                    if (path === '/api/entries' && method === 'POST') {
                        // SECURITY: Validate Content-Type (exact application/json media type)
                        if (!isJsonContentType(request.headers.get('Content-Type'))) {
                            return new Response(JSON.stringify({ error: 'Invalid Content-Type' }), { status: 400, headers: corsHeaders });
                        }

                        const parsed = await readJsonBody(request);
                        if (!parsed.ok) {
                            return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), { status: 400, headers: corsHeaders });
                        }
                        const parsedBody = parsed.body;
                        if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
                            return new Response(JSON.stringify({ error: 'Invalid request payload' }), { status: 400, headers: corsHeaders });
                        }
                        const e = parsedBody;

                        // SECURITY & DATA INTEGRITY: Input Validation

                        // 1. ID Validation (UUID format, max 50 chars)
                        if (!e.id || typeof e.id !== 'string' || e.id.length === 0 || e.id.length > CONSTANTS.MAX_ENTRY_ID_LENGTH) {
                            return new Response(JSON.stringify({ error: 'Invalid or missing ID' }), { status: 400, headers: corsHeaders });
                        }
                        if (!/^[a-zA-Z0-9_-]+$/.test(e.id)) {
                            return new Response(JSON.stringify({ error: 'ID contains invalid characters' }), { status: 400, headers: corsHeaders });
                        }

                        // 2. Date Validation (YYYY-MM-DD calendar check)
                        if (!e.date || typeof e.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) {
                            return new Response(JSON.stringify({ error: 'Invalid date format (use YYYY-MM-DD)' }), { status: 400, headers: corsHeaders });
                        }
                        if (!this.isValidCalendarDate(e.date)) {
                            return new Response(JSON.stringify({ error: 'Invalid date value' }), { status: 400, headers: corsHeaders });
                        }

                        // 3. Title Validation (required, max 200 chars)
                        if (!e.title || typeof e.title !== 'string' || e.title.trim().length === 0 || e.title.length > CONSTANTS.MAX_TITLE_LENGTH) {
                            return new Response(JSON.stringify({ error: `Title required (max ${CONSTANTS.MAX_TITLE_LENGTH} chars)` }), { status: 400, headers: corsHeaders });
                        }
                        const title = this.sanitizeInput(e.title.trim());

                        // 4. Type Validation (whitelist)
                        const validTypes = ['saham', 'kripto', 'barang', 'peristiwa', 'lainnya'];
                        if (!validTypes.includes(e.type)) {
                            return new Response(JSON.stringify({ error: 'Invalid type' }), { status: 400, headers: corsHeaders });
                        }

                        // 5. Amount Validation (strict number, reasonable range, financial rounding)
                        let amount = 0;
                        if (e.amount !== undefined && e.amount !== null) {
                            amount = parseStrictNumber(e.amount);
                            if (!Number.isFinite(amount) || amount < CONSTANTS.MIN_AMOUNT_VALUE || amount > CONSTANTS.MAX_AMOUNT_VALUE) {
                                return new Response(JSON.stringify({ error: 'Invalid amount' }), { status: 400, headers: corsHeaders });
                            }
                            amount = roundFinancialAmount(amount);
                        }

                        // 6. Reason Validation (max 5000 chars)
                        let reason = '';
                        if (e.reason !== undefined && e.reason !== null) {
                            if (typeof e.reason !== 'string' || e.reason.length > CONSTANTS.MAX_REASON_LENGTH) {
                                return new Response(JSON.stringify({ error: `Reason too long (max ${CONSTANTS.MAX_REASON_LENGTH})` }), { status: 400, headers: corsHeaders });
                            }
                            reason = this.sanitizeInput(e.reason);
                        }

                        // 7. Boolean Validation
                        const highlight = parseBooleanFlag(e.highlight);
                        const pinned = parseBooleanFlag(e.pinned);

                        // 8. Timestamp Validation
                        let timestamp = Date.now();
                        if (e.timestamp !== undefined && e.timestamp !== null) {
                            const parsedTimestamp = parseStrictTimestamp(e.timestamp);
                            if (Number.isFinite(parsedTimestamp) && parsedTimestamp <= Date.now() + CONSTANTS.MAX_FUTURE_TIMESTAMP_MS) {
                                timestamp = parsedTimestamp;
                            }
                        }

                        // 9. Image Data Validation (base64, max ~10MB)
                        // Image semantics:
                        // - missing/undefined: preserve stored image (metadata-only UPDATE, no blob read/write)
                        // - null: explicit clear
                        // - valid base64 data URL: set/replace image
                        let imageUpdate = 'preserve';
                        let imageDataToSave = null;
                        if (e.imageData !== undefined) {
                            if (e.imageData === null) {
                                imageUpdate = 'clear';
                            } else {
                                if (typeof e.imageData !== 'string') {
                                    return new Response(JSON.stringify({ error: 'Invalid image data type' }), { status: 400, headers: corsHeaders });
                                }
                                if (!this.isValidBase64Image(e.imageData)) {
                                    return new Response(JSON.stringify({ error: 'Invalid image format or size' }), { status: 400, headers: corsHeaders });
                                }
                                imageUpdate = 'set';
                                imageDataToSave = e.imageData;
                            }
                        }

                        // DATA INTEGRITY: has_image is always derived from stored image_data.
                        // Client-provided hasImage flags are ignored to prevent phantom images.
                        const hasImage = imageUpdate === 'set';

                        const insertStmt = env.DB.prepare(`
                            INSERT OR IGNORE INTO entries (id, user_id, date, title, type, amount, reason, highlight, pinned, has_image, image_data, timestamp, last_synced)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW_MS})
                        `).bind(
                            e.id, user.id, e.date, title, e.type, amount, reason,
                            highlight ? 1 : 0, pinned ? 1 : 0, hasImage ? 1 : 0, imageDataToSave, timestamp
                        );

                        const updateStmt = imageUpdate === 'preserve'
                            ? env.DB.prepare(`
                                UPDATE entries SET
                                date=?, title=?, type=?, amount=?, reason=?,
                                highlight=?, pinned=?,
                                has_image=CASE WHEN image_data IS NOT NULL AND image_data != '' THEN 1 ELSE 0 END,
                                timestamp=?,
                                last_synced=${SQL_NOW_MS}
                                WHERE id = ? AND user_id = ?
                            `).bind(
                                e.date, title, e.type, amount, reason,
                                highlight ? 1 : 0, pinned ? 1 : 0, timestamp,
                                e.id, user.id
                            )
                            : env.DB.prepare(`
                                UPDATE entries SET
                                date=?, title=?, type=?, amount=?, reason=?,
                                highlight=?, pinned=?, has_image=?, image_data=?, timestamp=?,
                                last_synced=${SQL_NOW_MS}
                                WHERE id = ? AND user_id = ?
                            `).bind(
                                e.date, title, e.type, amount, reason,
                                highlight ? 1 : 0, pinned ? 1 : 0, hasImage ? 1 : 0, imageDataToSave, timestamp,
                                e.id, user.id
                            );

                        const bumpRevisionStmt = env.DB.prepare(
                            'UPDATE users SET entries_rev = entries_rev + 1 WHERE id = ?'
                        ).bind(user.id);

                        // SAVE TO DATABASE (with validated data)
                        const batchResults = await env.DB.batch([insertStmt, updateStmt, bumpRevisionStmt]);

                        // Entries are globally keyed by id: if the INSERT was ignored and
                        // the owner-scoped UPDATE matched no row, the id belongs to another
                        // user. Report a conflict instead of pretending the write succeeded.
                        const updateResult = Array.isArray(batchResults) ? batchResults[1] : null;
                        if (updateResult && updateResult.meta && updateResult.meta.changes === 0) {
                            return new Response(JSON.stringify({ error: 'Entry ID already exists' }), { status: 409, headers: corsHeaders });
                        }

                        return new Response(JSON.stringify({ success: true, id: e.id }), { headers: corsHeaders });
                    }


                    const deleteMatch = path.match(/^\/api\/entries\/([a-zA-Z0-9_-]+)$/);
                    if (deleteMatch && method === 'DELETE') {
                        const entryId = deleteMatch[1];
                        if (entryId.length > CONSTANTS.MAX_ENTRY_ID_LENGTH) {
                            return new Response(JSON.stringify({ error: 'Invalid entry ID' }), { status: 400, headers: corsHeaders });
                        }
                        await env.DB.batch([
                            env.DB.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').bind(entryId, user.id),
                            env.DB.prepare('UPDATE users SET entries_rev = entries_rev + 1 WHERE id = ?').bind(user.id)
                        ]);
                        return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
                    }

                    // Legacy / Bulk Utils
                    if (path === '/api/data/reset' && method === 'DELETE') return await this.resetData(request, env, user, corsHeaders);

                    // Keep Sync for now as a "Bulk Import"? Or just redirect usage.
                    if (path === '/api/data/sync' && method === 'POST') return await this.syncData(request, env, user, corsHeaders);
                }

                return new Response(JSON.stringify({ error: 'API Endpoint Not Found' }), { status: 404, headers: corsHeaders });
            }

            // 2. STATIC ASSETS (Frontend)
            // Cloudflare Assets binding automatically handles file serving
            // If the request matches a file in 'public/', serve it.
            // If not, serve 404.html for SPA fallback (or just let it 404).

            try {
                let asset = await env.ASSETS.fetch(request);
                let usedNotFoundPage = false;

                if (asset.status === 404) {
                    // Try to serve 404.html from assets if missing (preserve 404 status)
                    const notFound = await env.ASSETS.fetch(new URL('/404.html', request.url));
                    if (notFound.status === 200) {
                        asset = notFound;
                        usedNotFoundPage = true;
                    }
                }

                // CLOUDFLARE QUOTA OPTIMIZATION: Differentiated caching to protect 100k Worker requests quota
                const newHeaders = new Headers(asset.headers);
                newHeaders.set('X-Content-Type-Options', 'nosniff');
                newHeaders.set('X-Frame-Options', 'DENY');
                newHeaders.set('Content-Security-Policy', cspHeader);
                newHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
                newHeaders.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
                newHeaders.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');

                if (path.endsWith('.html') || path === '/') {
                    newHeaders.set('Cache-Control', 'no-cache, must-revalidate');
                } else if (/\.(png|jpe?g|webp|svg|ico|woff2?|ttf|eot)$/i.test(path)) {
                    newHeaders.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
                } else if (/\.(js|css|json)$/i.test(path)) {
                    newHeaders.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
                } else {
                    newHeaders.set('Cache-Control', 'public, max-age=3600');
                }

                return new Response(asset.body, {
                    status: usedNotFoundPage ? 404 : asset.status,
                    statusText: usedNotFoundPage ? 'Not Found' : asset.statusText,
                    headers: newHeaders
                });

            } catch (e) {
                // Fallback if Asset binding fails (don't leak internal details)
                console.error(JSON.stringify({ event: 'ASSET_FETCH_ERROR', message: e && e.message ? e.message : 'unknown', timestamp: Date.now() }));
                return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), {
                    status: 500,
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
                });
            }

        } catch (e) {
            if (e instanceof SyntaxError) {
                return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), { status: 400, headers: corsHeaders });
            }
            console.error(JSON.stringify({ event: 'UNHANDLED_WORKER_ERROR', message: e && e.message ? e.message : 'unknown', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500, headers: corsHeaders });
        }
    },

    // --- AUTH LOGIC (Same as before) ---

    async register(request, env, headers) {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) {
            console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', reason: 'Malformed JSON payload', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), { status: 400, headers });
        }
        const body = parsed.body;
        const { email, username, password } = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

        // INPUT VALIDATION - SECURITY CRITICAL
        if (typeof email !== 'string' || typeof username !== 'string' || typeof password !== 'string' ||
            !email || !password || !username) {
            console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', reason: 'Missing or invalid fields', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Email, Username, and Password required' }), { status: 400, headers });
        }

        // Email format validation
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email) || email.length > CONSTANTS.MAX_EMAIL_LENGTH) {
            console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', email: this.maskEmail(email), reason: 'Invalid email format', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Invalid email format' }), { status: 400, headers });
        }

        // Username validation (Mandatory)
        const usernameRegex = new RegExp(`^[a-zA-Z0-9_]{${CONSTANTS.MIN_USERNAME_LENGTH},${CONSTANTS.MAX_USERNAME_LENGTH}}$`);
        if (!usernameRegex.test(username)) {
            console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', username: this.maskUsername(username), reason: 'Invalid username format', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: `Username must be ${CONSTANTS.MIN_USERNAME_LENGTH}-${CONSTANTS.MAX_USERNAME_LENGTH} chars, alphanumeric only` }), { status: 400, headers });
        }

        // Password strength validation
        if (password.length < CONSTANTS.MIN_PASSWORD_LENGTH || password.length > CONSTANTS.MAX_PASSWORD_LENGTH) {
            console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', email: this.maskEmail(email), username: this.maskUsername(username), reason: 'Weak or too long password', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: `Password must be ${CONSTANTS.MIN_PASSWORD_LENGTH}-${CONSTANTS.MAX_PASSWORD_LENGTH} characters` }), { status: 400, headers });
        }

        const passwordHash = await this.hashPassword(password);
        try {
            // Check if username already exists
            const existingUser = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
            if (existingUser) {
                console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', username: this.maskUsername(username), reason: 'Username already taken', timestamp: Date.now() }));
                return new Response(JSON.stringify({ error: 'Username already taken' }), { status: 400, headers });
            }

            const result = await env.DB.prepare('INSERT INTO users (email, username, password_hash) VALUES (?, ?, ?)')
                .bind(email.toLowerCase().trim(), username, passwordHash)
                .run();

            console.log(JSON.stringify({ event: 'AUTH_REGISTER_SUCCESS', userId: result.meta.last_row_id, email: this.maskEmail(email), username: this.maskUsername(username), timestamp: Date.now() }));
            return new Response(JSON.stringify({ success: true, userId: result.meta.last_row_id }), { headers });
        } catch (e) {
            const errorMessage = e && typeof e.message === 'string' ? e.message : '';
            if (errorMessage.includes('UNIQUE')) {
                const isUsernameConflict = errorMessage.toLowerCase().includes('username');
                console.warn(JSON.stringify({ event: 'AUTH_REGISTER_FAILED', email: this.maskEmail(email), reason: isUsernameConflict ? 'Username already taken' : 'Email already exists', timestamp: Date.now() }));
                return new Response(JSON.stringify({ error: isUsernameConflict ? 'Username already taken' : 'Email already exists' }), { status: 400, headers });
            }
            throw e;
        }
    },

    async login(request, env, headers) {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) {
            console.warn(JSON.stringify({ event: 'AUTH_LOGIN_FAILED', reason: 'Malformed JSON payload', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), { status: 400, headers });
        }
        const body = parsed.body; // 'email' field can now contain email OR username
        const { email, password } = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

        // INPUT VALIDATION
        if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
            console.warn(JSON.stringify({ event: 'AUTH_LOGIN_FAILED', reason: 'Missing credentials', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Invalid credentials' }), { status: 401, headers });
        }

        const identifier = email.trim(); // Can be email or username
        // SECURITY: Length limit to prevent oversized DB queries
        if (identifier.length > CONSTANTS.MAX_EMAIL_LENGTH || password.length > CONSTANTS.MAX_PASSWORD_LENGTH) {
            console.warn(JSON.stringify({ event: 'AUTH_LOGIN_FAILED', identifier: this.maskIdentifier(identifier), reason: 'Input length exceeded limits', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Invalid credentials' }), { status: 401, headers });
        }
        let user;

        if (identifier.includes('@')) {
            // It's an email
            user = await env.DB.prepare('SELECT id, email, username, password_hash, token_version, preferences FROM users WHERE email = ?').bind(identifier.toLowerCase()).first();
        } else {
            // It's a username
            user = await env.DB.prepare('SELECT id, email, username, password_hash, token_version, preferences FROM users WHERE username = ?').bind(identifier).first();
        }

        // SECURITY: Constant-time comparison to prevent timing attacks
        // Always hash password even if user not found to prevent timing-based enumeration
        const hashToCompare = user ? user.password_hash : DUMMY_PASSWORD_HASH;
        const isValid = await this.verifyPassword(password, hashToCompare);

        if (!user || !isValid) {
            console.warn(JSON.stringify({ event: 'AUTH_LOGIN_FAILED', identifier: this.maskIdentifier(identifier), reason: 'Invalid credentials', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Invalid credentials' }), { status: 401, headers });
        }

        // AUTO-UPGRADE: legacy SHA-256 hashes and PBKDF2 hashes below the
        // current OWASP iteration count are rehashed after a valid login.
        if (isValid) {
            const isPbkdf2 = user.password_hash.startsWith('pbkdf2$');
            const storedIterations = isPbkdf2 ? parseInt(user.password_hash.split('$')[1], 10) : 0;
            if (!isPbkdf2 || !Number.isFinite(storedIterations) || storedIterations < CONSTANTS.PBKDF2_ITERATIONS) {
                const newHash = await this.hashPassword(password);
                await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
                    .bind(newHash, user.id)
                    .run();
                // Note: Silent upgrade, user doesn't need to know
            }
        }

        // ENTERPRISE SECURITY: Force use of Environment Variable
        if (!env.JWT_SECRET) {
            throw new Error('CRITICAL CONFIG ERROR: JWT_SECRET env var is missing');
        }
        const secret = env.JWT_SECRET;

        // Get current token version, default to 1 if null
        const tokenVersion = user.token_version || 1;

        // Generate BOTH access and refresh tokens (refresh token is tracked for rotation/revocation)
        const tokenPayload = { id: user.id, email: user.email, username: user.username, v: tokenVersion };
        const refreshJti = crypto.randomUUID();
        const accessToken = await this.signToken(tokenPayload, secret, 'access');
        const refreshToken = await this.signToken({ ...tokenPayload, jti: refreshJti }, secret, 'refresh');
        const nowSec = Math.floor(Date.now() / 1000);
        const refreshExpiresAt = nowSec + CONSTANTS.JWT_REFRESH_TOKEN_EXPIRE_SEC;
        await env.DB.prepare(
            'INSERT INTO refresh_tokens (jti, user_id, token_hash, expires_at, revoked) VALUES (?, ?, ?, ?, 0)'
        ).bind(refreshJti, user.id, await this.sha256Hex(refreshToken), refreshExpiresAt).run();
        await this.cleanupExpiredRefreshTokens(env, nowSec);

        console.log(JSON.stringify({ event: 'AUTH_LOGIN_SUCCESS', userId: user.id, email: this.maskEmail(user.email), username: this.maskUsername(user.username), timestamp: Date.now() }));
        return new Response(JSON.stringify({
            success: true,
            token: accessToken,        // Keep 'token' for backward compatibility
            accessToken: accessToken,  // Explicit access token
            refreshToken: refreshToken, // New: refresh token
            expiresIn: CONSTANTS.JWT_ACCESS_TOKEN_EXPIRE_SEC,
            user: {
                id: user.id,
                email: user.email,
                username: user.username,
                preferences: this.parsePreferencesObject(user.preferences, null)
            }
        }), { headers });
    },



    async getEntriesEtag(env, userId) {
        const row = await env.DB.prepare('SELECT entries_rev FROM users WHERE id = ?').bind(userId).first();
        const rawRev = row && row.entries_rev !== undefined && row.entries_rev !== null ? Number(row.entries_rev) : 0;
        const revision = Number.isFinite(rawRev) ? Math.trunc(rawRev) : 0;
        return `W/"rev-${revision}"`;
    },

    async syncData(request, env, user, headers) {
        if (!isJsonContentType(request.headers.get('Content-Type'))) {
            return new Response(JSON.stringify({ error: 'Invalid Content-Type' }), { status: 400, headers });
        }
        const parsed = await readJsonBody(request);
        if (!parsed.ok) {
            return new Response(JSON.stringify({ error: 'Malformed JSON payload' }), { status: 400, headers });
        }
        const body = parsed.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return new Response(JSON.stringify({ error: 'Invalid request payload' }), { status: 400, headers });
        }
        const entries = body.entries;

        // SECURITY: Validate input type
        if (entries && !Array.isArray(entries)) {
            return new Response(JSON.stringify({ error: 'Invalid entries format' }), { status: 400, headers });
        }

        // SECURITY: Limit batch size to prevent DoS
        const MAX_SYNC_BATCH = 500;
        if (entries && entries.length > MAX_SYNC_BATCH) {
            return new Response(JSON.stringify({ error: `Too many entries (max ${MAX_SYNC_BATCH})` }), { status: 400, headers });
        }

        if (entries && Array.isArray(entries) && entries.length > 0) {
            const batchStmts = [];

            // Prepare Statements
            // 1. Try Insert (Safe) - Only for NEW entries
            const insertStmt = env.DB.prepare(`
                INSERT OR IGNORE INTO entries (id, user_id, date, title, type, amount, reason, highlight, pinned, has_image, image_data, timestamp, last_synced)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW_MS})
            `);

            // 2. Update metadata ONLY (PRESERVE existing image_data)
            // BUG FIX: Previously this always set image_data=null during sync,
            // silently deleting all images. Now we only update metadata fields.
            // DATA INTEGRITY: has_image is derived from the stored image_data column,
            // never from the client-supplied hasImage flag.
            const updateMetadataStmt = env.DB.prepare(`
                UPDATE entries SET
                date=?, title=?, type=?, amount=?, reason=?, 
                highlight=?, pinned=?,
                has_image=CASE WHEN image_data IS NOT NULL AND image_data != '' THEN 1 ELSE 0 END,
                timestamp=?,
                last_synced=${SQL_NOW_MS}
                WHERE id = ? AND user_id = ?
            `);

            // 3. Update WITH image_data (only when explicitly provided)
            const updateWithImageStmt = env.DB.prepare(`
                UPDATE entries SET
                date=?, title=?, type=?, amount=?, reason=?, 
                highlight=?, pinned=?, has_image=?, 
                image_data=?, timestamp=?,
                last_synced=${SQL_NOW_MS}
                WHERE id = ? AND user_id = ?
            `);

            for (const e of entries) {
                // SECURITY: Basic validation to prevent DoS, NoSQL injection, or overflow on Sync
                if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
                if (!e.id || typeof e.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(e.id) || e.id.length > CONSTANTS.MAX_ENTRY_ID_LENGTH) {
                    continue; // Skip invalid ID to prevent batch crash
                }
                // Reject impossible calendar dates instead of silently writing them
                if (!this.isValidCalendarDate(e.date)) continue;

                let title = typeof e.title === 'string' ? this.sanitizeInput(e.title.trim()) : "Untitled";
                if (title.length > CONSTANTS.MAX_TITLE_LENGTH) title = title.substring(0, CONSTANTS.MAX_TITLE_LENGTH);
                if (!title) title = "Untitled";

                const dateStr = e.date;
                const validTypes = ['saham', 'kripto', 'barang', 'peristiwa', 'lainnya'];
                const type = validTypes.includes(e.type) ? e.type : 'lainnya';

                let amount = parseStrictNumber(e.amount);
                if (!Number.isFinite(amount) || amount < CONSTANTS.MIN_AMOUNT_VALUE || amount > CONSTANTS.MAX_AMOUNT_VALUE) amount = 0;
                amount = roundFinancialAmount(amount);

                let reason = typeof e.reason === 'string' ? this.sanitizeInput(e.reason) : '';
                if (reason.length > CONSTANTS.MAX_REASON_LENGTH) reason = reason.substring(0, CONSTANTS.MAX_REASON_LENGTH);

                const highlight = parseBooleanFlag(e.highlight) ? 1 : 0;
                const pinned = parseBooleanFlag(e.pinned) ? 1 : 0;

                let timestamp = parseStrictTimestamp(e.timestamp);
                if (!Number.isFinite(timestamp) || timestamp > Date.now() + CONSTANTS.MAX_FUTURE_TIMESTAMP_MS) {
                    timestamp = Date.now();
                }

                // Image semantics mirror POST /api/entries:
                // - missing/undefined: preserve stored image (metadata-only update)
                // - null: explicit clear
                // - valid base64 data URL: set/replace image
                // - anything else: ignore invalid payload and preserve stored image
                let imageData = null;
                let imageUpdate = 'preserve';
                if (Object.prototype.hasOwnProperty.call(e, 'imageData') && e.imageData !== undefined) {
                    if (e.imageData === null) {
                        imageUpdate = 'clear';
                    } else if (typeof e.imageData === 'string' && this.isValidBase64Image(e.imageData)) {
                        imageUpdate = 'set';
                        imageData = e.imageData;
                    }
                }

                // Push Insert (for new entries only)
                batchStmts.push(insertStmt.bind(
                    e.id, user.id, dateStr, title, type,
                    amount, reason, highlight, pinned, imageUpdate === 'set' ? 1 : 0, imageData, timestamp
                ));

                // Push Update - only touch image_data when explicitly set/cleared;
                // metadata-only updates preserve stored image_data and derive has_image.
                if (imageUpdate !== 'preserve') {
                    const hasImage = imageUpdate === 'set' ? 1 : 0;
                    batchStmts.push(updateWithImageStmt.bind(
                        dateStr, title, type, amount, reason,
                        highlight, pinned, hasImage, imageData, timestamp,
                        e.id, user.id
                    ));
                } else {
                    batchStmts.push(updateMetadataStmt.bind(
                        dateStr, title, type, amount, reason,
                        highlight, pinned, timestamp,
                        e.id, user.id
                    ));
                }
            }

            // Execute Batch
            if (batchStmts.length > 0) {
                // Bump the per-user revision once atomically with the first chunk.
                const bumpStmt = env.DB.prepare(
                    'UPDATE users SET entries_rev = entries_rev + 1 WHERE id = ?'
                ).bind(user.id);
                // Keep insert/update pairs together across chunk boundaries:
                // 49 entries (98 statements) + 1 bump = 99 statements in chunk 1.
                const CHUNK_SIZE = 100;
                const FIRST_CHUNK_STMTS = 98;
                await env.DB.batch([bumpStmt, ...batchStmts.slice(0, FIRST_CHUNK_STMTS)]);
                for (let i = FIRST_CHUNK_STMTS; i < batchStmts.length; i += CHUNK_SIZE) {
                    await env.DB.batch(batchStmts.slice(i, i + CHUNK_SIZE));
                }
            }
        }

        // Fetch fresh data (METADATA ONLY) to prevent huge payload crash
        // Client can fetch images lazily
        const { results } = await env.DB.prepare('SELECT id, user_id, date, title, type, amount, reason, highlight, pinned, has_image, timestamp, last_synced FROM entries WHERE user_id = ? ORDER BY date DESC').bind(user.id).all();

        const normalized = results.map(e => ({
            ...e,
            highlight: !!e.highlight,
            pinned: !!e.pinned,
            hasImage: !!e.has_image,
            imageData: null // Explicitly null to indicate need for fetch if hasImage=true
        }));

        const etag = await this.getEntriesEtag(env, user.id);
        return new Response(JSON.stringify({ success: true, entries: normalized }), {
            headers: {
                ...headers,
                'ETag': etag,
                'Cache-Control': 'no-cache'
            }
        });
    },

    async resetData(request, env, user, headers) {
        try {
            await env.DB.batch([
                env.DB.prepare('DELETE FROM entries WHERE user_id = ?').bind(user.id),
                env.DB.prepare('UPDATE users SET entries_rev = entries_rev + 1 WHERE id = ?').bind(user.id)
            ]);
            return new Response(JSON.stringify({ success: true, message: 'Cloud data wiped' }), { headers });
        } catch (e) {
            console.error(JSON.stringify({ event: 'RESET_DATA_FAILED', userId: user.id, message: e && e.message ? e.message : 'unknown', timestamp: Date.now() }));
            return new Response(JSON.stringify({ error: 'Failed to reset data' }), { status: 500, headers });
        }
    },

    async verifyAuth(request, env) {
        const auth = request.headers.get('Authorization');
        if (!auth || !auth.startsWith('Bearer ')) return null;
        const token = auth.split(' ')[1];

        if (!env.JWT_SECRET) {
            throw new Error('CRITICAL CONFIG ERROR: JWT_SECRET env var is missing');
        }
        const secret = env.JWT_SECRET;

        let payload;
        try {
            payload = await this.verifyToken(token, secret);
        } catch {
            return null;
        }

        // SECURITY: Reject refresh tokens used as bearer tokens
        // Only access tokens should be used for API authentication
        if (payload.type && payload.type !== 'access') return null;
        if (payload.id === undefined || payload.id === null) return null;

        // Check Token Version against DB
        // Only select needed columns to prevent password hash leakage.
        // DB/infrastructure errors bubble up as 500 (never 401) so a transient
        // database outage does not make clients discard valid sessions.
        const user = await env.DB.prepare('SELECT id, email, username, token_version, preferences FROM users WHERE id = ?').bind(payload.id).first();
        if (!user) return null;

        const currentVersion = user.token_version || 1;
        // Backward compatibility: If payload has no version ('v'), accept if DB is 1 or null.
        // But if DB > 1, reject legacy tokens.

        // Strict check: if payload has version, it must match.
        // If payload has NO version (old token), it is valid ONLY if DB version is default (1 or null)
        if (payload.v !== undefined && payload.v !== null) {
            if (payload.v !== currentVersion) return null; // Invalidated
        } else {
            // Legacy token. If user has logged out all (version > 1), this should fail.
            // Assuming starting version is 1.
            if (currentVersion > 1) return null;
        }

        return user;
    },

    /**
     * PII SANITIZATION & LOG MASKING (GDPR / ISO 27001)
     */
    maskEmail(email) {
        if (!email || typeof email !== 'string') return '***';
        const parts = email.split('@');
        if (parts.length !== 2) return '***';
        const [local, domain] = parts;
        const maskedLocal = local.length > 2 ? local[0] + '***' + local[local.length - 1] : local[0] + '***';
        return `${maskedLocal}@${domain}`;
    },

    maskUsername(username) {
        if (!username || typeof username !== 'string') return '***';
        if (username.length <= 2) return username[0] + '***';
        return username[0] + '***' + username[username.length - 1];
    },

    maskIP(ip) {
        if (!ip || typeof ip !== 'string') return 'xxx.xxx.xxx.xxx';
        if (ip.includes('.')) {
            const parts = ip.split('.');
            if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.xxx`;
        } else if (ip.includes(':')) {
            const parts = ip.split(':');
            return `${parts.slice(0, 3).join(':')}:xxxx:xxxx:xxxx`;
        }
        return 'xxx.xxx.xxx.xxx';
    },

    maskIdentifier(identifier) {
        if (!identifier || typeof identifier !== 'string') return '***';
        return identifier.includes('@') ? this.maskEmail(identifier) : this.maskUsername(identifier);
    },

    sanitizeInput(str) {
        if (typeof str !== 'string') return str;
        return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
    },

    /**
     * Strict calendar validation for YYYY-MM-DD strings.
     * Rejects dates like 2026-02-31 or 2025-02-29.
     */
    isValidCalendarDate(dateStr) {
        if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
        const [yStr, mStr, dStr] = dateStr.split('-');
        const y = parseInt(yStr, 10);
        const m = parseInt(mStr, 10) - 1;
        const d = parseInt(dStr, 10);
        const dateUtc = new Date(Date.UTC(y, m, d));
        return !isNaN(dateUtc.getTime()) &&
            dateUtc.getUTCFullYear() === y &&
            dateUtc.getUTCMonth() === m &&
            dateUtc.getUTCDate() === d;
    },

    /**
     * UTF-8 safe base64url helpers for JWT (handles non-ASCII payload fields).
     */
    base64UrlEncode(str) {
        const bytes = new TextEncoder().encode(str);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },

    base64UrlDecode(str) {
        if (typeof str !== 'string') throw new Error('Invalid base64url input');
        let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
        const padLength = (4 - (base64.length % 4)) % 4;
        base64 += '='.repeat(padLength);
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    },


    /**
     * SECURE PASSWORD HASHING - PBKDF2-SHA256
     * Replaces vulnerable SHA-256 with industry-standard password hashing
     * Format: pbkdf2$iterations$salt$hash
     * - OWASP-recommended iteration count (CONSTANTS.PBKDF2_ITERATIONS)
     * - Random 16-byte salt per user
     * - Resistant to rainbow tables, brute force, GPU cracking
     */
    async hashPassword(password) {
        // Generate random salt (16 bytes = 128 bits)
        const saltBuffer = crypto.getRandomValues(new Uint8Array(CONSTANTS.PBKDF2_SALT_LENGTH));
        const salt = Array.from(saltBuffer).map(b => b.toString(16).padStart(2, '0')).join('');

        // PBKDF2 parameters (OWASP recommendations)
        const iterations = CONSTANTS.PBKDF2_ITERATIONS;
        const keyLength = CONSTANTS.PBKDF2_KEY_LENGTH;

        // Derive key using PBKDF2
        const encoder = new TextEncoder();
        const passwordBuffer = encoder.encode(password);
        // SECURITY: Use raw salt bytes for full entropy (not text-encoded hex)
        const saltBytes = new Uint8Array(salt.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));

        const keyMaterial = await crypto.subtle.importKey(
            'raw',
            passwordBuffer,
            { name: 'PBKDF2' },
            false,
            ['deriveBits']
        );

        const derivedBits = await crypto.subtle.deriveBits(
            {
                name: 'PBKDF2',
                salt: saltBytes,
                iterations: iterations,
                hash: 'SHA-256'
            },
            keyMaterial,
            keyLength
        );

        const hashArray = Array.from(new Uint8Array(derivedBits));
        const hash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

        // Format: pbkdf2$iterations$salt$hash
        return `pbkdf2$${iterations}$${salt}$${hash}`;
    },

    /**
     * VERIFY PASSWORD with backward compatibility
     * Supports both new PBKDF2 hashes and legacy SHA-256 hashes
     * Legacy hashes will be auto-upgraded on next successful login
     */
    async verifyPassword(password, storedHash) {
        if (typeof password !== 'string' || typeof storedHash !== 'string' || !storedHash) return false;

        // Check if it's a PBKDF2 hash (new format)
        if (storedHash.startsWith('pbkdf2$')) {
            const parts = storedHash.split('$');
            if (parts.length !== 4) return false;

            const [, iterations, salt, hash] = parts;
            if (!/^\d+$/.test(iterations)) return false;
            const iterationCount = parseInt(iterations, 10);
            if (!Number.isFinite(iterationCount) || iterationCount < 1 || iterationCount > 2000000 ||
                !/^[0-9a-f]{32}$/i.test(salt) || !/^[0-9a-f]{64}$/i.test(hash)) {
                return false;
            }

            // Helper: derive PBKDF2 hash with given salt bytes
            const deriveHash = async (saltBytes) => {
                const encoder = new TextEncoder();
                const passwordBuffer = encoder.encode(password);

                const keyMaterial = await crypto.subtle.importKey(
                    'raw',
                    passwordBuffer,
                    { name: 'PBKDF2' },
                    false,
                    ['deriveBits']
                );

                const derivedBits = await crypto.subtle.deriveBits(
                    {
                        name: 'PBKDF2',
                        salt: saltBytes,
                        iterations: iterationCount,
                        hash: 'SHA-256'
                    },
                    keyMaterial,
                    256
                );

                const hashArray = Array.from(new Uint8Array(derivedBits));
                return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
            };

            // SECURITY: Run both derivation variants unconditionally so the work done
            // is independent of which variant (or neither) matches the stored hash.
            const rawSaltBytes = new Uint8Array(salt.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
            const encoder = new TextEncoder();
            const textSaltBytes = encoder.encode(salt);
            const [computedHashNew, computedHashOld] = await Promise.all([
                deriveHash(rawSaltBytes), // NEW method (raw bytes) — used by hashPassword
                deriveHash(textSaltBytes) // OLD fallback (text-encoded hex) — existing hashes
            ]);

            const matchNew = this.constantTimeCompare(computedHashNew, hash);
            const matchOld = this.constantTimeCompare(computedHashOld, hash);
            return matchNew || matchOld;
        }

        // LEGACY: Support old SHA-256 hashes (for migration period)
        // This allows existing users to still log in
        // Their password will be upgraded to PBKDF2 on next login (handled in login endpoint)
        // SECURITY: Perform the same PBKDF2 work as other branches in parallel so
        // legacy accounts cannot be enumerated by timing differences.
        const msgBuffer = new TextEncoder().encode(password);
        const [hashBuffer] = await Promise.all([
            crypto.subtle.digest('SHA-256', msgBuffer),
            this.verifyPassword(password, DUMMY_PASSWORD_HASH)
        ]);
        const computedHash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
        return this.constantTimeCompare(computedHash, storedHash);
    },

    /**
     * Efficiently validate base64 image data urls in O(1) time
     * Prevents CPU-intensive regex matching on large (up to 10MB) payloads
     */
    isValidBase64Image(str) {
        if (typeof str !== 'string') return false;

        // Fast prefix checks
        const prefixes = [
            'data:image/jpeg;base64,',
            'data:image/jpg;base64,',
            'data:image/png;base64,',
            'data:image/webp;base64,'
        ];
        const matchingPrefix = prefixes.find(p => str.startsWith(p));
        if (!matchingPrefix) return false;

        // Size check
        if (str.length > CONSTANTS.MAX_IMAGE_SIZE_BYTES) return false;

        const base64Part = str.slice(matchingPrefix.length);
        if (base64Part.length < 4 || base64Part.length % 4 !== 0) return false;

        // Validate EVERY character with a linear scan (O(n), no regex backtracking).
        // Padding ('=') is only valid as the final 1-2 characters.
        let padding = 0;
        for (let i = 0; i < base64Part.length; i++) {
            const code = base64Part.charCodeAt(i);
            const isAlphaNum = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
            const isSymbol = code === 43 || code === 47; // + or /
            if (isAlphaNum || isSymbol) {
                if (padding > 0) return false;
            } else if (code === 61) { // =
                padding++;
                if (padding > 2) return false;
            } else {
                return false;
            }
        }
        return true;
    },

    /**
     * Constant-time string comparison to prevent timing attacks
     */
    constantTimeCompare(a, b) {
        if (typeof a !== 'string' || typeof b !== 'string') return false;
        // SECURITY: Pad to same length to avoid leaking length via timing
        const maxLen = Math.max(a.length, b.length);
        let mismatch = a.length ^ b.length; // Non-zero if lengths differ
        for (let i = 0; i < maxLen; i++) {
            mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
        }
        return mismatch === 0;
    },


    /**
     * Safely parse a stored preferences JSON string into a plain object.
     */
    parsePreferencesObject(raw, fallback = null) {
        if (!raw || typeof raw !== 'string') return fallback;
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
        } catch {
            return fallback;
        }
    },

    async cleanupExpiredRefreshTokens(env, nowSec = Math.floor(Date.now() / 1000)) {
        try {
            await env.DB.prepare('DELETE FROM refresh_tokens WHERE expires_at <= ?').bind(nowSec).run();
        } catch (e) {
            console.warn(JSON.stringify({
                event: 'REFRESH_TOKEN_CLEANUP_FAILED',
                message: e && e.message ? e.message : 'unknown',
                timestamp: Date.now()
            }));
        }
    },

    async sha256Hex(value) {
        const data = new TextEncoder().encode(String(value));
        const digest = await crypto.subtle.digest('SHA-256', data);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    },

    /**
     * SIGN JWT TOKEN
     * @param {Object} payload - Data to include in token
     * @param {string} secret - Secret key for signing
     * @param {string} tokenType - 'access' or 'refresh'
     *
     * Access tokens: 15 minutes (900 seconds)
     * Refresh tokens: 90 days (7776000 seconds)
     */
    async signToken(payload, secret, tokenType = 'access') {
        const header = this.base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));

        // SECURITY FIX: Reduced expiration times
        const expirationTimes = {
            access: CONSTANTS.JWT_ACCESS_TOKEN_EXPIRE_SEC,
            refresh: CONSTANTS.JWT_REFRESH_TOKEN_EXPIRE_SEC
        };

        const expiresIn = expirationTimes[tokenType] || expirationTimes.access;
        const exp = Math.floor(Date.now() / 1000) + expiresIn;

        const body = this.base64UrlEncode(JSON.stringify({
            ...payload,
            exp,
            type: tokenType // Include token type in payload
        }));

        const unsigned = `${header}.${body}`;
        const signature = await this.hmacSha256(unsigned, secret);
        return `${unsigned}.${signature}`;
    },


    async verifyToken(token, secret) {
        if (!token || typeof token !== 'string') throw new Error('Invalid token');
        const parts = token.split('.');
        if (parts.length !== 3) throw new Error('Invalid token format');
        const [header, body, signature] = parts;
        if (!header || !body || !signature) throw new Error('Invalid token');

        // SECURITY: Validate algorithm header to prevent algorithm confusion attacks
        try {
            const headerObj = JSON.parse(this.base64UrlDecode(header));
            if (!headerObj || typeof headerObj !== 'object' || Array.isArray(headerObj) || headerObj.alg !== 'HS256') {
                throw new Error('Invalid algorithm');
            }
        } catch {
            throw new Error('Invalid token header');
        }

        const validSignature = await this.hmacSha256(`${header}.${body}`, secret);
        if (!this.constantTimeCompare(signature, validSignature)) throw new Error('Invalid signature');
        let payload;
        try {
            payload = JSON.parse(this.base64UrlDecode(body));
        } catch {
            throw new Error('Malformed token payload');
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid payload');
        if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) throw new Error('Invalid token expiration');
        if (Date.now() / 1000 > payload.exp) throw new Error('Token expired');
        return payload;
    },

    async hmacSha256(key, secret) {
        const enc = new TextEncoder();
        const algorithm = { name: "HMAC", hash: "SHA-256" };
        const keyDetails = await crypto.subtle.importKey("raw", enc.encode(secret), algorithm, false, ["sign", "verify"]);
        const signature = await crypto.subtle.sign(algorithm.name, keyDetails, enc.encode(key));
        return btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
};
