const sizeInput = document.querySelector('#mediaSize');
const sizeButtons = [...document.querySelectorAll('[data-media-size]')];

function mediaSize() {
  return Number(sizeInput?.value) || 170;
}

function syncSizeButtons() {
  const size = mediaSize();
  for (const button of sizeButtons) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.mediaSize) === size));
  }
}

function setMediaSize(size) {
  if (!sizeInput) return;
  sizeInput.value = String(size);
  sizeInput.dispatchEvent(new Event('input', { bubbles:true }));
}

for (const button of sizeButtons) {
  button.addEventListener('click', () => setMediaSize(Number(button.dataset.mediaSize)));
}

sizeInput?.addEventListener('input', syncSizeButtons);
window.addEventListener('mochimono:media-size', syncSizeButtons);
syncSizeButtons();
