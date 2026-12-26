// response-parsers.js — Strategy library for extracting response text + sessionId
// from CLI output. Maintainer-shipped, closed library referenced by
// descriptor.responseSource.
//
// Each function takes a ctx ({ stdout, stderr }) + descriptor params and
// returns { text, sessionId?, error? }. The runner combines this with the
// token-reader output to produce the final ResponseObject.

import { StringDecoder } from 'node:string_decoder';

// ─── Utility: dotted-path access ────────────────────────────────────────────
function getPath(obj, path) {
  if (!obj || !path) return undefined;
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

// ─── Strategy 1: stdout-text (plain text) ───────────────────────────────────
function parseStdoutText(ctx /*, desc */) {
  const stdout = (ctx.stdout || '').trim();
  return { text: stdout, sessionId: null, error: null };
}

// ─── Strategy 2: stdout-text-regex (text with line filtering) ───────────────
function parseStdoutTextRegex(ctx, desc) {
  let stdout = ctx.stdout || '';
  const cleanLines = desc.responseCleanLines || [];
  if (cleanLines.length > 0) {
    const lines = stdout.split('\n');
    const filtered = lines.filter((line) =>
      !cleanLines.some((needle) => line.includes(needle))
    );
    stdout = filtered.join('\n');
  }
  return { text: stdout.trim(), sessionId: null, error: null };
}

// ─── Strategy 3: stdout-json (single JSON object response, grok-style) ─────
// stdout is one JSON object. Pulls text from descriptor.responseTextField
// (default 'text') and sessionId from descriptor.continuation.sessionIdSource.
function parseStdoutJson(ctx, desc) {
  const stdout = (ctx.stdout || '').trim();
  if (!stdout) return { text: '', sessionId: null, error: null };
  let parsed;
  try { parsed = JSON.parse(stdout); } catch (e) {
    return { text: stdout, sessionId: null, error: null };
  }
  const textField = desc.responseTextField || 'text';
  const text = getPath(parsed, textField);

  // Session ID extraction
  let sessionId = null;
  const sidSrc = desc.continuation && desc.continuation.sessionIdSource;
  if (sidSrc && sidSrc.type === 'stdout-json' && sidSrc.field) {
    sessionId = getPath(parsed, sidSrc.field);
  }

  // Top-level error or non-terminal stopReason — surface a useful signal.
  // Grok exits 1 with stopReason='Cancelled' when it hits --max-turns; that
  // shows up here as text='' + no error. The bespoke 4 classes never had this
  // case because they all used different parsers. Without this enrichment,
  // synapse logs "empty response from grok" — useless for the operator. With
  // it, operators see "stopReason=Cancelled" and can raise max-turns or
  // adjust the prompt.
  const textStr = typeof text === 'string' ? text : '';
  let error = null;
  if (parsed.error) {
    error = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error));
  } else if (parsed.stopReason && parsed.stopReason !== 'EndTurn' && !textStr) {
    error = `stopReason=${parsed.stopReason}`;
  }

  return {
    text: textStr,
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    error,
  };
}

// ─── Strategy 4: stdout-ndjson (codex-style event log) ──────────────────────
// Each line is a JSON event. The "agent_message" or "item.completed/agent_message"
// event carries the text. The runner only needs the final text, accumulated
// across events of the right type. Schema:
//   { eventType: 'item.completed', textPath: 'item.text', itemTypeField: 'item.type', itemTypeValue: 'agent_message' }
function parseStdoutNdjson(ctx, desc) {
  const stdout = ctx.stdout || '';
  const cfg = (desc.responseParserConfig && desc.responseParserConfig.ndjson) || {};
  const eventType = cfg.eventType || 'item.completed';
  const itemTypeField = cfg.itemTypeField || 'item.type';
  const itemTypeValue = cfg.itemTypeValue || 'agent_message';
  const textPath = cfg.textPath || 'item.text';

  let lastText = '';
  let sessionId = null;
  let error = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt) continue;
    if (evt.type === 'thread.started' && typeof evt.thread_id === 'string') sessionId = evt.thread_id;
    if (evt.type === eventType) {
      const itType = getPath(evt, itemTypeField);
      if (itType === itemTypeValue) {
        const t = getPath(evt, textPath);
        if (typeof t === 'string' && t.length > 0) lastText = t;
      }
    }
    if (evt.type === 'error' || evt.error) {
      const eMsg = evt.error?.message || evt.error || evt.message || null;
      if (eMsg) error = String(eMsg);
    }
  }
  return { text: lastText, sessionId, error };
}

