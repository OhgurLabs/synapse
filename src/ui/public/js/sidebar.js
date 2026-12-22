/**
 * @module sidebar.js
 * @domain Sidebar Resize & Responsive Layout
 * @description Sidebar width persistence, drag-to-resize, and collapsible responsive behavior.
 *
 * @namespace window.SynapseSidebar
 * @exports {
 *   applySidebarWidth(px: number): void,
 *   initSidebarWidth(): void,
 *   collapseSidebar(manual?: boolean): void,
 *   expandSidebar(manual?: boolean): void,
 *   toggleSidebar(): void
 * }
 * @depends (none — standalone)
 * @init init() — call after DOMContentLoaded
 */
(function () {
  'use strict';

  // --- Constants ---
  const SIDEBAR_WIDTH_KEY = 'synapse-sidebar-width';
  const SIDEBAR_COLLAPSED_KEY = 'synapse-sidebar-collapsed';
  const WORK_COLUMN_WIDTH_KEY = 'synapse:ui:work-campaigns-width';
  const SIDEBAR_MIN_PX = 280;
  const SIDEBAR_MAX_PX = 480;
  const SIDEBAR_COLLAPSED_WIDTH = 48;
  const RESPONSIVE_BREAKPOINT = 1024;
  const WORK_COLUMN_MIN_PX = 300;

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  // --- Functions ---
  function applySidebarWidth(px) {
    const clamped = clamp(px, SIDEBAR_MIN_PX, SIDEBAR_MAX_PX);
    document.documentElement.style.setProperty('--sidebar-width', clamped + 'px');
    return clamped;
  }

  function applyWorkColumn(px) {
    const view = document.getElementById('work-view');
    const max = Math.max(WORK_COLUMN_MIN_PX, (view?.offsetWidth || 960) - WORK_COLUMN_MIN_PX - 7);
    const clamped = clamp(px, WORK_COLUMN_MIN_PX, max);
    view?.style.setProperty('--work-campaigns-width', clamped + 'px');
    return clamped;
  }

  // The saved width needs the view on screen before it can be fitted to it.
  function restoreWorkColumn() {
    window.addEventListener('synapse:view-changed', (event) => {
      const saved = parseInt(localStorage.getItem(WORK_COLUMN_WIDTH_KEY), 10);
      if (event.detail.view === 'work' && !isNaN(saved)) applyWorkColumn(saved);
    });
  }

  function initSidebarWidth() {
    const saved = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
    if (!isNaN(saved)) {
      applySidebarWidth(saved);
    }
  }

  function collapseSidebar(manual) {
    if (manual === undefined) manual = true;
    const sidebar = document.getElementById('sidebar');
    const handle = document.getElementById('sidebar-resize-handle');
    const toggleBtn = document.getElementById('sidebar-toggle');
    if (!sidebar) return;

    sidebar.classList.add('sidebar-collapsed');
    document.documentElement.style.setProperty('--sidebar-width', SIDEBAR_COLLAPSED_WIDTH + 'px');
    if (handle) {
      handle.style.pointerEvents = 'none';
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'false');
    }

    if (manual) {
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, 'true');
      } catch {}
    }
    syncMobileBackdrop();
  }

  function expandSidebar(manual) {
    if (manual === undefined) manual = true;
    const sidebar = document.getElementById('sidebar');
    const handle = document.getElementById('sidebar-resize-handle');
    const toggleBtn = document.getElementById('sidebar-toggle');
    if (!sidebar) return;

    sidebar.classList.remove('sidebar-collapsed');

    // A saved width is an inline override. With nothing saved, drop the inline
    // value so the stylesheet default (and the 1440px token) applies.
    const saved = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
    if (!isNaN(saved)) applySidebarWidth(saved);
    else document.documentElement.style.removeProperty('--sidebar-width');

    if (handle) {
      handle.style.pointerEvents = '';
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'true');
    }

    if (manual) {
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, 'false');
      } catch {}
    }
    syncMobileBackdrop();
  }

  function isDrawerLayout() {
    return window.innerWidth <= RESPONSIVE_BREAKPOINT;
  }

  function syncMobileBackdrop() {
    const backdrop = document.getElementById('mobile-drawer-backdrop');
    const sidebar = document.getElementById('sidebar');
    if (!backdrop) return;
    const drawer = isDrawerLayout();
    const sidebarOpen = drawer && sidebar && !sidebar.classList.contains('sidebar-collapsed');
    const activityOpen = drawer && !document.body.classList.contains('system-hidden');
    backdrop.hidden = !(sidebarOpen || activityOpen);
  }

  function closeMobileDrawer() {
    if (!isDrawerLayout()) return;
    const sidebar = document.getElementById('sidebar');
    if (sidebar && !sidebar.classList.contains('sidebar-collapsed')) collapseSidebar(false);
    if (!document.body.classList.contains('system-hidden')) {
      document.getElementById('system-column-toggle')?.click();
    }
    syncMobileBackdrop();
  }

  function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const toggleBtn = document.getElementById('sidebar-toggle');
    if (!sidebar) return;
    // Phone/tablet drawers must not overwrite the desktop collapsed preference.
    const persist = !isDrawerLayout();

    if (sidebar.classList.contains('sidebar-collapsed')) {
      expandSidebar(persist);
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
    } else {
      collapseSidebar(persist);
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
    }
    syncMobileBackdrop();
  }

  function handleWindowResize() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;

    const width = window.innerWidth;
    const isCollapsed = sidebar.classList.contains('sidebar-collapsed');

    // Auto-collapse below breakpoint (but respect manual toggle above breakpoint)
    if (width < RESPONSIVE_BREAKPOINT && !isCollapsed) {
      collapseSidebar(false);
    } else if (width >= RESPONSIVE_BREAKPOINT && isCollapsed) {
      // Only auto-expand if we're not manually collapsed
      const manuallyCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
      if (!manuallyCollapsed) {
        expandSidebar(false);
      }
    }
    syncMobileBackdrop();
  }

  // --- Keyboard Navigation (WCAG Tree Pattern) ---
  function initTreeKeyboardNavigation() {
    const tree = document.getElementById('project-tree');
    if (!tree) return;

    let lastFocused = null;
    const items = () => Array.from(tree.querySelectorAll('[role="treeitem"]'));
    function roving(target) {
      const nodes = items();
      const next = target || nodes.find(node => node.dataset.treeKey === lastFocused) || nodes[0];
      for (const node of nodes) node.tabIndex = node === next ? 0 : -1;
    }
    tree.addEventListener('focusin', event => {
      if (event.target.getAttribute('role') !== 'treeitem') return;
      lastFocused = event.target.dataset.treeKey;
      roving(event.target);
    });
    tree.addEventListener('keydown', event => {
      const item = event.target;
      if (event.defaultPrevented || item.getAttribute('role') !== 'treeitem') return;
      if (event.key === 'Tab') return;
      const visible = items();
      const index = visible.indexOf(item);
      const expanded = item.getAttribute('aria-expanded');
      const parent = item.parentElement.closest('[role="treeitem"]');
      let next;
      switch (event.key) {
        case 'ArrowDown': next = visible[index + 1]; break;
        case 'ArrowUp': next = visible[index - 1]; break;
        case 'Home': next = visible[0]; break;
        case 'End': next = visible.at(-1); break;
        case 'ArrowRight':
          if (expanded === 'false') item.treeToggle?.();
          else if (expanded === 'true') next = item.querySelector('[role="group"] > [role="treeitem"]');
          break;
        case 'ArrowLeft':
          if (expanded === 'true') item.treeToggle?.();
          else next = parent;
          break;
        case 'Enter':
        case ' ':
          if (event.key === ' ' && expanded !== null) item.treeToggle?.();
          else item.treeActivate?.();
          break;
        default: return;
      }
      if (next) next.focus();
      event.preventDefault();
    });
    new MutationObserver(() => roving()).observe(tree, { childList: true, subtree: true });
    roving();
  }

  function init() {
    initSidebarWidth();

    const handle = document.getElementById('sidebar-resize-handle');
    const sidebar = document.getElementById('sidebar');
    const toggleBtn = document.getElementById('sidebar-toggle');
    if (!handle || !sidebar) return;

    // Restore collapsed state from localStorage
    const savedCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
    if (savedCollapsed) {
      collapseSidebar();
    } else {
      // Check if we should auto-collapse based on viewport
      handleWindowResize();
    }

    // Wire up toggle button
    if (toggleBtn) {
      toggleBtn.addEventListener('click', toggleSidebar);
      toggleBtn.setAttribute('aria-expanded', !savedCollapsed);
    }

    // Window resize listener for responsive behavior
    window.addEventListener('resize', handleWindowResize);

    // Initialize keyboard navigation for sidebar tree
    initTreeKeyboardNavigation();

    // Note: Expand-on-hover behavior is handled by CSS :hover pseudo-class
    // (see sidebar.css lines 135-185 for #sidebar.sidebar-collapsed:hover rules)

    bindAxisResize(handle, {
      canStart: () => !sidebar.classList.contains('sidebar-collapsed') && window.innerWidth > 768,
      // The target width, not the box: the column may still be easing towards it.
      readStart: () => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'), 10) || sidebar.offsetWidth,
      apply: (start, delta) => {
        document.body.classList.add('resizing-sidebar');
        return applySidebarWidth(start + delta);
      },
      persist: (value) => {
        document.body.classList.remove('resizing-sidebar');
        try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(value)); } catch {}
      },
      reset: () => {
        try { localStorage.removeItem(SIDEBAR_WIDTH_KEY); } catch {}
        document.documentElement.style.removeProperty('--sidebar-width');
      },
    });
    restoreWorkColumn();
    bindWorkColumnResize();

    const backdrop = document.getElementById('mobile-drawer-backdrop');
    if (backdrop) {
      backdrop.addEventListener('click', () => {
        window.SynapseAgents?.closeMobileRoster?.();
        closeMobileDrawer();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('dialog[open], .modal-overlay.visible, .modal-base-overlay.visible')) return;
      const roster = document.getElementById('mobile-agent-roster');
      if (roster && !roster.hidden) return;
      if (!isDrawerLayout()) return;
      const sidebarOpen = sidebar && !sidebar.classList.contains('sidebar-collapsed');
      const activityOpen = !document.body.classList.contains('system-hidden');
      if (sidebarOpen || activityOpen) {
        e.preventDefault();
        closeMobileDrawer();
      }
    });
    const tree = document.getElementById('project-tree');
    if (tree) {
      tree.addEventListener('click', (e) => {
        if (e.target.closest('.sidebar-channel') && !e.target.closest('.chan-delete, .sidebar-add-channel')) {
          if (isDrawerLayout()) collapseSidebar(false);
        }
      });
    }
    syncMobileBackdrop();
  }

  function bindWorkColumnResize() {
    bindAxisResize(document.getElementById('work-columns-resize'), {
      readStart: () => document.querySelector('.work-col[data-work-col="campaigns"]').offsetWidth,
      apply: (start, delta) => applyWorkColumn(start + delta),
      persist: (value) => { try { localStorage.setItem(WORK_COLUMN_WIDTH_KEY, String(value)); } catch {} },
      reset: () => {
        try { localStorage.removeItem(WORK_COLUMN_WIDTH_KEY); } catch {}
        document.getElementById('work-view')?.style.removeProperty('--work-campaigns-width');
      },
    });
  }

  // Pointer capture keeps the drag alive when the pointer leaves the handle.
  // A second click (detail >= 2, or a quick second touch) resets to the default.
  function bindAxisResize(handle, opts) {
    if (!handle || !opts) return;
    let lastTouchAt = 0;
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const now = Date.now();
      const doubleTap = e.detail >= 2 || (e.pointerType !== 'mouse' && now - lastTouchAt < 400);
      if (e.pointerType !== 'mouse') lastTouchAt = now;
      if (doubleTap) {
        e.preventDefault();
        opts.reset?.();
        return;
      }
      if (opts.canStart && !opts.canStart()) return;
      e.preventDefault();
      try { handle.setPointerCapture(e.pointerId); } catch {}
      handle.classList.add('dragging');
      const origin = e.clientY;
      const axisX = handle.getAttribute('aria-orientation') === 'vertical';
      const startCoord = axisX ? e.clientX : origin;
      const startSize = opts.readStart();
      let live = startSize;
      const onMove = (ev) => {
        const coord = axisX ? ev.clientX : ev.clientY;
        live = opts.apply(startSize, coord - startCoord);
      };
      const onUp = () => {
        handle.classList.remove('dragging');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        opts.persist?.(live);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      opts.reset?.();
    });
    // The separator works without a pointer: arrows step, Enter resets.
    handle.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
      if (!step && e.key !== 'Enter') return;
      e.preventDefault();
      if (!step) return opts.reset?.();
      if (!opts.canStart || opts.canStart()) opts.persist?.(opts.apply(opts.readStart(), step));
    });
  }

  // --- Public API ---
  window.SynapseSidebar = {
    applySidebarWidth,
    initSidebarWidth,
    collapseSidebar,
    expandSidebar,
    toggleSidebar,
    syncMobileBackdrop,
    closeMobileDrawer,
    init,
  };
})();
