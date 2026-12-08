const $ = selector => document.querySelector(selector);
const status = $('#status');
const gb = 1_000_000_000;
const session = new BroadcastChannel('mochimono-server-session');
session.onmessage = () => location.reload();

async function request(path, method = 'GET', body) {
  const response = await fetch(path, {
    method, signal:AbortSignal.timeout(30_000),
    ...(body === undefined ? {} : { headers:{ 'content-type':'application/json' }, body:JSON.stringify(body) })
  });
  if (response.status === 401 && path !== '/api/admin/password') location.replace('/');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function act(button, work) {
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = '';
  try { status.textContent = await work() || ''; }
  catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
}

function submit(form, work) {
  form.addEventListener('submit', event => {
    event.preventDefault();
    void act(form.querySelector('button'), () => work(form.elements));
  });
}

async function loadAccounts() {
  const { accounts } = await request('/api/admin/accounts');
  const cards = accounts.map(account => {
    const form = $('#account').content.firstElementChild.cloneNode(true);
    const { quota, enabled, revoke } = form.elements;
    const path = `/api/admin/accounts/${account.id}`;
    form.querySelector('h2').textContent = account.username;
    enabled.checked = Boolean(account.enabled);
    quota.value = account.quotaBytes / gb;
    submit(form, async fields => {
      await request(path, 'PATCH', {
        quotaBytes:Math.round(quota.valueAsNumber * gb), enabled:enabled.checked,
        ...(fields.password.value ? { password:fields.password.value } : {})
      });
      fields.password.value = '';
      return `${account.username} saved`;
    });
    revoke.addEventListener('click', () => void act(revoke, async () => {
      await request(path, 'PATCH', { revokeSessions:true });
      return `${account.username} signed out`;
    }));
    return form;
  });
  $('#accounts').replaceChildren(...cards);
}

submit($('#create'), async fields => {
  await request('/api/admin/accounts', 'POST', {
    username:fields.username.value, password:fields.password.value, quotaBytes:Math.round(fields.quota.valueAsNumber * gb)
  });
  $('#create').reset();
  await loadAccounts();
  return 'Account created';
});
submit($('#password'), async fields => {
  await request('/api/admin/password', 'POST', { currentPassword:fields.currentPassword.value, password:fields.password.value });
  session.postMessage('changed');
  location.replace('/');
});
$('#logout').addEventListener('click', event => void act(event.currentTarget, async () => {
  await request('/api/auth/logout', 'POST');
  session.postMessage('changed');
  location.replace('/');
}));
loadAccounts().catch(error => { status.textContent = error.message; });
request('/api/auth/session').then(({ username }) => {
  $('#account-name').textContent = `Logged in as ${username}`;
}).catch(() => {});
addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
