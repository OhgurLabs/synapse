/**
 * Dedicated Streamable HTTP MCP Server for Cross-Ecosystem Swarms (/mcp/swarm).
 *
 * Mounted alongside /mcp in api.js so agents connect to a lean 7-tool Swarm
 * surface without touching pinned mcp-server.js.
 *
 * Hardened per Sol 6.2 & GLM 5.4 cross-audit:
 *  - Explicit swarmId required on all mutating calls (no silent swarm drift)
 *  - Project scope & ACL authorized BEFORE active-swarm lookup (zero existence leak)
 *  - Bounded sessions with TTL sweep + session validation on notifications/initialized
 *  - JSON-RPC 2.0 envelope checks, -32700 parse errors, HTTP 202 for notifications, ping -> {}
 */

import { randomUUID } from 'node:crypto';
import { SwarmError } from './swarm-service.js';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_SESSIONS = 512;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export const SWARM_MCP_TOOLS = [
  {
    name: 'swarm.create',
    description: 'Create a coordinated cross-ecosystem swarm on a Synapse project with slices, roster, hop budget, or a reusable graph template',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project ID (optional when credential is project-scoped)' },
        goal: { type: 'string', description: 'Swarm objective' },
        roster: { type: 'array', items: { type: 'string' }, description: 'Allowed internal agent IDs (defaults to project roster)' },
        externalPeers: { type: 'array', items: { type: 'string' }, description: 'Optional external MCP peer principal allowlist' },
        maxHops: { type: 'integer', description: 'Shared cross-agent hop budget' },
        template: { type: 'string', description: 'Built-in graph template id (diagnostic-dag or build-verify-dag). Used when slices is omitted or empty.' },
        slices: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Upstream slice IDs that must be completed before claim' },
              visibility: { type: 'string', enum: ['board', 'blind'], description: 'board (default) or blind write-only while claimed' },
              stage: { description: 'Pipeline stage label (string or integer)' },
              roleType: { type: 'string', description: 'Short role label' },
              quorumFrom: { type: 'array', items: { type: 'string' }, description: 'Upstream ballot slice IDs; merged into dependsOn' },
              quorumThreshold: { type: 'integer', description: 'Positive integer <= quorumFrom.length. Default ceil(n/2)' },
            },
          },
        },
      },
      required: ['goal'],
    },
  },
  {
    name: 'swarm.status',
    description: 'Check active cross-ecosystem Synapse swarm goal, roster, slice owners, fencing generations, and latest board seq. Call before editing shared files.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Swarm ID (optional: auto-resolves active swarm for authorized projectId)' },
        projectId: { type: 'string', description: 'Project ID for auto-resolving active swarm' },
      },
    },
  },
  {
    name: 'swarm.read',
    description: 'Delta-read messages from the Synapse swarm board since sequence number `since` (oldest first).',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Swarm ID (optional when active swarm exists for authorized project)' },
        projectId: { type: 'string', description: 'Project ID' },
        since: { type: 'integer', description: 'Last seen seq (default 0)' },
        limit: { type: 'integer', description: 'Max messages (default 50)' },
      },
    },
  },
  {
    name: 'swarm.post',
    description: 'Post a signed update or @mention request to the Synapse swarm board to coordinate with cross-ecosystem peer agents.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Explicit Swarm ID (required for mutations)' },
        text: { type: 'string', description: 'Message content (use @agentId to notify peers)' },
        mentions: { type: 'array', items: { type: 'string' }, description: 'Optional explicit peer IDs to notify' },
        sliceId: { type: 'string', description: 'Optional related slice ID' },
        speaker: { type: 'string', description: 'Optional display label (operator only)' },
      },
      required: ['swarmId', 'text'],
    },
  },
  {
    name: 'swarm.claim',
    description: 'Atomically claim or renew a swarm work slice using CAS fencing generation + lease TTL so peer agents never collide on the same files.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Explicit Swarm ID' },
        sliceId: { type: 'string', description: 'Slice ID to claim' },
        expectedGeneration: { type: 'integer', description: 'Expected slice fencing generation (0 for unclaimed; required for renewal)' },
        leaseSec: { type: 'integer', description: 'Optional lease duration in seconds (30-7200)' },
        opId: { type: 'string', description: 'Idempotent operation ID' },
      },
      required: ['swarmId', 'sliceId'],
    },
  },
  {
    name: 'swarm.handoff',
    description: 'Atomically hand off an owned swarm slice to another cross-ecosystem peer (no self-handoff; requires current fencing generation).',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Explicit Swarm ID' },
        sliceId: { type: 'string', description: 'Slice ID' },
        toAgent: { type: 'string', description: 'Recipient peer/agent ID in swarm ACL' },
        expectedGeneration: { type: 'integer', description: 'Current fencing generation' },
        summary: { type: 'string', description: 'Handoff context/summary' },
        artifactRef: { type: 'string', description: 'Optional branch/commit/file reference' },
        opId: { type: 'string', description: 'Idempotent operation ID' },
      },
      required: ['swarmId', 'sliceId', 'toAgent', 'expectedGeneration'],
    },
  },
  {
    name: 'swarm.complete',
    description: 'Atomically mark an owned swarm slice as completed (terminal state; requires current fencing generation). Optional verdict is stored immutably and tallied by downstream quorum gates.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Explicit Swarm ID' },
        sliceId: { type: 'string', description: 'Slice ID' },
        expectedGeneration: { type: 'integer', description: 'Current fencing generation' },
        summary: { type: 'string', description: 'Completion summary' },
        verification: { type: 'string', description: 'Test/verification receipt' },
        artifactRef: { type: 'string', description: 'Optional branch/commit/file reference' },
        opId: { type: 'string', description: 'Idempotent operation ID' },
        verdict: { type: 'string', description: 'Optional immutable ballot verdict (trimmed, max 128 characters)' },
      },
      required: ['swarmId', 'sliceId', 'expectedGeneration'],
    },
  },
];

