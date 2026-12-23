/**
 * Project Templates v1 — portable, community-shareable, secret-safe.
 *
 * Templates never carry local agent ids, API keys, or live run state.
 * Import and instantiate always leave starter loops disarmed (schedule: null)
 * and never execute them.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { validateId } from './state.js';
import { HIGH_BLAST_CLASSES, LOW_BLAST_CLASSES } from './auto-approval-policy.js';
import { INDEPENDENT_REVIEW_ANCHOR, MILESTONE_APPROVAL_POINTS } from './campaigns.js';
import { principalIsUnscoped } from './orchestrator/policy.js';

export const SCHEMA_VERSION = 1;
export const BUNDLE_FORMAT = 'synapse-project-template';

const CATEGORIES = Object.freeze(['benchmark', 'oneshot', 'baseline', 'audit', 'custom']);
const GOVERNANCE_MODES = Object.freeze(['operator', 'supervised', 'autonomous', 'sealed', 'custom']);
const PRIORITIES = Object.freeze(['low', 'normal', 'high', 'critical']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VAR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function placeholderRe() {
  return /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g;
}

const MAX_FILES = 32;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;
const MAX_FINDINGS = 32;
const MAX_VAR_VALUE = 1024;
const MAX_PATTERN = 128;

const LEAK_RULES = Object.freeze([
  // sk- must be a real token shape. "task-runner" / "flask-app" / "disk-io"
  // contain "sk-" but are not keys.
  { rule: 'api-key-token', re: /(?<![A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{8,}|hf_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/ },
  { rule: 'aws-access-key', re: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/ },
  { rule: 'bearer-token', re: /(?<![A-Za-z0-9_])bearer\s+\S/i },
  { rule: 'basic-auth', re: /(?<![A-Za-z0-9_])basic\s+[A-Za-z0-9+/]{8,}={0,2}/i },
  { rule: 'private-key', re: /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/ },
  { rule: 'credential-assignment', re: /(?<![A-Za-z0-9_])(?:password|passwd|secret|api[_-]?key|auth[_-]?token|access[_-]?token)\s*[:=]/i },
  { rule: 'local-path', re: /\/home\/|\/Users\/|C:\\|\/opt\/synapse|\/root\//i },
  { rule: 'local-address', re: /(?:192\.168\.\d{1,3}(?:\.\d{1,3})?|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|127\.0\.0\.1|(?<![0-9A-Fa-f:])::1(?![0-9A-Fa-f:]))/ },
  { rule: 'credential-url', re: /:\/\/[^\s/@:]+:[^\s/@]+@/ },
]);

export class TemplateError extends Error {
  constructor(code, message, { statusCode = 400, findings, details } = {}) {
    super(message);
    this.name = 'TemplateError';
    this.code = code;
    this.statusCode = statusCode;
    if (findings) this.findings = findings;
    if (details) this.details = details;
  }
}

function finding(path, rule) {
  return { path, rule };
}

function fail(code, message, extra) {
  throw new TemplateError(code, message, extra);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectForbiddenKeys(value, path) {
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(path || '$', 'forbidden-key')],
      });
    }
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding('$', 'forbidden-key')],
        });
      }
      return value;
    });
  } catch (err) {
    if (err instanceof TemplateError) throw err;
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('$', 'invalid-json')],
    });
  }
}

function asString(value, path, { min = 0, max = 4000, required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (!required && (value === undefined || value === null)) return undefined;
    if (!required && value === '') return '';
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'required')],
    });
  }
  if (typeof value !== 'string') {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'type')],
    });
  }
  if (value.includes('\0')) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'nul-byte')],
    });
  }
  if (value.length < min || value.length > max) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'length')],
    });
  }
  return value;
}

function assertId(id, path = 'id') {
  try {
    validateId(id, 'template ID');
  } catch {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'invalid-id')],
    });
  }
  return id;
}

export function assertSafeStarterPath(filePath, path = 'starterFiles.path') {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 256) {
    fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
      findings: [finding(path, 'path-invalid')],
    });
  }
  if (filePath.includes('\0')) {
    fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
      findings: [finding(path, 'nul-byte')],
    });
  }
  if (filePath.includes('\\')) {
    fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
      findings: [finding(path, 'backslash')],
    });
  }
  if (filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) {
    fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
      findings: [finding(path, 'absolute-path')],
    });
  }
  const parts = filePath.split('/');
  if (parts.some(seg => seg === '' || seg === '.' || seg === '..')) {
    fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
      findings: [finding(path, 'path-traversal')],
    });
  }
  for (const seg of parts) {
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower.startsWith('.git.')) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding(path, 'dot-git')],
      });
    }
    if (lower === '.env' || lower.startsWith('.env.') || lower.startsWith('.env')) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding(path, 'dotenv')],
      });
    }
  }
  return filePath;
}

function assertStarterFiles(files) {
  if (files === undefined) return [];
  if (!Array.isArray(files)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('starterFiles', 'type')],
    });
  }
  if (files.length > MAX_FILES) {
    fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
      findings: [finding('starterFiles', 'too-many-files')],
    });
  }
  let total = 0;
  const out = [];
  files.forEach((file, i) => {
    const base = `starterFiles[${i}]`;
    if (!isRecord(file)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'type')],
      });
    }
    rejectForbiddenKeys(file, base);
    const extra = Object.keys(file).filter(k => k !== 'path' && k !== 'content');
    if (extra.length) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'unknown-field')],
      });
    }
    const rel = assertSafeStarterPath(file.path, `${base}.path`);
    if (out.some(prev => prev.path === rel)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${base}.path`, 'duplicate')],
      });
    }
    if (out.some(prev => prev.path.startsWith(`${rel}/`) || rel.startsWith(`${prev.path}/`))) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${base}.path`, 'path-collision')],
      });
    }
    const content = asString(file.content, `${base}.content`, { min: 0, max: MAX_FILE_BYTES, required: true });
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding(`${base}.content`, 'file-too-large')],
      });
    }
    total += bytes;
    if (total > MAX_TOTAL_BYTES) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding('starterFiles', 'total-too-large')],
      });
    }
    out.push({ path: rel, content });
  });
  return out;
}

class PatternUnsafe extends Error {}
class PatternInvalid extends Error {}

function leafNode() {
  return { alt: false, quant: false };
}

function classifyPattern(text) {
  let i = 0;
  const n = text.length;
  const peek = () => text[i];
  const hex = (ch) => ch !== undefined && /[0-9A-Fa-f]/.test(ch);

  function consumeHex(count) {
    for (let k = 0; k < count; k++) {
      if (!hex(text[i])) throw new PatternInvalid('hex');
      i++;
    }
  }

  function parseEscape() {
    if (i >= n) throw new PatternInvalid('escape');
    const ch = text[i++];
    if (ch >= '1' && ch <= '9') throw new PatternUnsafe('backreference');
    if (ch === 'k') throw new PatternUnsafe('backreference');
    if (ch === 'x') {
      consumeHex(2);
      return leafNode();
    }
    if (ch === 'u') {
      if (peek() === '{') {
        i++;
        let count = 0;
        while (i < n && text[i] !== '}') {
          if (!hex(text[i]) || count >= 6) throw new PatternInvalid('unicode');
          i++;
          count++;
        }
        if (count < 1 || text[i] !== '}') throw new PatternInvalid('unicode');
        i++;
        return leafNode();
      }
      consumeHex(4);
      return leafNode();
    }
    if (ch === 'c') {
      if (i >= n) throw new PatternInvalid('control');
      i++;
    }
    return leafNode();
  }

  function parseClass() {
    if (peek() === '^') i++;
    let closed = false;
    let first = true;
    while (i < n) {
      if (!first && text[i] === ']') {
        i++;
        closed = true;
        break;
      }
      first = false;
      if (text[i] === '\\') {
        i++;
        parseEscape();
        continue;
      }
      if (i >= n) break;
      i++;
    }
    if (!closed) throw new PatternInvalid('class');
    return leafNode();
  }

  function parseQuantifier() {
    const ch = peek();
    if (ch === '*' || ch === '+' || ch === '?') {
      i++;
      if (peek() === '?') i++;
      return;
    }
    if (ch !== '{') throw new PatternInvalid('quantifier');
    i++;
    const start = i;
    while (i < n && text[i] >= '0' && text[i] <= '9') i++;
    if (i === start) throw new PatternInvalid('quantifier');
    if (peek() === ',') {
      i++;
      while (i < n && text[i] >= '0' && text[i] <= '9') i++;
    }
    if (peek() !== '}') throw new PatternInvalid('quantifier');
    i++;
    if (peek() === '?') i++;
  }

  function isQuantStart() {
    const ch = peek();
    return ch === '*' || ch === '+' || ch === '?' || ch === '{';
  }

  function parseAtom() {
    if (i >= n) throw new PatternInvalid('atom');
    if (text[i] === '(') {
      i++;
      if (peek() === '?') throw new PatternUnsafe('lookaround');
      const inner = parseAlternation();
      if (peek() !== ')') throw new PatternInvalid('group');
      i++;
      return inner;
    }
    if (text[i] === '[') {
      i++;
      return parseClass();
    }
    if (text[i] === '\\') {
      i++;
      return parseEscape();
    }
    if (text[i] === '.' || text[i] === '^' || text[i] === '$') {
      i++;
      return leafNode();
    }
    if (text[i] === ')' || text[i] === '|' || isQuantStart()) throw new PatternInvalid('atom');
    i++;
    return leafNode();
  }

  function parseQuantified() {
    const atom = parseAtom();
    if (!isQuantStart()) return atom;
    parseQuantifier();
    if (atom.alt || atom.quant) throw new PatternUnsafe('nested-quantifier');
    return { alt: false, quant: true };
  }

  function parseConcat() {
    let alt = false;
    let quant = false;
    let run = 0;
    if (i >= n || peek() === ')' || peek() === '|') return leafNode();
    while (i < n && peek() !== ')' && peek() !== '|') {
      const atom = parseQuantified();
      alt = alt || atom.alt;
      quant = quant || atom.quant;
      run = atom.quant ? run + 1 : 0;
      if (run > 3) throw new PatternUnsafe('quantifier-run');
    }
    return { alt, quant };
  }

  function parseAlternation() {
    let node = parseConcat();
    while (peek() === '|') {
      i++;
      const right = parseConcat();
      node = { alt: true, quant: node.quant || right.quant };
    }
    return node;
  }

  try {
    parseAlternation();
    if (i !== n) return 'invalid';
    return 'ok';
  } catch (err) {
    if (err instanceof PatternUnsafe) return 'unsafe';
    if (err instanceof PatternInvalid) return 'invalid';
    throw err;
  }
}

function assertPattern(pattern, path) {
  if (pattern === undefined) return undefined;
  const text = asString(pattern, path, { min: 1, max: MAX_PATTERN });
  const kind = classifyPattern(text);
  if (kind !== 'ok') {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, kind === 'unsafe' ? 'unsafe-pattern' : 'invalid-pattern')],
    });
  }
  try {
    new RegExp(text);
    new RegExp(`^(?:${text})$`);
  } catch {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'invalid-pattern')],
    });
  }
  return text;
}

function patternMatches(pattern, value) {
  if (classifyPattern(pattern) !== 'ok') {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('pattern', 'unsafe-pattern')],
    });
  }
  return new RegExp(`^(?:${pattern})$`).test(value);
}

function assertVariables(variables) {
  if (variables === undefined) return [];
  if (!Array.isArray(variables)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('variables', 'type')],
    });
  }
  if (variables.length > 32) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('variables', 'length')],
    });
  }
  const seen = new Set();
  return variables.map((spec, i) => {
    const base = `variables[${i}]`;
    if (!isRecord(spec)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'type')],
      });
    }
    rejectForbiddenKeys(spec, base);
    const allowed = new Set(['name', 'label', 'required', 'default', 'pattern', 'description']);
    if (Object.keys(spec).some(k => !allowed.has(k))) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'unknown-field')],
      });
    }
    const name = asString(spec.name, `${base}.name`, { min: 1, max: 64 });
    if (!VAR_NAME_RE.test(name)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${base}.name`, 'invalid-name')],
      });
    }
    if (seen.has(name)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${base}.name`, 'duplicate')],
      });
    }
    seen.add(name);
    if (typeof spec.required !== 'boolean') {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${base}.required`, 'type')],
      });
    }
    const out = {
      name,
      label: asString(spec.label, `${base}.label`, { min: 1, max: 128 }),
      required: spec.required,
    };
    if (spec.default !== undefined) {
      out.default = asString(spec.default, `${base}.default`, { min: 0, max: MAX_VAR_VALUE });
    }
    if (spec.pattern !== undefined) out.pattern = assertPattern(spec.pattern, `${base}.pattern`);
    if (spec.description !== undefined) {
      out.description = asString(spec.description, `${base}.description`, { min: 0, max: 500 });
    }
    if (out.default !== undefined && out.pattern && !patternMatches(out.pattern, out.default)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${base}.default`, 'pattern-mismatch')],
      });
    }
    return out;
  });
}

function assertRoles(roles, path) {
  if (!Array.isArray(roles)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'type')],
    });
  }
  if (roles.length > 8) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, 'length')],
    });
  }
  const out = [];
  for (let i = 0; i < roles.length; i++) {
    const role = asString(roles[i], `${path}[${i}]`, { min: 1, max: 32 });
    if (!ROLE_RE.test(role)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`${path}[${i}]`, 'invalid-role')],
      });
    }
    out.push(role);
  }
  return out;
}

function assertProjectConfig(config) {
  if (!isRecord(config)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('projectConfig', 'type')],
    });
  }
  rejectForbiddenKeys(config, 'projectConfig');
  const allowed = new Set(['descriptionTemplate', 'governanceMode', 'defaultBranch', 'allocationDefault', 'roles']);
  if (Object.keys(config).some(k => !allowed.has(k))) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('projectConfig', 'unknown-field')],
    });
  }
  const descriptionTemplate = asString(config.descriptionTemplate, 'projectConfig.descriptionTemplate', { min: 0, max: 8000 });
  if (!GOVERNANCE_MODES.includes(config.governanceMode)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('projectConfig.governanceMode', 'invalid-enum')],
    });
  }
  const defaultBranch = asString(config.defaultBranch, 'projectConfig.defaultBranch', { min: 1, max: 64 });
  if (!BRANCH_RE.test(defaultBranch) || defaultBranch.split('/').includes('..') || defaultBranch.includes('\\')) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('projectConfig.defaultBranch', 'invalid-branch')],
    });
  }
  if (!Number.isInteger(config.allocationDefault) || config.allocationDefault < 0 || config.allocationDefault > 100) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('projectConfig.allocationDefault', 'range')],
    });
  }
  return {
    descriptionTemplate,
    governanceMode: config.governanceMode,
    defaultBranch,
    allocationDefault: config.allocationDefault,
    roles: assertRoles(config.roles, 'projectConfig.roles'),
  };
}

function assertTasks(tasks) {
  if (tasks === undefined) return [];
  if (!Array.isArray(tasks) || tasks.length > 64) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('starterTasks', 'type')],
    });
  }
  const allowed = new Set(['title', 'description', 'role', 'priority', 'acceptanceCriteria', 'key', 'dependsOn']);
  const seenKeys = new Set();
  const normalized = tasks.map((task, i) => {
    const base = `starterTasks[${i}]`;
    if (!isRecord(task)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'type')],
      });
    }
    rejectForbiddenKeys(task, base);
    if (Object.keys(task).some(k => !allowed.has(k))) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'unknown-field')],
      });
    }
    const out = { title: asString(task.title, `${base}.title`, { min: 1, max: 200 }) };
    if (task.description !== undefined) out.description = asString(task.description, `${base}.description`, { min: 0, max: 8000 });
    if (task.role !== undefined) {
      const role = asString(task.role, `${base}.role`, { min: 1, max: 32 });
      if (!ROLE_RE.test(role)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.role`, 'invalid-role')],
        });
      }
      out.role = role;
    }
    if (task.priority !== undefined) {
      if (!PRIORITIES.includes(task.priority)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.priority`, 'invalid-enum')],
        });
      }
      out.priority = task.priority;
    }
    if (task.acceptanceCriteria !== undefined) {
      out.acceptanceCriteria = asString(task.acceptanceCriteria, `${base}.acceptanceCriteria`, { min: 0, max: 4000 });
    }
    // key is a template-local sibling identifier, distinct from stored task
    // IDs, and must match /^[a-z][a-z0-9_-]{0,31}$/. It is not a stored task id.
    if (task.key !== undefined) {
      if (typeof task.key !== 'string' || !ROLE_RE.test(task.key)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.key`, 'invalid-key')],
        });
      }
      if (seenKeys.has(task.key)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.key`, 'duplicate')],
        });
      }
      seenKeys.add(task.key);
      out.key = task.key;
    }
    if (task.dependsOn !== undefined) {
      if (!Array.isArray(task.dependsOn)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.dependsOn`, 'type')],
        });
      }
      out.dependsOn = [...task.dependsOn];
    }
    return out;
  });
  assertTaskDependencies(normalized, { allowPlaceholders: true });
  return normalized;
}

function assertTaskDependencies(tasks, { allowPlaceholders = false } = {}) {
  const byKey = new Map();
  tasks.forEach((task, i) => {
    if (task.key !== undefined) byKey.set(task.key, i);
  });
  const reject = (path, rule) => {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding(path, rule)],
    });
  };
  tasks.forEach((task, i) => {
    const seen = new Set();
    task.dependsOn?.forEach((key, j) => {
      const path = `starterTasks[${i}].dependsOn[${j}]`;
      if (typeof key !== 'string') reject(path, 'type');
      if (!ROLE_RE.test(key) && !placeholderRe().test(key)) reject(path, 'invalid-key');
      if (seen.has(key)) reject(path, 'duplicate');
      seen.add(key);
      if (key === task.key) reject(path, 'self-reference');
      // Variable references are checked against sibling keys after the single
      // rendering pass. Literal references must already name a sibling.
      if (!byKey.has(key) && !(allowPlaceholders && placeholderRe().test(key))) {
        reject(path, 'unknown-reference');
      }
    });
  });
  const visited = new Uint8Array(tasks.length);
  function visit(i) {
    if (visited[i] === 2) return;
    visited[i] = 1;
    tasks[i].dependsOn?.forEach((key, j) => {
      const target = byKey.get(key);
      if (target === undefined) return; // A deferred variable reference.
      if (visited[target] === 1) reject(`starterTasks[${i}].dependsOn[${j}]`, 'cycle');
      visit(target);
    });
    visited[i] = 2;
  }
  tasks.forEach((_, i) => visit(i));
}

/**
 * Approval gates the template ships as campaign milestones. Each names the starter
 * tasks (by `key`) it gates and the milestones it follows. Gate policy is explicit:
 * `requireApproval` turns the milestone into a gate; `blastClass`,
 * `autoApproveOnEvidence`, `protectedTarget` and `requiredAnchors` are the
 * auto-approval contract CampaignManager.addMilestone validates again at
 * instantiation (so a template can never smuggle an unclassified or
 * self-approved release gate through).
 */
