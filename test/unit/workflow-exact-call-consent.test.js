// Exact-call consent at the workflow governance gates (task / http / action / shell).
// With enforcement on, an approved proposal whose cwd, argv, env or target changed while it was
// under review dispatches nothing; an unchanged authorized call dispatches exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowManager, createWorkflowLoop } from '../../src/workflows.js';
import { createMemoryConsumeStore } from '../../src/exact-call-consent.js';

process.env.SYNAPSE_LOG_LEVEL = 'error';

const PROJECT = 'wf-exact-call';

class Bus {
  constructor() { this.handlers = new Map(); }
  on(event, fn) { this.handlers.set(event, [...(this.handlers.get(event) || []), fn]); }
  off(event, fn) { this.handlers.set(event, (this.handlers.get(event) || []).filter(h => h !== fn)); }
  emit(event, data) { for (const fn of [...(this.handlers.get(event) || [])]) fn(data); }
}

const until = async (condition, message, timeoutMs = 5000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${message}`);
    await new Promise(r => setTimeout(r, 10));
  }
};

/**
 * One isolated workflow loop. `dispatched` counts real dispatches: tasks created, shell/action
 * events emitted, HTTP requests received.
 */
function harness(t, { exactCall, governanceApprovalTimeoutMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-exact-call-'));
  const baseDir = join(dir, 'proj');
  mkdirSync(join(baseDir, 'src'), { recursive: true });
  mkdirSync(join(baseDir, '.synapse'), { recursive: true });
  const project = { projectId: PROJECT, projectDir: baseDir };
  const stateManager = {
    _filePath: (p, f) => join(dir, p, f),
    getProject: () => project,
    listProjects: () => [{ id: PROJECT }],
  };
  const bus = new Bus();
  const governance = {
    proposals: [],
    decision: { status: 'approved', approvedBy: 'operator-alice' },
    createProposal: (projectId, data) => {
      const proposal = { id: `gov_${governance.proposals.length + 1}`, projectId, ...data, status: 'pending' };
      governance.proposals.push(proposal);
      return { id: proposal.id, proposal };
    },
    waitForGovernanceApproval: () => new Promise(r => { governance.resolve = r; }),
  };
  const counters = { task: 0, shell: 0, action: 0, http: 0 };
  const dispatched = () => counters.task + counters.shell + counters.action + counters.http;
  const createdTasks = [];
  const recorded = { blocked: [], rejected: [], consumed: [] };
  let clock = () => Date.now();
  const exactCallDeps = exactCall ? { ...exactCall, now: () => clock() } : null;

  const workflowManager = new WorkflowManager(stateManager);
  const loop = createWorkflowLoop({
    workflowManager, stateManager, governanceManager: governance, events: bus,
    taskManager: { createTask: (_projectId, task) => { counters.task++; createdTasks.push(task); return { id: `task_${counters.task}` }; } },
    addMessage: () => {}, broadcastToChannel: () => {}, queueTurn: () => {}, handleUserMessage: () => {},
    config: { workflows: { checkIntervalMs: 999999, ...(governanceApprovalTimeoutMs ? { governanceApprovalTimeoutMs } : {}) } },
    credentialVault: null,
    guardedFetchOptions: { allowPrivateRanges: true },
    ...(exactCallDeps ? { exactCallConsent: exactCallDeps } : {}),
  });
  bus.on('workflow:dangerous_command_blocked', d => recorded.blocked.push(d));
  bus.on('workflow:node:dangerous_command_rejected', d => recorded.rejected.push(d));
  bus.on('workflow:node:exact_call_consumed', d => recorded.consumed.push(d));
  bus.on('workflow:shell', () => counters.shell++);
  bus.on('workflow:action', () => counters.action++);

  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    workflowManager, bus, governance, project, counters, dispatched, recorded, baseDir, createdTasks,
    setClock: (fn) => { clock = fn; },
    loopTick: () => loop.tick(),
    start: (node) => {
      const wf = workflowManager.createWorkflow(PROJECT, { title: 'Gate', nodes: [{ id: 'n1', ...node }] });
      const run = workflowManager.startRun(PROJECT, wf.id);
      return { wf, run, tick: loop.tick() };
    },
    nodeState: (run) => workflowManager.getRun(PROJECT, run.id).nodeStates.n1,
    /** Wait until the node is parked under governance review, then run `whileWaiting`. */
    async parked(when) {
      await until(() => recorded.blocked.length > 0 || governance.proposals.length > 0, 'governance proposal');
      await when();
    },
    approve: (overrides = {}) => bus.emit('governance:proposal_approved', { projectId: PROJECT, proposalId: governance.proposals.at(-1).id, approvedBy: 'operator-alice', ...overrides }),
    /** The manager path (http nodes): deliver the governance decision. */
    decide: (decision) => governance.resolve(decision),
    reject: () => bus.emit('governance:proposal_rejected', { projectId: PROJECT, proposalId: governance.proposals.at(-1).id }),
    mutateNode: (wf, mutate) => workflowManager._withCAS(PROJECT, data => { mutate(data.workflows.find(w => w.id === wf.id).nodes[0]); }),
  };
}

const SHELL = { type: 'shell', config: { command: 'rm -rf /var/lib/app', args: ['--verbose'] } };
const ENFORCED = {};

test('matching, unchanged authorized call → the consent is consumed and the command dispatches ONCE', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => {});
  fx.approve();
  fx.approve(); // duplicate delivery of the same approval while resolving
  await tick;
  assert.equal(fx.dispatched(), 1, 'exactly one dispatch');
  assert.equal(fx.nodeState(run).status, 'completed');
  assert.equal(fx.recorded.consumed.length, 1);
  assert.equal(fx.recorded.consumed[0].operatorId, 'operator-alice');
  assert.equal(fx.recorded.rejected.length, 0);
  // Replaying the same approval after the dispatch spawns nothing further.
  fx.approve();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(fx.dispatched(), 1, 'a replayed approval dispatches nothing');
});

test('valid proposalId but argv changed while under review → 0 spawns (EXACT_CALL_HASH_MISMATCH)', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { wf, tick, run } = fx.start(SHELL);
  await fx.parked(() => fx.mutateNode(wf, node => { node.config.args = ['--verbose', '--purge']; }));
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.nodeState(run).status, 'failed');
  assert.match(fx.nodeState(run).error, /EXACT_CALL_HASH_MISMATCH/);
  assert.equal(fx.recorded.rejected[0].consentCode, 'EXACT_CALL_HASH_MISMATCH');
  assert.equal(fx.recorded.consumed.length, 0);
});

test('valid proposalId but cwd changed while under review → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => { fx.project.projectDir = join(fx.baseDir, '..', 'elsewhere'); });
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.recorded.rejected[0]?.consentCode, 'EXACT_CALL_HASH_MISMATCH');
  assert.equal(fx.nodeState(run).status, 'failed');
});

test('valid proposalId but environment changed while under review → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  t.after(() => { delete process.env.SYNAPSE_EXACT_CALL_PROBE; });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => { process.env.SYNAPSE_EXACT_CALL_PROBE = 'rotated-after-review'; });
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.recorded.rejected[0]?.consentCode, 'EXACT_CALL_HASH_MISMATCH');
  assert.equal(fx.nodeState(run).status, 'failed');
});

test('valid proposalId but target changed while under review → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { wf, tick, run } = fx.start(SHELL);
  await fx.parked(() => fx.mutateNode(wf, node => { node.type = 'exec'; }));
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.recorded.rejected[0]?.consentCode, 'EXACT_CALL_HASH_MISMATCH');
  assert.equal(fx.nodeState(run).status, 'failed');
});

test('a changed command (executable digest / observed call) → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { wf, tick, run } = fx.start(SHELL);
  await fx.parked(() => fx.mutateNode(wf, node => { node.config.command = 'rm -rf /etc'; }));
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.recorded.rejected[0]?.consentCode, 'EXACT_CALL_HASH_MISMATCH');
  assert.equal(fx.nodeState(run).status, 'failed');
});

test('expired consent → rejected, 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: { ...ENFORCED, consentTtlMs: 60_000 } });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => { fx.setClock(() => Date.now() + 60_001); });
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.recorded.rejected[0]?.consentCode, 'CONSENT_EXPIRED');
  assert.match(fx.nodeState(run).error, /CONSENT_EXPIRED/);
});

test('rejection → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => {});
  fx.reject();
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.nodeState(run).status, 'failed');
  assert.equal(fx.recorded.consumed.length, 0);
});

test('approval timeout → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED, governanceApprovalTimeoutMs: 40 });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => {});
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.nodeState(run).status, 'failed');
  assert.match(fx.nodeState(run).error, /blocked by governance or timed out/);
});

test('an approval with no operator of record is denied under enforcement → 0 spawns', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => {});
  fx.approve({ approvedBy: undefined, operatorId: undefined, userId: undefined });
  await tick;
  assert.equal(fx.dispatched(), 0);
  assert.equal(fx.nodeState(run).status, 'failed');
  assert.equal(fx.recorded.consumed.length, 0);
});

test('enforcement off keeps the legacy path: a bare approval still dispatches', async (t) => {
  const fx = harness(t);
  const { tick, run } = fx.start(SHELL);
  await fx.parked(() => {});
  fx.approve();
  await tick;
  assert.equal(fx.dispatched(), 1);
  assert.equal(fx.nodeState(run).status, 'completed');
  assert.equal(fx.recorded.consumed.length, 0);
});

test('task node: unchanged approved call creates exactly one task; a changed description creates none', async (t) => {
  const ok = harness(t, { exactCall: ENFORCED });
  const a = ok.start({ type: 'task', config: { title: 'Wipe', description: 'DROP TABLE users' } });
  await ok.parked(() => {});
  ok.approve();
  await a.tick;
  assert.equal(ok.counters.task, 1);
  assert.notEqual(ok.nodeState(a.run).status, 'failed', 'an approved task node proceeds to wait on its task');

  const drifted = harness(t, { exactCall: ENFORCED });
  const b = drifted.start({ type: 'task', config: { title: 'Wipe', description: 'DROP TABLE users' } });
  await drifted.parked(() => drifted.mutateNode(b.wf, node => { node.config.description = 'DROP TABLE users; DROP TABLE orders'; }));
  drifted.approve();
  await b.tick;
  assert.equal(drifted.counters.task, 0, '0 tasks spawned after drift');
  assert.equal(drifted.nodeState(b.run).status, 'failed');
});

test('action node: unchanged approved call dispatches once; a changed payload dispatches nothing', async (t) => {
  const ok = harness(t, { exactCall: ENFORCED });
  const a = ok.start({ type: 'action', config: { action: 'rm -rf /data', payload: { confirm: true } } });
  await ok.parked(() => {});
  ok.approve();
  await a.tick;
  assert.equal(ok.counters.action, 1);

  const drifted = harness(t, { exactCall: ENFORCED });
  const b = drifted.start({ type: 'action', config: { action: 'rm -rf /data', payload: { confirm: true } } });
  await drifted.parked(() => drifted.mutateNode(b.wf, node => { node.config.payload = { confirm: true, all: true }; }));
  drifted.approve();
  await b.tick;
  assert.equal(drifted.counters.action, 0);
  assert.equal(drifted.nodeState(b.run).status, 'failed');
});

test('http node (manager path): unchanged approved call makes one request; a changed URL makes none', async (t) => {
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
  await new Promise(r => server.listen(0, 'localhost', r));
  t.after(() => new Promise(r => server.close(r)));
  const url = `http://localhost:${server.address().port}/admin`;
  const node = { type: 'http', config: { url, method: 'POST', body: 'DROP TABLE users' } };

  const ok = harness(t, { exactCall: ENFORCED });
  const a = ok.start(node);
  await ok.parked(() => {});
  ok.decide({ status: 'approved', approvedBy: 'operator-alice' });
  await a.tick;
  assert.equal(hits, 1, 'one request for the unchanged authorized call');
  assert.equal(ok.recorded.consumed.length, 1);

  const drifted = harness(t, { exactCall: ENFORCED });
  const b = drifted.start(node);
  await drifted.parked(() => drifted.mutateNode(b.wf, n => { n.config.url = `${url}/other`; }));
  drifted.decide({ status: 'approved', approvedBy: 'operator-alice' });
  await b.tick;
  assert.equal(hits, 1, '0 additional requests after drift');
  assert.equal(drifted.nodeState(b.run).status, 'failed');
  assert.equal(drifted.recorded.rejected[0]?.consentCode, 'EXACT_CALL_HASH_MISMATCH');

  const anonymous = harness(t, { exactCall: ENFORCED });
  const c = anonymous.start(node);
  await anonymous.parked(() => {});
  anonymous.decide({ status: 'approved' });
  await c.tick;
  assert.equal(hits, 1, '0 requests for an approval without an operator');
  assert.equal(anonymous.recorded.rejected[0]?.consentCode, 'CONSENT_MISSING_OPERATOR');
});

