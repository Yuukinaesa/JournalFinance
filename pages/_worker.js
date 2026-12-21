/**
 * Cloudflare Pages reverse-proxy worker for JournalFinance.
 *
 * Serves the static PWA from Pages assets and proxies /api/* to the existing
 * Worker from Cloudflare's edge. The browser only needs to reach
 * *.pages.dev, which works even when *.workers.dev is blocked by the user's
 * network/ISP.
 */
const API_ORIGIN = 'https://catatan.arfan-hidayat-priyantono.workers.dev';

function proxyToApi(request, url) {
    const target = new URL(url.pathname + url.search, API_ORIGIN);
    return fetch(new Request(target.toString(), request));
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/api/')) {
            return proxyToApi(request, url);
        }
        if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
            return env.ASSETS.fetch(request);
        }
        return proxyToApi(request, url);
    }
};