function assertMilestones(milestones, tasks) {
  if (milestones === undefined) return [];
  if (!Array.isArray(milestones) || milestones.length > 32) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('starterMilestones', 'type')],
    });
  }
  const allowed = new Set(['key', 'title', 'description', 'doneCriteria', 'blockedBy', 'tasks', 'requireApproval',
    'blastClass', 'autoApproveOnEvidence', 'protectedTarget', 'requiredAnchors', 'approvalPoint']);
  const taskKeys = new Set(tasks.map(t => t.key).filter(Boolean));
  const seenKeys = new Set();
  const normalized = milestones.map((ms, i) => {
    const base = `starterMilestones[${i}]`;
    if (!isRecord(ms)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(base, 'type')] });
    }
    rejectForbiddenKeys(ms, base);
    if (Object.keys(ms).some(k => !allowed.has(k))) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(base, 'unknown-field')] });
    }
    const out = { title: asString(ms.title, `${base}.title`, { min: 1, max: 200 }) };
    if (ms.key !== undefined) {
      if (typeof ms.key !== 'string' || !ROLE_RE.test(ms.key)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.key`, 'invalid-key')] });
      }
      if (seenKeys.has(ms.key)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.key`, 'duplicate')] });
      }
      seenKeys.add(ms.key);
      out.key = ms.key;
    }
    if (ms.description !== undefined) out.description = asString(ms.description, `${base}.description`, { min: 0, max: 8000 });
    if (ms.doneCriteria !== undefined) out.doneCriteria = asString(ms.doneCriteria, `${base}.doneCriteria`, { min: 0, max: 4000 });
    if (ms.blockedBy !== undefined) {
      if (!Array.isArray(ms.blockedBy)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.blockedBy`, 'type')] });
      }
      for (const dep of ms.blockedBy) {
        if (typeof dep !== 'string' || !ROLE_RE.test(dep)) {
          fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.blockedBy`, 'invalid-key')] });
        }
        if (dep === ms.key) {
          fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.blockedBy`, 'self-reference')] });
        }
      }
      // A milestone others must wait on needs a name others can point at.
      if (ms.blockedBy.length && ms.key === undefined) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.key`, 'required')] });
      }
      out.blockedBy = [...ms.blockedBy];
      delete out.blockBy;
    }
    if (ms.tasks !== undefined) {
      if (!Array.isArray(ms.tasks)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.tasks`, 'type')] });
      }
      for (const taskKey of ms.tasks) {
        if (!taskKeys.has(taskKey)) {
          fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.tasks`, 'unknown-task')] });
        }
      }
      out.tasks = [...ms.tasks];
    }
    if (ms.requireApproval === undefined || typeof ms.requireApproval !== 'boolean') {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.requireApproval`, 'type')] });
    }
    out.requireApproval = ms.requireApproval;
    if (ms.approvalPoint !== undefined) {
      if (!MILESTONE_APPROVAL_POINTS.includes(ms.approvalPoint) || (ms.approvalPoint === 'after_work' && ms.requireApproval !== true)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.approvalPoint`, 'invalid-enum')] });
      }
      out.approvalPoint = ms.approvalPoint;
    }
    if (ms.blastClass !== undefined) {
      if (![...HIGH_BLAST_CLASSES, ...LOW_BLAST_CLASSES].includes(ms.blastClass)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.blastClass`, 'invalid-enum')] });
      }
      out.blastClass = ms.blastClass;
    }
    if (ms.autoApproveOnEvidence !== undefined) {
      if (typeof ms.autoApproveOnEvidence !== 'boolean') {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.autoApproveOnEvidence`, 'type')] });
      }
      out.autoApproveOnEvidence = ms.autoApproveOnEvidence;
    }
    if (ms.protectedTarget !== undefined) {
      if (typeof ms.protectedTarget !== 'boolean') {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.protectedTarget`, 'type')] });
      }
      out.protectedTarget = ms.protectedTarget;
    }
    if (ms.requiredAnchors !== undefined) {
      if (!Array.isArray(ms.requiredAnchors) || ms.requiredAnchors.length === 0 ||
          ms.requiredAnchors.some(a => typeof a !== 'string' || !a.trim() || a.trim() !== a || a === INDEPENDENT_REVIEW_ANCHOR)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.requiredAnchors`, 'invalid-enum')] });
      }
      out.requiredAnchors = [...ms.requiredAnchors];
    }
    // Policy sanity: only an explicitly low-blast, unprotected gate may opt into auto-approval.
    if (out.autoApproveOnEvidence === true && (!LOW_BLAST_CLASSES.includes(out.blastClass) || out.protectedTarget === true)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding(`${base}.autoApproveOnEvidence`, 'not-low-blast')] });
    }
    return out;
  });
  // blockedBy refers to sibling milestone keys, and the graph must be acyclic.
  const byKey = new Map(normalized.filter(ms => ms.key !== undefined).map(ms => [ms.key, ms]));
  const done = new Set();
  const visiting = new Set();
  const visit = (key) => {
    if (done.has(key)) return;
    if (visiting.has(key)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding('starterMilestones', 'dependency-cycle')] });
    }
    visiting.add(key);
    for (const dep of byKey.get(key).blockedBy || []) {
      if (!byKey.has(dep)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', { details: [finding('starterMilestones', 'unknown-milestone')] });
      }
      visit(dep);
    }
    visiting.delete(key);
    done.add(key);
  };
  for (const key of byKey.keys()) visit(key);
  return normalized;
}