test('the consume store is shared per loop: a second identical run needs its own approval', async (t) => {
  const consumeStore = createMemoryConsumeStore();
  const fx = harness(t, { exactCall: { ...ENFORCED, consumeStore } });
  const first = fx.start(SHELL);
  await fx.parked(() => {});
  fx.approve();
  await first.tick;
  assert.equal(fx.dispatched(), 1);
  // A second run of the same workflow raises a NEW proposal (new subject) and parks again.
  const run2 = fx.workflowManager.startRun(PROJECT, first.wf.id);
  const secondTick = fx.loopTick();
  await until(() => fx.governance.proposals.length > 1, 'second governance proposal');
  assert.notEqual(fx.governance.proposals[1].id, fx.governance.proposals[0].id, 'the earlier approval does not carry over');
  assert.equal(fx.dispatched(), 1, 'nothing dispatched before the second review resolves');
  fx.reject();
  await secondTick.catch(() => {});
  assert.equal(fx.dispatched(), 1);
  assert.equal(fx.workflowManager.getRun(PROJECT, run2.id).nodeStates.n1.status, 'failed');
});

// ─── P0 #1: a decision that arrives after the attempt ended decides nothing ───────────────────
// All four gates × {node timeout, run cancellation}: the approval handler stays registered after
// the attempt ends, so a late approval MUST consume nothing, dispatch nothing, and leave the
// terminal state exactly as the timeout / cancellation left it.
const GATES = {
  task: { type: 'task', config: { title: 'Wipe', description: 'DROP TABLE users' } },
  http: { type: 'http', config: { url: 'http://localhost:9/admin', method: 'POST', body: 'DROP TABLE users' } },
  action: { type: 'action', config: { action: 'rm -rf /data', payload: { confirm: true } } },
  shell: SHELL,
};
const settled = (ms = 60) => new Promise(r => setTimeout(r, ms));

