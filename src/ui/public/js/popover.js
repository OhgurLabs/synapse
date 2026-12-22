/**
 * @module popover.js
 * @domain Small disclosure surfaces
 * @description Two primitives the shell shares: a static panel behind a toggle
 *   button, and a transient action menu for a tree row. Both return focus to
 *   the control that opened them and close on Escape or an outside click.
 */

/** Wire a hidden panel to its toggle button. Returns { open, close }. */
export function bindPopover(toggleId, panelId, { focusFirst = true } = {}) {
  const toggle = document.getElementById(toggleId);
  const panel = document.getElementById(panelId);
  if (!toggle || !panel) return { open() {}, close() {} };
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', panelId);
  const set = (open, returnFocus = false) => {
    if (panel.hidden === !open) return;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open && focusFirst) [...panel.querySelectorAll('button, select, input')].find(el => !el.hidden && el.getClientRects().length)?.focus();
    else if (!open && returnFocus) toggle.focus();
  };
  toggle.addEventListener('click', () => set(panel.hidden));
  document.addEventListener('click', event => {
    if (!panel.hidden && !panel.contains(event.target) && !toggle.contains(event.target)) set(false);
  });
  panel.addEventListener('click', event => { if (event.target.closest('[data-close-popover]')) set(false); });
  for (const el of [toggle, panel]) {
    el.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || panel.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      set(false, true);
    });
  }
  return { open: () => set(true), close: (returnFocus = false) => set(false, returnFocus) };
}

let menu = null;
let restore = null;

export function closeMenu(returnFocus = false) {
  if (!menu) return;
  menu.remove();
  menu = null;
  if (returnFocus) restore?.();
  restore = null;
}

/** items: [{ label, run, danger? }]. `returnFocus` runs when the menu closes by keyboard or choice. */
export function openMenu({ label, items, anchor, returnFocus }) {
  closeMenu();
  menu = document.createElement('div');
  menu.className = 'badge-menu tree-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  for (const item of items) {
    const entry = document.createElement('button');
    entry.type = 'button';
    entry.tabIndex = -1;
    entry.setAttribute('role', 'menuitem');
    entry.className = 'badge-menu-item' + (item.danger ? ' danger' : '');
    entry.textContent = item.label;
    entry.addEventListener('click', event => { event.stopPropagation(); closeMenu(true); item.run(); });
    menu.append(entry);
  }
  menu.addEventListener('keydown', event => {
    const entries = [...menu.children];
    const at = entries.indexOf(document.activeElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: entries.length - 1 }[event.key];
    if (next !== undefined) entries[(next + entries.length) % entries.length].focus();
    else if (event.key === 'Escape' || event.key === 'Tab') closeMenu(true);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  document.body.append(menu);
  restore = returnFocus;
  const rect = anchor.getBoundingClientRect();
  const size = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(rect.right - size.width, window.innerWidth - size.width - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(rect.bottom + 2, window.innerHeight - size.height - 8)) + 'px';
  menu.firstElementChild?.focus();
}

document.addEventListener('click', () => closeMenu());