function assertLoops(loops, { disarm = true } = {}) {
  if (loops === undefined) return { loops: [], disarmed: 0 };
  if (!Array.isArray(loops) || loops.length > 16) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('starterLoops', 'type')],
    });
  }
  const allowed = new Set(['id', 'title', 'description', 'role', 'schedule']);
  let disarmed = 0;
  const out = loops.map((loop, i) => {
    const base = `starterLoops[${i}]`;
    if (!isRecord(loop)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'type')],
      });
    }
    rejectForbiddenKeys(loop, base);
    if (Object.keys(loop).some(k => !allowed.has(k))) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(base, 'unknown-field')],
      });
    }
    const row = { title: asString(loop.title, `${base}.title`, { min: 1, max: 200 }) };
    if (loop.id !== undefined) row.id = assertId(loop.id, `${base}.id`);
    if (loop.description !== undefined) row.description = asString(loop.description, `${base}.description`, { min: 0, max: 4000 });
    if (loop.role !== undefined) {
      const role = asString(loop.role, `${base}.role`, { min: 1, max: 32 });
      if (!ROLE_RE.test(role)) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.role`, 'invalid-role')],
        });
      }
      row.role = role;
    }
    if (loop.schedule !== undefined && loop.schedule !== null) {
      if (typeof loop.schedule !== 'string' || loop.schedule.length > 64) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding(`${base}.schedule`, 'type')],
        });
      }
      disarmed += 1;
    }
    // Never persist or return an armed schedule. Import, save, and instantiate
    // cannot execute a loop; schedule is forced null.
    if (disarm) row.schedule = null;
    else row.schedule = loop.schedule === undefined ? null : loop.schedule;
    return row;
  });
  return { loops: out, disarmed };
}

function collectPlaceholders(value, into) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(placeholderRe())) into.add(match[1]);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(item => collectPlaceholders(item, into));
    return;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) collectPlaceholders(value[key], into);
  }
}

function assertDeclaredPlaceholders(template, variables) {
  const names = new Set(variables.map(v => v.name));
  const used = new Set();
  collectPlaceholders(template, used);
  for (const name of used) {
    if (!names.has(name)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding('variables', 'undeclared-placeholder')],
      });
    }
  }
}

export function normalizeTemplate(input, { now = new Date().toISOString(), existing = null } = {}) {
  if (!isRecord(input)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('$', 'type')],
    });
  }
  rejectForbiddenKeys(input, '$');
  const allowed = new Set([
    'schemaVersion', 'id', 'name', 'description', 'category', 'tags', 'version',
    'author', 'license', 'createdAt', 'updatedAt', 'variables', 'projectConfig',
    'starterTasks', 'starterLoops', 'starterFiles',
    'starterMilestones',
  ]);
  if (Object.keys(input).some(k => !allowed.has(k))) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('$', 'unknown-field')],
    });
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    fail('TEMPLATE_SCHEMA_VERSION', 'Unsupported template schema version', {
      details: [finding('schemaVersion', 'unsupported')],
    });
  }
  const id = assertId(input.id);
  if (!CATEGORIES.includes(input.category)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('category', 'invalid-enum')],
    });
  }
  const version = asString(input.version, 'version', { min: 1, max: 64 });
  if (!SEMVER_RE.test(version)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('version', 'semver')],
    });
  }
  let tags = input.tags === undefined ? [] : input.tags;
  if (!Array.isArray(tags) || tags.length > 16) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('tags', 'type')],
    });
  }
  tags = tags.map((tag, i) => {
    const text = asString(tag, `tags[${i}]`, { min: 1, max: 32 });
    if (!TAG_RE.test(text)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding(`tags[${i}]`, 'invalid-tag')],
      });
    }
    return text;
  });
  const createdAt = input.createdAt || existing?.createdAt || now;
  const updatedAt = now;
  if (!ISO_RE.test(createdAt) || !ISO_RE.test(updatedAt)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('createdAt', 'invalid-date')],
    });
  }
  const variables = assertVariables(input.variables);
  const projectConfig = assertProjectConfig(input.projectConfig);
  const starterTasks = assertTasks(input.starterTasks);
  const { loops } = assertLoops(input.starterLoops, { disarm: true });
  const starterFiles = assertStarterFiles(input.starterFiles);
  const starterMilestones = assertMilestones(input.starterMilestones, starterTasks);
  const template = {
    schemaVersion: SCHEMA_VERSION,
    id,
    name: asString(input.name, 'name', { min: 1, max: 128 }),
    description: asString(input.description, 'description', { min: 0, max: 8000 }),
    category: input.category,
    tags,
    version,
    author: asString(input.author, 'author', { min: 1, max: 128 }),
    license: asString(input.license, 'license', { min: 1, max: 64 }),
    createdAt,
    updatedAt,
    variables,
    projectConfig,
    starterTasks,
    starterLoops: loops,
    starterFiles,
    starterMilestones,
  };
  assertDeclaredPlaceholders(template, variables);
  return template;
}

function keyTripsLeakScanner(key) {
  return LEAK_RULES.some(rule => rule.re.test(key));
}

function walkStrings(value, path, visit) {
  if (typeof value === 'string') {
    visit(path || '$', value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkStrings(item, `${path}[${i}]`, visit));
    return;
  }
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      visit(path || '$', '');
      continue;
    }
    const leakedKey = keyTripsLeakScanner(key);
    const segment = leakedKey ? '[redacted-key]' : key;
    const nextPath = path ? `${path}.${segment}` : segment;
    if (leakedKey) visit(nextPath, key);
    walkStrings(value[key], nextPath, visit);
  }
}

export function scanForExportLeaks(template) {
  const findings = [];
  const push = (path, rule) => {
    if (findings.length >= MAX_FINDINGS) return;
    findings.push(finding(path || '$', rule));
  };
  walkStrings(template, '', (path, text) => {
    for (const rule of LEAK_RULES) {
      if (rule.re.test(text)) push(path, rule.rule);
    }
  });
  return { safe: findings.length === 0, findings };
}

function assertNoLeaks(template) {
  const scan = scanForExportLeaks(template);
  if (!scan.safe) {
    fail('TEMPLATE_LEAK', 'Template rejected by leak scan', { findings: scan.findings });
  }
  return scan;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function canonicalTemplateHash(template) {
  return createHash('sha256').update(canonicalJson(template), 'utf8').digest('hex');
}

function hashesEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function renderString(text, resolved) {
  if (typeof text !== 'string') return text;
  return text.replace(placeholderRe(), (match, name) => (
    Object.prototype.hasOwnProperty.call(resolved, name) ? resolved[name] : match
  ));
}

function renderValue(value, resolved) {
  if (typeof value === 'string') return renderString(value, resolved);
  if (Array.isArray(value)) return value.map(item => renderValue(item, resolved));
  if (!isRecord(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) out[key] = renderValue(value[key], resolved);
  return out;
}

function resolveVariables(template, input) {
  if (input === undefined || input === null) input = {};
  if (!isRecord(input)) {
    fail('TEMPLATE_VARIABLE', 'Template variables are incomplete or invalid', {
      details: [finding('variables', 'type')],
    });
  }
  rejectForbiddenKeys(input, 'variables');
  const known = new Set(template.variables.map(spec => spec.name));
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      fail('TEMPLATE_VARIABLE', 'Template variables are incomplete or invalid', {
        details: [finding(`variables.${key}`, 'unknown-variable')],
      });
    }
  }
  const resolved = Object.create(null);
  for (const spec of template.variables) {
    let value = input[spec.name];
    if (value === undefined) {
      if (spec.default !== undefined) value = spec.default;
      else if (spec.required) {
        fail('TEMPLATE_VARIABLE', 'Template variables are incomplete or invalid', {
          details: [finding(`variables.${spec.name}`, 'missing-required')],
        });
      } else continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean') value = String(value);
    if (typeof value !== 'string' || value.length > MAX_VAR_VALUE || value.includes('\0')) {
      fail('TEMPLATE_VARIABLE', 'Template variables are incomplete or invalid', {
        details: [finding(`variables.${spec.name}`, 'invalid-value')],
      });
    }
    if (spec.pattern && !patternMatches(spec.pattern, value)) {
      fail('TEMPLATE_VARIABLE', 'Template variables are incomplete or invalid', {
        details: [finding(`variables.${spec.name}`, 'pattern-mismatch')],
      });
    }
    resolved[spec.name] = value;
  }
  return resolved;
}

function abstractRolesFromRoster(roster) {
  if (!isRecord(roster) || !isRecord(roster.roles)) return [];
  return Object.keys(roster.roles).filter(role => ROLE_RE.test(role));
}

function portableTask(task, index) {
  if (!isRecord(task)) return null;
  const title = typeof task.title === 'string' ? task.title : '';
  if (!title) return null;
  const out = { title };
  const description = task.description ?? task.body;
  if (typeof description === 'string') out.description = description;
  const role = task.role || task.suggestedRole || task.metadata?.role;
  if (typeof role === 'string' && ROLE_RE.test(role)) out.role = role;
  const priority = task.priority || task.metadata?.priority;
  if (PRIORITIES.includes(priority)) out.priority = priority;
  const acceptance = task.acceptanceCriteria ?? task.doneCriteria;
  if (typeof acceptance === 'string') out.acceptanceCriteria = acceptance;
  if (!out.role) out.role = 'builder';
  if (!out.priority) out.priority = 'normal';
  if (!out.acceptanceCriteria) out.acceptanceCriteria = `Complete starter task ${index + 1}.`;
  if (!out.description) out.description = title;
  return out;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

function portableLoop(loop, index) {
  if (!isRecord(loop)) return null;
  const manifest = isRecord(loop.manifest) ? loop.manifest : null;
  const title = firstNonEmptyString(manifest?.title, loop.title, loop.name, manifest?.name, loop.loopId);
  if (!title) return null;
  const out = { title, schedule: null };
  const id = firstNonEmptyString(loop.id, loop.loopId, manifest?.loopId);
  if (id) {
    try { validateId(id, 'loop ID'); out.id = id; } catch { /* drop unsafe ids */ }
  }
  if (!out.id) out.id = `starter-loop-${index + 1}`;
  const description = firstNonEmptyString(manifest?.description, loop.description);
  if (description) out.description = description;
  const role = firstNonEmptyString(loop.role, manifest?.role);
  if (role && ROLE_RE.test(role)) out.role = role;
  return out;
}

function harvestAgentIds(project, options) {
  const ids = [];
  const push = (value) => {
    if (typeof value !== 'string' || value.length < 3 || ids.includes(value)) return;
    ids.push(value);
  };
  if (Array.isArray(options?.boundAgentIds)) {
    for (const token of options.boundAgentIds) push(token);
  }
  const roster = project?.agents;
  if (Array.isArray(roster)) {
    for (const id of roster) push(id);
  } else if (isRecord(roster)) {
    if (Array.isArray(roster.agents)) {
      for (const id of roster.agents) push(id);
    }
    if (isRecord(roster.roles)) {
      for (const role of Object.values(roster.roles)) {
        if (Array.isArray(role)) {
          for (const id of role) push(id);
        } else if (isRecord(role) && Array.isArray(role.agents)) {
          for (const id of role.agents) push(id);
        }
      }
    }
  }
  return ids;
}

function isIdBoundary(ch) {
  return ch === '' || !/[A-Za-z0-9_-]/.test(ch);
}

function containsToken(value, token) {
  if (typeof token !== 'string' || token.length < 3) return false;
  if (typeof value === 'string') {
    let from = 0;
    while (from < value.length) {
      const at = value.indexOf(token, from);
      if (at < 0) return false;
      const before = at === 0 ? '' : value[at - 1];
      const after = value[at + token.length] || '';
      if (isIdBoundary(before) && isIdBoundary(after)) return true;
      from = at + token.length;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some(item => containsToken(item, token));
  if (isRecord(value)) {
    return Object.keys(value).some(key => key === token || containsToken(value[key], token));
  }
  return false;
}

const PREVIEW_BIND_TAGS = new Set(['web', 'game', 'showcase']);

function starterPreviewBinding(template, files) {
  const tags = Array.isArray(template?.tags) ? template.tags : [];
  const tagged = tags.some(tag => PREVIEW_BIND_TAGS.has(tag));
  const html = Array.isArray(files)
    ? files.find(file => typeof file?.path === 'string' && file.path.endsWith('.html'))
    : null;
  if (!tagged && !html) return null;
  return {
    url: null,
    port: null,
    entryFile: html ? html.path : 'index.html',
    autoOpen: false,
    autoRefreshOnCommit: true,
    allowPopout: true,
    viewportPresets: ['desktop', 'mobile', 'fill'],
  };
}

function bindStarterPreview(stateManager, projectId, template, files) {
  if (typeof stateManager?.setProjectPreview !== 'function') return;
  const preview = starterPreviewBinding(template, files);
  if (!preview) return;
  stateManager.setProjectPreview(projectId, preview);
}

export class TemplateStore {
  constructor(dataDir) {
    if (typeof dataDir !== 'string' || !dataDir || dataDir.includes('\0')) {
      fail('TEMPLATE_VALIDATION', 'Template store path is invalid');
    }
    this.dataDir = dataDir;
    this.templatesDir = join(dataDir, 'templates');
  }

  #file(id) {
    const safe = assertId(id);
    const file = join(this.templatesDir, `${safe}.json`);
    if (basename(file) !== `${safe}.json`) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding('id', 'path-traversal')],
      });
    }
    return file;
  }

  #readFile(file) {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding(basename(file), 'symlink')],
      });
    }
    let parsed;
    try {
      parsed = parseJson(readFileSync(file, 'utf8'));
    } catch (err) {
      if (err instanceof TemplateError && err.code === 'TEMPLATE_VALIDATION' && err.details?.[0]?.rule === 'invalid-json') {
        fail('TEMPLATE_STORE_CORRUPT', 'Template store is unavailable', { statusCode: 500 });
      }
      if (err instanceof TemplateError && err.code !== 'TEMPLATE_STORE_CORRUPT') throw err;
      fail('TEMPLATE_STORE_CORRUPT', 'Template store is unavailable', { statusCode: 500 });
    }
    return normalizeTemplate(parsed, { now: parsed.updatedAt || new Date().toISOString(), existing: parsed });
  }

  listTemplates({ category, tag } = {}) {
    if (category !== undefined && !CATEGORIES.includes(category)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding('category', 'invalid-enum')],
      });
    }
    if (tag !== undefined && (typeof tag !== 'string' || !TAG_RE.test(tag))) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding('tag', 'invalid-tag')],
      });
    }
    if (!existsSync(this.templatesDir)) return [];
    const out = [];
    for (const entry of readdirSync(this.templatesDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue;
      const file = join(this.templatesDir, entry.name);
      if (entry.isSymbolicLink()) {
        fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
          findings: [finding(entry.name, 'symlink')],
        });
      }
      if (!entry.isFile()) continue;
      const template = this.#readFile(file);
      if (category && template.category !== category) continue;
      if (tag && !template.tags.includes(tag)) continue;
      out.push(template);
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  getTemplate(id) {
    const file = this.#file(id);
    const st = lstatOrNull(file);
    if (!st) return null;
    if (st.isSymbolicLink() || !st.isFile()) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding('id', 'symlink')],
      });
    }
    return this.#readFile(file);
  }

  saveTemplate(template) {
    const existing = this.getTemplate(template?.id || '');
    const normalized = normalizeTemplate(template, { existing });
    assertNoLeaks(normalized);
    this.#write(normalized);
    return normalized;
  }

  deleteTemplate(id) {
    const file = this.#file(id);
    const st = lstatOrNull(file);
    if (!st) return false;
    if (st.isSymbolicLink() || !st.isFile()) {
      fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
        findings: [finding('id', 'symlink')],
      });
    }
    unlinkSync(file);
    return true;
  }

  saveFromProject(project, options = {}) {
    if (!isRecord(project) || !isRecord(options)) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding('project', 'type')],
      });
    }
    const now = new Date().toISOString();
    const branch = project.repoConfig?.defaultBranch || project.repoConfig?.branch || 'main';
    const roles = Array.isArray(options.roles)
      ? options.roles
      : abstractRolesFromRoster(project.agents);
    const tasks = options.includeTasks
      ? (Array.isArray(project.tasks) ? project.tasks : []).map(portableTask).filter(Boolean)
      : [];
    const loops = options.includeLoops
      ? (Array.isArray(project.loops) ? project.loops : []).map(portableLoop).filter(Boolean)
      : [];
    const draft = {
      schemaVersion: SCHEMA_VERSION,
      id: options.id,
      name: options.name,
      description: options.description ?? (typeof project.description === 'string' ? project.description : ''),
      category: options.category,
      tags: Array.isArray(options.tags) ? options.tags : [],
      version: options.version || '1.0.0',
      author: options.author || 'Synapse',
      license: options.license || 'MIT',
      createdAt: now,
      updatedAt: now,
      variables: Array.isArray(options.variables) ? options.variables : [],
      projectConfig: {
        descriptionTemplate: options.descriptionTemplate
          ?? (typeof project.description === 'string' && project.description
            ? project.description
            : (options.name || 'Project template')),
        governanceMode: GOVERNANCE_MODES.includes(project.governanceMode) ? project.governanceMode : 'operator',
        defaultBranch: typeof branch === 'string' && BRANCH_RE.test(branch) ? branch : 'main',
        allocationDefault: Number.isInteger(project.allocation) ? Math.min(100, Math.max(0, project.allocation)) : 100,
        roles: roles.length ? roles : ['builder', 'reviewer'],
      },
      starterTasks: tasks,
      starterLoops: loops,
      starterFiles: [],
      starterMilestones: [],
    };
    for (const token of harvestAgentIds(project, options)) {
      if (containsToken(draft, token)) {
        fail('TEMPLATE_LEAK', 'Template rejected by leak scan', {
          findings: [finding('project', 'agent-binding')],
        });
      }
    }
    if (typeof options.id === 'string' && options.overwrite !== true && this.getTemplate(options.id)) {
      fail('TEMPLATE_EXISTS', 'Template already exists', { statusCode: 409 });
    }
    return this.saveTemplate(draft);
  }

  exportTemplate(id) {
    const template = this.getTemplate(id);
    if (!template) {
      fail('TEMPLATE_NOT_FOUND', 'Template not found', { statusCode: 404 });
    }
    assertNoLeaks(template);
    return {
      format: BUNDLE_FORMAT,
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      sha256: canonicalTemplateHash(template),
      template,
    };
  }

  importTemplate(bundle, { overwrite = false } = {}) {
    if (!isRecord(bundle)) {
      fail('TEMPLATE_FORMAT', 'Unrecognized template bundle', {
        details: [finding('$', 'type')],
      });
    }
    rejectForbiddenKeys(bundle, '$');
    if (bundle.format !== BUNDLE_FORMAT) {
      fail('TEMPLATE_FORMAT', 'Unrecognized template bundle', {
        details: [finding('format', 'format')],
      });
    }
    if (bundle.schemaVersion !== SCHEMA_VERSION) {
      fail('TEMPLATE_SCHEMA_VERSION', 'Unsupported template schema version');
    }
    if (!isRecord(bundle.template)) {
      fail('TEMPLATE_FORMAT', 'Unrecognized template bundle', {
        details: [finding('template', 'type')],
      });
    }
    const expected = canonicalTemplateHash(bundle.template);
    if (!hashesEqual(expected, bundle.sha256)) {
      fail('TEMPLATE_INTEGRITY_MISMATCH', 'Template integrity check failed', {
        details: [finding('sha256', 'mismatch')],
      });
    }
    // Validate the payload (including an armed schedule) before disarming.
    // assertLoops counts armed schedules, then normalize forces schedule: null.
    const incomingLoops = assertLoops(bundle.template.starterLoops, { disarm: false });
    const existing = bundle.template.id ? this.getTemplate(bundle.template.id) : null;
    if (existing && !overwrite) {
      fail('TEMPLATE_EXISTS', 'Template already exists', { statusCode: 409 });
    }
    const saved = this.saveTemplate({
      ...bundle.template,
      createdAt: existing?.createdAt || bundle.template.createdAt,
    });
    for (const loop of saved.starterLoops) {
      if (loop.schedule !== null) {
        fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
          details: [finding('starterLoops.schedule', 'armed')],
        });
      }
    }
    return { template: saved, overwritten: Boolean(existing), disarmedLoops: incomingLoops.disarmed };
  }

  instantiateTemplate(id, options = {}) {
    const template = this.getTemplate(id);
    if (!template) fail('TEMPLATE_NOT_FOUND', 'Template not found', { statusCode: 404 });
    const projectId = options.projectId;
    try {
      validateId(projectId, 'project ID');
    } catch {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding('projectId', 'invalid-id')],
      });
    }
    const projectName = options.projectName
      ? asString(options.projectName, 'projectName', { min: 1, max: 128 })
      : template.name;
    const resolved = resolveVariables(template, options.variables);
    const renderedConfig = renderValue(template.projectConfig, resolved);
    const tasks = renderValue(template.starterTasks, resolved);
    assertTaskDependencies(tasks);
    const loops = renderValue(template.starterLoops, resolved).map(loop => ({ ...loop, schedule: null }));
    const files = renderValue(template.starterFiles, resolved);
    assertStarterFiles(files);
    const milestones = renderValue(template.starterMilestones ?? [], resolved);
    assertMilestones(milestones, tasks);
    // descriptionTemplate was already rendered once. A second pass would expand
    // placeholders that arrived inside a variable value.
    const description = renderedConfig.descriptionTemplate;
    const preview = {
      dryRun: options.dryRun === true,
      wrote: false,
      projectId,
      projectName,
      templateId: template.id,
      project: {
        id: projectId,
        displayName: projectName,
        description,
        mode: template.category === 'oneshot' ? 'oneshot' : 'static',
        allocation: renderedConfig.allocationDefault,
        governanceMode: renderedConfig.governanceMode,
        defaultBranch: renderedConfig.defaultBranch,
        roles: renderedConfig.roles,
        agents: null,
      },
      tasks,
      loops,
      files,
      variables: { ...resolved },
      milestones,
    };
    if (options.dryRun === true) return preview;

    const stateManager = options.stateManager;
    const taskManager = options.taskManager;
    const campaignManager = options.campaignManager;
    if (!stateManager || typeof stateManager.createProject !== 'function') {
      fail('TEMPLATE_VALIDATION', 'Template instantiation requires a project seam', {
        details: [finding('stateManager', 'required')],
      });
    }
    const hasDependencies = tasks.some(task => task.dependsOn?.length);
    if (tasks.length && (!taskManager || typeof taskManager.createTask !== 'function' ||
        (hasDependencies && typeof taskManager._saveWithRetry !== 'function'))) {
      fail('TEMPLATE_VALIDATION', 'Template instantiation requires a task seam', {
        details: [finding('taskManager', 'required')],
      });
    }
    if (typeof stateManager.getProject === 'function' && stateManager.getProject(projectId)) {
      fail('PROJECT_EXISTS', 'Project already exists', { statusCode: 409 });
    }
    if (milestones.length && (!campaignManager || typeof campaignManager.createCampaign !== 'function' ||
        typeof campaignManager.addMilestone !== 'function' || typeof campaignManager.setMilestoneDependencies !== 'function')) {
      fail('TEMPLATE_VALIDATION', 'Template instantiation requires a campaign seam', {
        details: [finding('campaignManager', 'required')],
      });
    }
    preflightStarterFiles(intendedProjectDir(stateManager, projectId), files);
    const created = stateManager.createProject(projectId, {
      displayName: projectName,
      channels: ['general'],
      mode: preview.project.mode,
      agents: null,
      repoConfig: { mode: 'local', branch: preview.project.defaultBranch, defaultBranch: preview.project.defaultBranch },
    });
    bindStarterPreview(stateManager, projectId, template, files);
    if (typeof stateManager.setProjectAllocation === 'function' && preview.project.allocation !== created.allocation) {
      stateManager.setProjectAllocation(projectId, preview.project.allocation);
    }
    if (typeof stateManager.saveProjectContext === 'function' && description) {
      stateManager.saveProjectContext(projectId, description);
    }
    // The gate DAG ships PAUSED: nothing is dispatched until the operator resumes it. Every starter
    // task is linked to its campaign and to the gate that owns it, so the dispatcher holds it while
    // the campaign is paused / awaiting a decision and while its gate is not active.
    let milestoneIds = [];
    let campaign = null;
    const gateIdByTaskKey = new Map();
    if (milestones.length) {
      campaign = campaignManager.createCampaign(projectId, {
        title: projectName, description: description || template.name, priority: 'normal', initialStatus: 'paused',
      });
      const idByKey = new Map();
      milestones.forEach((ms, order) => {
        const added = campaignManager.addMilestone(projectId, campaign.id, {
          title: ms.title, description: ms.description || ms.title, doneCriteria: ms.doneCriteria || null,
          blockedBy: [], order, requireApproval: ms.requireApproval,
          blastClass: ms.blastClass ?? null, autoApproveOnEvidence: ms.autoApproveOnEvidence === true,
          protectedTarget: ms.protectedTarget === true, requiredAnchors: ms.requiredAnchors ?? null,
          approvalPoint: ms.approvalPoint ?? 'before_work', tasksDeclared: true,
        }, options.operatorId || 'system');
        idByKey.set(ms.key, added.id);
        milestoneIds.push(added.id);
        for (const taskKey of ms.tasks || []) gateIdByTaskKey.set(taskKey, added.id);
      });
      // Dependencies are resolved to real ids now that every sibling exists (forward refs allowed).
      for (const ms of milestones) {
        if (!(ms.blockedBy || []).length) continue;
        campaignManager.setMilestoneDependencies(projectId, campaign.id, idByKey.get(ms.key), ms.blockedBy.map(k => idByKey.get(k)));
      }
    }
    const taskIds = [];
    const taskIdsByKey = new Map();
    for (const task of tasks) {
      const milestoneId = gateIdByTaskKey.get(task.key) || null;
      const saved = taskManager.createTask(projectId, 'general', {
        title: task.title,
        description: task.description || task.title,
        doneCriteria: task.acceptanceCriteria || null,
        owner: 'system',
        campaignId: campaign?.id || null,
        milestoneId,
        metadata: {
          source: 'project-template',
          templateId: template.id,
          role: task.role || null,
          priority: task.priority || 'normal',
        },
      });
      const taskId = saved?.id || null;
      taskIds.push(taskId);
      if (task.key !== undefined) taskIdsByKey.set(task.key, taskId);
      if (taskId && milestoneId) campaignManager.linkTaskToMilestone(projectId, campaign.id, milestoneId, taskId);
    }
    if (hasDependencies) {
      const dependenciesById = new Map();
      tasks.forEach((task, i) => {
        if (task.dependsOn?.length) {
          dependenciesById.set(taskIds[i], task.dependsOn.map(key => taskIdsByKey.get(key)));
        }
      });
      // All sibling IDs now exist, including forward references. Update only
      // edges on a fresh CAS snapshot, not detached createTask return values.
      taskManager._saveWithRetry(projectId, data => {
        for (const task of data.tasks) {
          const dependencies = dependenciesById.get(task.id);
          if (dependencies) task.dependencies = dependencies;
        }
        return data;
      });
    }
    const projectDir = created?.projectDir;
    const writtenFiles = [];
    if (files.length) {
      if (!projectDir) fail('TEMPLATE_VALIDATION', 'Template instantiation requires a project workspace');
      for (const file of files) {
        writtenFiles.push(writeContainedFile(projectDir, file.path, file.content));
      }
    }
    const loopDrafts = [];
    if (loops.length && stateManager.projectsDir) {
      const draftDir = join(stateManager.projectsDir, projectId, 'template-loop-drafts');
      mkdirSync(draftDir, { recursive: true, mode: 0o700 });
      chmodSync(draftDir, 0o700);
      loops.forEach((loop, i) => {
        const loopId = loop.id || `starter-loop-${i + 1}`;
        assertId(loopId, `starterLoops[${i}].id`);
        const draft = { ...loop, schedule: null, armed: false };
        const dest = join(draftDir, `${loopId}.json`);
        writeFileSync(dest, `${JSON.stringify(draft, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        chmodSync(dest, 0o600);
        loopDrafts.push(dest);
      });
    }
    if (stateManager.projectsDir) {
      const sidecar = join(stateManager.projectsDir, projectId, 'template-instance.json');
      const body = {
        schemaVersion: SCHEMA_VERSION,
        templateId: template.id,
        projectId,
        governanceMode: preview.project.governanceMode,
        roles: preview.project.roles,
        agents: null,
        loopsDisarmed: true,
      };
      writeFileSync(sidecar, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      chmodSync(sidecar, 0o600);
    }
    return {
      ...preview,
      dryRun: false,
      wrote: true,
      created: { project: true, taskIds, files: writtenFiles, loopDrafts, milestoneIds },
    };
  }

  #write(template) {
    mkdirSync(this.templatesDir, { recursive: true, mode: 0o700 });
    chmodSync(this.templatesDir, 0o700);
    const file = this.#file(template.id);
    const tmp = join(this.templatesDir, `.${template.id}.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, `${JSON.stringify(template, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      chmodSync(file, 0o600);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      throw err;
    }
  }
}

