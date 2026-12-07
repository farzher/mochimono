function backdropAt(event) {
  const dialog = event.target;
  if (!(dialog instanceof HTMLDialogElement) || !dialog.matches(':modal')) return null;
  const { left, right, top, bottom } = dialog.getBoundingClientRect();
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom ? dialog : null;
}

let pressedBackdrop;
document.addEventListener('pointerdown', event => {
  pressedBackdrop = event.button === 0 ? backdropAt(event) : null;
}, true);
document.addEventListener('pointercancel', () => { pressedBackdrop = null; }, true);
document.addEventListener('click', event => {
  const dialog = backdropAt(event);
  const dismiss = dialog && dialog === pressedBackdrop;
  pressedBackdrop = null;
  if (!dismiss) return;
  dialog.requestClose();
}, true);
