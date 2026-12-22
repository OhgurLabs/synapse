// test/unit/gated-template-dag.test.js
// §4 B6: the gates a project template ships actually gate its tasks, end to end
// through the REAL TemplateStore, CampaignManager, TaskManager, the dispatcher's
// seekAndExecute, the strategist's evaluate and the milestone auto-approver
// (agents and the source-tip lookup are the only stand-ins).
//
//   paused     → nothing is dispatched
//   resumed    → the first after-work gate runs its task; once that work is done
//                the gate WAITS for approval and the next stage is not dispatched
//   approved   → the gate completes, the next gate runs
//   evidence   → the Build gate auto-approves on green evidence bound to the tip
//   ship gate  → before-work: its task is never dispatched before the operator
//                approves, and a pause / resume cannot skip that decision
//
// Run: node test/unit/gated-template-dag.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { StateManager } from '../../src/state.js';
import { TaskManager } from '../../src/tasks.js';
import { CampaignManager, INDEPENDENT_REVIEW_ANCHOR } from '../../src/campaigns.js';
import { TemplateStore } from '../../src/project-templates.js';
import { createLifecycleSystem } from '../../src/orchestrator/lifecycle.js';
import { createStrategistSystem } from '../../src/orchestrator/strategist.js';
import { createMilestoneAutoApprover } from '../../src/orchestrator/milestone-auto-approver.js';

process.env.SYNAPSE_LOG_LEVEL = 'error';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(HERE, '..', '..', 'fixtures', 'templates', 'lauren-tan-gated-delivery.synapse-template.json'), 'utf8'));
const PROJECT_ID = 'gated-dag';
const SHA = 'c'.repeat(40);
const digest = (ch) => ch.repeat(64);

function mockAgent(id, role) {
  return { id, name: id, provider: 'claude', role, model: `claude-${id}`, skills: [], async send() { return `${id} finished the work.`; } };
}

