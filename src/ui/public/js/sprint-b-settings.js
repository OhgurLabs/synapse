import { button, editLayout, element, field, folderSelect, getLayout, LIFECYCLE_LABELS, newActionKey, openControlDialog,
  openFolderEditor, openMoveDialog, option, projectRuntime, refreshProjectTree, setExpanded, settingsRequest } from './project-tree.js';

const HOUR = 3_600_000;
const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const demoIds = ['1shot-bench-board', '1shot-homelab-hud', '1shot-neon-snake', '1shot-retro-site', '1shot-voxel-showpiece'];
const labels = { '5h': '5-hour', weekly: 'Weekly' };
const date = value => value ? new Date(value).toLocaleString() : 'Unknown';
const hours = value => Number.isFinite(value) ? value.toFixed(1) + 'h' : 'unknown';
const numeric = (value, min, max, step = 'any') => element('input', { type: 'number', min, max, step, value });
const checkbox = checked => element('input', { type: 'checkbox', checked: checked === true });
const submit = text => element('button', { type: 'submit', class: 'pace-save-btn', text });
const alert = () => element('p', { role: 'status' });
const row = (...children) => element('div', { class: 'v7-control-row' }, ...children);

function bindForm(form, save, feedback, done) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submitter = event.submitter ?? form.querySelector('button[type="submit"]');
    if (submitter) submitter.disabled = true;
    try {
      const result = await save();
      feedback.textContent = result?.pending ? 'Waiting for active work to drain.' : 'Saved';
      done?.(result);
    } catch (error) {
      feedback.textContent = error.message;
    } finally { if (submitter) submitter.disabled = false; }
  });
}

export function renderLayoutManagement(mount, projects, reload) {
  const layout = getLayout();
  if (!layout.capabilities.canEdit) return;
  const list = element('div', { class: 'v7-card settings-folder-list' }, element('h3', { text: 'Project folders' }));
  const newFolder = button('New folder', () => openFolderEditor(null, null, reload));
  // button() spreads attrs over class and would drop pace-save-btn.
  newFolder.classList.add('settings-primary');
  list.append(newFolder);
  for (const group of layout.groups) {
    list.append(element('div', { class: 'settings-folder-row' },
      element('span', { class: 'settings-folder-name', text: group.name }),
      element('div', { class: 'settings-folder-actions' },
        button('Rename', () => openFolderEditor(group, null, reload)),
        button('Move to…', () => openMoveDialog({ type: 'group', ...group }, reload)),
        button('Delete empty folder', async () => {
          try {
            await editLayout('/api/project-groups/' + encodeURIComponent(group.id), 'DELETE', {});
            reload();
          } catch { /* The layout status announces a conflict. */ }
        }),
      ),
    ));
  }
  const batch = element('details', { class: 'v7-card' }, element('summary', { text: 'Bulk move projects' }));
  const selector = element('select', { multiple: true, size: 6 }, ...projects
    .filter(project => Object.hasOwn(layout.placements, project.id))
    .map(project => option(project.displayName || project.id, project.id)));
  const folder = folderSelect();
  const feedback = alert();
  const form = element('form', {}, field('Projects', selector), field('Destination', folder), submit('Move selected'), feedback);
  bindForm(form, () => editLayout('/api/project-tree/bulk-move', 'POST', {
    projectIds: Array.from(selector.selectedOptions, item => item.value), parentGroupId: folder.value || null,
  }), feedback, reload);
  batch.append(form);
  const demos = demoIds.filter(id => Object.hasOwn(layout.placements, id));
  if (demos.length) {
    batch.append(button('Move demos into One-shot demos', async () => {
      try {
        let demoFolder = getLayout().groups.find(group => group.parentGroupId === null && group.name.toLowerCase() === 'one-shot demos');
        if (!demoFolder) demoFolder = (await editLayout('/api/project-groups', 'POST', { name: 'One-shot demos' })).group;
        await editLayout('/api/project-tree/bulk-move', 'POST', { projectIds: demos, parentGroupId: demoFolder.id });
        setExpanded('group:' + demoFolder.id, false);
        window.SynapseInput?.renderSidebar();
        reload();
      } catch (error) { feedback.textContent = error.message; }
    }));
  }
  mount.append(list, batch);
}

function windowEditor(config, { provider = false, save, override, update }) {
  const zone = element('input', { required: true, value: config.timezone || 'UTC' });
  const mode = element('select', {}, option('Any time', 'always'), option('Custom hours', 'custom'),
    option('Provider off-peak only', 'provider_offpeak'), option('Custom hours and provider off-peak', 'both'));
  mode.value = config.mode || 'always';
  const enabled = checkbox(config.enabled);
  const chat = checkbox(config.applyToChat);
  const multiplier = numeric(config.peakMultiplier ?? 0.5, 0, 1, 0.01);
  const form = element('form', {});
  const windows = element('div');
  const readers = new Map();
  const add = (window = { days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }) => {
    const days = dayNames.map((name, day) => [day, field(name, checkbox(window.days.includes(day)))]);
    const start = element('input', { type: 'time', required: true, value: window.start });
    const end = element('input', { type: 'time', required: true, value: window.end });
    const entry = element('fieldset', {},
      element('legend', { text: 'Window' }), row(...days.map(([, label]) => label)), field('Start', start), field('End', end));
    entry.append(button('Remove', () => { readers.delete(entry); entry.remove(); }));
    readers.set(entry, () => ({
      days: days.filter(([, label]) => label.querySelector('input').checked).map(([day]) => day),
      start: start.value, end: end.value,
    }));
    windows.append(entry);
  };
  (config.windows ?? []).forEach(add);
  const feedback = alert();
  const state = element('p', { class: 'settings-hint' });
  const updateState = current => {
    const next = current?.admission?.nextWakeAt ?? current?.nextOffPeakAt;
    const timing = current?.sleepUntil ? 'Sleeping until ' + date(current.sleepUntil) :
      current?.overrideUntil && Date.parse(current.overrideUntil) > Date.now() ? 'Override through ' + date(current.overrideUntil) :
      next ? 'Next window ' + date(next) : '';
    state.textContent = timing;
  };
  updateState(config);
  form.append(
    provider ? row(field('Off-peak window enabled', enabled), field('Peak pacing multiplier', multiplier))
      : row(field('Execution mode', mode), field('Apply to chat', chat)),
    field('IANA timezone', zone), windows, row(button('Add window', () => add()), submit('Save schedule')),
  );
  const action = (label, value) => button(label, async () => {
    try { updateState(await override(value)); feedback.textContent = 'Override updated'; update?.(); }
    catch (error) { feedback.textContent = error.message; }
  });
  form.append(row(provider ? action('Allow peak 2h', 'allow_peak') : action('Wake 2h', 'wake'),
    provider ? null : action('Sleep until next window', 'sleep'), action('Clear override', 'clear')), state, feedback);
  bindForm(form, () => save({
    timezone: zone.value.trim(), windows: Array.from(readers.values(), read => read()),
    ...(provider ? { enabled: enabled.checked, peakMultiplier: multiplier.valueAsNumber }
      : { mode: mode.value, applyToChat: chat.checked }),
  }), feedback, current => { updateState(current); update?.(); });
  return form;
}

