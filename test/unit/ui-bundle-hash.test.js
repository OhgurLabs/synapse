import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import {
  computeUiBundleHash,
  createApiServer,
  createStaticAssetCache,
} from '../../src/orchestrator/api.js';
import { CircuitBreaker } from '../../src/orchestrator/circuit-breaker.js';
import { createRateLimiter } from '../../src/rate-limiter.js';
import { createAlertMonitor } from '../../src/orchestrator/alert-monitor.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const REAL_PUBLIC_ROOT = join(REPO_ROOT, 'src', 'ui', 'public');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-ui-hash-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedFixture(root) {
  mkdirSync(join(root, 'js', 'nested'), { recursive: true });
  mkdirSync(join(root, 'css'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>\n');
  writeFileSync(join(root, 'js', 'main.js'), 'export const app = 1;\n');
  writeFileSync(join(root, 'js', 'nested', 'helper.js'), 'export const helper = true;\n');
  writeFileSync(join(root, 'css', 'layout.css'), 'body { margin: 0; }\n');
}

function buildServerDeps({ auth, drainController = null, testDir }) {
  const events = new EventEmitter();
  const circuitBreaker = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 60000, events });
  const rateLimiter = createRateLimiter({ enabled: false });
  const alertMonitor = createAlertMonitor({ events, circuitBreaker });

  return {
    PORT: 0,
    agents: {
      alice: { id: 'alice', name: 'Alice', provider: 'claude', model: 'claude-sonnet-4-6', color: '#00aaff' },
    },
    loadAgentsConfig: () => ({ agents: [] }),
    fallbackStates: new Map(),
    isAgentCoolingDown: () => false,
    agentCooldowns: new Map(),
    circuitBreaker,
    rateLimiter,
    alertMonitor,
    turnQueues: new Map(),
    stateManager: {
      config: { defaultProject: null },
      listProjects: () => [],
      getProject: () => null,
      getChannel: () => null,
      getMessages: () => [],
    },
    sandbox: { activeCount: 0, maxConcurrent: 5 },
    agentCookies: null,
    getVectorStore: () => null,
    getSessionMessageCount: () => 0,
    getCloudBudgetStatus: () => ({ total: 100, used: 0 }),
    SERVER_START_TIME: Date.now(),
    projectDir: testDir,
    auth,
    drainController,
    config: {
      operator: { name: 'operator' },
      orchestrator: { defaultMessageLimit: 50 },
      server: {
        keepAliveTimeoutMs: 65000,
        headersTimeoutMs: 66000,
        requestTimeoutMs: 30000,
        socketTimeoutMs: 120000,
      },
    },
    recoverTasks: () => {},
    startHeartbeat: () => {},
    startWatchdog: () => {},
    startStrategist: () => {},
    reindexEmbeddings: () => Promise.resolve(),
    startRateLimitProbe: () => {},
    startFallbackCleanup: () => {},
    stopFallbackCleanup: () => {},
    skipStartupRecovery: true,
  };
}