// ─── Strategy 5b: stdout-text-marker (aider-style structured-text output) ─
// stdout is plain text with structural markers like:
//   ...banner...
//   ► **THINKING**
//   ...inner thought...
//   ► **ANSWER**
//   <the actual answer the operator wants>
//   Tokens: N sent, M received.
//
// Extract the text BETWEEN startMarker and endMarker (or to end-of-string
// if endMarker is null). cleanLines (line-substring filtering) optionally
// further trims noise inside the extracted block.
//
// Descriptor fields:
//   responseSource: 'stdout-text-marker'
//   responseStartMarker: '► **ANSWER**'   (required — substring that marks block start)
//   responseEndMarker:   'Tokens:'         (optional — substring that marks block end)
//   responseCleanLines:  [...]             (optional — line-substring filter for inside)
function parseStdoutTextMarker(ctx, desc) {
  const stdout = ctx.stdout || '';
  const startMarker = desc.responseStartMarker;
  const endMarker = desc.responseEndMarker; // optional
  if (!startMarker) return { text: stdout.trim(), sessionId: null, error: null };

  const startIdx = stdout.indexOf(startMarker);
  if (startIdx === -1) {
    // start marker not found — fall back to whole stdout (don't lose data)
    return { text: stdout.trim(), sessionId: null, error: null };
  }
  let blockStart = startIdx + startMarker.length;
  let blockEnd = stdout.length;
  if (endMarker) {
    const endIdx = stdout.indexOf(endMarker, blockStart);
    if (endIdx !== -1) blockEnd = endIdx;
  }
  let block = stdout.slice(blockStart, blockEnd);

  // Optional line-level cleanup inside the extracted block
  const cleanLines = desc.responseCleanLines || [];
  if (cleanLines.length > 0) {
    const lines = block.split('\n');
    block = lines.filter((line) =>
      !cleanLines.some((needle) => line.includes(needle))
    ).join('\n');
  }
  return { text: block.trim(), sessionId: null, error: null };
}

// ─── Strategy 6: stdout-event-stream (opencode-style events) ───────────────
// Accumulates `text` events' `part.text` field. Surfaces `error` events.
// Pulls tokens from `step_finish` events (handled separately by token-reader).
function parseStdoutEventStream(ctx /*, desc */) {
  const stdout = ctx.stdout || '';
  let text = '';
  let error = null;
  let sessionId = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt || !evt.type) continue;
    if (evt.type === 'text') {
      const t = evt.part?.text;
      if (typeof t === 'string') text += t;
      if (!sessionId && evt.sessionID) sessionId = evt.sessionID;
    } else if (evt.type === 'error') {
      const eMsg = evt.error?.data?.message || evt.error?.name || null;
      if (eMsg) error = String(eMsg);
    } else if (evt.type === 'step_start' && evt.sessionID && !sessionId) {
      sessionId = evt.sessionID;
    }
  }
  return { text, sessionId, error };
}

