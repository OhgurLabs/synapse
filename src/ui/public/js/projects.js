import { escapeHtml as esc } from './markdown-sanitize.js';

const FIELDS = [
  ['enabled', 'Enabled', 'bool'],
  ['maxRetriesBeforeConsult', 'Max retries before consult', 'int'],
  ['maxConsultsPerTask', 'Max consults per task', 'int'],
  ['maxEscalationHops', 'Max escalation hops', 'int'],
  ['preferCrossProvider', 'Prefer cross-provider', 'bool'],
  ['escalateToHumanOnL3Block', 'Escalate to human on L3 block', 'bool'],
  ['consultTimeoutSec', 'Consult timeout (seconds)', 'int'],
];

function fieldValue(policy, key) {
  if (!policy || policy[key] === undefined || policy[key] === null) return '';
  return policy[key];
}

/** Markup for a project's escalationPolicy override. Blank fields inherit the global policy. */
export function projectEscalationMarkup(project) {
  const policy = project?.escalationPolicy || {};
  const id = esc(project?.id || '');
  let html = `<div class="repo-config-title" style="margin-top:8px">Escalation policy</div>`;
  html += `<div class="settings-hint">Leave a field blank to inherit the global Escalation tab. Save writes an override for this project only.</div>`;
  html += `<div class="project-escalation" data-project="${id}">`;
  for (const [key, label] of FIELDS) {
    const value = fieldValue(policy, key);
    if (FIELDS.find(entry => entry[0] === key)?.[2] === 'bool') {
      const checked = value === true ? ' checked' : '';
      const inherit = value === '' ? ' data-inherit="1"' : '';
      html += `<label class="repo-field-label"><input type="checkbox" class="project-esc-bool" data-project="${id}" data-field="${esc(key)}"${checked}${inherit}> ${esc(label)}</label>`;
    } else {
      html += `<label class="repo-field-label">${esc(label)} <input type="number" class="pace-input project-esc-int" data-project="${id}" data-field="${esc(key)}" value="${esc(value)}" style="width:70px"></label>`;
    }
  }
  html += `<div style="margin-top:6px;display:flex;gap:8px">`;
  html += `<button class="pace-save-btn project-esc-save" data-project="${id}" type="button">Save escalation override</button>`;
  html += `<button class="pace-save-btn project-esc-clear" data-project="${id}" type="button">Inherit global</button>`;
  html += `</div></div>`;
  return html;
}

function readOverride(root, projectId) {
  const override = {};
  root.querySelectorAll(`.project-esc-int[data-project="${CSS.escape(projectId)}"]`).forEach(input => {
    const raw = input.value.trim();
    if (raw === '') return;
    const parsed = Number(raw);
    if (Number.isInteger(parsed)) override[input.dataset.field] = parsed;
  });
  root.querySelectorAll(`.project-esc-bool[data-project="${CSS.escape(projectId)}"]`).forEach(input => {
    if (input.dataset.inherit === '1' && !input.dataset.touched) return;
    override[input.dataset.field] = input.checked;
  });
  return override;
}

/** Bind save and clear for every project escalation block inside root. */
export function bindProjectEscalation(root, authFetch, toast) {
  if (!root) return;
  root.querySelectorAll('.project-esc-bool').forEach(input => {
    input.addEventListener('change', () => { input.dataset.touched = '1'; });
  });
  root.querySelectorAll('.project-esc-save').forEach(button => {
    button.addEventListener('click', async () => {
      const projectId = button.dataset.project;
      const override = readOverride(root, projectId);
      button.disabled = true;
      try {
        const res = await authFetch(`/api/projects/${encodeURIComponent(projectId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ escalationPolicy: override }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        if (toast) toast(`Escalation override saved for ${projectId}`, 'success');
      } catch (err) {
        if (toast) toast(`Escalation override failed: ${err.message}`, 'error');
      } finally {
        button.disabled = false;
      }
    });
  });
  root.querySelectorAll('.project-esc-clear').forEach(button => {
    button.addEventListener('click', async () => {
      const projectId = button.dataset.project;
      button.disabled = true;
      try {
        const res = await authFetch(`/api/projects/${encodeURIComponent(projectId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ escalationPolicy: null }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        root.querySelectorAll(`[data-project="${CSS.escape(projectId)}"].project-esc-int`).forEach(input => { input.value = ''; });
        root.querySelectorAll(`[data-project="${CSS.escape(projectId)}"].project-esc-bool`).forEach(input => {
          input.checked = false;
          input.dataset.inherit = '1';
          delete input.dataset.touched;
        });
        if (toast) toast(`Escalation override cleared for ${projectId}`, 'success');
      } catch (err) {
        if (toast) toast(`Escalation override failed: ${err.message}`, 'error');
      } finally {
        button.disabled = false;
      }
    });
  });
}
