// Register Page Logic

document.addEventListener('DOMContentLoaded', () => {
    // Redirect if already logged in
    if (typeof Auth !== 'undefined' && Auth.isAuthenticated()) {
        window.location.replace('./');
        return;
    }

    const form = document.getElementById('registerForm');
    if (form) {
        form.addEventListener('submit', handleRegister);
    }
});

async function handleRegister(e) {
    e.preventDefault();

    const email = document.getElementById('email').value.trim();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;

    if (!email) {
        AuthUI.showToast('Email harus diisi');
        return;
    }

    if (!username) {
        AuthUI.showToast('Username harus diisi');
        return;
    }
    if (username.length < 3) {
        AuthUI.showToast('Username minimal 3 karakter');
        return;
    }

    if (password.length < 8) {
        AuthUI.showToast('Password minimal 8 karakter');
        return;
    }

    const btn = e.target.querySelector('button[type="submit"]');
    if (!btn || btn.disabled) return;
    const originalText = btn.textContent;

    // Loading
    btn.textContent = 'Mendaftarkan...';
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.style.opacity = '0.7';

    try {
        await Auth.register(email, password, username);
        btn.removeAttribute('aria-busy');
        AuthUI.showToast('Registrasi berhasil! Silakan login.', 'success');

        setTimeout(() => {
            window.location.replace('login.html');
        }, 1500);

    } catch (err) {
        console.error(err);
        const message = err && err.message ? err.message : '';
        const legacyHost = window.location.hostname.endsWith('.workers.dev');
        const cspBlocked = /content security policy|refused to connect/i.test(message);
        if (cspBlocked) {
            AuthUI.showToast(legacyHost
                ? 'Halaman ini dibatasi kebijakan keamanan lama. Buka https://catatan.arfan.biz.id lalu daftar di sana.'
                : 'Permintaan diblokir oleh kebijakan keamanan halaman.');
        } else if (err && (err.name === 'AbortError' || /timeout/i.test(message) || message === 'Failed to fetch' || /network/i.test(message))) {
            AuthUI.showToast(legacyHost
                ? 'Gagal terhubung ke server. Jaringan mungkin memblokir domain ini. Buka https://catatan.arfan.biz.id.'
                : 'Gagal terhubung ke server. Periksa koneksi internet lalu coba lagi.');
        } else {
            AuthUI.showToast('Gagal daftar: ' + (message || 'Terjadi kesalahan'));
        }

        btn.removeAttribute('aria-busy');
        btn.textContent = originalText;
        btn.disabled = false;
        btn.style.opacity = '1';
    }
}