function setup(t, { startQueued = false } = {}) {
  const templateDir = mkdtempSync(join(tmpdir(), 'gated-dag-templates-'));
  const root = mkdtempSync(join(tmpdir(), 'gated-dag-data-'));
  t.after(() => { rmSync(templateDir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const store = new TemplateStore(templateDir);
  store.saveTemplate(structuredClone(FIXTURE));
  const stateManager = new StateManager(root).init();
  const campaignManager = new CampaignManager(stateManager);
  const taskManager = new TaskManager(stateManager);
  store.instantiateTemplate('lauren-tan-gated-delivery', { projectId: PROJECT_ID, stateManager, taskManager, campaignManager });
  // No repository behind this project: the campaign branch must not be created, and nothing git
  // related may run during activation.
  stateManager.getProjectRepoConfig = () => ({ mode: 'none' });

  const agents = { builder: mockAgent('builder', 'developer'), reviewer: mockAgent('reviewer', 'developer'), releaser: mockAgent('releaser', 'developer') };
  // One implementing subtask per starter task, exactly as a decomposition would leave behind.
  // ...and the task is in the state the heartbeat's planner leaves it in: planned, awaiting pickup.
  for (const task of taskManager.listTasks(PROJECT_ID)) {
    taskManager.addSubtasks(PROJECT_ID, task.id, [{ text: task.title, role: 'developer', complexity: 'low' }], 'system');
    if (!startQueued) taskManager.updateTaskStatus(PROJECT_ID, task.id, 'executing', 'system', 'planned');
  }

  const messages = [];
  const common = { taskManager, stateManager, campaignManager, agents, addMessage: (...m) => messages.push(m), broadcastToChannel: () => {} };
  const config = {
    tasks: {
      heartbeatIntervalMs: 100000, planningTimeoutMs: 5000, planningMaxTurns: 5, executionMaxTurns: 5,
      executionTimeouts: { claude: 5000 }, maxConcurrentTasks: 3, stuckSubtaskTimeoutMs: 600000,
      audit: { interval: 0, onFailure: false }, review: { maxFixCycles: 0, structuredFindings: false }, daemon: { rePlanInterval: 5 },
    },
    permissions: { enforce: false, auditLog: false },
    git: { autoCommit: false, commitStateFiles: false, synapseRepoDir: root },
    campaigns: { strategistIntervalMs: 60_000, autoApproveOnEvidence: true },
  };
  const lifecycle = createLifecycleSystem({
    ...common,
    withTimeout: (promise) => promise,
    config,
    getAgentResponse: async (_name, agent) => agent.send(),
    isAgentCoolingDown: () => false,
    setAgentCooldown: () => 5,
    RATE_LIMIT_RE: /rate.?limit|too many requests|429/i,
    thinkingAgents: new Set(),
    PROJECT_DIR: root,
    canBypassPermissions: () => true,
    filterByPermission: null,
    hasPermission: () => true,
    auditDispatch: () => {},
    strategistEvaluate: null,
    toolDistributionService: { getToolSummaryForAgent: () => '', getAgentTools: () => [] },
  });
  const strategist = createStrategistSystem({ ...common, withTimeout: (promise) => promise, config, PROJECT_DIR: root });
  const emitted = [];
  const approver = createMilestoneAutoApprover({
    campaignManager, taskManager, stateManager, resolveSourceTip: () => SHA,
    events: { on() {}, async emit(event, data) { emitted.push({ event, data }); } },
  });
  // The same two subscriptions orchestrator.js installs.
  const evaluateGate = (data) => { approver.evaluate(data.projectId, data.campaignId, data.milestoneId).catch(() => {}); };
  campaignManager.setOnEvent((event, data) => {
    emitted.push({ event, data });
    if (event === 'campaign:approval_requested' || event === 'campaign:milestone_evidence_recorded') evaluateGate(data);
  });

  const campaign = () => campaignManager.listCampaigns(PROJECT_ID)[0];
  const gate = (title) => campaign().milestones.find(m => m.title === title);
  const taskOf = (ms) => taskManager.getTask(PROJECT_ID, ms.tasks[0]);
  const subOf = (task) => taskManager.getTask(PROJECT_ID, task.id).subtasks[0];
  /** Which stage's subtask left the queue (the dispatcher's signature). */
  const dispatched = () => campaign().milestones.filter(ms => subOf(taskOf(ms)).status !== 'queued').map(ms => ms.title);
  /** Let one agent pull work, then let what it claimed land. */
  const tick = async (agent) => {
    const pulled = await lifecycle.seekAndExecute(agent);
    for (let i = 0; i < 50 && taskManager.listTasks(PROJECT_ID).some(t => t.subtasks.some(s => s.status === 'claimed' || s.status === 'executing')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return pulled;
  };
  /** The claimed work lands and the task is done, as the heartbeat would report it. */
  const finish = async (ms) => {
    const task = taskOf(ms);
    let sub = subOf(task);
    if (sub.status === 'queued') { await tick('builder'); sub = subOf(task); }
    if (sub.status !== 'done') {
      if (sub.status === 'queued') taskManager.claimSubtask(PROJECT_ID, task.id, sub.id, sub.assignee || 'builder');
      taskManager.updateSubtask(PROJECT_ID, task.id, sub.id, { status: 'done' }, 'builder');
    }
    // The review step the heartbeat runs after execution approves (maxFixCycles 0).
    taskManager.updateTaskStatus(PROJECT_ID, task.id, 'reviewing', 'builder', 'work landed');
    taskManager.updateTaskStatus(PROJECT_ID, task.id, 'done', 'reviewer', 'Review approved');
  };
  const evaluate = () => strategist.strategistEvaluate(PROJECT_ID, campaign().id);
  return { stateManager, campaignManager, taskManager, lifecycle, campaign, gate, taskOf, subOf, dispatched, tick, finish, evaluate, approver, emitted, messages };
}

test('the gate DAG gates its tasks: paused holds everything, resume runs stage 1 only, and each gate waits after its work', async (t) => {
  const fx = setup(t);
  assert.equal(fx.campaign().status, 'paused');
  assert.equal(await fx.tick('builder'), false, 'a paused campaign dispatches nothing');
  assert.deepEqual(fx.dispatched(), []);

  fx.campaignManager.updateCampaignStatus(PROJECT_ID, fx.campaign().id, 'active', 'operator resumed');
  assert.equal(fx.gate('Scope & contract').status, 'active', 'the after-work scope gate runs its task first');
  assert.equal(await fx.tick('builder'), true);
  assert.deepEqual(fx.dispatched(), ['Scope & contract'], 'only stage 1 ran: every later gate is still pending');
  await fx.evaluate();
  assert.equal(fx.gate('Scope & contract').status, 'active', 'the scope gate is not decided before its work is done');

  await fx.finish(fx.gate('Scope & contract'));
  await fx.evaluate();
  const scope = fx.gate('Scope & contract');
  assert.equal(scope.status, 'waiting_approval', 'work done → the gate asks for approval');
  assert.equal(scope.approvalState, 'pending');
  assert.equal(fx.campaign().status, 'awaiting_approval');
  assert.equal(await fx.tick('builder'), false, 'stage 2 is not dispatched while the scope gate waits');
  assert.equal(fx.subOf(fx.taskOf(fx.gate('Build gate'))).status, 'queued');

  fx.campaignManager.approveMilestone(PROJECT_ID, fx.campaign().id, scope.id, 'scope looks right', 'operator');
  await fx.evaluate();
  assert.equal(fx.gate('Scope & contract').status, 'completed');
  assert.equal(fx.gate('Build gate').status, 'active', 'an approved gate completes and the next after-work gate starts');
  assert.equal(await fx.tick('builder'), true);
  assert.deepEqual(fx.dispatched(), ['Scope & contract', 'Build gate']);
});

test('the Build gate auto-approves on evidence bound to the tip once its work is done, then the DAG advances', async (t) => {
  const fx = setup(t);
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, fx.campaign().id, 'active', 'operator resumed');
  for (const title of ['Scope & contract']) {
    await fx.finish(fx.gate(title));
    await fx.evaluate();
    fx.campaignManager.approveMilestone(PROJECT_ID, fx.campaign().id, fx.gate(title).id, 'ok', 'operator');
    await fx.evaluate();
  }
  assert.equal(fx.gate('Build gate').status, 'active');
  await fx.finish(fx.gate('Build gate'));
  await fx.evaluate();
  const build = fx.gate('Build gate');
  assert.equal(build.status, 'waiting_approval', 'the opted-in gate waits for its evidence');
  // The request fired the auto-approver, which held: no evidence yet.
  const held = await (async () => { for (let i = 0; i < 20 && !build.approvalPolicyDecision; i++) await new Promise(r => setImmediate(r)); return fx.gate('Build gate'); })();
  assert.equal(held.approvalPolicyDecision?.code, 'VERDICT_NOT_PASSED');
  assert.equal(held.approvalState, 'pending');

  const record = (anchorId, agentId, freshContext) => fx.campaignManager.recordMilestoneEvidence(PROJECT_ID, fx.campaign().id, build.id, {
    anchorId, outcome: 'passed', finalSha: SHA, agentId, instanceId: `${agentId}/1`, reportSha256: digest('1'), freshContext,
  });
  // A proof the branch is not at holds.
  fx.campaignManager.recordMilestoneEvidence(PROJECT_ID, fx.campaign().id, build.id, {
    anchorId: 'deterministic-verify', outcome: 'passed', finalSha: 'd'.repeat(40), agentId: 'runner', instanceId: 'run-1', reportSha256: digest('1'), freshContext: false,
  });
  record(INDEPENDENT_REVIEW_ANCHOR, 'reviewer', true);
  await new Promise(r => setImmediate(r));
  assert.equal(fx.gate('Build gate').approvalState, 'pending', 'evidence for another tree never approves');
  record('deterministic-verify', 'runner', false);
  await fx.approver.evaluate(PROJECT_ID, fx.campaign().id, build.id);
  assert.equal(fx.gate('Build gate').approvalState, 'approved');
  assert.equal(fx.gate('Build gate').approvalPolicy?.finalSha, SHA);
  assert.equal(fx.gate('Build gate').approverId, 'policy:auto-approval');

  await fx.evaluate();
  assert.equal(fx.gate('Build gate').status, 'completed');
  assert.equal(fx.gate('Deterministic anchor gate').status, 'active');
});

test('the ship gate is before-work: its task never runs before the operator approves, and pause / resume cannot skip it', async (t) => {
  const fx = setup(t);
  const id = fx.campaign().id;
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, id, 'active', 'operator resumed');
  // Walk the DAG to the ship gate: every after-work gate is approved by the operator once its work is done.
  for (const title of ['Scope & contract', 'Build gate', 'Deterministic anchor gate', 'Independent review gate', 'Evidence audit & policy gate']) {
    const ms = fx.gate(title);
    assert.ok(ms, `${title} exists; gates: ${fx.campaign().milestones.map(m => `${m.title}=${m.status}`).join(', ')}`);
    assert.equal(ms.status, 'active', `${title} is running`);
    await fx.finish(ms);
    await fx.evaluate();
    assert.equal(fx.gate(title).status, 'waiting_approval', `${title} waits after its work`);
    fx.campaignManager.approveMilestone(PROJECT_ID, id, fx.gate(title).id, 'ok', 'operator');
    await fx.evaluate();
    assert.equal(fx.gate(title).status, 'completed', `${title} completed on approval`);
  }
  const ship = fx.gate('Ship & post-canary');
  assert.equal(ship.status, 'waiting_approval', 'the merge gate waits BEFORE its work');
  assert.equal(fx.campaign().status, 'awaiting_approval');
  assert.equal(await fx.tick('releaser'), false, 'the ship task is not dispatched');
  assert.equal(fx.subOf(fx.taskOf(ship)).status, 'queued');

  // Pausing and resuming while the merge decision is pending re-asks, it never activates the gate.
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, id, 'paused', 'operator paused');
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, id, 'active', 'operator resumed');
  assert.equal(fx.gate('Ship & post-canary').status, 'waiting_approval', 'resume does not skip the pending merge decision');
  assert.equal(fx.campaign().status, 'awaiting_approval');
  assert.equal(await fx.tick('releaser'), false);

  fx.campaignManager.approveMilestone(PROJECT_ID, id, ship.id, 'merge approved', 'operator');
  assert.equal(fx.gate('Ship & post-canary').status, 'active');
  assert.equal(await fx.tick('releaser'), true, 'approved → the ship task runs');
});

test('pause / resume while a before-work gate is still pending holds it for approval instead of activating it', async (t) => {
  const fx = setup(t);
  const id = fx.campaign().id;
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, id, 'active', 'operator resumed');
  await fx.finish(fx.gate('Scope & contract'));
  await fx.evaluate();
  fx.campaignManager.approveMilestone(PROJECT_ID, id, fx.gate('Scope & contract').id, 'ok', 'operator');
  await fx.evaluate();
  assert.equal(fx.gate('Build gate').status, 'active');
  // A rejected after-work gate goes back to pending; a resume must not run its (already finished)
  // work again as if the gate had been decided.
  await fx.finish(fx.gate('Build gate'));
  await fx.evaluate();
  fx.campaignManager.rejectMilestone(PROJECT_ID, id, fx.gate('Build gate').id, 'redo', 'operator');
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, id, 'paused', 'operator paused');
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, id, 'active', 'operator resumed');
  assert.notEqual(fx.gate('Build gate').status, 'waiting_approval', 'a rejected after-work gate returns to pending and never skips straight to waiting_approval on resume');
  assert.equal(fx.gate('Deterministic anchor gate').status, 'pending', 'a gate blocked by an undecided gate is never activated on resume');
  assert.notEqual(fx.gate('Ship & post-canary').status, 'active');
});

