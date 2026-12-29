/**
 * onboarding-escape-html.test.js — Regression test for Pass3 P1-5 (A08, U09, U15)
 *
 * Verifies that validation error and fix cards in src/ui/public/js/onboarding.js
 * escape untrusted strings (result.error, result.message, result.fixInstruction)
 * with escapeHtml() so HTML/script payloads cannot execute as DOM elements.
 *
 * Note: U09 requires independent rendered Chromium inspection of the updated
 * validation card before final approval.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { escapeHtml } from '../../src/ui/public/js/markdown-sanitize.js';
import { getProviderMeta } from '../../src/ui/public/js/provider-meta.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ONBOARDING_PATH = resolve(__dirname, '../../src/ui/public/js/onboarding.js');
const onboardingSource = readFileSync(ONBOARDING_PATH, 'utf-8');

const XSS_IMG = '<img src=x onerror=alert(1)>';
const XSS_SCRIPT = '<script>alert(1)</script>';
const XSS_IMG_ESCAPED = '&lt;img src=x onerror=alert(1)&gt;';
const XSS_SCRIPT_ESCAPED = '&lt;script&gt;alert(1)&lt;/script&gt;';

function serializeTextNode(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function makeElement(tagName = 'div') {
  const el = {
    tagName: String(tagName).toUpperCase(),
    className: '',
    textContent: '',
    style: {},
    hidden: false,
    dataset: {},
    children: [],
    _innerHTML: '',
    classList: {
      _set: new Set(),
      add(...cls) { cls.forEach((c) => this._set.add(c)); },
      remove(...cls) { cls.forEach((c) => this._set.delete(c)); },
      contains(c) { return this._set.has(c); },
    },
    setAttribute() {},
    addEventListener() {},
    remove() {},
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  let textVal = '';
  Object.defineProperty(el, 'textContent', {
    get() { return textVal; },
    set(v) {
      textVal = v == null ? '' : String(v);
      el._innerHTML = serializeTextNode(textVal);
    },
    configurable: true,
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) {
      el._innerHTML = v == null ? '' : String(v);
      // Track rendered markup so tests can inspect injected tags.
      if (el.tagName === 'DIV' && !el._innerHTML) el.children = [];
    },
    configurable: true,
  });
  return el;
}

function makeDocumentStub() {
  return {
    createElement: (tag) => makeElement(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? '') }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
}

/**
 * Extract a named function declaration by brace matching from onboarding.js.
 */
function extractFunction(src, name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(src);
  assert.ok(match, `expected function ${name} in onboarding.js`);
  const open = src.indexOf('{', match.index);
  assert.ok(open !== -1, `expected opening brace for ${name}`);
  let depth = 0;
  let state = 'code';
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (c === '/' && next === '/') { state = 'line'; i += 1; continue; }
      if (c === '/' && next === '*') { state = 'block'; i += 1; continue; }
      if (c === "'") { state = 'single'; continue; }
      if (c === '"') { state = 'double'; continue; }
      if (c === '`') { state = 'template'; continue; }
      if (c === '{') depth += 1;
      if (c === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(match.index, i + 1);
      }
      continue;
    }
    if (state === 'line' && c === '\n') { state = 'code'; continue; }
    if (state === 'block' && c === '*' && next === '/') { state = 'code'; i += 1; continue; }
    if ((state === 'single' || state === 'double') && c === '\\') { i += 1; continue; }
    if (state === 'single' && c === "'") { state = 'code'; continue; }
    if (state === 'double' && c === '"') { state = 'code'; continue; }
    if (state === 'template' && c === '\\') { i += 1; continue; }
    if (state === 'template' && c === '`') { state = 'code'; continue; }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadUpdateValidationCard() {
  const sandbox = {
    document: makeDocumentStub(),
    console,
    escapeHtml,
  };
  const updateFn = extractFunction(onboardingSource, 'updateValidationCard');
  vm.runInNewContext(updateFn, sandbox, { filename: 'onboarding.js' });
  return sandbox.updateValidationCard;
}

