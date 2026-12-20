/**
 * native-vault-fs — zero-dependency read-only MCP filesystem server.
 *
 * Stdio JSON-RPC 2.0, one JSON object per line (Synapse McpClient framing).
 * No listening socket. Imports are Node built-ins only.
 *
 * The jail is the realpath of each startup argument. MCP roots/list and
 * roots/list_changed are ignored and cannot add a root. Every path argument
 * is rejected unless realpath(leaf) — or realpath(nearest existing ancestor)
 * plus a missing suffix — is exactly a root or root + sep + rest. That blocks
 * prefix siblings (vault-evil), `..` escapes, and symlinks that point at
 * .synapse or anywhere else outside the jail.
 */

import { constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_MULTI_FILES = 32;
const MAX_MULTI_TOTAL = 8 * 1024 * 1024;
const MAX_WALK_DEPTH = 8;
const MAX_WALK_ENTRIES = 2000;
const MAX_RESULTS = 200;
const MAX_TREE_DEPTH = 6;
const MAX_TREE_ENTRIES = 500;
const MAX_HEAD_LINES = 10_000;
const MAX_PATTERN = 256;

const DENIED = new Set([
  'write_file',
  'edit_file',
  'create_directory',
  'move_file',
  'read_file',
  'read_media_file',
  'list_directory',
  'get_file_info',
]);

const TOOL_NAMES = [
  'read_file',
  'read_text_file',
  'read_media_file',
  'read_multiple_files',
  'write_file',
  'edit_file',
  'create_directory',
  'list_directory',
  'list_directory_with_sizes',
  'directory_tree',
  'move_file',
  'search_files',
  'get_file_info',
  'list_allowed_directories',
];

class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PolicyError';
  }
}

function die(message) {
  process.stderr.write(`native-vault-fs: ${message}\n`);
  process.exit(1);
}

function resolveStartupRoots(argv) {
  if (argv.length < 1) die('at least one absolute root directory is required');
  const resolved = [];
  for (const arg of argv) {
    if (typeof arg !== 'string' || arg.length === 0) die('empty root rejected');
    if (arg.includes('\0')) die('root contains NUL');
    if (!path.isAbsolute(arg)) die(`relative root rejected: ${arg}`);
    let real;
    try {
      real = realpathSync(arg);
    } catch (err) {
      die(`unresolvable root: ${err.code || 'error'}`);
    }
    let st;
    try {
      st = statSync(real);
    } catch (err) {
      die(`unresolvable root: ${err.code || 'error'}`);
    }
    if (!st.isDirectory()) die('root is not a directory');
    if (!resolved.includes(real)) resolved.push(real);
  }
  return Object.freeze(resolved);
}

const allowedRoots = resolveStartupRoots(process.argv.slice(2));

function withinRoot(resolved) {
  if (typeof resolved !== 'string' || resolved.length === 0 || resolved.includes('\0')) return false;
  for (const root of allowedRoots) {
    if (root === path.sep) return resolved === path.sep || resolved.startsWith(path.sep);
    if (resolved === root || resolved.startsWith(root + path.sep)) return true;
  }
  return false;
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new PolicyError(`${label} required`);
  if (value.length > 4096) throw new PolicyError(`${label} rejected`);
  if (value.includes('\0')) throw new PolicyError('path contains NUL');
  return value;
}

/**
 * Resolve a path argument into a location that is inside a startup root.
 * Existing leaves are realpath'd (symlinks followed, then re-checked).
 * Missing leaves use the realpath of the nearest existing ancestor plus the
 * missing suffix, then the same prefix check. Never returns an outside path.
 */