test('B6 (repeated pickups while Stage 1 is active): stages 2-6 never leave queued', async (t) => {
  const fx = setup(t);
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, fx.campaign().id, 'active', 'operator resumed');
  assert.equal(fx.gate('Scope & contract').status, 'active');
  for (let i = 0; i < 7; i++) {
    for (const agent of ['builder', 'reviewer', 'releaser']) {
      await fx.tick(agent);
    }
  }
  assert.deepEqual(fx.dispatched(), ['Scope & contract']);
  for (const title of ['Build gate', 'Deterministic anchor gate', 'Independent review gate', 'Evidence audit & policy gate', 'Ship & post-canary']) {
    const ms = fx.gate(title);
    assert.equal(ms.status, 'pending', `${title} stays pending`);
    assert.equal(fx.subOf(fx.taskOf(ms)).status, 'queued', `${title}'s subtask never leaves queued`);
  }
});

test('B6 (real heartbeatTick from queued): paused holds planning, resume plans/runs Stage 1 only and blocks Ship across 8 rounds', async (t) => {
  const fx = setup(t, { startQueued: true });
  // While paused, heartbeatTick + repeated agent pickups must leave all 6 tasks in queued.
  await fx.lifecycle.heartbeatTick();
  for (const agent of ['builder', 'reviewer', 'releaser']) await fx.tick(agent);
  for (const task of fx.taskManager.listTasks(PROJECT_ID)) {
    assert.equal(task.status, 'queued', `paused campaign never plans ${task.title}`);
    assert.equal(task.subtasks[0].status, 'queued');
  }

  // Resume: Stage 1 (Scope & contract) is active; Stages 2-6 stay pending and queued across 8 rounds.
  fx.campaignManager.updateCampaignStatus(PROJECT_ID, fx.campaign().id, 'active', 'operator resumed');
  for (let round = 0; round < 8; round++) {
    await fx.lifecycle.heartbeatTick();
    for (const agent of ['builder', 'reviewer', 'releaser']) await fx.tick(agent);
  }
  for (const title of ['Build gate', 'Deterministic anchor gate', 'Independent review gate', 'Evidence audit & policy gate', 'Ship & post-canary']) {
    const ms = fx.gate(title);
    const task = fx.taskOf(ms);
    assert.equal(ms.status, 'pending', `${title} remains pending without prior gate approvals`);
    assert.equal(task.status, 'queued', `${title} task never enters planning/executing before its gate`);
    assert.equal(task.subtasks[0].status, 'queued', `${title} subtask never leaves queued`);
  }
});