// Round 3: the same guarantees hold for a RETRY attempt (attemptNo > 0). The earlier matrix only
// covered attempt 0; on retry a late approval used to fall through to the post-success block.
const RETRY = { max_retries: 1, backoff_ms: 5, timeoutMs: 40 };

for (const [gate, node] of Object.entries(GATES)) {
  test(`late approval after cancellation of a RETRY attempt (${gate}) → cancelled stays cancelled, retryCount numeric`, async (t) => {
    const fx = harness(t, { exactCall: ENFORCED });
    const { tick, run } = fx.start({ ...node, config: { ...node.config, ...RETRY } });
    // Attempt 1 times out; attempt 2 parks under its own proposal.
    await until(() => fx.governance.proposals.length > 1, 'second governance proposal');
    assert.equal(fx.nodeState(run).retryCount, 1, 'the retry count after the first timeout');
    assert.equal(typeof fx.nodeState(run).retryCount, 'number', 'retryCount must stay a number during a retry');
    fx.workflowManager.cancelRun(PROJECT, run.id);
    const cancelledNode = fx.nodeState(run).status; // cancelRun leaves the executing node as it was
    assert.equal(fx.workflowManager.getRun(PROJECT, run.id).status, 'cancelled');
    assert.notEqual(cancelledNode, 'completed');

    if (gate === 'http') fx.decide({ status: 'approved', approvedBy: 'operator-alice' });
    else fx.approve();
    await tick;
    await settled();

    const finalRun = fx.workflowManager.getRun(PROJECT, run.id);
    assert.equal(finalRun.status, 'cancelled', 'the late approval completed a cancelled run');
    assert.equal(finalRun.nodeStates.n1.status, cancelledNode, "the late approval completed a cancelled node");
    assert.equal(typeof finalRun.nodeStates.n1.retryCount, 'number');
    assert.equal(fx.dispatched(), 0, 'a late approval dispatched');
    assert.equal(fx.recorded.consumed.length, 0, 'a late approval consumed the consent');

    // Settle the superseded first attempt's review as well: it decides nothing, and its approval
    // timer must not outlive the test.
    fx.bus.emit('governance:proposal_approved', { projectId: PROJECT, proposalId: fx.governance.proposals[0].id, approvedBy: 'operator-alice' });
    await settled();
    assert.equal(fx.dispatched(), 0, 'the superseded attempt dispatched');
  });
}