async function transitionProject(project, to, reload) {
  const base = '/api/projects/' + encodeURIComponent(project.id) + '/lifecycle';
  const preview = await settingsRequest(base + '/preview?to=' + encodeURIComponent(to));
  const { lifecycle } = preview;
  if (to === 'active' && lifecycle.state === 'tabled') {
    await settingsRequest(base + '/transitions', 'POST', { to, expectedVersion: lifecycle.version }, { 'Idempotency-Key': newActionKey() });
    await refreshProjectTree();
    reload();
    return;
  }
  const blockers = (preview.blockers || []).map(blocker => element('li', { text: blocker.code.replace(/_/g, ' ').toLowerCase() }));
  const worktrees = (preview.cleanup || []).map(entry => element('li', { text:
    (entry.branch || entry.path || 'Worktree') + (entry.eligible ? ' · ' + entry.reclaimableBytes + ' reclaimable bytes'
      : ' · ' + entry.blockers.join(', ').toLowerCase().replace(/_/g, ' ')),
  }));
  const details = element('div', {}, element('p', { text: [
    (preview.campaigns?.length ?? 0) + ' affected campaigns', preview.nonTerminalTasks + ' unfinished tasks',
    (preview.runs?.length ?? 0) + ' Loop runs', (preview.liveAttempts?.length ?? 0) + ' live attempts',
  ].join(' · ') }));
  if (to === 'abandoned') {
    const savedAlloc = (preview.allocation ?? project.allocation ?? 100) + '%';
    const savedMode = preview.mode || project.mode || 'continuous';
    details.append(
      element('p', { text: 'Deliberate abandonment — not treated as a failure. Reversible later.' }),
      element('p', { text: `Saved for restore: allocation ${savedAlloc}, mode ${savedMode}` })
    );
  } else if (to === 'active' && lifecycle.state === 'abandoned') {
    const savedAlloc = (lifecycle.savedAllocation ?? preview.allocation ?? project.allocation ?? 100) + '%';
    const savedMode = preview.mode || project.mode || 'continuous';
    details.append(element('p', { text: `Will restore: allocation ${savedAlloc}, mode ${savedMode}` }));
  }
  for (const branch of preview.branches ?? []) details.append(element('div', { text: 'Branch ' + branch }));
  if (blockers.length) details.append(element('h3', { text: 'Blockers' }), element('ul', {}, ...blockers));
  if (worktrees.length) details.append(element('h3', { text: 'Disposable worktree preview' }), element('ul', {}, ...worktrees));
  const needsDetailedReason = to === 'abandoned' || (to === 'active' && lifecycle.state === 'abandoned');
  const minLen = needsDetailedReason ? 10 : to === 'active' ? 1 : 0;
  const reason = element('textarea', { rows: 3, maxlength: 4000, required: minLen > 0,
    ...(minLen > 0 ? { minlength: minLen } : {}) });
  const counter = minLen >= 10
    ? element('p', { class: 'v7-reason-counter', 'aria-live': 'polite', text: `0 / ${minLen} characters` })
    : null;
  const submitBtn = blockers.length ? null : submit('Confirm');
  const syncReasonValidity = () => {
    const len = reason.value.trim().length;
    if (counter) {
      counter.textContent = `${len} / ${minLen} characters`;
      counter.classList.toggle('is-met', len >= minLen);
    }
    if (submitBtn) submitBtn.disabled = minLen > 0 && len < minLen;
  };
  if (submitBtn && minLen > 0) {
    syncReasonValidity();
    reason.addEventListener('input', syncReasonValidity);
  }
  const feedback = alert();
  const form = element('form', {}, details, field('Reason', reason), counter, submitBtn, feedback);
  const close = openControlDialog(LIFECYCLE_LABELS[to] + ' · ' + (project.displayName || project.id), form);
  const key = newActionKey();
  bindForm(form, () => settingsRequest(base + '/transitions', 'POST', {
    to, reason: reason.value, expectedVersion: lifecycle.version,
  }, { 'Idempotency-Key': key }), feedback, () => {
    close();
    refreshProjectTree().catch(() => {});
    reload();
  });
}

const actionLabels = { active: 'Reopen', tabled: 'Table', completed: 'Complete', abandoned: 'Abandon', archived: 'Archive' };

export function renderProjectManagement(mount, project, reload) {
  const canEdit = getLayout().capabilities.canEdit;
  const runtime = projectRuntime(project.id);
  const base = '/api/projects/' + encodeURIComponent(project.id);
  const life = runtime?.lifecycle;
  if (!life) return;
  const card = element('div', { class: 'v7-card' }, element('h3', { text: 'Lifecycle and execution' }));
  card.append(element('p', { text: LIFECYCLE_LABELS[life.state] + (life.reason ? ' · ' + life.reason : '') }));
  if (life.changedAt || life.changedBy) {
    const meta = [life.changedAt ? date(life.changedAt) : null, life.changedBy || null].filter(Boolean).join(' · ');
    card.append(element('p', { text: 'Updated ' + meta }));
  }
  if (life.state === 'abandoned' && life.savedAllocation !== undefined && life.savedAllocation !== null) {
    card.append(element('p', { text: `Saved for restore: allocation ${life.savedAllocation}%, mode ${project.mode || 'continuous'}` }));
  }
  if (life.finalSnapshotId) card.append(element('a', { href: base + '/snapshots/' + encodeURIComponent(life.finalSnapshotId),
    target: '_blank', rel: 'noopener', text: 'Verified project evidence' }));
  if (canEdit) {
    const controls = row();
    card.append(controls);
    controls.append(button('Move to…', () => openMoveDialog({ type: 'project', id: project.id, name: project.displayName || project.id }, reload)));
    const targets = {
      active: ['tabled', 'completed', 'abandoned'], tabled: ['active', 'completed', 'abandoned'],
      completed: ['active', 'archived'], abandoned: ['active', 'archived'], archived: [life.archivedFrom].filter(Boolean),
    };
    const feedback = alert();
    card.append(feedback);
    if (life.operationId) {
      controls.append(button('Transition status', async () => {
        try {
          const current = await settingsRequest(base + '/lifecycle');
          const status = current.operation?.error?.message ?? current.operation?.phase ?? LIFECYCLE_LABELS[current.state];
          const panel = element('div', {}, element('p', { text: status }));
          const close = openControlDialog('Lifecycle operation', panel);
          if (current.operation?.phase === 'failed') panel.append(button('Retry transition', async () => {
            try {
              const operation = current.operation;
              await settingsRequest(base + '/lifecycle/transitions', 'POST', {
                to: operation.to, reason: operation.reason, expectedVersion: operation.expectedVersion,
              }, operation.idempotencyKey ? { 'Idempotency-Key': operation.idempotencyKey } : {});
              close();
              await refreshProjectTree();
              reload();
            } catch (error) { feedback.textContent = error.message; }
          }));
        } catch (error) { feedback.textContent = error.message; }
      }));
    } else {
      for (const to of targets[life.state] ?? []) {
        const label = life.state === 'archived' ? 'Restore' : to === 'active' && life.state === 'tabled' ? 'Revive' : actionLabels[to];
        controls.append(button(label, () => transitionProject(project, to, reload).catch(error => { feedback.textContent = error.message; })));
      }
    }
    const editor = element('details', {}, element('summary', { text: 'Execution window' }));
    editor.append(windowEditor(runtime.window, {
      save: data => settingsRequest(base + '/window', 'PUT', data),
      override: action => settingsRequest(base + '/window/override', 'POST', { action }),
      update: () => refreshProjectTree().catch(() => {}),
    }));
    card.append(editor);
  }
  mount.append(card);
}

