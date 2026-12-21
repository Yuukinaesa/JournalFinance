// Login Page Logic

document.addEventListener('DOMContentLoaded', () => {
    // Removed: Service Worker unregistration (unnecessary churn)
    // Service Workers should persist for optimal caching

    // Redirect if already logged in
    if (typeof Auth !== 'undefined' && Auth.isAuthenticated()) {
        window.location.replace('./');
        return;
    }

    const form = document.getElementById('loginForm');
    if (form) {
        form.addEventListener('submit', handleLogin);
    }
});

async function handleLogin(e) {
    e.preventDefault();

    const email = document.getElementById('email').value.trim();
    const password = document.getElementById('password').value;
    if (!email || !password) {
        AuthUI.showToast('Email dan password harus diisi.');
        return;
    }
    const btn = e.target.querySelector('button[type="submit"]');
    if (!btn || btn.disabled) return;
    const originalText = btn.textContent;

    // Loading State
    btn.textContent = 'Memproses...';
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.style.opacity = '0.7';

    try {
        await Auth.login(email, password);

        // Success
        btn.removeAttribute('aria-busy');
        btn.textContent = 'Berhasil!';
        btn.style.background = '#10b981';

        setTimeout(() => {
            window.location.replace('./?t=' + Date.now());
        }, 500);

    } catch (err) {
        console.error(err);
        const message = err && err.message ? err.message : '';
        if (err && (err.name === 'AbortError' || /timeout/i.test(message) || message === 'Failed to fetch' || /network/i.test(message))) {
            AuthUI.showToast('Gagal terhubung ke server. Periksa koneksi internet lalu coba lagi.');
        } else {
            AuthUI.showToast(message || 'Login gagal.');
        }

        // Reset Button
        btn.removeAttribute('aria-busy');
        btn.textContent = originalText;
        btn.disabled = false;
        btn.style.opacity = '1';
        btn.style.background = ''; // Reset to gradient from CSS
    }
}