describe('computeUiBundleHash (A01)', () => {
  it('returns a deterministic 16-char lowercase hex hash independent of root path and .git', () => {
    withTempDir((base) => {
      const dirA = join(base, 'a');
      const dirB = join(base, 'b');
      seedFixture(dirA);
      seedFixture(dirB);

      const hashA1 = computeUiBundleHash(dirA);
      const hashA2 = computeUiBundleHash(dirA);
      const hashB = computeUiBundleHash(dirB);

      assert.match(hashA1, /^[0-9a-f]{16}$/);
      assert.equal(hashA1, hashA2);
      assert.equal(hashA1, hashB);
    });

    const realHash = computeUiBundleHash(REAL_PUBLIC_ROOT);
    assert.match(realHash, /^[0-9a-f]{16}$/);
  });

  it('returns null for missing path or non-directory path', () => {
    withTempDir((base) => {
      assert.equal(computeUiBundleHash(join(base, 'does-not-exist')), null);
      const filePath = join(base, 'file.js');
      writeFileSync(filePath, 'console.log(1);\n');
      assert.equal(computeUiBundleHash(filePath), null);
    });
  });

  it('changes when HTML, JS, or CSS bytes change and reverts identically', () => {
    withTempDir((root) => {
      seedFixture(root);
      const baseline = computeUiBundleHash(root);

      const targets = [
        [join(root, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>\n', '<!doctype html><html><head></head><body>changed</body></html>\n'],
        [join(root, 'js', 'main.js'), 'export const app = 1;\n', 'export const app = 2;\n'],
        [join(root, 'css', 'layout.css'), 'body { margin: 0; }\n', 'body { margin: 1px; }\n'],
      ];

      for (const [filePath, orig, next] of targets) {
        writeFileSync(filePath, next);
        const modified = computeUiBundleHash(root);
        assert.notEqual(modified, baseline, `expected hash change for ${filePath}`);
        writeFileSync(filePath, orig);
        assert.equal(computeUiBundleHash(root), baseline, `expected hash restore for ${filePath}`);
      }
    });
  });

  it('changes when relative paths change even with identical file bytes', () => {
    withTempDir((root) => {
      seedFixture(root);
      const baseline = computeUiBundleHash(root);

      const src = join(root, 'js', 'nested', 'helper.js');
      const dst = join(root, 'js', 'nested', 'helper-renamed.js');
      renameSync(src, dst);
      const renamed = computeUiBundleHash(root);
      assert.notEqual(renamed, baseline);

      renameSync(dst, src);
      assert.equal(computeUiBundleHash(root), baseline);
    });
  });

  it('excludes *.test.js, *.spec.js, non-UI files, and sibling backend files', () => {
    withTempDir((parent) => {
      const publicRoot = join(parent, 'public');
      const backendRoot = join(parent, 'backend');
      seedFixture(publicRoot);
      mkdirSync(backendRoot, { recursive: true });
      const baseline = computeUiBundleHash(publicRoot);

      writeFileSync(join(publicRoot, 'js', 'main.test.js'), 'test();\n');
      writeFileSync(join(publicRoot, 'js', 'nested', 'helper.spec.js'), 'spec();\n');
      writeFileSync(join(publicRoot, 'js', 'UPPER.TEST.JS'), 'test();\n');
      writeFileSync(join(publicRoot, 'manifest.json'), '{"v":1}\n');
      writeFileSync(join(publicRoot, 'logo.svg'), '<svg></svg>\n');
      writeFileSync(join(publicRoot, 'notes.md'), '# notes\n');
      writeFileSync(join(publicRoot, 'js', 'main.js.map'), '{}');
      writeFileSync(join(backendRoot, 'api.js'), 'export const backend = 42;\n');

      assert.equal(computeUiBundleHash(publicRoot), baseline);

      unlinkSync(join(publicRoot, 'js', 'main.test.js'));
      unlinkSync(join(publicRoot, 'js', 'nested', 'helper.spec.js'));
      assert.equal(computeUiBundleHash(publicRoot), baseline);
    });
  });

  it('frames path and content boundaries so concatenation shifts produce different hashes', () => {
    withTempDir((base) => {
      const dir1 = join(base, 'one');
      const dir2 = join(base, 'two');
      mkdirSync(dir1, { recursive: true });
      mkdirSync(dir2, { recursive: true });
      writeFileSync(join(dir1, 'a.js'), 'bc');
      writeFileSync(join(dir2, 'a.js'), 'b');
      writeFileSync(join(dir2, 'c.js'), '');
      assert.notEqual(computeUiBundleHash(dir1), computeUiBundleHash(dir2));
    });
  });
});

describe('createStaticAssetCache Cache-Control', () => {
  it('returns no-cache, no-store, must-revalidate for /js/* and /css/* assets under publicRoot', async () => {
    const cache = createStaticAssetCache({
      publicRoot: REAL_PUBLIC_ROOT,
      htmlPath: join(REAL_PUBLIC_ROOT, 'index.html'),
    });

    const jsAsset = await cache.getAsset('/js/main.js');
    const cssAsset = await cache.getAsset('/css/layout.css');
    assert.ok(jsAsset);
    assert.ok(cssAsset);
    assert.equal(jsAsset.cacheControl, 'no-cache, no-store, must-revalidate');
    assert.equal(cssAsset.cacheControl, 'no-cache, no-store, must-revalidate');
  });
});

describe('API server uiBundleHash headers, meta injection, health, and WS init (A01, A07)', () => {
  it('serves uiBundleHash on /, /index.html, static assets, /api/health, and WS init with auth disabled', async () => {
    const expectedHash = computeUiBundleHash(REAL_PUBLIC_ROOT);
    assert.match(expectedHash, /^[0-9a-f]{16}$/);

    const testDir = mkdtempSync(join(tmpdir(), 'synapse-ui-hash-srv-'));
    const auth = {
      isEnabled: () => false,
      isAuthenticated: () => ({ authenticated: true, userId: 'default', role: 'admin' }),
      checkRequest: () => ({ authenticated: true, userId: 'default', role: 'admin' }),
      checkUpgrade: () => ({ authenticated: true, userId: 'default', role: 'admin' }),
      validateSession: () => ({ authenticated: false }),
      getSessionCookie: () => null,
    };
    const drainController = {
      bootCommitSha: 'deadbeef1234',
      healthSummary: () => ({ draining: false }),
    };

    const { startServer, close } = createApiServer(buildServerDeps({ auth, drainController, testDir }));
    try {
      const server = await startServer();
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      for (const route of ['/', '/index.html']) {
        const res = await fetch(`${baseUrl}${route}`);
        assert.equal(res.status, 200, `${route} should return 200`);
        assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
        const html = await res.text();
        assert.ok(
          html.includes(`<meta name="synapse-ui-hash" content="${expectedHash}">`),
          `${route} should inject synapse-ui-hash meta tag`
        );
        assert.ok(!html.includes('name="synapse-session"'), `${route} should not inject synapse-session when auth disabled`);
        const metaIdx = html.indexOf(`<meta name="synapse-ui-hash" content="${expectedHash}">`);
        const headEndIdx = html.indexOf('</head>');
        assert.ok(metaIdx > 0 && metaIdx < headEndIdx, 'meta tag must be inside <head>');
      }

      for (const assetPath of ['/js/main.js', '/css/layout.css']) {
        const res = await fetch(`${baseUrl}${assetPath}`);
        assert.equal(res.status, 200, `${assetPath} should return 200`);
        assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
        await res.text();
      }

      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.build.bootCommitSha, 'deadbeef1234');
      assert.equal(health.build.uiBundleHash, expectedHash);

      const wsInit = await new Promise((resolvePromise, rejectPromise) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const timer = setTimeout(() => {
          ws.close();
          rejectPromise(new Error('Timed out waiting for WS init'));
        }, 5000);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') {
            clearTimeout(timer);
            ws.close();
            resolvePromise(msg);
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        });
      });

      assert.equal(wsInit.uiBundleHash, expectedHash);
    } finally {
      await close();
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('preserves auth gate, Vary, and synapse-session while adding Cache-Control and synapse-ui-hash when auth enabled', async () => {
    const expectedHash = computeUiBundleHash(REAL_PUBLIC_ROOT);
    const testDir = mkdtempSync(join(tmpdir(), 'synapse-ui-hash-auth-'));

    const auth = {
      isEnabled: () => true,
      hasPassword: () => true,
      isAuthenticated: (req) => (
        req.headers.cookie?.includes('synapse_session=valid')
          ? { authenticated: true, userId: 'op1', role: 'admin' }
          : { authenticated: false, userId: null }
      ),
      checkRequest: () => ({ authenticated: true, userId: 'op1', role: 'admin' }),
      checkUpgrade: () => ({ authenticated: false }),
      validateSession: (cookie) => ({ authenticated: cookie === 'valid' }),
      getSessionCookie: (req) => (req.headers.cookie?.includes('synapse_session=valid') ? 'valid' : null),
    };

    const { startServer, close } = createApiServer(buildServerDeps({ auth, testDir }));
    try {
      const server = await startServer();
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      // Unauthenticated request must still redirect to /login (A07).
      const unauthRes = await fetch(`${baseUrl}/`, { redirect: 'manual' });
      assert.equal(unauthRes.status, 302);
      assert.equal(unauthRes.headers.get('location'), '/login');

      for (const route of ['/', '/index.html']) {
        const res = await fetch(`${baseUrl}${route}`, {
          headers: { cookie: 'synapse_session=valid' },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
        assert.equal(res.headers.get('vary'), 'Authorization, Cookie');
        const html = await res.text();
        assert.ok(html.includes(`<meta name="synapse-ui-hash" content="${expectedHash}">`));
        assert.ok(html.includes('<meta name="synapse-session" content="true">'));
      }
    } finally {
      await close();
      rmSync(testDir, { recursive: true, force: true });
    }
  });
});
