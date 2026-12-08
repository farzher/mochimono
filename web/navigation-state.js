const views = document.querySelector('#views');
let restoring = false;

function restoreView() {
  const params = new URL(location.href).searchParams;
  const next = params.get('view') === 'list' ? 'list' : 'grid';
  const button = views.querySelector(`[data-view="${next}"]`);
  if (button.classList.contains('active')) return;
  restoring = true;
  try { button.click(); }
  finally { restoring = false; }
}

views.addEventListener('click', event => {
  const button = event.target.closest('[data-view]');
  if (restoring || !button) return;
  const url = new URL(location.href);
  if (button.dataset.view === 'list') url.searchParams.set('view', 'list');
  else url.searchParams.delete('view');
  if (url.href !== location.href) history[event.isTrusted ? 'pushState' : 'replaceState'](history.state, '', url);
});

window.addEventListener('popstate', () => queueMicrotask(restoreView));
window.mochimonoNavigation = { restoreView };
queueMicrotask(restoreView);