async function resolveJailed(input) {
  const raw = requireString(input, 'path');
  if (!path.isAbsolute(raw)) throw new PolicyError('relative path rejected');
  const normalized = path.normalize(raw);
  if (!path.isAbsolute(normalized) || normalized.includes('\0')) {
    throw new PolicyError('path rejected');
  }

  try {
    const leaf = await realpath(normalized);
    if (!withinRoot(leaf)) throw new PolicyError('path rejected');
    return leaf;
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    if (err.code !== 'ENOENT') throw new PolicyError('path rejected');
  }

  const missing = [];
  let cursor = normalized;
  let ancestorReal = null;
  for (;;) {
    try {
      ancestorReal = await realpath(cursor);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') throw new PolicyError('path rejected');
      const parent = path.dirname(cursor);
      if (parent === cursor) throw new PolicyError('path rejected');
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
  if (!withinRoot(ancestorReal)) throw new PolicyError('path rejected');
  if (missing.some((part) => !part || part === '.' || part === '..' || part.includes('/') || part.includes('\0'))) {
    throw new PolicyError('path rejected');
  }
  const candidate = missing.length === 0 ? ancestorReal : path.normalize(path.join(ancestorReal, ...missing));
  if (!withinRoot(candidate)) throw new PolicyError('path rejected');
  return candidate;
}

function optionalCount(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_HEAD_LINES) {
    throw new PolicyError(`${label} rejected`);
  }
  return value;
}

async function readBounded(filePath, { head, tail }) {
  let fh;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new PolicyError('path rejected');
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new PolicyError('not a regular file');
    if (st.size > MAX_READ_BYTES && head === null && tail === null) {
      throw new PolicyError('file exceeds 2 MiB read cap');
    }
    const start = tail !== null ? Math.max(0, Number(st.size) - MAX_READ_BYTES) : 0;
    const len = Math.min(Number(st.size) - start, MAX_READ_BYTES);
    const buf = Buffer.alloc(len);
    let text = '';
    if (len > 0) {
      const { bytesRead } = await fh.read(buf, 0, len, start);
      text = buf.toString('utf8', 0, bytesRead);
    }
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1);
    }
    if (tail !== null) {
      const lines = text.split('\n');
      text = lines.slice(Math.max(0, lines.length - tail)).join('\n');
    } else if (head !== null) {
      text = text.split('\n').slice(0, head).join('\n');
    }
    return text;
  } finally {
    await fh.close();
  }
}

async function toolReadTextFile(args) {
  const filePath = await resolveJailed(args?.path);
  const head = optionalCount(args?.head, 'head');
  const tail = optionalCount(args?.tail, 'tail');
  if (head !== null && tail !== null) throw new PolicyError('head and tail are mutually exclusive');
  const st = await lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile()) throw new PolicyError('not a regular file');
  return readBounded(filePath, { head, tail });
}

async function toolReadMultiple(args) {
  const paths = args?.paths;
  if (!Array.isArray(paths) || paths.length === 0) throw new PolicyError('paths required');
  if (paths.length > MAX_MULTI_FILES) throw new PolicyError('too many paths');
  const blocks = [];
  let total = 0;
  for (const entry of paths) {
    let slot;
    try {
      if (total >= MAX_MULTI_TOTAL) throw new PolicyError('read cap exceeded');
      const filePath = await resolveJailed(entry);
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) throw new PolicyError('not a regular file');
      if (st.size > MAX_READ_BYTES || total + Math.min(st.size, MAX_READ_BYTES) > MAX_MULTI_TOTAL) {
        throw new PolicyError('read cap exceeded');
      }
      const text = await readBounded(filePath, { head: null, tail: null });
      total += Buffer.byteLength(text);
      slot = `${entry}:\n${text}`;
    } catch (err) {
      const message = err instanceof PolicyError ? err.message : 'path rejected';
      slot = `${typeof entry === 'string' && !entry.includes('\0') ? entry : '<path>'}: Error - ${message}`;
    }
    blocks.push(slot);
  }
  return blocks.join('\n---\n');
}