// ─── Strategy 7: stdout-omp-json (oh-my-pi --mode json NDJSON) ──────────────
// omp v18+ emits newline-delimited JSON events (`session`, `message_end`,
// `turn_end`, `agent_end`). Each `message_end` / `turn_end` carries an assistant
// `message` with `content` blocks (`thinking`, `toolCall`, `text`) plus
// `stopReason` / `errorMessage`.
// Pre-loop CLI failures (unknown model, unauthenticated) exit 1 with plain text
// and zero JSON events — never mistake raw non-JSON error text for a reply.
function parseStdoutOmpJson(ctx /*, desc */) {
  const stdout = ctx.stdout || '';
  let lastText = '';
  let currentTurnDelta = '';
  let lastDeltaText = '';
  let sessionId = null;
  let error = null;
  let sawEvent = false;

  const extractAssistantMessage = (msg) => {
    if (!msg || msg.role !== 'assistant') return;
    if (Array.isArray(msg.content)) {
      const joined = msg.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
      if (joined.length > 0) lastText = joined;
    }
    const mErr = msg.errorMessage || msg.error?.message || (typeof msg.error === 'string' ? msg.error : null);
    if (mErr) error = String(mErr);
    else if (msg.stopReason === 'error' && !error) error = 'omp stopReason=error';
  };

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt || typeof evt.type !== 'string') continue;
    sawEvent = true;
    if (evt.type === 'session' && typeof evt.id === 'string') {
      sessionId = evt.id;
    } else if (evt.type === 'turn_start') {
      if (currentTurnDelta.length > 0) lastDeltaText = currentTurnDelta;
      currentTurnDelta = '';
    } else if (
      evt.type === 'message_update' &&
      evt.assistantMessageEvent?.type === 'text_delta' &&
      typeof evt.assistantMessageEvent.delta === 'string' &&
      (!evt.message || evt.message.role === 'assistant')
    ) {
      currentTurnDelta += evt.assistantMessageEvent.delta;
    } else if (evt.type === 'message_end') {
      extractAssistantMessage(evt.message);
    } else if (evt.type === 'turn_end') {
      if (currentTurnDelta.length > 0) lastDeltaText = currentTurnDelta;
      currentTurnDelta = '';
      extractAssistantMessage(evt.message);
    } else if (evt.type === 'agent_end' && Array.isArray(evt.messages)) {
      for (const m of evt.messages) extractAssistantMessage(m);
    } else if (evt.type === 'error' || evt.error) {
      const eMsg = evt.error?.message || evt.message || (typeof evt.error === 'string' ? evt.error : null);
      if (eMsg) error = String(eMsg);
    }
  }

  if (!sawEvent) {
    const rawErr = ((ctx.stderr || '').trim() || stdout.trim()) || null;
    return { text: '', sessionId: null, error: rawErr, sawEvent: false };
  }
  const stderrTrimmed = (ctx.stderr || '').trim();
  let stderrWarning = null;
  if (!lastText && !error && stderrTrimmed) {
    if (ctx.exitCode === 0) {
      stderrWarning = stderrTrimmed;
    } else {
      error = stderrTrimmed;
    }
  }
  const finalText = lastText || (error ? '' : (currentTurnDelta || lastDeltaText));

  return {
    text: finalText,
    sessionId,
    error,
    sawEvent: true,
    ...(stderrWarning ? { stderrWarning } : {}),
  };
}

function parseClaudeEvents({ stdout = '' }) {
  let text = '';
  let error = null;
  let sessionId = null;
  for (const row of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(row); } catch { continue; }
    if (event?.type !== 'result') continue;
    sessionId = event.session_id || null;
    if (event.is_error || event.subtype !== 'success') {
      error = (Array.isArray(event.errors) && event.errors.join('\n')) || event.result || event.subtype || 'Claude turn failed';
    } else if (typeof event.result === 'string') {
      text = event.result;
    }
  }
  return { text, sessionId, error };
}

// ─── Strategy 8: stdout-grok-stream (grok --output-format streaming-json) ──
// NDJSON events. Concatenate event.data for every {type:'text'} event where
// data is a string; sessionId from the trailing {type:'end'} event
// (event.sessionId || event.session_id); error from {type:'error'} events
// (event.message || event.error). When zero text/end events parse — e.g. the
// CLI emitted its non-streaming single JSON object or plain text — fall back
// cleanly to the stdout-json / stdout-text strategies rather than returning
// an empty reply. A multi-line NDJSON payload with no recognized text/end
// event is neither: it is an unrecognized streaming schema, and its raw
// lines must never be mistaken for the reply.
const GROK_STREAM_KNOWN_EVENTS = new Set([
  'available_commands', 'usage', 'end', 'error', 'thinking', 'status', 'init', 'tool_use', 'tool_result', 'system',
]);

function parseStdoutGrokStream(ctx, desc) {
  const stdout = ctx.stdout || '';
  let text = '';
  let sessionId = null;
  let error = null;
  let sawStreamEvent = false;
  let sawText = false;
  let sawEnd = false;
  let unknownEventCount = 0;
  let jsonLines = 0;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt || typeof evt !== 'object') continue;
    jsonLines++;
    if (typeof evt.type !== 'string') continue;
    if (evt.type === 'text') {
      sawStreamEvent = true;
      sawText = true;
      if (typeof evt.data === 'string') text += evt.data;
    } else if (evt.type === 'end') {
      sawStreamEvent = true;
      sawEnd = true;
      const sid = evt.sessionId || evt.session_id || null;
      if (sid) sessionId = sid;
    } else if (evt.type === 'error') {
      const raw = evt.message || evt.error || null;
      if (raw) error = typeof raw === 'string' ? raw : (raw.message || JSON.stringify(raw));
    } else if (!GROK_STREAM_KNOWN_EVENTS.has(evt.type)) {
      if (!sawEnd) unknownEventCount++;
    }
  }
  if (sawEnd && !sawText && unknownEventCount > 0 && !error) {
    // The stream closed cleanly, but an event type this parser does not
    // read carried the turn and no text frame ever arrived: an empty
    // success here would swallow the reply.
    return { text: '', sessionId, error: 'unrecognized grok streaming-json schema' };
  }
  if (!sawStreamEvent && !error) {
    if (jsonLines >= 2) {
      return { text: '', sessionId: null, error: 'unrecognized grok streaming-json schema' };
    }
    // No NDJSON text/end events parsed. If the output looks like a single
    // JSON object, try the grok JSON strategy (which itself degrades to raw
    // text when JSON.parse fails); otherwise take stdout at face value.
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{')) return parseStdoutJson(ctx, desc);
    return parseStdoutText(ctx, desc);
  }
  return { text, sessionId, error };
}

