import { forgetHostedCache, hostedSession } from './hosted-cache.js';

if (!document.documentElement.classList.contains('client-library')) {
  const form = document.querySelector('#login-form');
  const submit = form.querySelector('button');
  const loginError = document.querySelector('#login-error');
  const logout = document.querySelector('#logout');
  const logoutError = document.querySelector('#logout-error');
  const session = new BroadcastChannel('mochimono-server-session');
  session.onmessage = () => location.reload();
  addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

  void hostedSession().then(account => {
    if (account?.username) {
      const name = document.querySelector('#account-name');
      name.textContent = account.username;
      name.title = `Logged in as ${account.username}`;
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const username = form.elements.username.value.trim();
    const password = form.elements.password.value;
    if (!username) {
      loginError.textContent = 'Enter a username.';
      form.elements.username.focus();
      return;
    }
    loginError.textContent = '';
    submit.disabled = true;
    form.elements.username.readOnly = form.elements.password.readOnly = true;
    submit.textContent = 'Logging in…';
    try {
      const response = await fetch('/api/auth/session', {
        method: 'POST',
        signal:AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      if (!response.ok) {
        loginError.textContent = response.status === 401 ? 'Invalid username or password.' : response.status === 429 ? 'Too many attempts. Try again shortly.' : 'Couldn’t log in. Try again.';
      } else {
        const account = await response.json();
        form.elements.password.value = '';
        session.postMessage('changed');
        if (account.role === 'admin') location.replace('/admin');
        else location.reload();
        return;
      }
    } catch {
      loginError.textContent = 'Couldn’t reach the server. Try again.';
    }
    submit.disabled = false;
    form.elements.username.readOnly = form.elements.password.readOnly = false;
    submit.textContent = 'Log in';
    form.elements.password.focus();
  });

  logout.addEventListener('click', async () => {
    logout.disabled = true;
    logout.textContent = 'Logging out…';
    logoutError.textContent = '';
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error();
      await forgetHostedCache();
      session.postMessage('changed');
      location.reload();
    } catch {
      logoutError.textContent = 'Couldn’t log out. Try again.';
      logout.disabled = false;
      logout.textContent = 'Log out';
      logout.focus();
    }
  });
}