async function toolListWithSizes(args) {
  const dirPath = await resolveJailed(args?.path);
  const sortBy = args?.sortBy === undefined || args?.sortBy === 'name' ? 'name' : args?.sortBy;
  if (sortBy !== 'name' && sortBy !== 'size') throw new PolicyError('sortBy rejected');
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new PolicyError('not a directory');
  const entries = await readdir(dirPath, { withFileTypes: true });
  const rows = [];
  let truncated = false;
  for (const ent of entries) {
    if (rows.length >= MAX_WALK_ENTRIES) {
      truncated = true;
      break;
    }
    if (!ent.name || ent.name.includes('\0') || ent.name === '.' || ent.name === '..') continue;
    const child = path.join(dirPath, ent.name);
    let lst;
    try {
      lst = await lstat(child);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      let target;
      try {
        target = await realpath(child);
      } catch {
        continue;
      }
      if (!withinRoot(target)) continue;
      rows.push({ name: ent.name, kind: 'LINK', size: 0 });
      continue;
    }
    rows.push({
      name: ent.name,
      kind: lst.isDirectory() ? 'DIR' : 'FILE',
      size: lst.isDirectory() ? 0 : lst.size,
    });
  }
  rows.sort((a, b) => (sortBy === 'size' ? b.size - a.size || a.name.localeCompare(b.name) : a.name.localeCompare(b.name)));
  const lines = rows.map((row) => (
    row.kind === 'DIR'
      ? `[DIR] ${row.name}`
      : `[${row.kind}] ${row.name} ${row.size}`
  ));
  if (truncated) lines.push('[TRUNCATED]');
  return lines.join('\n');
}

async function safeChild(dirPath, name) {
  if (!name || name.includes('\0') || name === '.' || name === '..') return null;
  const child = path.join(dirPath, name);
  let lst;
  try {
    lst = await lstat(child);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink()) {
    let target;
    try {
      target = await realpath(child);
    } catch {
      return null;
    }
    if (!withinRoot(target)) return null;
    return { path: child, name, descend: false, isDirectory: false };
  }
  return { path: child, name, descend: lst.isDirectory(), isDirectory: lst.isDirectory() };
}

async function toolDirectoryTree(args) {
  const dirPath = await resolveJailed(args?.path);
  const st = await lstat(dirPath);
  if (st.isSymbolicLink()) throw new PolicyError('path rejected');
  let count = 0;
  async function build(current, depth) {
    const lst = await lstat(current);
    const name = path.basename(current);
    if (!lst.isDirectory()) return { name, type: 'file' };
    const node = { name, type: 'directory', children: [] };
    if (depth >= MAX_TREE_DEPTH || count >= MAX_TREE_ENTRIES) {
      node.truncated = true;
      return node;
    }
    const entries = await readdir(current, { withFileTypes: true });
    for (const ent of entries) {
      if (count >= MAX_TREE_ENTRIES) {
        node.truncated = true;
        break;
      }
      const child = await safeChild(current, ent.name);
      if (!child) continue;
      count += 1;
      if (child.descend) node.children.push(await build(child.path, depth + 1));
      else node.children.push({ name: child.name, type: 'file' });
    }
    return node;
  }
  return JSON.stringify(await build(dirPath, 0), null, 2);
}

function globMatch(pattern, text) {
  if (pattern.length > MAX_PATTERN || text.length > 1024) return false;
  const stride = text.length + 1;
  const seen = new Uint8Array((pattern.length + 1) * stride);
  const stack = [0, 0];
  while (stack.length) {
    const ti = stack.pop();
    const pi = stack.pop();
    const key = pi * stride + ti;
    if (seen[key]) continue;
    seen[key] = 1;
    if (pi === pattern.length) {
      if (ti === text.length) return true;
      continue;
    }
    if (pattern[pi] === '*' && pattern[pi + 1] === '*') {
      let npi = pi + 2;
      if (pattern[npi] === '/') npi += 1;
      stack.push(npi, ti);
      if (ti < text.length) stack.push(pi, ti + 1);
      continue;
    }
    if (pattern[pi] === '*') {
      stack.push(pi + 1, ti);
      if (ti < text.length && text[ti] !== '/') stack.push(pi, ti + 1);
      continue;
    }
    if (pattern[pi] === '?') {
      if (ti < text.length && text[ti] !== '/') stack.push(pi + 1, ti + 1);
      continue;
    }
    if (ti < text.length && pattern[pi] === text[ti]) stack.push(pi + 1, ti + 1);
  }
  return false;
}

