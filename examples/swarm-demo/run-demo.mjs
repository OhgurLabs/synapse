#!/usr/bin/env node
/**
 * Synapse Flagship Showcase Demo — "Three Models, One Failing Row + Cross-Ecosystem Swarm"
 *
 * Self-contained, zero-dependency Node 20 ESM script that proves against ANY live Synapse:
 *  1. Seeded deterministic CSV fixture starts with exactly 1 failing row (00:05Z UTC -> PT day).
 *  2. Project-scoped least-privilege API keys enforce RBAC isolation (global config -> 403).
 *  3. Three independent peers coordinate over Streamable HTTP MCP (/mcp/swarm):
 *     - Atomic CAS claim (gen=1) + concurrent claim rejection (SLICE_ALREADY_CLAIMED)
 *     - Atomic handoff (gen=2, hopsUsed=1) + former owner stale-generation fence
 *     - Self-handoff rejection (SELF_HANDOFF_FORBIDDEN)
 *     - Deterministic patch verification (4/4 rows pass, 0 failures)
 *     - Atomic hop-budget exhaustion (HOP_BUDGET_EXHAUSTED) without stranding the slice
 *     - Terminal slice completion with verification receipt + clean teardown
 *
 * Usage:
 *   SYNAPSE_URL=http://localhost:8080 SYNAPSE_TOKEN=<operator-token> node examples/swarm-demo/run-demo.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseCsv, bucketDayBuggy, bucketDayFixed, verifyOrders } from './parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.SYNAPSE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const OP_TOKEN = process.env.SYNAPSE_TOKEN || '';

if (!OP_TOKEN) {
  console.error('Error: set SYNAPSE_TOKEN (operator Bearer token) before running this demo.');
  process.exit(1);
}

async function httpJson(method, path, { body = null, token = OP_TOKEN, headers = {} } = {}) {
  const hdrs = { Authorization: `Bearer ${token}`, ...headers };
  let payload;
  if (body !== null) {
    hdrs['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers: hdrs, body: payload });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, headers: res.headers, data: parsed };
}

async function mcpCall(token, sid, name, args, id) {
  const hdrs = sid ? { 'Mcp-Session-Id': sid } : {};
  const res = await httpJson('POST', '/mcp/swarm', {
    token,
    headers: hdrs,
    body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
  });
  const text = res.data?.result?.content?.[0]?.text || '';
  const isError = Boolean(res.data?.result?.isError);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, isError, text, json };
}

async function mcpInit(token) {
  const r = await httpJson('POST', '/mcp/swarm', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  });
  assert.equal(r.status, 200, `MCP initialize failed: ${r.status}`);
  const sid = r.headers.get('mcp-session-id');
  assert.ok(sid, 'Expected Mcp-Session-Id header');
  const notif = await httpJson('POST', '/mcp/swarm', {
    token,
    headers: { 'Mcp-Session-Id': sid },
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  assert.equal(notif.status, 202, 'Expected 202 for notifications/initialized');
  return sid;
}

const rows = parseCsv(readFileSync(join(__dirname, 'fixture-orders.csv'), 'utf8'));
const before = verifyOrders(rows, bucketDayBuggy, 'America/Los_Angeles');
assert.equal(before.failures.length, 1, 'Fixture must start with exactly 1 failing row');
console.log(`[1/7] Baseline fixture red: ${before.passed}/${before.total} passed, failing row = ${before.failures[0].order_id} (${before.failures[0].timestamp_utc}: got ${before.failures[0].actual}, expected ${before.failures[0].expected})`);

const projectId = `swarm-demo-${Date.now()}`;
const createdKeyIds = [];
let swarmId = null;

try {
  // Create isolated temporary project
  const proj = await httpJson('POST', '/api/projects', {
    body: { id: projectId, displayName: 'Synapse Swarm Showcase Demo', allocation: 0, agents: null },
  });
  assert.ok(proj.status === 200 || proj.status === 201, `Create project failed: ${proj.status}`);

  // Mint 3 project-scoped reviewer keys representing 3 independent harnesses/ecosystems
  const peers = {};
  for (const name of ['peer-alpha', 'peer-beta', 'peer-gamma']) {
    const kr = await httpJson('POST', '/api/keys', {
      body: { name, role: 'reviewer', scopedProjectId: projectId },
    });
    assert.ok(kr.status === 200 || kr.status === 201, `Create key ${name} failed: ${kr.status}`);
    const keyId = kr.data.id || kr.data.keyId || kr.data.record?.id;
    const token = typeof kr.data.key === 'string' ? kr.data.key : kr.data.token;
    createdKeyIds.push(keyId);
    const sid = await mcpInit(token);
    peers[name] = { token, sid };
  }

  // Verify least-privilege project scope
  const globalDeny = await httpJson('GET', '/api/config/swarm', { token: peers['peer-alpha'].token });
  assert.equal(globalDeny.status, 403, 'Scoped peer must be denied global swarm config');
  console.log('[2/7] Scoped RBAC verified: 3 peer keys minted (global config -> 403, /mcp/swarm -> 200)');

  // Open Swarm with maxHops = 2
  const sw = await httpJson('POST', `/api/projects/${projectId}/swarms`, {
    body: {
      goal: 'Diagnose and fix ord_1003 timezone bucketing defect with independent review',
      roster: [],
      externalPeers: ['peer-alpha', 'peer-beta', 'peer-gamma'],
      maxHops: 2,
      slices: [
        { id: 'fix-tz-bucket', title: 'Fix America/Los_Angeles day bucketing', files: ['examples/swarm-demo/parser.mjs'] },
      ],
    },
  });
  assert.equal(sw.status, 201, `Create swarm failed: ${sw.status} ${JSON.stringify(sw.data)}`);
  swarmId = sw.data.id;
  console.log(`[3/7] Swarm created: ${swarmId} (maxHops=2, externalPeers=peer-alpha,peer-beta,peer-gamma)`);

  // Peer Alpha claims gen 0 -> 1; Peer Beta racing gets rejected
  const c1 = await mcpCall(peers['peer-alpha'].token, peers['peer-alpha'].sid, 'swarm.claim', {
    swarmId, sliceId: 'fix-tz-bucket', expectedGeneration: 0, opId: 'demo-claim-1',
  }, 10);
  assert.equal(c1.isError, false);
  assert.equal(c1.json.generation, 1);

  const cRace = await mcpCall(peers['peer-beta'].token, peers['peer-beta'].sid, 'swarm.claim', {
    swarmId, sliceId: 'fix-tz-bucket', expectedGeneration: 0, opId: 'demo-claim-race',
  }, 11);
  assert.equal(cRace.isError, true, 'Concurrent claim by peer-beta must fail');
  console.log(`[4/7] CAS ownership proven: peer-alpha claimed gen=1; peer-beta race rejected (${cRace.text.slice(0, 72)})`);

  // Peer Alpha hands off to Peer Beta (gen 1 -> 2, hopsUsed = 1); then stale Alpha write is fenced!
  const ho1 = await mcpCall(peers['peer-alpha'].token, peers['peer-alpha'].sid, 'swarm.handoff', {
    swarmId, sliceId: 'fix-tz-bucket', toAgent: 'peer-beta', expectedGeneration: 1,
    summary: 'Root cause: bucketDayBuggy slices UTC prefix; switch to Intl.DateTimeFormat en-CA',
    opId: 'demo-ho-1',
  }, 12);
  assert.equal(ho1.isError, false);
  assert.equal(ho1.json.generation, 2);
  assert.equal(ho1.json.hopsUsed, 1);

  const staleComplete = await mcpCall(peers['peer-alpha'].token, peers['peer-alpha'].sid, 'swarm.complete', {
    swarmId, sliceId: 'fix-tz-bucket', expectedGeneration: 1, summary: 'stale write',
  }, 13);
  assert.equal(staleComplete.isError, true, 'Stale former owner must be fenced');

  const selfHo = await mcpCall(peers['peer-beta'].token, peers['peer-beta'].sid, 'swarm.handoff', {
    swarmId, sliceId: 'fix-tz-bucket', toAgent: 'peer-beta', expectedGeneration: 2,
  }, 14);
  assert.equal(selfHo.isError, true, 'Self-handoff must be rejected');
  console.log('[5/7] Fencing + anti-self-handoff proven: stale gen=1 rejected; self-handoff rejected');

  // Peer Beta verifies fixed implementation (4/4 pass) & hands off to Peer Gamma (hopsUsed = 2 / 2)
  const after = verifyOrders(rows, bucketDayFixed, 'America/Los_Angeles');
  assert.equal(after.failures.length, 0, 'Fixed bucketer must pass all rows');

  const ho2 = await mcpCall(peers['peer-beta'].token, peers['peer-beta'].sid, 'swarm.handoff', {
    swarmId, sliceId: 'fix-tz-bucket', toAgent: 'peer-gamma', expectedGeneration: 2,
    summary: `Patched with Intl.DateTimeFormat; deterministic verification ${after.passed}/${after.total} PASS`,
    opId: 'demo-ho-2',
  }, 15);
  assert.equal(ho2.isError, false);
  assert.equal(ho2.json.generation, 3);
  assert.equal(ho2.json.hopsRemaining, 0);

  // Hop budget is now 0 — a 3rd handoff fails closed WITHOUT stranding the slice
  const hopExhausted = await mcpCall(peers['peer-gamma'].token, peers['peer-gamma'].sid, 'swarm.handoff', {
    swarmId, sliceId: 'fix-tz-bucket', toAgent: 'peer-alpha', expectedGeneration: 3,
  }, 16);
  assert.equal(hopExhausted.isError, true, 'Hop exhaustion must fail closed');
  const stCheck = await mcpCall(peers['peer-gamma'].token, peers['peer-gamma'].sid, 'swarm.status', { swarmId }, 17);
  assert.equal(stCheck.json.slices[0].owner, 'peer-gamma', 'Slice must remain owned by peer-gamma after hop exhaustion');
  console.log('[6/7] Hop-budget exhaustion proven: 3rd hop failed closed (0 remaining), slice safely held by peer-gamma');

  // Peer Gamma completes slice (gen 3 -> 4) with verification receipt
  const done = await mcpCall(peers['peer-gamma'].token, peers['peer-gamma'].sid, 'swarm.complete', {
    swarmId, sliceId: 'fix-tz-bucket', expectedGeneration: 3,
    summary: 'Independent review passed; 4/4 CSV rows match America/Los_Angeles contract',
    verification: `verifyOrders(bucketDayFixed) => ${after.passed}/${after.total} PASS (ord_1003=2026-12-01)`,
    opId: 'demo-complete-1',
  }, 18);
  assert.equal(done.isError, false);
  assert.equal(done.json.state, 'completed');
  assert.equal(done.json.generation, 4);

  const board = await httpJson('GET', `/api/swarms/${swarmId}/board?since=0`);
  console.log(`[7/7] Swarm completed (${board.data.messages.length} signed board entries):`);
  for (const m of board.data.messages) {
    console.log(`      seq=${m.seq} [${m.kind}] ${m.actor}: ${m.text}`);
  }
  console.log('\nDEMO_RESULT: PASS (0 failing rows, all CAS/fencing/hop-budget/RBAC invariants verified)');
} finally {
  if (swarmId) {
    await httpJson('POST', `/api/swarms/${swarmId}/close`, {
      body: { status: 'completed', summary: 'Showcase demo complete' },
    }).catch(() => {});
  }
  for (const kid of createdKeyIds) {
    await httpJson('DELETE', `/api/keys/${kid}`).catch(() => {});
  }
  await httpJson('DELETE', `/api/projects/${projectId}`).catch(() => {});
}