function quotaGauge(mount, telemetry) {
  const decision = telemetry.resetDecision;
  const recommendation = { hold: 'HOLD', claim_now: 'CLAIM NOW', rescue_expiring: 'RESCUE EXPIRING', not_needed: 'NOT NEEDED' };
  mount.replaceChildren(element('p', { text: telemetry.metering === 'electricity' ? 'Local · electricity metering' :
    'Pacing ' + telemetry.paceState.replace(/_/g, ' ') }));
  for (const window of telemetry.windows) {
    const percent = window.remainingPct;
    const gauge = percent === null ? null : element('meter', { min: 0, max: 100, value: percent,
      'aria-label': (labels[window.id] ?? window.id) + ' quota remaining' });
    const source = window.projection?.method === 'ledger_vs_ceiling' ? 'ledger' : window.projection?.method
      ? telemetry.authoritative?.source : 'unknown';
    mount.append(row(element('strong', { text: labels[window.id] ?? window.id }), gauge,
      element('span', { text: percent === null ? 'Remaining unknown' : percent.toFixed(1) + '% remaining' }),
      element('span', { text: '· ' + source })));
    mount.append(element('div', { class: 'settings-hint', text: [
      window.burnRatePerHour.toLocaleString() + ' ' + window.unit + '/h',
      'Exhaustion ' + hours(window.hoursUntilExhaustion), 'Reset ' + hours(window.hoursUntilReset),
      window.resetAt && date(window.resetAt),
    ].filter(Boolean).join(' · ') }));
  }
  if (telemetry.authoritative) {
    mount.append(element('p', { text: 'Provider signal · ' + telemetry.authoritative.source + ' · reset ' + date(telemetry.authoritative.resetAt) }));
  }
  if (decision && telemetry.metering !== 'electricity') {
    mount.append(element('p', {}, element('strong', { text: 'Reset Value Gauge · ' + recommendation[decision.recommendation] }),
      ' · ' + decision.reason));
  }
}

