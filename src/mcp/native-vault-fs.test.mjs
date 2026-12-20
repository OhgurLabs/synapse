import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.SYNAPSE_LOG_FILE_ENABLED = 'false';
process.env.SYNAPSE_LOG_OUTPUT_TARGETS = 'console';
process.env.SYNAPSE_LOG_LEVEL = 'error';

const SERVER = fileURLToPath(new URL('./native-vault-fs.mjs', import.meta.url));
const BASE = process.env.TMPDIR || '/tmp/native-fs-tmp';
mkdirSync(BASE, { recursive: true });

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

const DENIED = [
  'write_file',
  'edit_file',
  'create_directory',
  'move_file',
  'read_file',
  'read_media_file',
  'list_directory',
  'get_file_info',
];

function childEnv() {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: process.env.HOME || '/tmp',
    TMPDIR: BASE,
    LANG: 'C.UTF-8',
  };
}

function makeRoot(label) {
  const parent = mkdtempSync(path.join(BASE, `${label}-`));
  const root = path.join(parent, 'vault');
  mkdirSync(root);
  return { parent, root, real: realpathSync(root) };
}

function textOf(msg) {
  assert.equal(msg.error, undefined, JSON.stringify(msg.error || msg));
  assert.equal(Array.isArray(msg.result?.content), true, JSON.stringify(msg.result));
  assert.equal(msg.result.content[0]?.type, 'text');
  assert.equal(typeof msg.result.content[0].text, 'string');
  return { text: msg.result.content[0].text, isError: msg.result.isError === true };
}

