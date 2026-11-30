/**
 * Compact L1 → L2 consult packets and the upward ownership ladder.
 *
 * Pure: no process spawn, no MCP, no harness imports. Callers persist the
 * task document and the escalation store.
 */

import { randomUUID } from 'node:crypto';

export const TIERS = Object.freeze(['L1', 'L2', 'L3', 'human']);
export const AGENT_TIERS = Object.freeze(['L1', 'L2', 'L3']);
export const BLOCKER_CATEGORIES = Object.freeze([
  'explicit_help',
  'repeated_error',
  'repeated_verification',
  'stalled_timeout',
  'context_wall',
  'budget_wall',
]);

export const FIELD_CAPS = Object.freeze({
  id: 128,
  summary: 600,
  exactErrorOrDiff: 1200,
  filesChecked: 12,
  filePath: 300,
  triedFixes: 5,
  triedFix: 160,
  specificQuestion: 400,
  vaultReadReceipts: 8,
  slug: 120,
  diagnosis: 500,
  recommendedSteps: 5,
  recommendedStep: 200,
  watchOuts: 5,
  watchOut: 160,
});

/** Absolute UTF-8 ceiling. A packet that respects every field cap fits under it. */
export const PACKET_MAX_BYTES = 16384;

const LOCAL_PROVIDERS = new Set(['ollama', 'llama', 'llama-cpp', 'llamacpp', 'local']);
const PACKET_KEYS = new Set([
  'taskId', 'attemptId', 'fromAgent', 'fromTier', 'toTier', 'blockerCategory',
  'summary', 'exactErrorOrDiff', 'filesChecked', 'triedFixes', 'specificQuestion',
  'vaultReadReceipts', 'truncated',
]);
const RESPONSE_KEYS = new Set([
  'diagnosis', 'recommendedSteps', 'watchOuts', 'shouldEscalate', 'confidence',
]);

export class ConsultProtocolError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'ConsultProtocolError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function newEscalationId(prefix) {
  return `${prefix}_${randomUUID()}`;
}

export function nextTier(tier) {
  const index = TIERS.indexOf(tier);
  if (index < 0 || index >= TIERS.length - 1) return null;
  return TIERS[index + 1];
}

export function assertUpwardHop(fromTier, toTier) {
  const expected = nextTier(fromTier);
  if (!expected || expected !== toTier) {
    throw new ConsultProtocolError(
      'DAG_VIOLATION',
      `Escalation must move exactly one tier upward (${fromTier} → ${toTier} is not allowed)`,
      409,
    );
  }
}

export function packetBytes(packet) {
  return Buffer.byteLength(JSON.stringify(packet), 'utf8');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknown(value, allowed, code) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ConsultProtocolError(code, `Unknown field "${key}"`, 400);
    }
  }
}

function requireString(value, field, max, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw new ConsultProtocolError('INVALID_PACKET', `Field "${field}" must be a non-empty string`, 400);
  }
  if (value.length > max) {
    throw new ConsultProtocolError('PACKET_TOO_LARGE', `Field "${field}" exceeds ${max} characters`, 400);
  }
  return value;
}

function requireStringList(value, field, maxItems, maxItem, code = 'INVALID_PACKET') {
  if (!Array.isArray(value)) {
    throw new ConsultProtocolError(code, `Field "${field}" must be an array of strings`, 400);
  }
  if (value.length > maxItems) {
    throw new ConsultProtocolError('PACKET_TOO_LARGE', `Field "${field}" exceeds ${maxItems} entries`, 400);
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      throw new ConsultProtocolError(code, `Field "${field}[${index}]" must be a string`, 400);
    }
    if (item.length > maxItem) {
      throw new ConsultProtocolError('PACKET_TOO_LARGE', `Field "${field}[${index}]" exceeds ${maxItem} characters`, 400);
    }
    return item;
  });
}

/**
 * Validate a compact ConsultPacket. Oversize fields and an oversize
 * serialization both reject with PACKET_TOO_LARGE. `toTier` must be exactly
 * one step above `fromTier` inside L1 → L2 → L3.
 */