export function createSwarmMcpHandler({ swarmService }) {
  const sessions = new Map();

  function sweepSessions() {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [k, v] of sessions.entries()) {
      if (v.lastActivity < cutoff) sessions.delete(k);
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (!oldestKey) break;
      sessions.delete(oldestKey);
    }
  }

  function resolveReadSwarmId(args, svcIdentity) {
    if (args?.swarmId) return args.swarmId;
    const pid = args?.projectId || args?.project || svcIdentity.scopedProjectId || null;
    if (!pid) throw new SwarmError('swarmId or projectId is required', { status: 400, code: 'SWARM_ID_REQUIRED' });
    const active = swarmService.getActiveSwarmForProject(svcIdentity, pid);
    if (!active) throw new SwarmError(`No active swarm found for project "${pid}"`, { status: 404, code: 'NO_ACTIVE_SWARM' });
    return active.id;
  }

  function requireExplicitSwarmId(args) {
    const sid = typeof args?.swarmId === 'string' ? args.swarmId.trim() : '';
    if (!sid) {
      throw new SwarmError('Explicit swarmId is required for mutating swarm tools', { status: 400, code: 'SWARM_ID_REQUIRED' });
    }
    return sid;
  }

  function callTool(name, args, svcIdentity) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new SwarmError('Tool arguments must be a JSON object', { status: 400, code: 'INVALID_ARGS' });
    }
    if (name === 'swarm.create') {
      const pid = args.projectId || args.project || svcIdentity.scopedProjectId;
      if (!pid) throw new SwarmError('projectId is required', { status: 400, code: 'PROJECT_ID_REQUIRED' });
      return swarmService.createSwarm(svcIdentity, pid, args);
    }
    if (name === 'swarm.status') {
      if (!args.swarmId && (args.projectId || args.project || svcIdentity.scopedProjectId)) {
        const pid = args.projectId || args.project || svcIdentity.scopedProjectId;
        const active = swarmService.getActiveSwarmForProject(svcIdentity, pid);
        return active ? swarmService.getSwarmStatus(svcIdentity, active.id) : { projectId: pid, activeSwarm: null };
      }
      return swarmService.getSwarmStatus(svcIdentity, resolveReadSwarmId(args, svcIdentity));
    }
    if (name === 'swarm.read') {
      return swarmService.readBoard(svcIdentity, resolveReadSwarmId(args, svcIdentity), { since: args.since, limit: args.limit });
    }
    if (name === 'swarm.post') {
      return swarmService.postBoard(svcIdentity, requireExplicitSwarmId(args), args);
    }
    if (name === 'swarm.claim') {
      return swarmService.claimSlice(svcIdentity, requireExplicitSwarmId(args), args.sliceId, args);
    }
    if (name === 'swarm.handoff') {
      return swarmService.handoffSlice(svcIdentity, requireExplicitSwarmId(args), args.sliceId, args);
    }
    if (name === 'swarm.complete') {
      return swarmService.completeSlice(svcIdentity, requireExplicitSwarmId(args), args.sliceId, {
        ...args,
        verdict: args.verdict,
      });
    }
    throw new SwarmError(`Unknown swarm MCP tool: ${name}`, { status: 404, code: 'UNKNOWN_TOOL' });
  }

  function sendJson(res, status, obj, extraHeaders = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(obj));
  }

  function validateSession(sid, svcIdentity) {
    if (!sid) return null;
    const s = sessions.get(sid);
    if (!s || Date.now() - s.lastActivity > SESSION_TTL_MS) {
      sessions.delete(sid);
      return { status: 404, code: -32001, message: 'Session expired or not found' };
    }
    if (
      s.principalId !== svcIdentity.principalId
      || s.role !== svcIdentity.role
      || s.scopedProjectId !== (svcIdentity.scopedProjectId || null)
    ) {
      return { status: 403, code: -32003, message: 'Session identity mismatch' };
    }
    s.lastActivity = Date.now();
    return null;
  }

  function handleJsonRpc(payload, svcIdentity, reqHeaders, res) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    }
    const { jsonrpc, id, method, params = {} } = payload;
    const hasId = id !== undefined;
    if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return sendJson(res, 400, { jsonrpc: '2.0', id: hasId ? id : null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } });
    }

    if (method === 'initialize') {
      sweepSessions();
      const existingSid = reqHeaders?.['mcp-session-id'] || reqHeaders?.['Mcp-Session-Id'];
      let sid = existingSid && !validateSession(existingSid, svcIdentity) ? existingSid : randomUUID();
      sessions.set(sid, {
        principalId: svcIdentity.principalId,
        role: svcIdentity.role,
        scopedProjectId: svcIdentity.scopedProjectId || null,
        lastActivity: Date.now(),
      });
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: hasId ? id : null,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'synapse-swarm', version: '0.1.0-beta.25' },
        },
      }, { 'Mcp-Session-Id': sid });
    }

    const sid = reqHeaders?.['mcp-session-id'] || reqHeaders?.['Mcp-Session-Id'];
    const sessErr = validateSession(sid, svcIdentity);
    if (sessErr) {
      return sendJson(res, sessErr.status, {
        jsonrpc: '2.0',
        id: hasId ? id : null,
        error: { code: sessErr.code, message: sessErr.message },
      });
    }

    if (!hasId || method === 'notifications/initialized' || method.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'ping') {
      return sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: SWARM_MCP_TOOLS } });
    }

    if (method === 'tools/call') {
      if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
        return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: tool name required' } });
      }
      try {
        const out = callTool(params.name, params.arguments || {}, svcIdentity);
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] },
        });
      } catch (err) {
        if (err instanceof SwarmError && err.code === 'UNKNOWN_TOOL') {
          return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: err.message } });
        }
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `${params.name} error: ${err.message}` }], isError: true },
        });
      }
    }

    return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }

  function handleRawBody(rawBody, svcIdentity, reqHeaders, res) {
    let parsed;
    try {
      parsed = JSON.parse(rawBody || '');
    } catch {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    return handleJsonRpc(parsed, svcIdentity, reqHeaders, res);
  }

  return { handleJsonRpc, handleRawBody, callTool, tools: SWARM_MCP_TOOLS };
}