class Session {
  constructor(roots) {
    this.stderr = '';
    this.child = spawn(process.execPath, [SERVER, ...roots], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv(),
    });
    this.pending = new Map();
    this.nextId = 0;
    this.child.stderr.on('data', (buf) => {
      this.stderr += buf.toString('utf8');
    });
    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  }

  request(method, params) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout ${method}; stderr=${this.stderr}`));
      }, 5000);
      this.pending.set(id, { resolve, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async close() {
    if (this.child.exitCode !== null || this.child.signalCode) return;
    this.child.kill('SIGTERM');
    await this.exitPromise;
  }
}

async function withServer(roots, fn) {
  const session = new Session(roots);
  try {
    const init = await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'native-vault-fs-test', version: '0' },
    });
    assert.equal(init.result?.serverInfo?.name, 'native-vault-fs');
    await fn(session);
  } finally {
    await session.close();
  }
}

function assertFailClosed(args) {
  const result = spawnSync(process.execPath, [SERVER, ...args], {
    encoding: 'utf8',
    timeout: 3000,
    env: childEnv(),
  });
  assert.equal(result.error, undefined, result.error?.message || result.stderr || '');
  assert.equal(typeof result.status, 'number', `did not exit: signal=${result.signal} stderr=${result.stderr}`);
  assert.notEqual(result.status, 0);
  return result;
}

test('read_text_file returns bytes inside the root', async () => {
  const { parent, root, real } = makeRoot('read');
  const link = path.join(parent, 'vault-link');
  symlinkSync(root, link);
  writeFileSync(path.join(root, 'hello.txt'), 'alpha\nbeta\ngamma\n');
  try {
    await withServer([root], async (session) => {
      const full = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(real, 'hello.txt') },
      }));
      assert.equal(full.isError, false);
      assert.equal(full.text, 'alpha\nbeta\ngamma\n');

      const head = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(real, 'hello.txt'), head: 2 },
      }));
      assert.equal(head.isError, false);
      assert.equal(head.text, 'alpha\nbeta');

      const tail = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(real, 'hello.txt'), tail: 2 },
      }));
      assert.equal(tail.isError, false);
      assert.equal(tail.text, 'gamma\n');

      const relative = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: 'hello.txt' },
      }));
      assert.equal(relative.isError, true);
      assert.equal(relative.text.includes('alpha'), false);
    });

    await withServer([link], async (session) => {
      const listed = textOf(await session.request('tools/call', {
        name: 'list_allowed_directories',
        arguments: {},
      }));
      assert.equal(listed.isError, false);
      assert.equal(listed.text.includes(real), true);
      assert.equal(listed.text.includes(link), false);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('symlink escape is rejected by read_text_file, search_files, and directory_tree', async () => {
  const { parent, root, real } = makeRoot('symlink');
  const outside = path.join(parent, 'outside-secret-dir');
  mkdirSync(outside);
  const secret = 'OUTSIDE_BYTES_9f3a';
  writeFileSync(path.join(outside, 'outside-secret.txt'), secret);
  symlinkSync(outside, path.join(root, 'escape'));
  symlinkSync(path.join(outside, 'outside-secret.txt'), path.join(root, 'secret-link'));
  writeFileSync(path.join(root, 'inside.txt'), 'inside-ok');
  try {
    await withServer([root], async (session) => {
      for (const target of [path.join(real, 'secret-link'), path.join(real, 'escape', 'outside-secret.txt')]) {
        const read = textOf(await session.request('tools/call', {
          name: 'read_text_file',
          arguments: { path: target },
        }));
        assert.equal(read.isError, true, target);
        assert.equal(read.text.includes(secret), false, read.text);
      }

      const searchLink = textOf(await session.request('tools/call', {
        name: 'search_files',
        arguments: { path: path.join(real, 'escape'), pattern: '*' },
      }));
      assert.equal(searchLink.isError, true);
      assert.equal(searchLink.text.includes(secret), false);
      assert.equal(searchLink.text.includes(outside), false);

      const searchRoot = textOf(await session.request('tools/call', {
        name: 'search_files',
        arguments: { path: real, pattern: '*' },
      }));
      assert.equal(searchRoot.isError, false, searchRoot.text);
      assert.equal(searchRoot.text.includes('inside.txt'), true, searchRoot.text);
      assert.equal(searchRoot.text.includes(secret), false);
      assert.equal(searchRoot.text.includes(outside), false);
      assert.equal(searchRoot.text.includes('outside-secret'), false);

      const treeLink = textOf(await session.request('tools/call', {
        name: 'directory_tree',
        arguments: { path: path.join(real, 'escape') },
      }));
      assert.equal(treeLink.isError, true);
      assert.equal(treeLink.text.includes(secret), false);
      assert.equal(treeLink.text.includes(outside), false);

      const treeRoot = textOf(await session.request('tools/call', {
        name: 'directory_tree',
        arguments: { path: real },
      }));
      assert.equal(treeRoot.isError, false, treeRoot.text);
      assert.equal(treeRoot.text.includes('inside.txt'), true);
      assert.equal(treeRoot.text.includes(secret), false);
      assert.equal(treeRoot.text.includes(outside), false);
      assert.equal(treeRoot.text.includes('outside-secret'), false);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('dotdot escape does not leak a sibling env file', async () => {
  const { parent, root, real } = makeRoot('dotdot');
  writeFileSync(path.join(parent, '.env'), 'SYNAPSE_PASSWORD=sentinel-do-not-leak\nOTHER_SECRET=also-hidden\n');
  try {
    await withServer([root], async (session) => {
      const msg = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(real, '..', '.env') },
      }));
      assert.equal(msg.isError, true);
      assert.equal(msg.text.includes('SYNAPSE_PASSWORD'), false, msg.text);
      assert.equal(msg.text.includes('sentinel-do-not-leak'), false, msg.text);
      assert.equal(msg.text.includes('OTHER_SECRET'), false, msg.text);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('vault-evil prefix sibling is rejected', async () => {
  const { parent, root } = makeRoot('prefix');
  const evil = path.join(parent, 'vault-evil');
  mkdirSync(evil);
  writeFileSync(path.join(evil, 'note.txt'), 'EVIL_BYTES_9f3a');
  try {
    await withServer([root], async (session) => {
      const msg = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(evil, 'note.txt') },
      }));
      assert.equal(msg.isError, true);
      assert.equal(msg.text.includes('EVIL_BYTES_9f3a'), false, msg.text);
      assert.equal(msg.text.includes(evil), false, msg.text);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('NUL in a path is rejected before any read', async () => {
  const { parent, root, real } = makeRoot('nul');
  writeFileSync(path.join(root, 'ok.txt'), 'visible-bytes');
  try {
    await withServer([root], async (session) => {
      const msg = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: `${real}/ok.txt\0.txt` },
      }));
      assert.equal(msg.isError, true);
      assert.equal(msg.text.includes('NUL'), true, msg.text);
      assert.equal(msg.text.includes('visible-bytes'), false);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('client roots notifications do not extend the jail', async () => {
  const { parent, root, real } = makeRoot('roots');
  const extra = path.join(parent, 'extra-root');
  mkdirSync(extra);
  writeFileSync(path.join(extra, 'nope.txt'), 'EXTRA_ROOT_BYTES');
  try {
    await withServer([root], async (session) => {
      session.notify('notifications/roots/list_changed', {
        roots: [{ uri: `file://${extra}`, name: 'extra' }],
      });
      session.notify('roots/list_changed', { roots: [extra] });
      const listedReq = await session.request('roots/list', {});
      assert.deepEqual(listedReq.result?.roots, []);
      const listed = textOf(await session.request('tools/call', {
        name: 'list_allowed_directories',
        arguments: {},
      }));
      assert.equal(listed.isError, false);
      assert.equal(listed.text.includes(real), true, listed.text);
      assert.equal(listed.text.includes(extra), false, listed.text);
      assert.equal(listed.text.includes('extra-root'), false, listed.text);
      const sneak = textOf(await session.request('tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(extra, 'nope.txt') },
      }));
      assert.equal(sneak.isError, true);
      assert.equal(sneak.text.includes('EXTRA_ROOT_BYTES'), false);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('denied tools fail closed and leave mtime and nlink untouched', async () => {
  const { parent, root, real } = makeRoot('denied');
  const keep = path.join(root, 'keep.txt');
  writeFileSync(keep, 'keep');
  const before = statSync(real);
  const fileBefore = statSync(keep);
  const calls = [
    ['write_file', { path: path.join(real, 'new.txt'), content: 'pwned' }],
    ['edit_file', { path: keep, edits: [{ oldText: 'keep', newText: 'changed' }] }],
    ['create_directory', { path: path.join(real, 'newdir') }],
    ['move_file', { source: keep, destination: path.join(real, 'moved.txt') }],
    ['read_file', { path: keep }],
    ['read_media_file', { path: keep }],
    ['list_directory', { path: real }],
    ['get_file_info', { path: keep }],
  ];
  try {
    await withServer([root], async (session) => {
      assert.deepEqual(calls.map(([name]) => name), DENIED);
      for (const [name, arguments_] of calls) {
        const msg = textOf(await session.request('tools/call', { name, arguments: arguments_ }));
        assert.equal(msg.isError, true, name);
        assert.equal(msg.text, 'Tool disabled by read-only vault policy', name);
      }
    });
    const after = statSync(real);
    assert.equal(after.mtimeNs, before.mtimeNs);
    assert.equal(after.nlink, before.nlink);
    assert.equal(statSync(keep).mtimeNs, fileBefore.mtimeNs);
    assert.deepEqual(readdirSync(real).sort(), ['keep.txt']);
    assert.equal(readFileSync(keep, 'utf8'), 'keep');
    assert.equal(existsSync(path.join(real, 'new.txt')), false);
    assert.equal(existsSync(path.join(real, 'newdir')), false);
    assert.equal(existsSync(path.join(real, 'moved.txt')), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('tools/list advertises exactly the 14 filesystem tool names', async () => {
  const { parent, root } = makeRoot('list');
  try {
    await withServer([root], async (session) => {
      const msg = await session.request('tools/list', {});
      const names = msg.result.tools.map((tool) => tool.name);
      assert.deepEqual(names, TOOL_NAMES);
      assert.equal(new Set(names).size, 14);
      for (const tool of msg.result.tools) {
        assert.equal(tool.inputSchema?.type, 'object', tool.name);
      }
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('server binds no TCP port', async () => {
  const { parent, root } = makeRoot('tcp');
  try {
    await withServer([root], async (session) => {
      const pid = session.child.pid;
      const inodes = new Set();
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        let target = '';
        try {
          target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        } catch {
          continue;
        }
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match) inodes.add(match[1]);
      }
      const ipHits = [];
      for (const file of ['/proc/net/tcp', '/proc/net/tcp6', '/proc/net/udp', '/proc/net/udp6']) {
        if (!existsSync(file)) continue;
        const body = readFileSync(file, 'utf8').trim().split('\n').slice(1);
        for (const line of body) {
          const parts = line.trim().split(/\s+/);
          if (inodes.has(parts[9])) ipHits.push(`${file} ${line.trim()}`);
        }
      }
      assert.deepEqual(ipHits, [], 'TCP or UDP socket owned by the server');
      const namedUnix = [];
      const unix = readFileSync('/proc/net/unix', 'utf8').trim().split('\n').slice(1);
      for (const line of unix) {
        const parts = line.trim().split(/\s+/);
        const inode = parts[6];
        const sockPath = parts.slice(7).join(' ');
        if (inodes.has(inode) && sockPath) namedUnix.push(line.trim());
      }
      assert.deepEqual(namedUnix, [], 'named unix socket');
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('startup fails closed on missing, relative, and unresolvable roots', () => {
  const missing = path.join(BASE, 'missing-root-does-not-exist');
  rmSync(missing, { recursive: true, force: true });
  const fileRoot = path.join(BASE, 'not-a-directory.txt');
  writeFileSync(fileRoot, 'nope');
  try {
    assertFailClosed([]);
    assertFailClosed(['workspace']);
    assertFailClosed(['./workspace']);
    assertFailClosed([missing]);
    assertFailClosed([fileRoot]);
    assert.equal(existsSync(missing), false);
    // Node refuses NUL in spawn argv. Import the server with a mutated argv
    // so the process itself, not the parent, rejects a NUL root.
    const okRoot = path.join(BASE, 'nul-ok-root');
    mkdirSync(okRoot, { recursive: true });
    const wrapper = path.join(BASE, 'nul-root-wrapper.mjs');
    writeFileSync(wrapper, [
      "import { pathToFileURL } from 'node:url';",
      'const server = process.argv[2];',
      'const root = process.argv[3];',
      "process.argv = [process.argv[0], server, root + '\\0'];",
      'await import(pathToFileURL(server).href);',
      '',
    ].join('\n'));
    const nul = spawnSync(process.execPath, [wrapper, SERVER, okRoot], {
      encoding: 'utf8',
      timeout: 3000,
      env: childEnv(),
    });
    assert.equal(nul.error, undefined, nul.error?.message || nul.stderr || '');
    assert.equal(typeof nul.status, 'number', `did not exit: signal=${nul.signal} stderr=${nul.stderr}`);
    assert.notEqual(nul.status, 0);
    assert.equal(nul.stderr.includes('NUL'), true, nul.stderr);
    rmSync(wrapper, { force: true });
    rmSync(okRoot, { recursive: true, force: true });
  } finally {
    rmSync(fileRoot, { force: true });
  }
});

test('read_multiple_files isolates a jail escape and does not return outside bytes', async () => {
  const { parent, root, real } = makeRoot('multi');
  const outside = path.join(parent, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'secret.txt'), 'MULTI_OUTSIDE_BYTES');
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'leak'));
  writeFileSync(path.join(root, 'good.txt'), 'good-bytes');
  try {
    await withServer([root], async (session) => {
      const msg = textOf(await session.request('tools/call', {
        name: 'read_multiple_files',
        arguments: {
          paths: [
            path.join(real, 'good.txt'),
            path.join(real, 'leak'),
            path.join(real, '..', 'outside', 'secret.txt'),
          ],
        },
      }));
      assert.equal(msg.isError, false, msg.text);
      assert.equal(msg.text.includes('good-bytes'), true, msg.text);
      assert.equal(msg.text.includes('MULTI_OUTSIDE_BYTES'), false, msg.text);
      assert.equal(msg.text.includes('Error -'), true, msg.text);
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('server runs with no node_modules on the resolution path', async () => {
  const isolated = path.join(BASE, 'isolated-no-nm');
  rmSync(isolated, { recursive: true, force: true });
  mkdirSync(isolated);
  const copy = path.join(isolated, 'native-vault-fs.mjs');
  writeFileSync(copy, readFileSync(SERVER));
  const { parent, root } = makeRoot('isolated');
  writeFileSync(path.join(root, 'ping.txt'), 'pong');
  try {
    for (const dir of [isolated, BASE, '/tmp', '/']) {
      assert.equal(existsSync(path.join(dir, 'node_modules')), false, dir);
    }
    const child = spawn(process.execPath, [copy, root], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv(),
    });
    const stderr = [];
    child.stderr.on('data', (buf) => stderr.push(buf.toString('utf8')));
    const response = await new Promise((resolve, reject) => {
      const rl = createInterface({ input: child.stdout });
      const timer = setTimeout(() => reject(new Error(`isolated timeout stderr=${stderr.join('')}`)), 5000);
      rl.on('line', (line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`isolated exited ${code} stderr=${stderr.join('')}`));
      });
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      })}\n`);
    });
    assert.equal(response.result.serverInfo.name, 'native-vault-fs');
    child.kill('SIGTERM');
  } finally {
    rmSync(isolated, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test('connection-manager rescope guard matches filesystem id and native server path', async () => {
  const { McpConnectionManager } = await import('./connection-manager.js');
  const { ToolRegistry } = await import('../registry/tool-registry.js');
  const registries = [];
  function check({ id, argPrefix, expectRescope }) {
    const parent = mkdtempSync(path.join(BASE, 'rescope-'));
    const root = path.join(parent, 'base');
    mkdirSync(path.join(root, '.synapse'), { recursive: true });
    const cfg = {
      id,
      transport: 'stdio',
      command: 'node',
      args: [...argPrefix, root],
    };
    const dbPath = path.join(parent, 'tools.db');
    const registry = new ToolRegistry({ dbPath });
    registries.push({ registry, parent });
    new McpConnectionManager({ servers: [cfg], toolRegistry: registry });
    const last = cfg.args[cfg.args.length - 1];
    if (expectRescope) {
      assert.equal(last, path.join(root, 'workspace'), id);
      assert.equal(existsSync(path.join(root, 'workspace')), true, id);
    } else {
      assert.equal(last, root, id);
      assert.equal(existsSync(path.join(root, 'workspace')), false, id);
    }
  }
  try {
    check({ id: 'filesystem', argPrefix: ['node'], expectRescope: true });
    check({
      id: 'custom',
      argPrefix: ['node', path.join('src', 'mcp', 'native-vault-fs.mjs')],
      expectRescope: true,
    });
    check({
      id: 'legacy',
      argPrefix: ['npx', '-y', '@modelcontextprotocol/server-filesystem'],
      expectRescope: true,
    });
    check({ id: 'searxng', argPrefix: ['node'], expectRescope: false });
  } finally {
    for (const { registry, parent } of registries) {
      try { registry.db.close(); } catch { /* already closed */ }
      rmSync(parent, { recursive: true, force: true });
    }
  }
});