function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function pathUnsafe(rel, rule) {
  fail('TEMPLATE_PATH_UNSAFE', 'Template contains an unsafe starter file path', {
    findings: [finding(rel, rule)],
  });
}

function intendedProjectDir(stateManager, projectId) {
  if (!stateManager || typeof stateManager.rootDir !== 'string' || !stateManager.rootDir) return null;
  return join(stateManager.rootDir, 'workspace', projectId);
}

function walkContained(root, rel) {
  assertSafeStarterPath(rel);
  const rootStat = lstatOrNull(root);
  if (!rootStat) return { missingRoot: true };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) pathUnsafe(rel, 'symlink');
  const parts = rel.split('/');
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const next = join(cur, parts[i]);
    const st = lstatOrNull(next);
    const last = i === parts.length - 1;
    if (st?.isSymbolicLink()) pathUnsafe(rel, 'symlink');
    if (!st) return { missingRoot: false, missingAt: i, dest: join(root, rel) };
    if (!last && !st.isDirectory()) pathUnsafe(rel, 'path-collision');
    if (last) pathUnsafe(rel, st.isDirectory() ? 'path-collision' : 'exists');
    cur = next;
  }
  return { missingRoot: false, dest: join(root, rel) };
}

function preflightStarterFiles(root, files) {
  if (!root || !files?.length) return;
  for (const file of files) walkContained(root, file.path);
}