function localDateTime(value) {
  if (!value) return '';
  const local = new Date(value);
  return new Date(local.valueOf() - local.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function providerCard(budget, telemetry, providerWindow, reload, gaugeMounts) {
  const base = '/api/provider-quotas/' + encodeURIComponent(budget.bucketKey);
  const card = element('article', { class: 'v7-card' }, element('h3', { text: budget.bucketKey }));
  const gauge = element('div', { 'aria-live': 'polite' });
  gaugeMounts.set(budget.bucketKey, gauge);
  quotaGauge(gauge, telemetry);
  card.append(gauge);
  const metering = element('select', {}, option('Metered', 'metered'), option('Electricity', 'electricity'));
  metering.value = budget.metering;
  const pacing = checkbox(budget.pacingEnabled);
  const reserve = numeric(budget.reserveFloorPct, 0, 50);
  const peak = numeric(budget.peakMultiplier ?? '', 0, 1, 0.01);
  peak.placeholder = 'Use schedule';
  const settings = element('details', {}, element('summary', { text: 'Quota budget and pacing' }));
  const feedback = alert();
  const form = element('form', {}, row(field('Metering', metering), field('Pacing enabled', pacing),
    field('Reserve floor %', reserve), field('Peak multiplier override', peak)), submit('Save budget'), feedback);
  bindForm(form, () => settingsRequest(base, 'PUT', {
    metering: metering.value, pacingEnabled: pacing.checked, reserveFloorPct: reserve.valueAsNumber, peakMultiplier: peak.value ? peak.valueAsNumber : null,
  }), feedback, reload);
  const defaultWindows = [{ id: '5h', windowMs: 5 * HOUR, resetMode: 'rolling', unit: 'tokens', ceiling: null },
    { id: 'weekly', windowMs: 168 * HOUR, resetMode: 'fixed', unit: 'tokens', ceiling: null }];
  const all = [...budget.windows, ...defaultWindows.filter(window => !budget.windows.some(saved => saved.id === window.id))];
  settings.append(form);
  const windowControls = window => {
    const ceiling = numeric(window.ceiling ?? '', 0);
    const unit = element('select', {}, option('Tokens', 'tokens'), option('Turns', 'turns'));
    unit.value = window.unit;
    const resetAt = element('input', { type: 'datetime-local', value: localDateTime(window.resetAt) });
    const resetMode = element('select', {}, option('Rolling', 'rolling'), option('Fixed', 'fixed'));
    resetMode.value = window.resetMode;
    const duration = numeric(window.windowMs / HOUR, 1 / 60, 336);
    duration.readOnly = ['5h', 'weekly'].includes(window.id);
    const status = alert();
    const editor = element('form', {}, element('h4', { text: labels[window.id] ?? window.id }),
      field('Ceiling', ceiling), field('Unit', unit), field('Window length (hours)', duration), field('Reset mode', resetMode),
      field('Reset date and time', resetAt), submit('Save window'), status);
    if (duration.readOnly || budget.windows.some(saved => saved.id === window.id)) {
      editor.append(button('Calibrate ceiling', async () => {
        if (!ceiling.reportValidity()) return;
        try {
          await settingsRequest(base + '/calibrate', 'POST', {
            windowId: window.id, ceiling: ceiling.value ? ceiling.valueAsNumber : null, unit: unit.value,
          });
          reload();
        } catch (error) { status.textContent = error.message; }
      }));
    }
    bindForm(editor, () => settingsRequest(base, 'PUT', { windows: [{
      id: window.id, ceiling: ceiling.value ? ceiling.valueAsNumber : null, unit: unit.value,
      windowMs: Math.round(duration.valueAsNumber * HOUR), resetMode: resetMode.value, source: 'operator',
      resetAt: resetAt.value ? new Date(resetAt.value).toISOString() : null,
    }] }), status, reload);
    return editor;
  };
  for (const window of all) settings.append(windowControls(window));
  settings.append(button('Add quota window', () => {
    const id = element('input', { pattern: '[a-z0-9][a-z0-9_-]{0,31}', required: true });
    const create = element('form', {}, field('Window ID', id), submit('Continue'));
    const close = openControlDialog('Add quota window', create);
    create.addEventListener('submit', event => {
      event.preventDefault();
      if (all.some(window => window.id === id.value)) { id.setCustomValidity('Use a new window ID'); id.reportValidity(); return; }
      settings.append(windowControls({ id: id.value, windowMs: 24 * HOUR, resetMode: 'rolling', unit: 'turns', ceiling: null }));
      close();
    });
    id.addEventListener('input', () => id.setCustomValidity(''));
  }));
  card.append(settings);
  const offPeak = element('details', {}, element('summary', { text: 'Provider off-peak schedule' }));
  offPeak.append(windowEditor(providerWindow || {}, {
    provider: true, save: async data => (await settingsRequest('/api/provider-windows', 'PUT', { providers: { [budget.bucketKey]: data } })).providers[budget.bucketKey],
    override: action => settingsRequest('/api/provider-windows/' + encodeURIComponent(budget.bucketKey) + '/override', 'POST', { action }),
    update: () => window.SynapseBudget?.renderBudgetPanel(),
  }));
  card.append(offPeak);
  const resets = element('details', {}, element('summary', { text: 'Banked resets and auto-claim' }));
  const message = alert();
  const bank = element('div');
  const showResets = async () => {
    try {
      const state = await settingsRequest(base + '/resets');
      bank.replaceChildren(...state.bankedResets.map(reset => row(
        element('span', { text: reset.scope + ' · expires ' + date(reset.expiresAt) + ' · ' + reset.source }),
        button('Claim now', async () => {
          try { await settingsRequest(base + '/resets/claim', 'POST', { resetId: reset.id }); reload(); }
          catch (error) { message.textContent = error.message; }
        }, Date.parse(reset.expiresAt) <= Date.now() ? { disabled: true } : {}),
        button('Delete', async () => {
          try { await settingsRequest(base + '/resets/' + encodeURIComponent(reset.id), 'DELETE'); reload(); }
          catch (error) { message.textContent = error.message; }
        }),
      )));
      if (!state.bankedResets.length) bank.append(element('p', { text: 'No banked resets' }));
      if (state.completedResets.length) bank.append(element('details', {}, element('summary', { text: 'Reset history' }),
        ...state.completedResets.slice().reverse().map(reset => element('div', {
          text: date(reset.resetAt) + ' · ' + reset.kind.replace(/_/g, ' ') + ' · ' + reset.scope + ' · ' + reset.reason,
        }))));
    } catch (error) { message.textContent = error.message; }
  };
  resets.addEventListener('toggle', () => { if (resets.open) showResets(); });
  const scope = element('select', {}, option('5-hour', '5h'), option('Weekly', 'weekly'), option('Both', 'both'));
  const expires = element('input', { type: 'datetime-local', required: true });
  const source = element('input', { required: true, value: 'operator', maxlength: 200 });
  const add = element('form', {}, field('Scope', scope), field('Expires', expires), field('Source', source), submit('Add reset'));
  bindForm(add, () => settingsRequest(base + '/resets', 'POST', {
    scope: scope.value, expiresAt: new Date(expires.value).toISOString(), source: source.value,
  }), message, () => { add.reset(); showResets(); });
  const policy = budget.autoClaim;
  const auto = checkbox(policy.enabled);
  const minHours = numeric(policy.minRemainingWeeklyHoursToClaim, 0);
  const rescue = numeric(policy.expireRescueHours, 0);
  const used = numeric(policy.minUsedPctToRescueExpiry, 0, 100);
  const autoForm = element('form', {}, field('Auto-claim enabled', auto), field('Minimum weekly hours remaining', minHours),
    field('Rescue when expiry is within (hours)', rescue), field('Minimum usage % to rescue', used), submit('Save auto-claim policy'));
  bindForm(autoForm, () => settingsRequest(base + '/auto-claim', 'PUT', {
    enabled: auto.checked, minRemainingWeeklyHoursToClaim: minHours.valueAsNumber,
    expireRescueHours: rescue.valueAsNumber, minUsedPctToRescueExpiry: used.valueAsNumber,
  }), message);
  resets.append(bank, add, autoForm, message);
  card.append(resets);
  return card;
}

function isAdminSession() {
  const auth = window.SynapseAuth;
  return !(auth?.userId && auth.userId !== 'default' && auth.userRole !== 'admin');
}

function renderHarnessVersionsCard() {
  const statusEl = element('p', { class: 'settings-hint', text: 'Check installed harness binaries or preview a dry-run update plan (read-only).' });
  const output = element('div', { id: 'harness-versions-output', 'aria-live': 'polite' });
  const checkBtn = element('button', { type: 'button', class: 'pace-save-btn', id: 'harness-check-btn', text: 'Check versions' });
  const dryRunBtn = element('button', { type: 'button', class: 'pace-save-btn', id: 'harness-dryrun-btn', text: 'Dry-run preview' });
  const pinStatus = element('p', { class: 'settings-hint', id: 'harness-pins-status', 'aria-live': 'polite', text: 'Loading reviewed pins…' });
  const pinList = element('div', { id: 'harness-pins-list' });
  const pinTool = element('select', { id: 'harness-pin-tool', disabled: true }, option('Loading tools…', ''));
  const pinVersion = element('input', { id: 'harness-pin-version', placeholder: 'e.g. 1.2.3', autocomplete: 'off' });
  const pinSha = element('input', { id: 'harness-pin-sha256', placeholder: '64 hex characters', autocomplete: 'off' });
  const pinAsset = element('input', { id: 'harness-pin-asset', placeholder: 'optional asset name', autocomplete: 'off' });
  const pinSaveBtn = element('button', { type: 'button', class: 'pace-save-btn', id: 'harness-pin-save-btn', text: 'Save reviewed pin', disabled: true });
  let pinsLoadedOk = false;
  let pinEntries = [];
  let supportedTools = [];

  const syncToolOptions = (tools) => {
    const next = Array.isArray(tools) ? tools.filter(t => typeof t === 'string' && t.trim()) : [];
    if (next.length) supportedTools = next;
    const prev = pinTool.value;
    if (!supportedTools.length) {
      pinTool.replaceChildren(option('No tools available', ''));
      pinTool.disabled = true;
      return;
    }
    pinTool.replaceChildren(...supportedTools.map(tool => option(tool, tool)));
    pinTool.value = supportedTools.includes(prev) ? prev : supportedTools[0];
    pinTool.disabled = false;
  };

  const renderTable = (data) => {
    const rows = Array.isArray(data?.harnesses) ? data.harnesses : [];
    if (!rows.length) {
      output.replaceChildren(element('p', { class: 'settings-hint', text: 'No harness records returned.' }));
      return;
    }
    const thead = element('thead', {}, element('tr', {},
      element('th', { text: 'Harness' }),
      element('th', { text: 'Installed' }),
      element('th', { text: 'Version' }),
      element('th', { text: 'Planned / Status' }),
    ));
    const tbody = element('tbody', {}, ...rows.map(item => element('tr', {},
      element('td', { text: item.name || '—' }),
      element('td', { text: item.installed ? 'Yes' : 'No' }),
      element('td', { text: item.version || '—' }),
      element('td', { text: data.mode === 'dry-run' && item.planned_command ? item.planned_command : (item.status || '—') }),
    )));
    output.replaceChildren(
      element('p', { class: 'settings-hint', text: `Mode: ${data.mode || 'check'} · Mutated: ${data.mutated ? 'yes' : 'no'}` }),
      element('table', { class: 'settings-pace-table settings-table' }, thead, tbody),
    );
  };

  const runAction = async (mode) => {
    checkBtn.disabled = true;
    dryRunBtn.disabled = true;
    statusEl.textContent = mode === 'dry-run' ? 'Running dry-run preview…' : 'Checking installed harnesses…';
    try {
      const data = mode === 'dry-run'
        ? await settingsRequest('/api/admin/harnesses/update', 'POST', { dryRun: true })
        : await settingsRequest('/api/admin/harnesses/status');
      statusEl.textContent = mode === 'dry-run'
        ? 'Dry-run preview complete (no files modified).'
        : 'Harness version check complete (read-only).';
      renderTable(data);
    } catch (error) {
      statusEl.textContent = error.message || 'Harness check failed';
    } finally {
      checkBtn.disabled = false;
      dryRunBtn.disabled = false;
    }
  };

  checkBtn.addEventListener('click', () => runAction('check'));
  dryRunBtn.addEventListener('click', () => runAction('dry-run'));

  const renderPinList = () => {
    if (!pinEntries.length) {
      pinList.replaceChildren(element('p', { class: 'settings-hint', text: 'No reviewed pins saved yet.' }));
      return;
    }
    const thead = element('thead', {}, element('tr', {},
      element('th', { text: 'Harness' }),
      element('th', { text: 'Version' }),
      element('th', { text: 'SHA-256' }),
      element('th', { text: 'Asset' }),
      element('th', { text: '' }),
    ));
    const tbody = element('tbody', {}, ...pinEntries.map(entry => {
      const editBtn = element('button', { type: 'button', class: 'pace-save-btn', text: 'Edit' });
      editBtn.addEventListener('click', () => {
        pinTool.value = entry.tool;
        pinVersion.value = entry.version;
        pinSha.value = entry.sha256;
        pinAsset.value = entry.asset || '';
        pinStatus.textContent = `Editing ${entry.tool} pin — change fields and save.`;
        pinVersion.focus();
      });
      return element('tr', {},
        element('td', { text: entry.tool }),
        element('td', { text: entry.version }),
        element('td', { text: entry.sha256 }),
        element('td', { text: entry.asset || '—' }),
        element('td', {}, editBtn),
      );
    }));
    pinList.replaceChildren(element('table', { class: 'settings-pace-table settings-table' }, thead, tbody));
  };

  const loadPins = async () => {
    pinSaveBtn.disabled = true;
    pinsLoadedOk = false;
    try {
      const data = await settingsRequest('/api/admin/harnesses/pins');
      pinEntries = Array.isArray(data?.entries) ? data.entries : [];
      syncToolOptions(data?.supportedTools);
      if (data?.available === false) {
        pinsLoadedOk = false;
        pinSaveBtn.disabled = true;
        renderPinList();
        pinStatus.textContent = data.reason || 'Harness updater script is not installed in this environment.';
        return;
      }
      pinsLoadedOk = supportedTools.length > 0;
      pinSaveBtn.disabled = !pinsLoadedOk;
      renderPinList();
      pinStatus.textContent = pinEntries.length
        ? `${pinEntries.length} reviewed pin${pinEntries.length === 1 ? '' : 's'} loaded${data?.exists === false ? ' (no pin file yet)' : ''}.`
        : 'No reviewed pins saved yet.';
    } catch (error) {
      pinSaveBtn.disabled = true;
      pinStatus.textContent = error.message || 'Could not load harness pins';
    }
  };

  const savePin = async () => {
    const tool = pinTool.value;
    const version = pinVersion.value.trim();
    const sha256 = pinSha.value.trim();
    const asset = pinAsset.value.trim();
    if (!supportedTools.length || !supportedTools.includes(tool)) {
      pinStatus.textContent = 'Choose an allowlisted harness tool.';
      return;
    }
    if (!version) {
      pinStatus.textContent = 'Version is required (for example 1.2.3).';
      return;
    }
    if (!/^[0-9a-fA-F]{64}$/.test(sha256)) {
      pinStatus.textContent = 'SHA-256 must be exactly 64 hexadecimal characters.';
      return;
    }
    const nextEntry = { tool, version, sha256: sha256.toLowerCase(), ...(asset ? { asset } : {}) };
    const existing = pinEntries.findIndex(entry => entry.tool === tool);
    const entries = existing >= 0
      ? pinEntries.map((entry, index) => (index === existing ? nextEntry : entry))
      : [...pinEntries, nextEntry];
    pinSaveBtn.disabled = true;
    pinStatus.textContent = 'Saving reviewed pin…';
    try {
      await settingsRequest('/api/admin/harnesses/pins', 'PUT', { entries });
      const readback = await settingsRequest('/api/admin/harnesses/pins');
      pinEntries = Array.isArray(readback?.entries) ? readback.entries : [];
      renderPinList();
      pinStatus.textContent = `Saved ${tool} pin and verified API readback (${pinEntries.length} entr${pinEntries.length === 1 ? 'y' : 'ies'}).`;
    } catch (error) {
      pinStatus.textContent = error.message || 'Save failed';
    } finally {
      pinSaveBtn.disabled = !pinsLoadedOk;
    }
  };

  pinSaveBtn.addEventListener('click', savePin);
  const pinsSection = element(
    'section',
    { id: 'harness-pins-section' },
    element('h4', { text: 'Reviewed Harness Pins' }),
    element('p', { class: 'settings-hint', text: 'Save a reviewed version and SHA-256 for an allowlisted harness. Saving validates the pin through the updater script and never runs --apply.' }),
    element('div', { class: 'settings-inline-form' },
      field('Tool', pinTool),
      field('Version', pinVersion),
      field('SHA-256', pinSha),
      field('Asset (optional)', pinAsset),
      pinSaveBtn,
    ),
    pinStatus,
    pinList,
  );
  loadPins();

  return element(
    'article',
    { class: 'v7-card', id: 'settings-harness-versions-card' },
    element('h3', { text: 'Harness Versions & Check' }),
    statusEl,
    row(checkBtn, dryRunBtn),
    output,
    pinsSection,
  );
}

export async function renderProviders(mount) {
  const openKeys = Array.from(mount.querySelectorAll('article'), article =>
    Array.from(article.querySelectorAll(':scope > details'), detail => detail.open));
  mount.textContent = 'Loading providers…';
  try {
    const [quotas, schedules, registry] = await Promise.all([
      settingsRequest('/api/provider-quotas'),
      settingsRequest('/api/provider-windows'),
      settingsRequest('/api/providers').catch(() => []),
    ]);
    const gaugeMounts = new Map();
    const reload = () => renderProviders(mount);
    const configured = new Set([...Object.keys(quotas.budgets), ...Object.keys(schedules.providers)]);
    const registryList = Array.isArray(registry) ? registry.filter(p => p && typeof p.id === 'string' && p.id.trim()) : [];
    const seenIds = new Set();
    const datalist = element('datalist', { id: 'provider-registry-datalist' });
    for (const entry of registryList) {
      const id = entry.id.trim();
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      datalist.append(element('option', { value: id, text: entry.label || id }));
    }
    mount.replaceChildren(element('h3', { text: 'Providers & Quotas' }));
    const provider = element('input', { required: true, list: 'provider-registry-datalist', placeholder: 'provider or provider:pool' });
    const feedback = alert();
    const form = element('form', {}, field('Provider or bucket ID', provider), datalist, submit('Add provider'), feedback);
    bindForm(form, () => settingsRequest('/api/provider-quotas/' + encodeURIComponent(provider.value), 'PUT', {}), feedback, reload);
    mount.append(form);
    for (const id of configured) {
      const budget = quotas.budgets[id];
      if (budget) mount.append(providerCard(budget, quotas.telemetry[id], schedules.providers[id], reload, gaugeMounts));
      else {
        const add = button('Configure quota budget', async () => {
          try { await settingsRequest('/api/provider-quotas/' + encodeURIComponent(id), 'PUT', {}); reload(); }
          catch (error) { feedback.textContent = error.message; }
        });
        mount.append(element('article', { class: 'v7-card' }, element('h3', { text: id }), add));
      }
    }
    if (isAdminSession()) {
      mount.append(renderHarnessVersionsCard());
    }
    Array.from(mount.querySelectorAll('article')).forEach((article, index) =>
      Array.from(article.querySelectorAll(':scope > details')).forEach((detail, sub) => { detail.open = Boolean(openKeys[index]?.[sub]); }));
    mount.refreshGauges = async () => {
      const next = await settingsRequest('/api/provider-quotas');
      for (const [id, gauge] of gaugeMounts) if (gauge.isConnected && next.telemetry[id]) quotaGauge(gauge, next.telemetry[id]);
    };
  } catch (error) { mount.textContent = error.message; }
}

export async function renderChatSettings(mount) {
  mount.textContent = 'Loading chat settings…';
  try {
    const values = await settingsRequest('/api/config/chat');
    const remote = numeric(values.chatTimeoutMs, 1000, 1_800_000, 1);
    const local = numeric(values.localChatTimeoutMs, 1000, 1_800_000, 1);
    const rag = numeric(values.ragBudget, 0, 100_000, 1);
    const thinking = element('select', {}, ...['off', 'low', 'medium', 'high', 'on'].map(value => option(value, value)));
    thinking.value = values.localChatThinking;
    const feedback = alert();
    const form = element('form', {}, field('Cloud chat timeout (ms)', remote), field('Local chat timeout (ms)', local),
      field('Local chat thinking', thinking), field('RAG context budget', rag), submit('Save chat settings'), feedback);
    bindForm(form, () => settingsRequest('/api/config/chat', 'PUT', {
      chatTimeoutMs: remote.valueAsNumber, localChatTimeoutMs: local.valueAsNumber, localChatThinking: thinking.value, ragBudget: rag.valueAsNumber,
    }), feedback);
    const stats = element('div', { 'aria-live': 'polite' });
    mount.replaceChildren(element('h3', { text: 'Chat & Performance' }), form, element('h4', { text: 'Chat latency' }), stats);
    const latency = value => Number.isFinite(value) ? Math.round(value) + ' ms' : '—';
    mount.refreshGauges = async () => {
      const data = await settingsRequest('/api/metrics/chat-latency');
      stats.replaceChildren(...['local', 'cloud'].map(key => {
        const value = data[key];
        return element('div', { text: [
          key === 'local' ? 'Local' : 'Cloud', value.count + ' turns', 'First token p50 ' + latency(value.ttftMs.p50),
          'p95 ' + latency(value.ttftMs.p95), 'Total p50 ' + latency(value.totalMs.p50), 'p95 ' + latency(value.totalMs.p95),
        ].join(' · ') });
      }));
    };
    await mount.refreshGauges();
  } catch (error) { mount.textContent = error.message; }
}

const RFC_FIELDS = [
  { key: 'subtaskGrowthMultiplier', label: 'Subtask growth multiplier', range: '1.0-4.0', kind: 'number', min: '1', max: '4', step: '0.1', fallback: 2 },
  { key: 'absoluteSubtaskCeiling', label: 'Absolute subtask ceiling', range: '1-200', kind: 'integer', min: '1', max: '200', step: '1', fallback: 12 },
  { key: 'maxReviewAndMissingVerdictCycles', label: 'Max review and missing-verdict cycles', range: '0-10', kind: 'integer', min: '0', max: '10', step: '1', fallback: 2 },
  { key: 'maxReplanCount', label: 'Max replan count', range: '0-10', kind: 'integer', min: '0', max: '10', step: '1', fallback: 2 },
  { key: 'hardStopOnNoEligibleTier', label: 'Hard stop when no eligible tier', kind: 'boolean', fallback: true },
];

const CONSULT_DEFAULTS = {
  enabled: true,
  maxRetriesBeforeConsult: 2,
  maxConsultsPerTask: 2,
  maxEscalationHops: 2,
  preferCrossProvider: true,
  escalateToHumanOnL3Block: true,
  consultTimeoutSec: 90,
  defaultTierByRole: {
    developer: 'L1',
    contributor: 'L1',
    researcher: 'L1',
    reviewer: 'L2',
    architect: 'L3',
    governor: 'L3',
  },
};

const TIER_ROLES = ['developer', 'contributor', 'researcher', 'reviewer', 'architect', 'governor'];
const TIER_OPTIONS = ['L1', 'L2', 'L3'];

const CONSULT_FIELDS = [
  { key: 'enabled', label: 'Enabled', kind: 'boolean', fallback: true },
  { key: 'maxRetriesBeforeConsult', label: 'Max retries before consult', range: '1-20', kind: 'integer', min: '1', max: '20', step: '1', fallback: 2 },
  { key: 'maxConsultsPerTask', label: 'Max consults per task', range: '1-20', kind: 'integer', min: '1', max: '20', step: '1', fallback: 2 },
  { key: 'maxEscalationHops', label: 'Max escalation hops', range: '1-10', kind: 'integer', min: '1', max: '10', step: '1', fallback: 2 },
  { key: 'preferCrossProvider', label: 'Prefer cross-provider', kind: 'boolean', fallback: true },
  { key: 'escalateToHumanOnL3Block', label: 'Escalate to human on L3 block', kind: 'boolean', fallback: true },
  { key: 'consultTimeoutSec', label: 'Consult timeout (seconds)', range: '5-600', kind: 'integer', min: '5', max: '600', step: '1', fallback: 90 },
  { key: 'defaultTierByRole', label: 'Default tier by role', kind: 'tiers' },
];

const POLICY_FIELDS = [...CONSULT_FIELDS, ...RFC_FIELDS];

const POLICY_ERROR_TEXT = {
  missing: 'Required',
  unknown_field: 'Unknown field',
  invalid_type: 'Must be a real value of the right type',
  invalid_range: 'Outside the allowed range',
  invalid_value: 'Invalid value',
  cross_field: 'Conflicts with another escalation limit',
  invalid: 'Invalid',
  invalid_json: 'Invalid value',
};

function policyErrorText(key, code) {
  if (code === 'cross_field' && key === 'absoluteSubtaskCeiling') return 'Must be at least the growth multiplier, rounded up';
  if (code === 'cross_field' && key === 'hardStopOnNoEligibleTier') return 'Turning hard stop off requires escalate-to-human to stay on';
  if (key === 'defaultTierByRole') return 'Each role must be L1, L2, or L3';
  return POLICY_ERROR_TEXT[code] || 'Invalid';
}

function policyFromBody(body) {
  if (body && typeof body.policy === 'object' && body.policy && !Array.isArray(body.policy)) return body.policy;
  return {};
}

function fullEscalationPolicy(base, edits) {
  const policy = {
    ...CONSULT_DEFAULTS,
    defaultTierByRole: { ...CONSULT_DEFAULTS.defaultTierByRole },
  };
  if (base && typeof base === 'object') {
    for (const key of Object.keys(CONSULT_DEFAULTS)) {
      if (base[key] === undefined || base[key] === null) continue;
      policy[key] = key === 'defaultTierByRole' && base[key] && typeof base[key] === 'object'
        ? { ...policy.defaultTierByRole, ...base[key] }
        : base[key];
    }
    for (const field of RFC_FIELDS) {
      if (base[field.key] !== undefined && base[field.key] !== null) policy[field.key] = base[field.key];
    }
  }
  return { ...policy, ...edits };
}

function shownPolicyValue(field, policy, project, inheriting) {
  const globalValue = policy?.[field.key] !== undefined && policy?.[field.key] !== null ? policy[field.key] : field.fallback;
  if (inheriting) return globalValue;
  const override = project?.escalationPolicy?.[field.key];
  return override !== undefined && override !== null ? override : globalValue;
}

function isTierMap(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function tierRoles(values) {
  const roles = [...TIER_ROLES];
  for (const role of Object.keys(values || {})) {
    if (roles.includes(role)) continue;
    if (role === '__proto__' || role === 'constructor' || role === 'prototype') continue;
    if (/^[a-z][a-z0-9_-]{0,32}$/i.test(role)) roles.push(role);
  }
  return roles;
}

function roleLabel(role) {
  return role.slice(0, 1).toUpperCase() + role.slice(1);
}

function shownTierMap(policy, project, inheriting) {
  const globalValues = {
    ...CONSULT_DEFAULTS.defaultTierByRole,
    ...(isTierMap(policy?.defaultTierByRole) ? policy.defaultTierByRole : {}),
  };
  const override = project?.escalationPolicy?.defaultTierByRole;
  const values = !inheriting && isTierMap(override) ? { ...globalValues, ...override } : globalValues;
  return { roles: tierRoles(values), values };
}

function policyErrorSlot(key) {
  return element('p', {
    class: 'field-error', role: 'alert', id: `escalation-error-${key}`, 'data-policy-error': key, hidden: true,
  });
}

function policyField(spec, value, disabled, controls) {
  const control = spec.kind === 'boolean'
    ? checkbox(value === true)
    : numeric(value, spec.min, spec.max, spec.step);
  if (spec.kind !== 'boolean') control.classList.add('pace-input');
  control.dataset.policyKey = spec.key;
  control.id = `escalation-field-${spec.key}`;
  control.disabled = disabled;
  const labeled = field(spec.range ? `${spec.label} (${spec.range})` : spec.label, control);
  labeled.append(policyErrorSlot(spec.key));
  controls.set(spec.key, control);
  return labeled;
}

function readTierMap(selects) {
  if (!selects || typeof selects[Symbol.iterator] !== 'function') return undefined;
  const map = {};
  for (const select of selects) {
    const role = select?.dataset?.tierRole;
    const tier = select?.value;
    if (!/^[a-z][a-z0-9_-]{0,32}$/i.test(role || '')) return undefined;
    if (tier !== 'L1' && tier !== 'L2' && tier !== 'L3') return undefined;
    map[role] = tier;
  }
  return Object.keys(map).length ? map : undefined;
}

function readPolicyControl(control, field) {
  if (field.kind === 'tiers') return readTierMap(control);
  if (field.kind === 'boolean') return control.checked === true;
  if (control.value.trim() === '') return undefined;
  if (field.kind === 'integer') {
    const parsed = Number.parseInt(control.value, 10);
    return Number.isInteger(parsed) ? parsed : undefined;
  }
  return Number.isFinite(control.valueAsNumber) ? control.valueAsNumber : undefined;
}

function applyPolicyErrors(root, errors) {
  const known = new Set(POLICY_FIELDS.map(field => field.key));
  let inline = false;
  for (const field of POLICY_FIELDS) {
    const controls = [...root.querySelectorAll(`[data-policy-key="${CSS.escape(field.key)}"]`)];
    const slot = root.querySelector(`[data-policy-error="${CSS.escape(field.key)}"]`);
    const code = errors?.[field.key];
    if (!controls.length || !slot) continue;
    if (code) {
      inline = true;
      slot.hidden = false;
      slot.textContent = policyErrorText(field.key, code);
      for (const control of controls) {
        control.classList.add('is-invalid');
        control.setAttribute('aria-invalid', 'true');
        control.setAttribute('aria-describedby', slot.id);
      }
    } else {
      slot.hidden = true;
      slot.textContent = '';
      for (const control of controls) {
        control.classList.remove('is-invalid');
        control.removeAttribute('aria-invalid');
        control.removeAttribute('aria-describedby');
      }
    }
  }
  const rest = Object.entries(errors || {}).filter(([key]) => !known.has(key));
  return { inline, rest };
}

/** 403 settings_escalation: show the banner and disable every control. */
function lockEscalationCard(root) {
  root.setAttribute('aria-readonly', 'true');
  const banner = root.querySelector('[data-escalation-readonly]');
  if (banner) banner.hidden = false;
  for (const control of root.querySelectorAll('input, select, button')) control.disabled = true;
}

/**
 * Escalation settings card. A missing or null project policy inherits and
 * shows the global values with the controls disabled. Any non-null
 * escalationPolicy is an override, including a consult-only object from the
 * project form. Save writes that override and never sends null. Reset to
 * global is the only clear. Global save is PUT /api/escalation-policy. 400
 * errors render per key. 403 locks the card.
 */
export function escalationCardMode(scope, escalationPolicy) {
  if (!scope) return 'override';
  return escalationPolicy == null ? 'inherit' : 'override';
}

export async function renderEscalationPolicyCard(mount, { scope = '' } = {}) {
  const state = {
    scope,
    mode: 'override',
    policy: {},
    projects: [],
    readOnly: false,
    status: '',
  };

  const load = async () => {
    let denied = false;
    try {
      state.policy = policyFromBody(await settingsRequest('/api/escalation-policy'));
    } catch (error) {
      if (error.status === 403) {
        denied = true;
        state.policy = {};
      } else throw error;
    }
    try {
      const listed = await settingsRequest('/api/projects');
      state.projects = (Array.isArray(listed) ? listed : []).filter(project => project && project.sealed !== true && project.id);
    } catch (error) {
      if (error.status === 403) denied = true;
      else if (!denied) throw error;
    }
    if (!state.projects.some(project => project.id === state.scope)) state.scope = '';
    state.readOnly = denied;
    state.mode = modeFor(state);
  };

  const modeFor = current => {
    const project = current.projects.find(item => item.id === current.scope);
    return escalationCardMode(current.scope, project?.escalationPolicy);
  };

  const paint = () => {
    const project = state.projects.find(item => item.id === state.scope) || null;
    const inheriting = Boolean(state.scope) && state.mode === 'inherit';
    const locked = state.readOnly;
    const scopeSelect = element('select', { class: 'settings-select', 'data-escalation-scope': '' });
    scopeSelect.append(option('Global policy', ''));
    for (const item of state.projects) scopeSelect.append(option(item.displayName || item.id, item.id));
    scopeSelect.value = state.scope;
    scopeSelect.disabled = locked;
    scopeSelect.addEventListener('change', () => {
      state.scope = scopeSelect.value;
      state.mode = modeFor(state);
      state.status = '';
      paint();
    });

    const inherit = element('input', {
      type: 'radio', name: 'escalation-policy-mode', value: 'inherit', 'data-escalation-mode': 'inherit',
      checked: inheriting,
    });
    const overrideMode = element('input', {
      type: 'radio', name: 'escalation-policy-mode', value: 'override', 'data-escalation-mode': 'override',
      checked: !inheriting,
    });
    inherit.disabled = locked;
    overrideMode.disabled = locked;
    inherit.addEventListener('change', () => {
      if (!inherit.checked) return;
      state.mode = 'inherit';
      state.status = '';
      paint();
    });
    overrideMode.addEventListener('change', () => {
      if (!overrideMode.checked) return;
      state.mode = 'override';
      state.status = '';
      paint();
    });
    const modeRow = state.scope ? row(
      field('Inherit', inherit),
      field('Override', overrideMode),
    ) : null;

    const controls = new Map();
    const consultFields = element('div', { class: 'settings-inline-form' });
    const tierFields = element('div', { class: 'settings-inline-form' });
    const growthFields = element('div', { class: 'settings-inline-form' });
    for (const spec of CONSULT_FIELDS) {
      if (spec.kind !== 'tiers') {
        consultFields.append(policyField(spec, shownPolicyValue(spec, state.policy, project, inheriting), inheriting, controls));
        continue;
      }
      const shown = shownTierMap(state.policy, project, inheriting);
      const selects = [];
      for (const role of shown.roles) {
        const select = element('select', { class: 'settings-select' }, ...TIER_OPTIONS.map(tier => option(tier, tier)));
        const current = shown.values[role];
        select.value = current === 'L2' || current === 'L3' ? current : 'L1';
        select.dataset.policyKey = spec.key;
        select.dataset.tierRole = role;
        select.id = `escalation-field-${spec.key}-${role}`;
        select.disabled = inheriting;
        selects.push(select);
        tierFields.append(field(roleLabel(role), select));
      }
      controls.set(spec.key, selects);
    }
    for (const spec of RFC_FIELDS) {
      growthFields.append(policyField(spec, shownPolicyValue(spec, state.policy, project, inheriting), inheriting, controls));
    }
    const fields = element('div', {},
      element('div', { class: 'settings-section-title', text: 'Consult' }),
      consultFields,
      element('div', { class: 'settings-section-title', text: 'Default tier by role' }),
      tierFields,
      policyErrorSlot('defaultTierByRole'),
      element('div', { class: 'settings-section-title', text: 'Growth limits' }),
      growthFields,
    );

    const status = element('p', { role: 'status', 'data-escalation-status': '', text: state.status });
    const banner = element('p', {
      class: 'settings-error',
      'data-escalation-readonly': '',
      hidden: true,
      text: 'Read-only. settings_escalation is required.',
    });
    const save = submit(state.scope ? 'Save project override' : 'Save global policy');
    save.dataset.escalationSave = '';
    // Inherit is a preview. Save must not send null: that deleted consult-only
    // overrides written by the project form. Reset to global is the clear.
    save.disabled = locked || inheriting;
    const reset = state.scope ? button('Reset to global', () => resetProject()) : null;
    if (reset) {
      reset.dataset.escalationReset = '';
      reset.disabled = locked;
    }
    const form = element('form', {}, field('Scope', scopeSelect), modeRow, fields, row(save, reset), status);
    const card = element('article', {
      class: 'v7-card',
      'data-escalation-policy-card': 'settings',
      'aria-readonly': locked ? 'true' : 'false',
    },
      element('h3', { text: 'Escalation policy' }),
      element('p', { class: 'settings-hint', text: 'Inherit disables these controls and shows the global policy. Override saves each consult and growth limit. Reset to global clears the project override.' }),
      banner,
      form,
    );
    mount.replaceChildren(card);
    if (locked) lockEscalationCard(card);

    const fail = error => {
      if (error.status === 403) {
        state.readOnly = true;
        state.status = '';
        paint();
        return;
      }
      const errors = error.result?.errors;
      if (error.status === 400 && errors && typeof errors === 'object') {
        const applied = applyPolicyErrors(card, errors);
        status.textContent = applied.rest.length
          ? applied.rest.map(([key, code]) => `${key}: ${policyErrorText(key, code)}`).join(' ')
          : 'Fix the highlighted fields.';
        return;
      }
      status.textContent = error.message || 'Save failed';
    };

    const readEdits = () => {
      const edits = {};
      const errors = {};
      for (const spec of POLICY_FIELDS) {
        const value = readPolicyControl(controls.get(spec.key), spec);
        if (value === undefined) errors[spec.key] = spec.kind === 'tiers' ? 'invalid_value' : 'invalid_range';
        else edits[spec.key] = value;
      }
      return { edits, errors };
    };

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (state.readOnly || (state.scope && state.mode === 'inherit')) return;
      status.textContent = '';
      applyPolicyErrors(card, {});
      save.disabled = true;
      try {
        const { edits, errors } = readEdits();
        if (Object.keys(errors).length) {
          applyPolicyErrors(card, errors);
          status.textContent = 'Fix the highlighted fields.';
          return;
        }
        if (state.scope) {
          await settingsRequest('/api/projects/' + encodeURIComponent(state.scope), 'PATCH', { escalationPolicy: edits });
        } else {
          await settingsRequest('/api/escalation-policy', 'PUT', { policy: fullEscalationPolicy(state.policy, edits) });
        }
        await load();
        state.status = 'Saved';
        paint();
      } catch (error) {
        fail(error);
      } finally {
        if (!state.readOnly && !(state.scope && state.mode === 'inherit')) save.disabled = false;
      }
    });

    async function resetProject() {
      if (!state.scope || state.readOnly) return;
      reset.disabled = true;
      status.textContent = '';
      try {
        await settingsRequest('/api/projects/' + encodeURIComponent(state.scope), 'PATCH', { escalationPolicy: null });
        await load();
        state.mode = 'inherit';
        state.status = 'Reset to global';
        paint();
      } catch (error) {
        fail(error);
        if (!state.readOnly) reset.disabled = false;
      }
    }
  };

  mount.replaceChildren(element('p', { class: 'settings-hint', text: 'Loading escalation policy…' }));
  await load();
  paint();
}

function detachLegacyEscalationTable(panel) {
  const save = panel.querySelector('#esc-save');
  const table = save?.closest('table');
  // settings.js owns the Active escalations queue and is the only caller of
  // POST /api/escalations/:id/resolve. Never remove that table. The #esc-save
  // table PUTs a flat body the { policy } envelope rejects, so the card
  // replaces those controls only. Do not match title text.
  if (!table || table.querySelector('.esc-resolve, .esc-note')) return;
  const hint = table.previousElementSibling;
  const title = hint?.previousElementSibling;
  if (hint?.classList.contains('settings-hint') && title?.classList.contains('settings-section-title')) {
    hint.remove();
    title.remove();
  }
  table.remove();
}

function watchEscalationSettingsPanel() {
  const panel = document.getElementById('settings-panel-escalation');
  if (!panel || panel.dataset.escalationCardWatch === '1') return;
  panel.dataset.escalationCardWatch = '1';
  const paint = () => {
    if (panel.querySelector('[data-escalation-policy-card]')) return;
    if (panel.querySelector('.settings-loading')) return;
    detachLegacyEscalationTable(panel);
    const host = element('div', { 'data-escalation-policy-card': 'host' });
    panel.prepend(host);
    renderEscalationPolicyCard(host).catch(error => {
      host.replaceChildren(element('p', { class: 'settings-error', text: error.message || 'Could not load escalation policy' }));
    });
  };
  new MutationObserver(paint).observe(panel, { childList: true });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchEscalationSettingsPanel);
  else watchEscalationSettingsPanel();
}