export function validateConsultPacket(input, { assignee = null } = {}) {
  if (!isPlainObject(input)) {
    throw new ConsultProtocolError('INVALID_PACKET', 'ConsultPacket must be an object', 400);
  }
  rejectUnknown(input, PACKET_KEYS, 'INVALID_PACKET');
  const packet = {
    taskId: requireString(input.taskId, 'taskId', FIELD_CAPS.id),
    attemptId: requireString(input.attemptId, 'attemptId', FIELD_CAPS.id),
    fromAgent: requireString(input.fromAgent, 'fromAgent', FIELD_CAPS.id),
    fromTier: input.fromTier,
    toTier: input.toTier,
    blockerCategory: input.blockerCategory,
    summary: requireString(input.summary, 'summary', FIELD_CAPS.summary),
    exactErrorOrDiff: requireString(input.exactErrorOrDiff, 'exactErrorOrDiff', FIELD_CAPS.exactErrorOrDiff, { allowEmpty: true }),
    filesChecked: requireStringList(input.filesChecked, 'filesChecked', FIELD_CAPS.filesChecked, FIELD_CAPS.filePath),
    triedFixes: requireStringList(input.triedFixes, 'triedFixes', FIELD_CAPS.triedFixes, FIELD_CAPS.triedFix),
    specificQuestion: requireString(input.specificQuestion, 'specificQuestion', FIELD_CAPS.specificQuestion),
    vaultReadReceipts: [],
    truncated: input.truncated === true,
  };
  if (!AGENT_TIERS.includes(packet.fromTier) || !AGENT_TIERS.includes(packet.toTier)) {
    throw new ConsultProtocolError('INVALID_PACKET', 'Consult tiers must be L1, L2, or L3', 400);
  }
  if (!BLOCKER_CATEGORIES.includes(packet.blockerCategory)) {
    throw new ConsultProtocolError('INVALID_PACKET', `Unknown blockerCategory "${packet.blockerCategory}"`, 400);
  }
  if ('truncated' in input && typeof input.truncated !== 'boolean') {
    throw new ConsultProtocolError('INVALID_PACKET', 'Field "truncated" must be a boolean', 400);
  }
  if (input.vaultReadReceipts !== undefined) {
    if (!Array.isArray(input.vaultReadReceipts)) {
      throw new ConsultProtocolError('INVALID_PACKET', 'Field "vaultReadReceipts" must be an array', 400);
    }
    if (input.vaultReadReceipts.length > FIELD_CAPS.vaultReadReceipts) {
      throw new ConsultProtocolError('PACKET_TOO_LARGE', `Field "vaultReadReceipts" exceeds ${FIELD_CAPS.vaultReadReceipts} entries`, 400);
    }
    packet.vaultReadReceipts = input.vaultReadReceipts.map((receipt, index) => {
      if (!isPlainObject(receipt)) {
        throw new ConsultProtocolError('INVALID_PACKET', `vaultReadReceipts[${index}] must be an object`, 400);
      }
      const slug = requireString(receipt.slug, `vaultReadReceipts[${index}].slug`, FIELD_CAPS.slug);
      if (typeof receipt.score !== 'number' || !Number.isFinite(receipt.score)) {
        throw new ConsultProtocolError('INVALID_PACKET', `vaultReadReceipts[${index}].score must be a finite number`, 400);
      }
      return { slug, score: receipt.score };
    });
  }
  assertUpwardHop(packet.fromTier, packet.toTier);
  if (assignee != null && packet.fromAgent !== assignee) {
    throw new ConsultProtocolError('NOT_ASSIGNEE', 'fromAgent must be the current assignee', 409);
  }
  if (packetBytes(packet) > PACKET_MAX_BYTES) {
    throw new ConsultProtocolError('PACKET_TOO_LARGE', `ConsultPacket exceeds ${PACKET_MAX_BYTES} bytes`, 400);
  }
  return packet;
}

export function validateConsultResponse(input) {
  if (!isPlainObject(input)) {
    throw new ConsultProtocolError('INVALID_RESPONSE', 'ConsultResponse must be an object', 400);
  }
  rejectUnknown(input, RESPONSE_KEYS, 'INVALID_RESPONSE');
  if (typeof input.diagnosis !== 'string') {
    throw new ConsultProtocolError('INVALID_RESPONSE', 'Field "diagnosis" must be a string', 400);
  }
  if (input.diagnosis.length > FIELD_CAPS.diagnosis) {
    throw new ConsultProtocolError('PACKET_TOO_LARGE', `Field "diagnosis" exceeds ${FIELD_CAPS.diagnosis} characters`, 400);
  }
  const recommendedSteps = requireStringList(
    input.recommendedSteps, 'recommendedSteps', FIELD_CAPS.recommendedSteps, FIELD_CAPS.recommendedStep, 'INVALID_RESPONSE',
  );
  const watchOuts = requireStringList(input.watchOuts, 'watchOuts', FIELD_CAPS.watchOuts, FIELD_CAPS.watchOut, 'INVALID_RESPONSE');
  if (typeof input.shouldEscalate !== 'boolean') {
    throw new ConsultProtocolError('INVALID_RESPONSE', 'Field "shouldEscalate" must be a boolean', 400);
  }
  if (typeof input.confidence !== 'number' || !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
    throw new ConsultProtocolError('INVALID_RESPONSE', 'Field "confidence" must be a number from 0 to 1', 400);
  }
  return {
    diagnosis: input.diagnosis,
    recommendedSteps,
    watchOuts,
    shouldEscalate: input.shouldEscalate,
    confidence: input.confidence,
  };
}

function parseMarkerJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function firstMarker(text, patterns) {
  const source = String(text ?? '');
  for (const pattern of patterns) {
    const match = pattern.exec(source);
    if (!match) continue;
    const fields = parseMarkerJson(match[1]);
    if (!fields) continue;
    return { fields, raw: match[0] };
  }
  return null;
}

const CONSULT_PATTERNS = [
  /<<<SYNAPSE_CONSULT>>>([\s\S]*?)<<<END_SYNAPSE_CONSULT>>>/,
  /\[\[SYNAPSE_CONSULT\]\]([\s\S]*?)\[\[(?:\/|END_)SYNAPSE_CONSULT\]\]/,
  /\[\[SYNAPSE_CONSULT\s+(\{[\s\S]*?\})\]\]/,
];
const ESCALATE_PATTERNS = [
  /<<<SYNAPSE_ESCALATE>>>([\s\S]*?)<<<END_SYNAPSE_ESCALATE>>>/,
  /\[\[SYNAPSE_ESCALATE\]\]([\s\S]*?)\[\[(?:\/|END_)SYNAPSE_ESCALATE\]\]/,
  /\[\[SYNAPSE_ESCALATE\s+(\{[\s\S]*?\})\]\]/,
];

/** Pull a consult marker out of agent text. Invalid JSON is not a consult. */
export function extractConsultMarker(text) {
  const found = firstMarker(text, CONSULT_PATTERNS);
  if (!found) return null;
  return { ...found, stripped: stripSynapseMarkers(text) };
}

/** Pull an escalate marker out of agent text. Invalid JSON is not an escalation. */
export function extractEscalateMarker(text) {
  const found = firstMarker(text, ESCALATE_PATTERNS);
  if (!found) return null;
  return { ...found, stripped: stripSynapseMarkers(text) };
}

export function stripSynapseMarkers(text) {
  return String(text ?? '')
    .replace(/<<<SYNAPSE_CONSULT>>>[\s\S]*?<<<END_SYNAPSE_CONSULT>>>/g, '')
    .replace(/<<<SYNAPSE_ESCALATE>>>[\s\S]*?<<<END_SYNAPSE_ESCALATE>>>/g, '')
    .replace(/\[\[SYNAPSE_CONSULT\]\][\s\S]*?\[\[(?:\/|END_)SYNAPSE_CONSULT\]\]/g, '')
    .replace(/\[\[SYNAPSE_ESCALATE\]\][\s\S]*?\[\[(?:\/|END_)SYNAPSE_ESCALATE\]\]/g, '')
    .replace(/\[\[SYNAPSE_CONSULT\s+\{[\s\S]*?\}\]\]/g, '')
    .replace(/\[\[SYNAPSE_ESCALATE\s+\{[\s\S]*?\}\]\]/g, '')
    .trim();
}