function writeContainedFile(root, rel, content) {
  assertSafeStarterPath(rel);
  const rootStat = lstatOrNull(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) pathUnsafe(rel, 'symlink');
  const parts = rel.split('/');
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const next = join(cur, parts[i]);
    const st = lstatOrNull(next);
    const last = i === parts.length - 1;
    if (st?.isSymbolicLink()) pathUnsafe(rel, 'symlink');
    if (!last) {
      if (!st) {
        mkdirSync(next, { mode: 0o755 });
        const created = lstatSync(next);
        if (created.isSymbolicLink() || !created.isDirectory()) pathUnsafe(rel, 'symlink');
      } else if (!st.isDirectory()) {
        pathUnsafe(rel, 'path-collision');
      }
    } else if (st) {
      pathUnsafe(rel, 'exists');
    } else {
      writeFileSync(next, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    }
    cur = next;
  }
  return cur;
}

export function publicTemplateError(err) {
  if (!(err instanceof TemplateError)) {
    return { status: 500, body: { error: 'Template store is unavailable' } };
  }
  const body = { error: err.message, code: err.code };
  if (err.findings) body.findings = err.findings;
  if (err.details) body.details = err.details;
  return { status: err.statusCode || 400, body };
}

function decodeRouteId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    if (err instanceof URIError) {
      fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
        details: [finding('id', 'invalid-encoding')],
      });
    }
    throw err;
  }
}