test('B7: closing an ordinary campaign (retired/completed/failed) lets executing tasks finish and frees the WIP cap', async (t) => {
  for (const closeStatus of ['active', 'retired', 'completed', 'failed']) {
    const root = mkdtempSync(join(tmpdir(), `b7-${closeStatus}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const stateManager = new StateManager(root).init();
    const campaignManager = new CampaignManager(stateManager);
    const taskManager = new TaskManager(stateManager);
    stateManager.createProject('b7', { displayName: 'B7', allocation: 100 });
    stateManager.getProjectRepoConfig = () => ({ mode: 'none' });
    const agents = {
      builder: mockAgent('builder', 'developer'),
      reviewer: mockAgent('reviewer', 'developer'),
      releaser: mockAgent('releaser', 'developer'),
    };
    const campaign = campaignManager.createCampaign('b7', { title: 'Ordinary', description: 'd' });
    const inflight = [];
    for (let i = 0; i < 3; i++) {
      const task = taskManager.createTask('b7', 'general', { title: `Inflight ${i}`, campaignId: campaign.id });
      taskManager.addSubtasks('b7', task.id, [
        { text: 'Part 1', role: 'developer', complexity: 'low' },
        { text: 'Part 2', role: 'developer', complexity: 'low' },
      ], 'system');
      taskManager.updateTaskStatus('b7', task.id, 'executing', 'system', 'planned');
      const s1 = taskManager.getTask('b7', task.id).subtasks[0];
      taskManager.claimSubtask('b7', task.id, s1.id, 'builder');
      for (const s of ['executing', 'done']) taskManager.updateSubtask('b7', task.id, s1.id, { status: s }, 'system');
      inflight.push(task.id);
    }
    if (closeStatus !== 'active') {
      campaignManager.updateCampaignStatus('b7', campaign.id, closeStatus, `closed as ${closeStatus}`);
    }
    const unrelated = taskManager.createTask('b7', 'general', { title: 'Unrelated queued' });
    taskManager.addSubtasks('b7', unrelated.id, [{ text: 'Independent work', role: 'developer', complexity: 'low' }], 'system');

    const config = {
      tasks: {
        heartbeatIntervalMs: 100000, planningTimeoutMs: 5000, planningMaxTurns: 5, executionMaxTurns: 5,
        executionTimeouts: { claude: 5000 }, maxConcurrentTasks: 3, stuckSubtaskTimeoutMs: 600000,
        audit: { interval: 0, onFailure: false }, review: { maxFixCycles: 0, structuredFindings: false }, daemon: { rePlanInterval: 5 },
      },
      permissions: { enforce: false, auditLog: false },
      git: { autoCommit: false, commitStateFiles: false, synapseRepoDir: root },
      campaigns: { strategistIntervalMs: 60_000, autoApproveOnEvidence: true },
    };
    const lifecycle = createLifecycleSystem({
      taskManager, stateManager, campaignManager, agents,
      addMessage: () => {}, broadcastToChannel: () => {},
      withTimeout: (p) => p, config,
      getAgentResponse: async (_n, a) => a.send(),
      isAgentCoolingDown: () => false, setAgentCooldown: () => 5,
      RATE_LIMIT_RE: /rate.?limit|too many requests|429/i,
      thinkingAgents: new Set(), PROJECT_DIR: root,
      canBypassPermissions: () => true, filterByPermission: null, hasPermission: () => true,
      auditDispatch: () => {}, strategistEvaluate: null,
      toolDistributionService: { getToolSummaryForAgent: () => '', getAgentTools: () => [] },
    });

    for (let round = 0; round < 8; round++) {
      await lifecycle.heartbeatTick();
      for (const id of ['builder', 'reviewer', 'releaser']) {
        await lifecycle.seekAndExecute(id);
        for (let w = 0; w < 50 && taskManager.listTasks('b7').some(tk => tk.subtasks.some(s => s.status === 'claimed' || s.status === 'executing')); w++) {
          await new Promise(r => setTimeout(r, 10));
        }
      }
      for (const tk of taskManager.listTasks('b7')) {
        if (tk.status === 'executing' && tk.subtasks.every(s => s.status === 'done')) {
          taskManager.updateTaskStatus('b7', tk.id, 'reviewing', 'builder', 'done');
          taskManager.updateTaskStatus('b7', tk.id, 'done', 'reviewer', 'ok');
        } else if (tk.status === 'planning' && tk.subtasks.length) {
          taskManager.updateTaskStatus('b7', tk.id, 'executing', 'system', 'planned');
        }
      }
    }
    for (const id of inflight) {
      assert.equal(taskManager.getTask('b7', id).status, 'done', `${closeStatus}: inflight ${id} finished`);
    }
    assert.equal(taskManager.getTask('b7', unrelated.id).status, 'done', `${closeStatus}: unrelated task finished once WIP freed`);
  }
});
