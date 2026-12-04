export function quickMenu(label, {x,y}, actions) {
  const menu = document.createElement('div');
  menu.className = 'source-folder-picker quick-menu';
  menu.popover = 'auto';
  menu.setAttribute('aria-label', label);
  for (const {label,detail,run,current} of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (current) button.setAttribute('aria-current','true');
    if (detail) {
      const small = document.createElement('small');
      small.textContent = detail;
      button.append(small);
    }
    button.onclick = () => { menu.hidePopover(); void run(); };
    menu.append(button);
  }
  menu.addEventListener('toggle', () => { if (!menu.matches(':popover-open')) menu.remove(); });
  menu.addEventListener('keydown', event => {
    if (!['ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = [...menu.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length-1
      : (index + buttons.length + (event.key === 'ArrowUp' ? -1 : 1)) % buttons.length]?.focus({ preventScroll:true });
  });
  document.body.append(menu);
  menu.showPopover();
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth-menu.offsetWidth-8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight-menu.offsetHeight-8))}px`;
  (menu.querySelector('[aria-current]') || menu.firstElementChild)?.focus({ preventScroll:true });
}