test('an approved call that drifted under review on a RETRY attempt (http) → denied, failed stays failed, 0 requests', async (t) => {
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.writeHead(200); res.end('ok'); });
  await new Promise(r => server.listen(0, 'localhost', r));
  t.after(() => new Promise(r => server.close(r)));
  const node = { ...GATES.http, config: { ...GATES.http.config, ...RETRY, url: `http://localhost:${server.address().port}/admin` } };
  const fx = harness(t, { exactCall: ENFORCED });
  const { tick, run } = fx.start(node);
  await until(() => fx.governance.proposals.length > 1, 'second governance proposal');
  assert.equal(typeof fx.nodeState(run).retryCount, 'number');
  fx.mutateNode({ id: run.workflowId }, n => { n.config.url = `${n.config.url}/other`; });
  fx.decide({ status: 'approved', approvedBy: 'operator-alice' });
  await tick;
  await settled();

  const finalRun = fx.workflowManager.getRun(PROJECT, run.id);
  assert.equal(hits, 0, '0 requests after drift');
  assert.equal(fx.recorded.rejected.length, 1, 'exactly one denial announced');
  assert.equal(fx.recorded.consumed.length, 0);
  assert.equal(finalRun.status, 'failed', 'the denial was overwritten by the retry\'s success write');
  assert.equal(finalRun.nodeStates.n1.status, 'failed');
  assert.equal(typeof finalRun.nodeStates.n1.retryCount, 'number');
});