// ─── Dispatch table ─────────────────────────────────────────────────────────
const STRATEGIES = {
  'stdout-text': parseStdoutText,
  'stdout-text-regex': parseStdoutTextRegex,
  'stdout-text-marker': parseStdoutTextMarker,
  'stdout-json': parseStdoutJson,
  'stdout-ndjson': parseStdoutNdjson,
  'stdout-event-stream': parseStdoutEventStream,
  'stdout-omp-json': parseStdoutOmpJson,
  'stdout-claude-events': parseClaudeEvents,
  'stdout-grok-stream': parseStdoutGrokStream,
};

/**
 * Parse a CLI dispatch's stdout/stderr into a response payload.
 * @param {object} ctx - { stdout, stderr, exitCode? }
 * @param {object} desc - the full harness descriptor
 * @returns { text, sessionId, error, sawEvent?, stderrWarning? }
 */
export function parseResponse(ctx, desc) {
  const strat = STRATEGIES[desc.responseSource];
  if (!strat) {
    // Fall back to plain text — never throw, never return undefined.
    return parseStdoutText(ctx, desc);
  }
  return strat(ctx, desc);
}

export const REGISTERED_RESPONSE_PARSERS = Object.freeze(Object.keys(STRATEGIES));

// Only harness events that explicitly identify assistant response text may
// enter the transcript preview. Tool data and reasoning events stay private.
export function createStdoutPreview(source, emit, limit = 256 * 1024) {
  if (!['stdout-text', 'stdout-omp-json', 'stdout-event-stream', 'stdout-ndjson', 'stdout-claude-events', 'stdout-grok-stream'].includes(source)) return null;
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let bytes = 0;
  let ompHasDeltas = false;
  let disabled = false;

  function parseLine(line) {
    if (source === 'stdout-text') return line;
    let event;
    try { event = JSON.parse(line); } catch { return ''; }
    if (source === 'stdout-grok-stream') return event?.type === 'text' && typeof event.data === 'string' ? event.data : '';
    if (source === 'stdout-claude-events' && event?.type === 'stream_event') {
      const { type, delta } = event.event || {};
      return type === 'content_block_delta' && delta?.type === 'text_delta' ? delta.text : '';
    }
    if (source === 'stdout-event-stream' && event?.type === 'text') return event.part?.text;
    if (source === 'stdout-ndjson' && event?.type === 'item.completed' && event.item?.type === 'agent_message') {
      return event.item.text;
    }
    if (source !== 'stdout-omp-json' || event?.message?.role !== 'assistant') return '';
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      ompHasDeltas = true;
      return event.assistantMessageEvent.delta;
    }
    if (event.type === 'turn_end' && !ompHasDeltas && Array.isArray(event.message.content)) {
      return event.message.content.filter(block => block?.type === 'text').map(block => block.text).join('');
    }
    return '';
  }

  function consume(text, flush = false) {
    pending += text;
    const lines = pending.split(/(?<=\n)/);
    pending = !flush && !pending.endsWith('\n') ? lines.pop() || '' : '';
    const delta = lines.map(parseLine).filter(value => typeof value === 'string').join('');
    if (delta) emit(delta);
  }

  return {
    write(chunk) {
      if (disabled) return;
      bytes += chunk.length;
      if (bytes > limit) {
        disabled = true;
        pending = '';
        return;
      }
      consume(decoder.write(chunk));
    },
    end() {
      if (!disabled) consume(decoder.end(), true);
    },
  };
}
