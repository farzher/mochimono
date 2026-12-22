let stream;
let focused;

function close() {
  stream?.close();
  stream = null;
}

function connect() {
  if (document.hidden) return close();
  const nextFocus = document.hasFocus();
  if (stream && nextFocus === focused) return;
  close();
  focused = nextFocus;
  stream = new EventSource(`/api/activity/events${focused ? '?focused=1' : ''}`);
  stream.addEventListener('change', () => window.dispatchEvent(new Event('mochimono:activity-refresh')));
  stream.addEventListener('progress', event => {
    window.dispatchEvent(new CustomEvent('mochimono:job-progress', { detail:JSON.parse(event.data) }));
  });
  for (const type of ['catalog', 'previews']) stream.addEventListener(type, event => {
    document.querySelector('#filesFrame')?.contentWindow?.postMessage({ type:`mochimono-local-${type}`, data:event.data }, location.origin);
  });
}

window.addEventListener('focus', connect);
window.addEventListener('blur', connect);
document.addEventListener('visibilitychange', connect);
window.addEventListener('pageshow', connect);
window.addEventListener('pagehide', close);
connect();