for (const [gate, node] of Object.entries(GATES)) {
  for (const ending of ['node timeout', 'cancellation']) {
    test(`late approval after ${ending} (${gate}) → 0 consumption, 0 dispatches, terminal state unchanged`, async (t) => {
      const fx = harness(t, { exactCall: ENFORCED });
      const { tick, run } = fx.start({ ...node, config: { ...node.config, timeoutMs: 40 } });
      await fx.parked(() => {});
      if (ending === 'node timeout') await tick; // the attempt ends by the clock
      else fx.workflowManager.cancelRun(PROJECT, run.id);
      const before = JSON.stringify({ run: fx.workflowManager.getRun(PROJECT, run.id), rejected: fx.recorded.rejected.length });
      const endedRun = fx.workflowManager.getRun(PROJECT, run.id).status;
      assert.notEqual(endedRun, 'running', `${ending} did not end the run`);

      // The decision arrives after the attempt already ended (http nodes take the manager decision).
      if (gate === 'http') fx.decide({ status: 'approved', approvedBy: 'operator-alice' });
      else fx.approve();
      await tick;
      await settled();

      assert.equal(fx.dispatched(), 0, 'a late approval dispatched');
      assert.equal(fx.recorded.consumed.length, 0, 'a late approval consumed the consent');
      assert.equal(JSON.stringify({ run: fx.workflowManager.getRun(PROJECT, run.id), rejected: fx.recorded.rejected.length }), before,
        'the late approval changed the terminal state');
    });
  }
}

test('a late approval for a superseded attempt dispatches nothing; the retry\'s own approval dispatches once', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const { tick, run } = fx.start({ ...SHELL, config: { ...SHELL.config, timeoutMs: 200, max_retries: 1, backoff_ms: 5 } });
  // Attempt 1 times out, attempt 2 parks under a NEW proposal.
  await until(() => fx.governance.proposals.length > 1, 'second governance proposal');
  assert.equal(fx.governance.proposals.length, 2);
  fx.bus.emit('governance:proposal_approved', { projectId: PROJECT, proposalId: fx.governance.proposals[0].id, approvedBy: 'operator-alice' });
  await settled();
  assert.equal(fx.dispatched(), 0, 'the first attempt\'s approval dispatched');
  assert.equal(fx.recorded.consumed.length, 0, 'the first attempt\'s approval consumed a consent');

  fx.approve(); // attempt 2's own review
  await tick;
  assert.equal(fx.dispatched(), 1);
  assert.equal(fx.recorded.consumed.length, 1);
  assert.equal(fx.nodeState(run).status, 'completed');
});