function requireJsonObject(value) {
  if (!isRecord(value)) {
    fail('TEMPLATE_VALIDATION', 'Template failed schema validation', {
      details: [finding('$', 'type')],
    });
  }
  return value;
}

function sendTemplateError(res, json, err) {
  if (err instanceof URIError || err instanceof SyntaxError) {
    json(res, {
      error: 'Template failed schema validation',
      code: 'TEMPLATE_VALIDATION',
      details: [finding('$', err instanceof URIError ? 'invalid-encoding' : 'invalid-json')],
    }, 400);
    return;
  }
  const pub = publicTemplateError(err);
  json(res, pub.body, pub.status);
}

function denyScopedMutation(authResult, send) {
  if (principalIsUnscoped(authResult)) return false;
  send({ error: 'Forbidden: an unscoped credential is required', code: 'FORBIDDEN' }, 403);
  return true;
}

export function handleProjectTemplateRequest(ctx) {
  const {
    req, res, path, url, json, handleBody,
    store, stateManager, taskManager, loopStore, agents, authResult,
    campaignManager,
  } = ctx;
  if (!store) return false;

  const send = (data, status = 200) => json(res, data, status);
  const boundAgentIds = agents && typeof agents === 'object' ? Object.keys(agents) : [];

  if (path === '/api/templates' && req.method === 'GET') {
    try {
      send(store.listTemplates({
        category: url.searchParams.get('category') || undefined,
        tag: url.searchParams.get('tag') || undefined,
      }));
    } catch (err) {
      sendTemplateError(res, json, err);
    }
    return true;
  }

  if (path === '/api/templates' && req.method === 'POST') {
    if (denyScopedMutation(authResult, send)) return true;
    handleBody(req, res, body => {
      try {
        const parsed = requireJsonObject(parseJson(body || ''));
        send(store.saveTemplate(parsed), 201);
      } catch (err) {
        sendTemplateError(res, json, err);
      }
    });
    return true;
  }

  if (path === '/api/templates/import' && req.method === 'POST') {
    if (denyScopedMutation(authResult, send)) return true;
    handleBody(req, res, body => {
      try {
        const parsed = requireJsonObject(parseJson(body || ''));
        const overwrite = parsed.overwrite === true;
        const bundle = parsed.format ? parsed : parsed.bundle;
        const imported = store.importTemplate(bundle, { overwrite });
        send(imported, imported.overwritten ? 200 : 201);
      } catch (err) {
        sendTemplateError(res, json, err);
      }
    });
    return true;
  }

  const exportMatch = path.match(/^\/api\/templates\/([^/]+)\/export$/);
  if (exportMatch && req.method === 'GET') {
    try {
      send(store.exportTemplate(decodeRouteId(exportMatch[1])));
    } catch (err) {
      sendTemplateError(res, json, err);
    }
    return true;
  }

  const instantiateMatch = path.match(/^\/api\/templates\/([^/]+)\/instantiate$/);
  if (instantiateMatch && req.method === 'POST') {
    if (denyScopedMutation(authResult, send)) return true;
    handleBody(req, res, body => {
      try {
        const parsed = requireJsonObject(parseJson(body || ''));
        const result = store.instantiateTemplate(decodeRouteId(instantiateMatch[1]), {
          projectId: parsed.projectId,
          projectName: parsed.projectName,
          variables: parsed.variables,
          dryRun: parsed.dryRun === true,
          stateManager,
          taskManager,
          campaignManager,
        });
        send(result, result.dryRun ? 200 : 201);
      } catch (err) {
        sendTemplateError(res, json, err);
      }
    });
    return true;
  }

  const oneMatch = path.match(/^\/api\/templates\/([^/]+)$/);
  if (oneMatch && req.method === 'GET') {
    try {
      const template = store.getTemplate(decodeRouteId(oneMatch[1]));
      if (!template) {
        send({ error: 'Template not found', code: 'TEMPLATE_NOT_FOUND' }, 404);
        return true;
      }
      send(template);
    } catch (err) {
      sendTemplateError(res, json, err);
    }
    return true;
  }
  if (oneMatch && req.method === 'DELETE') {
    if (denyScopedMutation(authResult, send)) return true;
    try {
      const removed = store.deleteTemplate(decodeRouteId(oneMatch[1]));
      if (!removed) {
        send({ error: 'Template not found', code: 'TEMPLATE_NOT_FOUND' }, 404);
        return true;
      }
      send({ ok: true });
    } catch (err) {
      sendTemplateError(res, json, err);
    }
    return true;
  }

  const saveMatch = path.match(/^\/api\/projects\/([^/]+)\/save-template$/);
  if (saveMatch && req.method === 'POST') {
    if (denyScopedMutation(authResult, send)) return true;
    handleBody(req, res, body => {
      try {
        const projectId = decodeRouteId(saveMatch[1]);
        const project = stateManager?.getProject?.(projectId);
        if (!project) {
          send({ error: 'Project not found', code: 'PROJECT_NOT_FOUND' }, 404);
          return;
        }
        const parsed = requireJsonObject(parseJson(body || ''));
        const includeTasks = parsed.includeTasks === true;
        const includeLoops = parsed.includeLoops === true;
        const view = {
          displayName: project.displayName,
          description: typeof project.description === 'string' ? project.description : '',
          mode: project.mode,
          allocation: project.allocation,
          governanceMode: project.governanceMode,
          repoConfig: project.repoConfig
            ? { branch: project.repoConfig.branch, defaultBranch: project.repoConfig.defaultBranch }
            : undefined,
          agents: project.agents,
          tasks: includeTasks && taskManager?.listTasks ? taskManager.listTasks(projectId) : [],
          loops: includeLoops && loopStore?.listLoops ? loopStore.listLoops({ projectId }) : [],
        };
        const saved = store.saveFromProject(view, {
          id: parsed.id,
          name: parsed.name,
          description: parsed.description,
          category: parsed.category,
          tags: parsed.tags,
          version: parsed.version,
          includeTasks,
          includeLoops,
          overwrite: parsed.overwrite === true,
          boundAgentIds,
        });
        send(saved, 201);
      } catch (err) {
        sendTemplateError(res, json, err);
      }
    });
    return true;
  }

  return false;
}
