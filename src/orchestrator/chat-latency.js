import { randomUUID } from 'node:crypto';
import { isLocalInference } from '../provider-capabilities.js';
import { startSpan, endSpan } from '../tracing.js';
import { createLogger } from '../logger.js';

const log = createLogger('chat-latency');

const samples = [];
const MAX_SAMPLES = 2048;
const WINDOW_MS = 24 * 60 * 60 * 1000;

export function createChatTurn({ projectId, channelId, threadId, agentId, agent, mode, receipt, broadcastToChannel }) {
  const turnId = randomUUID();
  const scope = { projectId, channelId, threadId: threadId || null, agentId, turnId };
  const t0 = receipt?.t0 ?? Date.now();
  const local = isLocalInference(agent);
  const marks = { t0 };
  if (receipt?.t_echo != null) marks.t_echo = receipt.t_echo;
  const attributes = { ...scope, mode, provider: agent.provider || 'unknown',
    model: agent.model || 'unknown', local, chatOnly: true, resumed: false,
    promptChars: 0, ragMs: 0, queueWaitMs: Math.max(0, (receipt?.startedAt ?? Date.now()) - t0) };
  if (receipt?.t_thinking != null) marks.t_thinking = receipt.t_thinking;
  const span = startSpan('chat.turn', attributes);
  let seq = 0;
  let preview = false;
  let finished = false;

  function mark(name, at = Date.now()) {
    if (name === 't_close' || marks[name] == null) marks[name] = at;
  }

  function broadcast(event) {
    try {
      broadcastToChannel(projectId, channelId, event);
      return true;
    } catch (error) {
      log.warn('Chat preview broadcast failed', { projectId, channelId, turnId, error: error.message });
      return false;
    }
  }

  function clearPreview() {
    if (!preview) return;
    preview = false;
    broadcast({ type: 'message_delta_end', ...scope });
  }

  function finish(success = false) {
    if (finished) return;
    finished = true;
    if (!success) clearPreview();
    if (marks.t_reply != null) {
      mark('t_first_token', marks.t_reply);
      attributes.ttftMs = Math.max(0, marks.t_first_token - t0);
      attributes.totalMs = Math.max(0, marks.t_reply - t0);
      samples.push({ projectId, at: marks.t_reply, local, ttftMs: attributes.ttftMs, totalMs: attributes.totalMs });
      if (samples.length > MAX_SAMPLES) samples.shift();
    }
    span.setAttributes({ ...attributes, ...marks });
    endSpan(span, { success });
  }

  return {
    mark,
    attributes,
    finish,
    clearPreview,
    onDelta(delta) {
      if (finished || typeof delta !== 'string' || !delta) return;
      preview = true;
      if (broadcast({ type: 'message_delta', ...scope, delta, seq: ++seq }) && delta.trim()) {
        mark('t_first_token');
      }
    },
    messageMeta: {
      turnId,
      onBroadcast() {
        mark('t_reply');
        finish(true);
      },
    },
  };
}

function percentiles(values) {
  values.sort((a, b) => a - b);
  const at = p => values[Math.ceil(values.length * p) - 1] ?? null;
  return { p50: at(0.5), p95: at(0.95) };
}

export function summarizeChatLatency(projectId, now = Date.now()) {
  const allow = Array.isArray(projectId) ? new Set(projectId) : null;
  const recent = samples.filter(sample => sample.at >= now - WINDOW_MS && (
    allow ? allow.has(sample.projectId) : (!projectId || sample.projectId === projectId)
  ));
  const summarize = local => {
    const group = recent.filter(sample => sample.local === local);
    return {
      count: group.length,
      ttftMs: percentiles(group.map(sample => sample.ttftMs)),
      totalMs: percentiles(group.map(sample => sample.totalMs)),
    };
  };
  return { windowMs: WINDOW_MS, local: summarize(true), cloud: summarize(false) };
}