function matchPattern(pattern, relPath) {
  requireString(pattern, 'pattern');
  if (pattern.length > MAX_PATTERN) throw new PolicyError('pattern rejected');
  const rel = relPath.split(path.sep).join('/').toLowerCase();
  const pat = pattern.toLowerCase();
  if (!pat.includes('*') && !pat.includes('?')) return rel.includes(pat);
  if (globMatch(pat, rel)) return true;
  if (!pat.includes('/')) return globMatch(pat, rel.split('/').pop());
  return false;
}

async function toolSearchFiles(args) {
  const dirPath = await resolveJailed(args?.path);
  const pattern = requireString(args?.pattern, 'pattern');
  const excludes = Array.isArray(args?.excludePatterns) ? args.excludePatterns.slice(0, 32) : [];
  for (const ex of excludes) requireString(ex, 'exclude');
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new PolicyError('not a directory');
  const hits = [];
  let seen = 0;
  async function walk(current, depth) {
    if (depth > MAX_WALK_DEPTH || seen >= MAX_WALK_ENTRIES || hits.length >= MAX_RESULTS) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (seen >= MAX_WALK_ENTRIES || hits.length >= MAX_RESULTS) return;
      const child = await safeChild(current, ent.name);
      if (!child) continue;
      seen += 1;
      const rel = path.relative(dirPath, child.path);
      let excluded = false;
      for (const ex of excludes) {
        if (matchPattern(ex, rel)) {
          excluded = true;
          break;
        }
      }
      if (excluded) continue;
      if (matchPattern(pattern, rel)) hits.push(child.path);
      if (child.descend) await walk(child.path, depth + 1);
    }
  }
  await walk(dirPath, 0);
  return hits.length > 0 ? hits.join('\n') : 'No matches found';
}

function toolListAllowed() {
  return `Allowed directories:\n${allowedRoots.join('\n')}`;
}

const pathSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Absolute path inside a startup root' },
  },
  required: ['path'],
  additionalProperties: false,
};

function toolDef(name, description, inputSchema, readOnly) {
  return {
    name,
    description,
    inputSchema,
    annotations: { readOnlyHint: readOnly, openWorldHint: false },
  };
}

const DISABLED = 'Disabled by read-only vault policy. Calling this tool returns an error and does not touch the filesystem.';

const TOOLS = [
  toolDef('read_file', `Read a file as text. DEPRECATED: use read_text_file. ${DISABLED}`, pathSchema, true),
  toolDef('read_text_file', 'Read a text file inside the jail. Optional head or tail (line counts). Files over 2 MiB are rejected unless head or tail is set. Symlinks that resolve outside the jail are rejected.', {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path inside a startup root' },
      head: { type: 'integer', description: 'Return only the first N lines' },
      tail: { type: 'integer', description: 'Return only the last N lines' },
    },
    required: ['path'],
    additionalProperties: false,
  }, true),
  toolDef('read_media_file', `Read a file as media. ${DISABLED}`, pathSchema, true),
  toolDef('read_multiple_files', 'Read up to 32 text files inside the jail. A failure on one path does not fail the others and never includes bytes from outside the jail.', {
    type: 'object',
    properties: {
      paths: { type: 'array', items: { type: 'string' }, maxItems: MAX_MULTI_FILES },
    },
    required: ['paths'],
    additionalProperties: false,
  }, true),
  toolDef('write_file', DISABLED, {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
    additionalProperties: false,
  }, false),
  toolDef('edit_file', DISABLED, {
    type: 'object',
    properties: {
      path: { type: 'string' },
      edits: { type: 'array' },
      dryRun: { type: 'boolean' },
    },
    required: ['path', 'edits'],
    additionalProperties: false,
  }, false),
  toolDef('create_directory', DISABLED, pathSchema, false),
  toolDef('list_directory', `List a directory. ${DISABLED}`, pathSchema, true),
  toolDef('list_directory_with_sizes', 'List one directory inside the jail with file sizes. Symlinks that resolve outside the jail are omitted. sortBy is name or size.', {
    type: 'object',
    properties: {
      path: { type: 'string' },
      sortBy: { type: 'string', enum: ['name', 'size'] },
    },
    required: ['path'],
    additionalProperties: false,
  }, true),
  toolDef('directory_tree', 'Recursive JSON tree inside the jail. Depth and entry caps apply. Symlinks that resolve outside the jail are skipped and never descended.', {
    type: 'object',
    properties: {
      path: { type: 'string' },
      excludePatterns: { type: 'array', items: { type: 'string' } },
    },
    required: ['path'],
    additionalProperties: false,
  }, true),
  toolDef('move_file', DISABLED, {
    type: 'object',
    properties: { source: { type: 'string' }, destination: { type: 'string' } },
    required: ['source', 'destination'],
    additionalProperties: false,
  }, false),
  toolDef('search_files', 'Bounded name search inside the jail. Case-insensitive substring, or a simple * / ? / ** glob (no regex). Symlinks that resolve outside the jail are skipped.', {
    type: 'object',
    properties: {
      path: { type: 'string' },
      pattern: { type: 'string' },
      excludePatterns: { type: 'array', items: { type: 'string' } },
    },
    required: ['path', 'pattern'],
    additionalProperties: false,
  }, true),
  toolDef('get_file_info', `File metadata. ${DISABLED}`, pathSchema, true),
  toolDef('list_allowed_directories', 'Return the startup realpaths. Client roots notifications cannot change this list.', {
    type: 'object',
    properties: {},
    additionalProperties: false,
  }, true),
];