function loadRenderValidationPanel(stateOverride) {
  const storage = new Map();
  const sandbox = {
    window: {},
    document: makeDocumentStub(),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { ...console, warn() {}, error() {} },
    escapeHtml,
    getProviderMeta,
  };
  // Strip ESM imports supplied in the VM sandbox and expose internal state/render hooks
  // without touching production code.
  const withoutImport = onboardingSource
    .replace(/^import\s*\{\s*escapeHtml\s*\}\s*from\s*['"]\.\/markdown-sanitize\.js['"];?\s*$/m, '')
    .replace(/^import\s*\{\s*getProviderMeta\s*\}\s*from\s*['"]\.\/provider-meta\.js['"];?\s*$/m, '');
  assert.notEqual(withoutImport, onboardingSource, 'expected escapeHtml import from ./markdown-sanitize.js');
  const instrumented = withoutImport.replace(
    'window.SynapseOnboarding = {',
    `window.__testHooks = {
      setState(patch) { Object.assign(currentState, patch); },
      renderValidationPanel,
      updateValidationCard,
      escapeHtml,
    };
    window.SynapseOnboarding = {`,
  );
  assert.notEqual(instrumented, withoutImport, 'expected window.SynapseOnboarding export anchor');
  vm.runInNewContext(instrumented, sandbox, { filename: 'onboarding.js' });
  if (stateOverride) sandbox.window.__testHooks.setState(stateOverride);
  return sandbox.window.__testHooks;
}

function makeCard() {
  const iconEl = makeElement('div');
  const statusEl = makeElement('div');
  const errorEl = makeElement('div');
  const fixEl = makeElement('div');
  const map = {
    '.onboarding-validation-card-icon': iconEl,
    '.onboarding-validation-card-status': statusEl,
    '.onboarding-validation-card-error': errorEl,
    '.onboarding-validation-card-fix': fixEl,
  };
  const card = {
    querySelector(sel) { return map[sel] || null; },
  };
  return { card, iconEl, statusEl, errorEl, fixEl };
}

function assertNoInjectedTags(html, label) {
  assert.doesNotMatch(html, /<\s*script\b/i, `${label} must not contain raw <script> element`);
  assert.doesNotMatch(html, /<\s*img\b/i, `${label} must not contain raw <img> element`);
  assert.doesNotMatch(html, /<\s*svg\b/i, `${label} must not contain raw <svg> element`);
  assert.doesNotMatch(html, /onerror\s*=.*<|alert\(1\).*<\/script>/i, `${label} must not execute injected markup`);
}

describe('onboarding.js validation card HTML escaping (Pass3 P1-5 / A08 / U15)', () => {
  const updateValidationCard = loadUpdateValidationCard();

  it('escapes <img> and <script> payloads in result.error', () => {
    const { card, iconEl, statusEl, errorEl, fixEl } = makeCard();
    updateValidationCard(card, {
      status: 'error',
      overallStatus: 'fail',
      error: `${XSS_IMG} ${XSS_SCRIPT}`,
    });

    assert.equal(iconEl.className, 'onboarding-validation-card-icon error');
    assert.equal(statusEl.textContent, 'error');
    assert.equal(errorEl.style.display, 'block');
    assert.equal(fixEl.style.display, 'none');
    assert.equal(
      errorEl.innerHTML,
      `<strong>Error:</strong> ${XSS_IMG_ESCAPED} ${XSS_SCRIPT_ESCAPED}`,
    );
    assertNoInjectedTags(errorEl.innerHTML, 'errorEl');
  });

  it('escapes <img> and <script> payloads in result.message fallback when result.error is omitted', () => {
    const { card, errorEl } = makeCard();
    updateValidationCard(card, {
      status: 'error',
      overallStatus: 'fail',
      message: `${XSS_SCRIPT}${XSS_IMG}`,
    });

    assert.equal(errorEl.style.display, 'block');
    assert.equal(
      errorEl.innerHTML,
      `<strong>Error:</strong> ${XSS_SCRIPT_ESCAPED}${XSS_IMG_ESCAPED}`,
    );
    assertNoInjectedTags(errorEl.innerHTML, 'errorEl (message fallback)');
  });

  it('escapes <img> and <script> payloads in result.fixInstruction', () => {
    const { card, errorEl, fixEl } = makeCard();
    updateValidationCard(card, {
      status: 'error',
      overallStatus: 'fail',
      error: 'Auth failed',
      fixInstruction: `Run login ${XSS_IMG} then retry ${XSS_SCRIPT}`,
    });

    assert.equal(errorEl.style.display, 'block');
    assert.equal(fixEl.style.display, 'block');
    assert.equal(
      fixEl.innerHTML,
      `<strong>Fix:</strong> Run login ${XSS_IMG_ESCAPED} then retry ${XSS_SCRIPT_ESCAPED}`,
    );
    assertNoInjectedTags(fixEl.innerHTML, 'fixEl');
  });

  it('preserves pass state and hides error/fix elements when validation succeeds', () => {
    const { card, iconEl, statusEl, errorEl, fixEl } = makeCard();
    updateValidationCard(card, {
      complete: true,
      status: 'pass',
      overallStatus: 'pass',
    });

    assert.equal(iconEl.className, 'onboarding-validation-card-icon success');
    assert.equal(iconEl.innerHTML, '<span>✓</span>');
    assert.equal(statusEl.textContent, 'pass');
    assert.equal(errorEl.style.display, 'none');
    assert.equal(fixEl.style.display, 'none');
  });

  it('escapes result.error, result.message, and result.fixInstruction in renderValidationPanel too', () => {
    const hooks = loadRenderValidationPanel({
      agentData: {
        agents: [
          { id: 'a1', name: 'Agent One', provider: 'test', model: 'm1' },
          { id: 'a2', name: 'Agent Two', provider: 'test', model: 'm2' },
        ],
      },
      validationResults: {
        a1: {
          status: 'error',
          overallStatus: 'fail',
          error: XSS_IMG,
          fixInstruction: XSS_SCRIPT,
        },
        a2: {
          status: 'error',
          overallStatus: 'fail',
          message: XSS_SCRIPT,
        },
      },
      inFlightValidations: {},
    });

    const html = hooks.renderValidationPanel();
    assert.ok(html.includes(`<strong>Error:</strong> ${XSS_IMG_ESCAPED}`));
    assert.ok(html.includes(`<strong>Fix:</strong> ${XSS_SCRIPT_ESCAPED}`));
    assert.ok(html.includes(`<strong>Error:</strong> ${XSS_SCRIPT_ESCAPED}`));
    assertNoInjectedTags(html, 'renderValidationPanel');
  });
});