// ─── P0 #5: the proposal and the dispatch share ONE exact call ──────────────────────────────
test('the complete call (task criteria and channel) is frozen BEFORE the proposal is published and carries its hash', async (t) => {
  const fx = harness(t, { exactCall: ENFORCED });
  const a = fx.start({ type: 'task', config: { title: 'Wipe', description: 'DROP TABLE users', doneCriteria: 'all rows gone', channel: 'ops' } });
  await fx.parked(() => {});
  const proposal = fx.governance.proposals[0];
  assert.equal(typeof proposal.exactCall?.exactCallHash, 'string', 'the proposal was published without the frozen call hash');
  assert.deepEqual(proposal.exactCall.descriptor.args, ['Wipe', 'DROP TABLE users', 'all rows gone', 'ops'], 'criteria and channel are part of the reviewed call');
  fx.approve();
  await a.tick;
  assert.equal(fx.createdTasks.length, 1);
  assert.equal(fx.createdTasks[0].doneCriteria, 'all rows gone', 'dispatched exactly the reviewed values');
  assert.equal(fx.createdTasks[0].channel, 'ops');
  assert.equal(fx.recorded.consumed[0].exactCallHash, proposal.exactCall.exactCallHash, 'the consumed consent is the reviewed call');

  const drifted = harness(t, { exactCall: ENFORCED });
  const b = drifted.start({ type: 'task', config: { title: 'Wipe', description: 'DROP TABLE users', doneCriteria: 'all rows gone' } });
  await drifted.parked(() => drifted.mutateNode(b.wf, node => { node.config.doneCriteria = 'all rows gone; also drop orders'; }));
  drifted.approve();
  await b.tick;
  assert.equal(drifted.counters.task, 0, '0 tasks spawned after the criteria changed under review');
  assert.equal(drifted.nodeState(b.run).status, 'failed');

  const rechanneled = harness(t, { exactCall: ENFORCED });
  const c = rechanneled.start({ type: 'task', config: { title: 'Wipe', description: 'DROP TABLE users', channel: 'ops' } });
  await rechanneled.parked(() => rechanneled.mutateNode(c.wf, node => { node.config.channel = 'general'; }));
  rechanneled.approve();
  await c.tick;
  assert.equal(rechanneled.counters.task, 0, '0 tasks spawned after the channel changed under review');
});

test('a bodyless GET reaches review (absence of a body is explicit) and dispatches once; a drift denial is announced once', async (t) => {
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
  await new Promise(r => server.listen(0, 'localhost', r));
  t.after(() => new Promise(r => server.close(r)));
  const node = { type: 'http', config: { url: `http://localhost:${server.address().port}/admin`, method: 'GET', headers: { 'X-Query': 'DROP TABLE users' } } };

  const ok = harness(t, { exactCall: ENFORCED });
  const a = ok.start(node);
  await ok.parked(() => {});
  assert.equal(ok.governance.proposals[0].exactCall.descriptor.args.length, 2, 'a bodyless call carries url + headers only');
  ok.decide({ status: 'approved', approvedBy: 'operator-alice' });
  await a.tick;
  assert.equal(hits, 1, 'the gated GET failed before review could complete');
  assert.equal(ok.recorded.consumed.length, 1);

  const drifted = harness(t, { exactCall: ENFORCED });
  const b = drifted.start({ ...node, config: { ...node.config, method: 'POST', body: 'DROP TABLE users' } });
  await drifted.parked(() => drifted.mutateNode(b.wf, n => { n.config.url = `${n.config.url}/other`; }));
  drifted.decide({ status: 'approved', approvedBy: 'operator-alice' });
  await b.tick;
  assert.equal(hits, 1, '0 additional requests after drift');
  assert.equal(drifted.recorded.rejected.length, 1, 'exactly one rejection event per denial');
});