if (TOOLS.length !== TOOL_NAMES.length || TOOLS.some((tool, i) => tool.name !== TOOL_NAMES[i])) {
  die('internal tool list drift');
}

const IMPLEMENTED = {
  read_text_file: toolReadTextFile,
  read_multiple_files: toolReadMultiple,
  list_directory_with_sizes: toolListWithSizes,
  directory_tree: toolDirectoryTree,
  search_files: toolSearchFiles,
  list_allowed_directories: toolListAllowed,
};

function ok(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolError(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function toolOk(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: false };
}

function ignoreRoots(method) {
  process.stderr.write(`native-vault-fs: ignoring ${method}; jail unchanged\n`);
}

async function callTool(name, args) {
  if (DENIED.has(name)) return toolError('Tool disabled by read-only vault policy');
  const fn = IMPLEMENTED[name];
  if (!fn) return toolError('unknown tool');
  try {
    return toolOk(await fn(args || {}));
  } catch (err) {
    return toolError(err instanceof PolicyError ? err.message : 'path rejected');
  }
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const method = msg.method;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
  if (!hasId) {
    if (typeof method === 'string' && (method.includes('roots') || method === 'notifications/initialized' || method === 'notifications/cancelled')) {
      if (method.includes('roots')) ignoreRoots(method);
    }
    return null;
  }
  if (msg.jsonrpc !== '2.0' || typeof method !== 'string') {
    return rpcError(msg.id, -32600, 'Invalid Request');
  }
  if (method === 'initialize') {
    const requested = msg.params?.protocolVersion;
    const protocolVersion = typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested)
      ? requested
      : '2024-11-05';
    return ok(msg.id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'native-vault-fs', version: '1.0.0' },
    });
  }
  if (method === 'ping') return ok(msg.id, {});
  if (method === 'notifications/initialized') return null;
  if (method === 'roots/list' || method === 'roots/list_changed' || method.includes('roots')) {
    ignoreRoots(method);
    return ok(msg.id, { roots: [] });
  }
  if (method === 'tools/list') return ok(msg.id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = msg.params?.name;
    if (typeof name !== 'string') return ok(msg.id, toolError('unknown tool'));
    return ok(msg.id, await callTool(name, msg.params?.arguments));
  }
  return rpcError(msg.id, -32601, 'Method not found');
}

function send(obj) {
  if (!obj) return;
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    process.stderr.write('native-vault-fs: ignoring non-json line\n');
    return;
  }
  handle(msg).then(send).catch(() => {
    if (msg && msg.id !== undefined && msg.id !== null) {
      send(rpcError(msg.id, -32603, 'internal error'));
    }
  });
});
rl.on('close', () => {
  process.exit(0);
});