/** Lowercase, collapse whitespace, and strip pids, line numbers, and ISO timestamps. */
export function normalizeErrorSignature(error) {
  return String(error ?? '')
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, ' ')
    .replace(/\b(?:pid|process)[:\s=#]*\d+\b/g, ' ')
    .replace(/\bline\s+\d+\b/g, 'line')
    .replace(/:\d+(?::\d+)?\b/g, ':')
    .replace(/\s+/g, ' ')
    .trim();
}

export function pushErrorSignature(existing, error, cap = 8) {
  const signature = normalizeErrorSignature(error);
  const signatures = [...(Array.isArray(existing) ? existing : []), signature].slice(-cap);
  return {
    signature,
    signatures,
    count: signatures.filter(item => item && item === signature).length,
  };
}

/**
 * Automatic stuck / repeated-error classification. Returns a blocker category
 * or null when the ladder should stay quiet.
 */
export function detectBlocker({
  signatures = [],
  signature = null,
  maxRetriesBeforeConsult = 2,
  sameFindingRepeat = false,
  stalled = false,
  contextWall = false,
  budgetWall = false,
  explicit = false,
} = {}) {
  if (explicit) return 'explicit_help';
  if (budgetWall) return 'budget_wall';
  if (contextWall) return 'context_wall';
  if (stalled) return 'stalled_timeout';
  if (sameFindingRepeat) return 'repeated_verification';
  const needle = signature || signatures.at(-1) || '';
  const count = signatures.filter(item => item && item === needle).length;
  if (needle && count >= maxRetriesBeforeConsult) return 'repeated_error';
  return null;
}

function asAgentList(agents) {
  if (!agents) return [];
  if (Array.isArray(agents)) return agents.filter(agent => agent && agent.id);
  return Object.entries(agents)
    .filter(([, agent]) => agent)
    .map(([id, agent]) => ({ ...agent, id: agent.id || id }));
}

function isLocalAgent(agent) {
  if (agent?.local === true || agent?.inference === 'local') return true;
  return LOCAL_PROVIDERS.has(String(agent?.provider || '').toLowerCase());
}

function paceAllows(agent, isPaceAllowed) {
  if (typeof isPaceAllowed !== 'function') return true;
  const result = isPaceAllowed(agent);
  const allowed = typeof result === 'boolean' ? result : result?.allowed !== false;
  if (allowed) return true;
  return isLocalAgent(agent);
}

/**
 * Pick a consultant at `toTier`. Cross-provider agents sort first when
 * `preferCrossProvider` is set. A same-provider consultant is legal only when
 * no cross-provider candidate is pace- and window-legal, and is marked with
 * the watch-out `same_provider`.
 */
export function selectConsultant({
  agents,
  fromAgent,
  fromProvider = null,
  toTier,
  preferCrossProvider = true,
  providerRouteAllowed = null,
  isPaceAllowed = null,
  isPaused = null,
  isCoolingDown = null,
  isCircuitOpen = null,
  tierOf = null,
} = {}) {
  if (!AGENT_TIERS.includes(toTier)) {
    return { consultant: null, code: 'NO_CONSULTANT', watchOuts: [], reason: 'invalid_tier' };
  }
  const resolveTier = typeof tierOf === 'function'
    ? tierOf
    : (agent => agent.escalationTier || 'L1');
  const candidates = asAgentList(agents).filter(agent => {
    if (!agent.id || agent.id === fromAgent) return false;
    if (agent.canConsult === false) return false;
    if (resolveTier(agent) !== toTier) return false;
    const status = agent._status || 'active';
    if (!['active', 'idle'].includes(status)) return false;
    if (agent.paused === true || isPaused?.(agent.id)) return false;
    if (agent.coolingDown === true || isCoolingDown?.(agent)) return false;
    if (agent.circuitOpen === true || isCircuitOpen?.(agent)) return false;
    if (typeof providerRouteAllowed === 'function' && providerRouteAllowed(agent) === false) return false;
    if (!paceAllows(agent, isPaceAllowed)) return false;
    return true;
  });
  if (candidates.length === 0) {
    return { consultant: null, code: 'NO_CONSULTANT', watchOuts: [], reason: 'no_legal_candidate' };
  }
  const byId = (a, b) => String(a.id).localeCompare(String(b.id));
  let pool = candidates;
  const watchOuts = [];
  if (preferCrossProvider) {
    const cross = candidates.filter(agent => agent.provider !== fromProvider);
    if (cross.length > 0) pool = cross;
    else watchOuts.push('same_provider');
  }
  return { consultant: [...pool].sort(byId)[0], code: 'ok', watchOuts, reason: null };
}

export function resolveOwnershipSubject(task, subtaskId = null) {
  const subtasks = Array.isArray(task?.subtasks) ? task.subtasks : [];
  if (subtaskId) {
    const subtask = subtasks.find(item => item.id === subtaskId);
    if (!subtask) {
      throw new ConsultProtocolError('NOT_FOUND', `Subtask "${subtaskId}" not found`, 404);
    }
    return subtask;
  }
  return subtasks.find(item => item.status === 'executing' || item.status === 'claimed')
    || subtasks.find(item => item.assignee)
    || task;
}

// Older records have the exact subject in their attempt lineage.
function recordedSubject(task, record) {
  if (Object.hasOwn(record, 'subtaskId')) {
    return record.subtaskId == null ? task : task.subtasks?.find(item => item.id === record.subtaskId);
  }
  const node = record.attemptLineage?.nodes?.find(item => item.attempts?.some(attempt =>
    attempt.escalationId === record.id || attempt.consultId === record.id));
  if (node?.nodeId === `task:${task.id}`) return task;
  return task.subtasks?.find(item => `subtask:${item.id}` === node?.nodeId);
}

function subjectGeneration(task, subject, escalationId) {
  return {
    subtaskId: subject === task ? null : subject.id,
    escalationId,
    claimToken: subject.claimToken ?? null,
    claimedAt: subject.claimedAt ?? null,
    assignee: subject.assignee ?? null,
    subjectStatus: subject.status,
  };
}

const terminal = new Set(['done', 'completed', 'failed', 'cancelled', 'retired']);

function activeRecordSubject(task, record) {
  const subject = recordedSubject(task, record);
  const escalation = task.escalation;
  if (!subject || terminal.has(task.status) || terminal.has(subject.status) ||
      (escalation?.escalationId ?? escalation?.id) !== (record.escalationId ?? record.id)) return null;
  if (Object.hasOwn(record, 'claimToken') && (subject.claimToken ?? null) !== record.claimToken) return null;
  if (record.subjectStatus && subject.status !== record.subjectStatus &&
      !(record.subjectStatus === 'claimed' && subject.status === 'executing')) return null;
  // Old human holds retained the claim, but did not serialize it in the record.
  if (!Object.hasOwn(record, 'claimToken') && record.toTier === 'human') {
    const started = Date.parse(subject.claimedAt);
    if (!subject.meta?.humanHold || subject.claimToken ||
        (Number.isFinite(started) && started > Date.parse(record.updatedAt))) return null;
  } else if ((subject.claimedAt ?? null) !== (record.claimedAt ?? null) ||
             (subject.assignee ?? null) !== (record.assignee ?? null)) return null;
  return subject;
}

function ensureMeta(subject) {
  if (!isPlainObject(subject.meta)) subject.meta = {};
  return subject.meta;
}

function appendLineage(task, subject, attempt, consult = null) {
  const nodeId = subject === task ? `task:${task.id}` : `subtask:${subject.id}`;
  const lineage = isPlainObject(task.attemptLineage)
    ? task.attemptLineage
    : { nodes: [], consults: [] };
  if (!Array.isArray(lineage.nodes)) lineage.nodes = [];
  if (!Array.isArray(lineage.consults)) lineage.consults = [];
  let node = lineage.nodes.find(item => item.nodeId === nodeId);
  if (!node) {
    node = { nodeId, selectedAttemptId: attempt.attemptId, attempts: [] };
    lineage.nodes.push(node);
  }
  node.attempts.push(attempt);
  node.selectedAttemptId = attempt.attemptId || node.selectedAttemptId;
  if (consult) lineage.consults.push(consult);
  task.attemptLineage = lineage;
  if (subject !== task) ensureMeta(subject).attemptLineage = lineage;
  return lineage;
}

function snapshotOwnership(subject) {
  return { assignee: subject.assignee ?? null, claimedAt: subject.claimedAt ?? null };
}

/**
 * Record a consult without moving ownership. `assignee` and `claimedAt` on
 * the task and the active subtask stay exactly as they were.
 */
export function applyConsultCas(task, {
  packet,
  response = null,
  consultantId = null,
  watchOuts = [],
  policy = {},
  now = new Date().toISOString(),
  subtaskId = null,
  consultId = newEscalationId('consult'),
  failedRun = null,
  park = false,
  continuationLeaseMs = 0,
} = {}) {
  if (!isPlainObject(task)) {
    throw new ConsultProtocolError('NOT_FOUND', 'Task not found', 404);
  }
  if (policy.enabled === false) {
    throw new ConsultProtocolError('POLICY_DISABLED', 'Escalation policy is disabled', 409);
  }
  const maxConsults = policy.maxConsultsPerTask ?? 2;
  const maxHops = policy.maxEscalationHops ?? 2;
  const consultCount = task.consultCount || 0;
  const hops = task.escalationHops || 0;
  if (consultCount >= maxConsults) {
    throw new ConsultProtocolError('CONSULT_BUDGET', `Consult budget of ${maxConsults} is exhausted`, 409);
  }
  if (hops >= maxHops) {
    throw new ConsultProtocolError('HOP_BUDGET', `Escalation hop budget of ${maxHops} is exhausted`, 409);
  }
  const subject = resolveOwnershipSubject(task, subtaskId);
  if (terminal.has(task.status) || terminal.has(subject.status) ||
      (failedRun && !ownsClaim(subject, failedRun))) return { outcome: 'stale', task };
  const before = {
    task: snapshotOwnership(task),
    subject: snapshotOwnership(subject),
    status: subject.status,
  };
  const validated = validateConsultPacket(packet, { assignee: subject.assignee ?? null });
  if (validated.taskId !== task.id) {
    throw new ConsultProtocolError('INVALID_PACKET', 'Consult packet taskId must match the task');
  }
  const validatedResponse = response == null ? null : validateConsultResponse(response);
  const attemptId = validated.attemptId;
  appendLineage(task, subject, {
    attemptId,
    agentId: validated.fromAgent,
    provider: packet.provider || null,
    tier: validated.fromTier,
    status: 'consulted',
    consultId,
  }, {
    id: consultId,
    from: validated.fromTier,
    to: validated.toTier,
    blockerCategory: validated.blockerCategory,
    shouldEscalate: validatedResponse?.shouldEscalate ?? null,
    confidence: validatedResponse?.confidence ?? null,
  });
  task.consultCount = consultCount + 1;
  task.escalation = {
    ...(isPlainObject(task.escalation) ? task.escalation : {}),
    phase: 'consulting',
    id: consultId,
    consultId,
    escalationId: consultId,
    fromTier: validated.fromTier,
    toTier: validated.toTier,
    targetTier: validated.toTier,
    targetAgent: consultantId,
    currentTier: validated.fromTier,
    blockerCategory: validated.blockerCategory,
    createdAt: task.escalation?.createdAt || now,
    updatedAt: now,
  };
  const meta = ensureMeta(subject);
  meta.pendingConsult = {
    id: consultId,
    consultantId,
    packet: validated,
    response: validatedResponse,
    watchOuts: [...watchOuts],
  };
  if (park && subject !== task && subject.claimedUntil) {
    const minimumLease = Date.parse(now) + ((policy.consultTimeoutSec ?? 90) + 5) * 1000 + continuationLeaseMs;
    subject.claimedUntil = new Date(Math.max(Date.parse(subject.claimedUntil) || 0, minimumLease)).toISOString();
  }
  task.updatedAt = now;
  if (subject !== task) subject.updatedAt = now;
  const afterTask = snapshotOwnership(task);
  const afterSubject = snapshotOwnership(subject);
  if (afterTask.assignee !== before.task.assignee || afterTask.claimedAt !== before.task.claimedAt
    || afterSubject.assignee !== before.subject.assignee || afterSubject.claimedAt !== before.subject.claimedAt
    || subject.status !== before.status) {
    throw new ConsultProtocolError('OWNERSHIP_CHANGED', 'Consult must not change assignee, claimedAt, or status', 500);
  }
  return {
    outcome: 'ok',
    task,
    consultId,
    packet: validated,
    response: validatedResponse,
    consultantId,
    watchOuts: [...watchOuts],
    attemptLineage: task.attemptLineage,
    assignee: subject.assignee ?? null,
    claimedAt: subject.claimedAt ?? null,
    subtaskId: subject === task ? null : subject.id,
    record: consultRecord({
      consultId, task, subject, packet: validated, response: validatedResponse, consultantId, watchOuts, now,
    }),
  };
}

function consultRecord({ consultId, task, subject, packet, response, consultantId, watchOuts, now }) {
  return {
    id: consultId,
    projectId: task.project || task.projectId || null,
    taskId: task.id,
    kind: 'consult',
    phase: 'consulting',
    status: 'active',
    fromTier: packet.fromTier,
    toTier: packet.toTier,
    targetAgent: consultantId,
    blockerCategory: packet.blockerCategory,
    consultCount: task.consultCount,
    hopCount: task.escalationHops || 0,
    ...subjectGeneration(task, subject, consultId),
    response,
    watchOuts: [...watchOuts],
    attemptLineage: task.attemptLineage,
    createdAt: now,
    updatedAt: now,
    resolution: null,
  };
}

/** Persist the consultant result only while the recorded owner still holds the work. */
export function applyConsultResult(task, record, { response, error, consultantId, watchOuts = [] }) {
  const subject = activeRecordSubject(task, record);
  const pending = subject?.meta?.pendingConsult;
  if (task.escalation?.phase !== 'consulting' || pending?.id !== record.id) return { outcome: 'stale' };
  const now = new Date().toISOString();
  const validated = response == null ? null : validateConsultResponse(response);
  Object.assign(pending, { response: validated, error, consultantId, watchOuts, completedAt: now });
  const lineage = task.attemptLineage?.consults?.find(item => item.id === record.id);
  if (lineage && validated) {
    Object.assign(lineage, { shouldEscalate: validated.shouldEscalate, confidence: validated.confidence });
  }
  Object.assign(task.escalation, {
    phase: validated ? 'consulted' : 'consult_failed', targetAgent: consultantId, updatedAt: now,
  });
  task.updatedAt = now;
  subject.updatedAt = now;
  return { outcome: 'ok', attemptLineage: task.attemptLineage };
}

function ownsClaim(subject, run) {
  return subject.assignee === run.agentId && ['claimed', 'executing'].includes(subject.status) &&
    (!run.claimedAt || subject.claimedAt === run.claimedAt) &&
    (!run.claimToken || subject.claimToken === run.claimToken);
}

/**
 * Move ownership one tier up. Appends the failed provider (does not clear the
 * list) and writes an attempt-lineage node in the same mutation.
 * A superseded claim returns `{ outcome: 'stale' }` and does not write.
 */
export function applyOwnershipTransfer(task, {
  fromTier,
  toTier,
  fromProvider = null,
  failedRun = null,
  preferredAgentId = null,
  reason = null,
  policy = {},
  now = new Date().toISOString(),
  subtaskId = null,
  escalationId = newEscalationId('esc'),
  blockerCategory = null,
} = {}) {
  if (!isPlainObject(task)) {
    throw new ConsultProtocolError('NOT_FOUND', 'Task not found', 404);
  }
  if (policy.enabled === false) {
    throw new ConsultProtocolError('POLICY_DISABLED', 'Escalation policy is disabled', 409);
  }
  assertUpwardHop(fromTier, toTier);
  const subject = resolveOwnershipSubject(task, subtaskId);
  if (terminal.has(task.status) || terminal.has(subject.status)) return { outcome: 'stale', task };
  if (failedRun?.agentId) {
    if (!ownsClaim(subject, failedRun)) return { outcome: 'stale', task, escalationId: null };
  }
  const hops = task.escalationHops || 0;
  const maxHops = policy.maxEscalationHops ?? 2;
  const humanTerminal = toTier === 'human' && fromTier === 'L3' && policy.escalateToHumanOnL3Block !== false;
  if (hops >= maxHops && !humanTerminal) {
    throw new ConsultProtocolError('HOP_BUDGET', `Escalation hop budget of ${maxHops} is exhausted`, 409);
  }
  const priorAssignee = subject.assignee ?? null;
  const attemptId = subject.meta?.attemptId || task.meta?.attemptId || newEscalationId('att');
  const failedProviders = Array.isArray(subject.failedProviders) ? [...subject.failedProviders] : [];
  if (fromProvider && !failedProviders.includes(fromProvider)) failedProviders.push(fromProvider);
  subject.failedProviders = failedProviders;
  const meta = ensureMeta(subject);
  meta.requiredTier = toTier;
  if (preferredAgentId) meta.preferredAgentId = preferredAgentId;
  else delete meta.preferredAgentId;
  if (toTier === 'human') {
    meta.humanHold = true;
    task.status = 'deferred';
  } else {
    meta.humanHold = false;
    subject.status = 'queued';
    subject.assignee = null;
    delete subject.claimedAt;
    delete subject.claimedBy;
    subject.claimedUntil = null;
    if (subject !== task) {
      task.assignee = null;
      delete task.claimedAt;
    }
    if (task.status === 'deferred') task.status = 'executing';
  }
  task.escalationHops = hops + (toTier === 'human' ? 0 : 1);
  const lineage = appendLineage(task, subject, {
    attemptId,
    agentId: priorAssignee,
    provider: fromProvider,
    tier: fromTier,
    status: 'escalated',
    consultId: null,
    escalationId,
  });
  task.escalation = {
    phase: 'escalated',
    id: escalationId,
    consultId: task.escalation?.consultId || null,
    escalationId,
    fromTier,
    toTier,
    targetTier: toTier,
    targetAgent: preferredAgentId,
    currentTier: toTier,
    blockerCategory,
    reason,
    createdAt: task.escalation?.createdAt || now,
    updatedAt: now,
  };
  task.updatedAt = now;
  if (subject !== task) subject.updatedAt = now;
  return {
    outcome: 'ok',
    task,
    escalationId,
    failedProviders,
    attemptLineage: lineage,
    assignee: subject.assignee ?? null,
    claimedAt: subject.claimedAt ?? null,
    subtaskId: subject === task ? null : subject.id,
    record: {
      id: escalationId,
      projectId: task.project || task.projectId || null,
      taskId: task.id,
      kind: 'escalation',
      phase: 'escalated',
      status: 'active',
      fromTier,
      toTier,
      targetAgent: preferredAgentId,
      blockerCategory,
      consultCount: task.consultCount || 0,
      hopCount: task.escalationHops,
      ...subjectGeneration(task, subject, escalationId),
      failedProviders,
      reason,
      attemptLineage: lineage,
      createdAt: now,
      updatedAt: now,
      resolution: null,
    },
  };
}

export function replayEscalationResolution(resolution, action, targetAgent) {
  const target = typeof targetAgent === 'string' ? targetAgent.trim() || null : targetAgent ?? null;
  if (resolution?.action !== action || (resolution?.targetAgent?.trim?.() || null) !== target) {
    throw new ConsultProtocolError('ESCALATION_ALREADY_RESOLVED', 'Escalation already has a different resolution', 409);
  }
  return resolution;
}

const RESOLUTION_ACTIONS = new Set(['resume', 'reassign', 'fail']);

/** Operator close of a human or active escalation. */
export function applyEscalationResolution(task, {
  action,
  note,
  targetAgent = null,
  record = null,
  now = new Date().toISOString(),
} = {}) {
  if (!isPlainObject(task)) {
    throw new ConsultProtocolError('NOT_FOUND', 'Task not found', 404);
  }
  if (record?.status === 'resolved') {
    return { outcome: 'replayed', task, resolution: replayEscalationResolution(record.resolution, action, targetAgent) };
  }
  const escalation = task.escalation;
  if (record && (escalation?.escalationId ?? escalation?.id) === record.id &&
      escalation?.phase === 'resolved' && escalation.resolution) {
    return { outcome: 'replayed', task, resolution: replayEscalationResolution(escalation.resolution, action, targetAgent) };
  }
  if (record?.status && record.status !== 'active') {
    throw new ConsultProtocolError('STALE_ESCALATION_RESOLUTION', 'The escalation is no longer active', 409);
  }
  if (!RESOLUTION_ACTIONS.has(action)) {
    throw new ConsultProtocolError('INVALID_RESOLUTION', 'action must be resume, reassign, or fail', 400);
  }
  if (typeof note !== 'string' || note.trim() === '') {
    throw new ConsultProtocolError('INVALID_RESOLUTION', 'note is required', 400);
  }
  if (action === 'reassign' && (typeof targetAgent !== 'string' || targetAgent.trim() === '')) {
    throw new ConsultProtocolError('INVALID_RESOLUTION', 'targetAgent is required when action is reassign', 400);
  }
  const subject = record ? activeRecordSubject(task, record) : resolveOwnershipSubject(task);
  if (!subject || terminal.has(task.status) || terminal.has(subject.status)) {
    throw new ConsultProtocolError('STALE_ESCALATION_RESOLUTION', 'The escalation no longer owns the recorded claim', 409);
  }
  targetAgent = typeof targetAgent === 'string' ? targetAgent.trim() || null : null;
  const meta = ensureMeta(subject);
  if (action === 'fail') {
    task.status = 'failed';
    task.completedAt = now;
    for (const subtask of task.subtasks || []) {
      if (subtask.status !== 'done') {
        subtask.status = 'failed';
        subtask.completedAt = subtask.completedAt || now;
        if (!isPlainObject(subtask.meta)) subtask.meta = {};
        subtask.meta.humanHold = false;
      }
    }
    if (!Array.isArray(task.subtasks) || task.subtasks.length === 0) {
      subject.status = 'failed';
    }
  } else {
    task.status = 'executing';
    delete task.completedAt;
    if (subject !== task) {
      subject.status = 'queued';
      subject.assignee = null;
      delete subject.claimedAt;
      delete subject.claimedBy;
      subject.claimedUntil = null;
    }
    meta.humanHold = false;
    if (meta.pendingConsult?.id === record?.id) delete meta.pendingConsult;
    const resumeTier = record?.toTier && record.toTier !== 'human'
      ? record.toTier
      : (record?.fromTier || meta.requiredTier || 'L1');
    if (resumeTier === 'human') meta.requiredTier = record?.fromTier || 'L3';
    else meta.requiredTier = resumeTier;
    if (action === 'reassign') meta.preferredAgentId = targetAgent.trim();
    else delete meta.preferredAgentId;
  }
  task.escalation = {
    ...(isPlainObject(task.escalation) ? task.escalation : {}),
    phase: 'resolved',
    updatedAt: now,
    resolution: { action, note: note.trim(), targetAgent: targetAgent || null, at: now },
  };
  task.updatedAt = now;
  return { outcome: 'ok', task, resolution: task.escalation.resolution, subtaskId: subject === task ? null : subject.id };
}
