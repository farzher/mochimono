if (document.documentElement.classList.contains('client-library')) {
  const files = document.querySelector('#files');
  const empty = document.createElement('section');
  empty.className = 'client-library-empty';
  empty.hidden = true;
  empty.innerHTML = `
    <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M4 9h9l3 3h12v12H4z"/><path d="M16 15.5v6m-3-3h6"/></svg>
    <h2></h2><p></p><button class="primary" type="button"></button>`;
  files.after(empty);
  const title = empty.querySelector('h2');
  const description = empty.querySelector('p');
  const action = empty.querySelector('button');
  let mode = '';
  let settled = false;

  action.onclick = () => {
    if (mode === 'new') {
      if (window.parent !== window) window.parent.mochimonoAddFolders?.();
      else location.href = '/';
    } else window.mochimonoHome?.('push');
  };

  function render() {
    const state = window.mochimonoLibrary?.state?.();
    const failed = document.querySelector('.library-loading-status.error:not([hidden])');
    const ready = settled && state && !failed && !window.mochimonoLocalCatalogLoading && !document.documentElement.dataset.exactFolder;
    const noMatches = state?.view !== 'folders' && !state?.filtered && files.querySelector(':scope > .empty:not(.loading)');
    const next = !ready ? '' : !state.total ? 'new' : noMatches ? 'filtered' : '';
    empty.hidden = !next;
    files.classList.toggle('client-empty-replaced', Boolean(next));
    if (next === mode) return;
    mode = next;
    title.textContent = mode === 'new' ? 'Your library is empty' : 'No matching files';
    description.textContent = mode === 'new' ? 'Drop a folder here or choose one to get started.' : '';
    action.textContent = mode === 'new' ? 'Add folders' : 'Clear filters';
    action.className = mode === 'new' ? 'primary' : 'secondary';
  }

  const ready = () => { settled = true; render(); };
  addEventListener('mochimono:local-catalog-ready', ready);
  for (const event of ['mochimono:catalog-updated','mochimono:local-catalog-event','mochimono:local-catalog-loading']) addEventListener(event, render);
  new MutationObserver(render).observe(files, { childList:true });
  setTimeout(ready, 1500);
}
