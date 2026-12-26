/**
 * @module messages.js
 * @domain Message Rendering & Threading
 * @description Message display, thread visualization, vote results, system
 *   messages, markdown rendering, and toast notifications.
 *
 * @namespace window.SynapseMessages
 * @exports {
 *   appendMessage(msg: Object): void,
 *   appendSystem(text: string, threadId?: string): void,
 *   appendVoteResult(msg: Object): void,
 *   appendDeadlockNotice(msg: Object): void,
 *   clearMessages(): void,
 *   setThreadFilter(threadId: string): void,
 *   clearThreadFilter(): void,
 *   setReplyTo(ref: Object): void,
 *   clearReplyTo(): void,
 *   showToast(message: string, variant?: string): void,
 *   renderMarkdown(text: string): string,
 *   messageCache: Map,
 *   pendingReplyTo: Object|null
 * }
 * @depends window.SynapseAgents.agentColors
 *          window.SynapseAgents.agentModels
 *          window.SynapseHealth.escapeHtml
 *          window.SynapseHealth.formatTimestamp
 * @init init() — call after DOMContentLoaded
 */
import { escapeHtml as localEscapeHtml, renderMarkdown as renderSafeMarkdown } from './markdown-sanitize.js';

(function () {
  'use strict';

  // Prefer shared UI escapeHtml; never fall back to identity (XSS footgun).
  function escapeHtml(str) {
    const fn = window.SynapseHealth?.escapeHtml;
    if (typeof fn === 'function') return fn(str);
    return localEscapeHtml(str);
  }

  // --- State ---
  let messagesEl = null;
  let threadFilterBar = null;
  let threadFilterLabel = null;
  let closeThreadFilter = null;
  let replyPreview = null;
  let replyPreviewSpeaker = null;
  let replyPreviewText = null;
  let closeReplyBtn = null;
  let toastContainer = null;

  const MAX_SYSTEM_MESSAGES = 300;
  const MAX_MESSAGES = 500;

  let messageCache = new Map();
  let transientSystemMessages = new Map();
  let pendingReplyTo = null;
  let activeThreadFilter = null;
  let lastRenderedThreadId = null;

  function pruneMessageCache() {
    while (messageCache.size > MAX_MESSAGES) {
      const oldestKey = messageCache.keys().next().value;
      messageCache.delete(oldestKey);
    }
  }

  function isLiveBubble(node) {
    if (!liveMessages.size || !node) return false;
    for (const live of liveMessages.values()) {
      if (live.bubble === node) return true;
    }
    return false;
  }

  function pruneMessagesDom() {
    if (!messagesEl || !messagesEl.children) return;
    let idx = 0;
    while (messagesEl.children.length > MAX_MESSAGES && idx < messagesEl.children.length) {
      const candidate = messagesEl.children[idx];
      if (!candidate || isLiveBubble(candidate)) {
        idx += 1;
        continue;
      }
      if (typeof candidate.remove === 'function') candidate.remove();
      else if (candidate.parentNode && typeof candidate.parentNode.removeChild === 'function') {
        candidate.parentNode.removeChild(candidate);
      } else {
        messagesEl.children.splice(idx, 1);
      }
    }
  }

  function pruneSystemColumn() {
    const systemBody = document.getElementById('system-column-body');
    if (!systemBody || !systemBody.children) return;
    while (systemBody.children.length > MAX_SYSTEM_MESSAGES) {
      const oldest = systemBody.lastElementChild || systemBody.children[systemBody.children.length - 1];
      if (!oldest) break;
      const evictedKey = oldest.dataset && oldest.dataset.transientKey;
      if (evictedKey && transientSystemMessages.get(evictedKey) === oldest) {
        transientSystemMessages.delete(evictedKey);
      }
      if (typeof oldest.remove === 'function') oldest.remove();
      else if (oldest.parentNode && typeof oldest.parentNode.removeChild === 'function') {
        oldest.parentNode.removeChild(oldest);
      } else {
        systemBody.children.pop();
      }
    }
  }

  // Thread color palette for thread labels
  const threadColors = ['#d97706','#10a37f','#4285f4','#e11d48','#8b5cf6','#06b6d4','#f59e0b','#ec4899'];
  const threadColorMap = {}; // threadId → color
  let threadColorIdx = 0;

  // --- Utility Functions ---
  function getThreadColor(threadId) {
    if (!threadId) return '#555';
    if (!threadColorMap[threadId]) {
      threadColorMap[threadId] = threadColors[threadColorIdx % threadColors.length];
      threadColorIdx++;
    }
    return threadColorMap[threadId];
  }

  function shortModel(model) {
    return model
      .replace('claude-opus-4-6', 'Opus 4.6')
      .replace('claude-sonnet-4-6', 'Sonnet 4.6')
      .replace('claude-sonnet-4-5-20250929', 'Sonnet 4.5')
      .replace('claude-sonnet-4-5', 'Sonnet 4.5')
      .replace('claude-', 'Claude ')
      .replace('gpt-5.4-codex', 'gpt-5.4c')
      .replace('gpt-5.3-codex-spark', 'gpt-5.3-spark')
      .replace('gpt-5.2-codex', 'gpt-5.2c')
      .replace('gpt-5.1-codex-max', 'gpt-5.1-max')
      .replace('gpt-5.1-codex-mini', 'gpt-5.1m')
      .replace('gemini-3-auto', 'gem-3-auto')
      .replace('gemini-3-flash-preview', 'gem-3-flash')
      .replace('gemini-3-pro-preview', 'gem-3-pro')
      .replace('gemini-2.5-flash', 'gem-2.5-f')
      .replace('gemini-2.5-pro', 'gem-2.5-pro')
      .replace(/Qwen[\d.]*-(\d+B)(?:-[A-Z0-9]+)?-UD-.*\.gguf/i, 'Qwen3.5-$1')
      .replace(/\.gguf$/i, '')
      .replace('qwen3-72b', 'Qwen3 72B');
  }

  function renderMarkdown(text) {
    return renderSafeMarkdown(text);
  }

  // Verdict envelopes arrive in #general as a JSON object whose status is
  // exactly approved or rejected and whose findings field is an array. Render
  // them as a card instead of dumping raw JSON; malformed JSON, non-general
  // channels and ordinary markdown stay on the sanitizer path.
  function verdictEnvelopeFor(msg) {
    if ((msg.channelId ?? window.SynapseInput?.activeChannel) !== 'general') return null;
    if (typeof msg.content !== 'string') return null;
    const trimmed = msg.content.trim();
    if (!trimmed.startsWith('{')) return null;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.status !== 'approved' && parsed.status !== 'rejected') return null;
    if (!Array.isArray(parsed.findings)) return null;
    return parsed;
  }

  function renderVerdictCard(envelope) {
    const status = envelope.status;
    const summary = typeof envelope.summary === 'string' && envelope.summary.trim()
      ? `<div class="verdict-summary">${escapeHtml(envelope.summary.trim())}</div>`
      : '';
    const findings = envelope.findings.map((finding) => {
      const text = typeof finding === 'string' ? finding : JSON.stringify(finding);
      return `<li>${escapeHtml(text === undefined ? String(finding) : text)}</li>`;
    }).join('');
    return `<div class="verdict-card verdict-card--${escapeHtml(status)}">` +
      `<div class="verdict-status">${escapeHtml(status)}</div>` +
      summary +
      `<ul class="verdict-findings">${findings}</ul>` +
      `</div>`;
  }

  function speakerInitials(name) {
    const parts = String(name || '').trim().split(/[\s._-]+/).filter(Boolean);
    const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : (parts[0] || '?').slice(0, 2);
    return letters.toUpperCase();
  }

  function resolveSpeakerAccent(speaker, provider) {
    const colors = (window.SynapseAgents && window.SynapseAgents.agentColors) || {};
    const sp = String(speaker || '');
    if (colors[sp]) return colors[sp];
    if (colors[sp.toLowerCase()]) return colors[sp.toLowerCase()];
    const key = String(provider || '').toLowerCase();
    if (key === 'claude' || key === 'anthropic') return 'var(--provider-claude, #d97757)';
    if (key === 'codex' || key === 'openai') return 'var(--provider-codex, #10a37f)';
    if (key === 'gemini' || key === 'google' || key === 'antigravity') return 'var(--provider-gemini, #4285f4)';
    if (key === 'grok' || key === 'xai') return 'var(--provider-opencode, #a855f7)';
    if (key === 'local' || key === 'llama' || key === 'llamacpp' || key === 'ollama') return 'var(--provider-llama, #10b981)';
    return 'var(--accent)';
  }

  let stickToBottom = true;
  let unreadActivityCount = 0;

  function nearBottom() {
    if (!messagesEl) return true;
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= 96;
  }

  function updateJump() {
    const button = document.getElementById('jump-to-latest');
    if (!button || !messagesEl) return;
    const overflow = messagesEl.scrollHeight > messagesEl.clientHeight + 96;
    button.hidden = !(overflow && !nearBottom());
  }

  function followLatest() {
    if (!messagesEl) return;
    if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    updateJump();
  }

  function jumpToLatest() {
    if (!messagesEl) return;
    stickToBottom = true;
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
    updateJump();
  }

  function setActivity(mode, text) {
    const row = document.getElementById('live-activity');
    if (!row) return;
    if (!text) {
      if (!mode || row.dataset.mode === mode || !row.dataset.mode) {
        row.hidden = true;
        row.textContent = '';
        delete row.dataset.mode;
      }
      return;
    }
    row.hidden = false;
    row.dataset.mode = mode;
    row.textContent = text;
  }

  // --- Message Rendering ---
  const liveMessages = new Map();

  function appendDelta(msg) {
    if (!messagesEl || typeof msg.delta !== 'string' || !msg.turnId || !Number.isInteger(msg.seq)) return;
    let live = liveMessages.get(msg.turnId);
    if (!live) {
      removeEmptyState();
      const bubble = document.createElement('div');
      bubble.className = 'message agent streaming';
      bubble.setAttribute('aria-busy', 'true');
      if (msg.threadId) {
        bubble.dataset.threadId = msg.threadId;
        bubble.classList.add('threaded');
        bubble.style.setProperty('--thread-color', getThreadColor(msg.threadId));
        if (activeThreadFilter && msg.threadId !== activeThreadFilter) bubble.classList.add('thread-hidden');
      }

      const provider = msg.provider || window.SynapseAgents?.agentProviders?.[msg.agentId] || '';
      const color = resolveSpeakerAccent(msg.agentId, provider);
      bubble.style.setProperty('--speaker-color', color);
      if (provider) bubble.dataset.speakerProvider = String(provider).toLowerCase();

      const speaker = document.createElement('div');
      speaker.className = 'speaker';
      speaker.style.color = color;
      speaker.textContent = msg.agentId;
      bubble.dataset.speaker = msg.agentId || '';
      const content = document.createElement('div');
      content.className = 'content';
      content.style.whiteSpace = 'pre-wrap';
      const text = document.createTextNode('');
      content.appendChild(text);
      bubble.append(speaker, content);
      messagesEl.appendChild(bubble);
      live = { bubble, text, seq: 0 };
      liveMessages.set(msg.turnId, live);
      pruneMessagesDom();
    }
    if (msg.seq <= live.seq) return;
    live.seq = msg.seq;
    live.text.appendData(msg.delta);
    setActivity('streaming', 'Streaming');
    followLatest();
  }

  function endDelta(turnId) {
    liveMessages.get(turnId)?.bubble.remove();
    liveMessages.delete(turnId);
    if (!liveMessages.size) setActivity('streaming', '');
    if (messagesEl && !messagesEl.children.length) renderEmptyState();
  }

  function clearDeltas() {
    for (const turnId of liveMessages.keys()) endDelta(turnId);
  }

  function appendMessage(msg) {
    if (!messagesEl) return;
    const live = liveMessages.get(msg.turnId);

    const formatTimestamp = window.SynapseHealth?.formatTimestamp || ((t) => '');
    const agentColors = window.SynapseAgents?.agentColors || {};

    const div = document.createElement('div');
    const isUser = msg.speaker === (window.SynapseOperatorName || 'operator');
    const isSystem = msg.speaker === 'System';
    if (isSystem) {
      appendSystem(msg.content, msg.threadId, {
        timestamp: msg.timestamp,
        historical: msg.historical === true,
        id: msg.id,
        seq: msg.seq,
        channel: msg.channel || msg.channelId,
        projectId: msg.projectId || msg.project,
      });
      const completedEvt = parseTaskCompletedNotice(msg.content, msg);
      if (completedEvt) appendTaskCompletedCard(completedEvt);
      return;
    }
    // System telemetry renders in #system-column only, so it must not clear
    // the #messages placeholder — otherwise an empty channel becomes a void.
    removeEmptyState();

    div.className = `message ${isUser ? 'user' : 'agent'}`;
    if (msg.id) div.dataset.msgId = msg.id;
    if (msg.threadId) div.dataset.threadId = msg.threadId;

    // Thread-colored left border
    if (msg.threadId) {
      const tColor = getThreadColor(msg.threadId);
      div.classList.add('threaded');
      div.style.setProperty('--thread-color', tColor);
    }

    // Thread separator when thread changes between messages
    if (!live && msg.threadId && lastRenderedThreadId && msg.threadId !== lastRenderedThreadId) {
      const sepColor = getThreadColor(msg.threadId);
      const sepSlug = msg.threadId.replace(/^thread_\d+_/, '').replace(/-/g, ' ');
      const sep = document.createElement('div');
      sep.className = 'thread-separator';
      if (activeThreadFilter && msg.threadId !== activeThreadFilter) sep.classList.add('thread-hidden');
      sep.innerHTML = `<span class="sep-label"><span class="sep-dot" style="background:${sepColor}"></span>${escapeHtml(sepSlug)}</span>`;
      messagesEl.appendChild(sep);
    }
    if (msg.threadId) lastRenderedThreadId = msg.threadId;

    // Cache by id so later replyTo lookups can build quote bubbles — the
    // cache was declared and read but never written, making the reply-quote
    // branch below unreachable.
    if (msg.id) {
      messageCache.set(msg.id, msg);
      pruneMessageCache();
    }

    // Thread filter: hide messages not in the active thread
    if (activeThreadFilter && msg.threadId && msg.threadId !== activeThreadFilter) {
      div.classList.add('thread-hidden');
    }

    let inner = '';

    // Reply quote bubble (explicit replyTo)
    if (msg.replyTo) {
      const ref = messageCache.get(msg.replyTo);
      if (ref) {
        const preview = (ref.content || '').slice(0, 80) + ((ref.content || '').length > 80 ? '...' : '');
        inner += `<div class="reply-bubble" data-reply-to="${escapeHtml(msg.replyTo)}"><span class="reply-speaker">${escapeHtml(ref.speaker)}</span>${escapeHtml(preview)}</div>`;
      }
    }
    // Thread context bar for agent messages without explicit replyTo
    else if (!isUser && msg.threadId) {
      const tColor = getThreadColor(msg.threadId);
      const slug = msg.threadId.replace(/^thread_\d+_/, '').replace(/-/g, ' ');
      inner += `<div class="thread-context" style="--thread-color:${tColor}"><span class="thread-ctx-dot" style="background:${tColor}"></span>in thread <span class="thread-ctx-label">${escapeHtml(slug)}</span></div>`;
    }

    const provider = msg.provider || window.SynapseAgents?.agentProviders?.[msg.speaker] || '';
    const color = isUser ? 'var(--accent)' : resolveSpeakerAccent(msg.speaker, provider);
    div.style.setProperty('--speaker-color', color);
    if (provider) div.dataset.speakerProvider = String(provider).toLowerCase();
    const model = msg.model || '';
    const fallbackTag = msg.fallback ? ` <span class="fallback-tag" title="Fallback from ${escapeHtml(msg.fallbackFrom || 'primary')}">fallback</span>` : '';
    const pill = [provider, model ? shortModel(model) : ''].filter(Boolean).join(' · ');
    const modelTag = (!isUser && pill) ? `<span class="model-tag">${escapeHtml(pill)}</span>${fallbackTag}` : '';
    const ts = formatTimestamp(msg.timestamp);
    const parsedTs = msg.timestamp ? new Date(msg.timestamp) : null;
    const iso = parsedTs && !Number.isNaN(parsedTs.getTime()) ? parsedTs.toISOString() : '';
    const tsTag = ts ? `<time class="timestamp" datetime="${escapeHtml(iso)}">${escapeHtml(ts)}</time>` : '';

    // Thread label pill
    let threadLabelHtml = '';
    if (msg.threadId) {
      const tColor = getThreadColor(msg.threadId);
      const slug = msg.threadId.replace(/^thread_\d+_/, '').replace(/-/g, ' ');
      const label = slug.length > 20 ? slug.slice(0, 20) + '...' : slug;
      threadLabelHtml = `<span class="thread-label" style="background:${tColor}22;color:${tColor};border:1px solid ${tColor}44" data-thread-id="${escapeHtml(msg.threadId)}">${escapeHtml(label)}</span>`;
    }

    const previous = live ? live.bubble.previousElementSibling : messagesEl.lastElementChild;
    const grouped = !!(previous && previous.classList.contains('message')
      && previous.dataset.speaker === String(msg.speaker || '')
      && (previous.dataset.threadId || '') === (msg.threadId || '')
      && !msg.replyTo);
    if (grouped) div.classList.add('message-grouped');
    div.dataset.speaker = msg.speaker || '';
    let contentHtml;
    if (isUser) {
      contentHtml = escapeHtml(msg.content);
    } else {
      const envelope = verdictEnvelopeFor(msg);
      contentHtml = envelope ? renderVerdictCard(envelope) : renderMarkdown(msg.content);
    }
    inner += `<div class="msg-row"><span class="msg-avatar" aria-hidden="true">${escapeHtml(speakerInitials(msg.speaker))}</span><div class="msg-main"><div class="speaker" style="color: ${color}"><span class="speaker-name">${escapeHtml(msg.speaker)}</span>${modelTag}${threadLabelHtml}${tsTag}</div><div class="content">${contentHtml}</div></div></div>`;

    // Reply action button
    if (msg.id) {
      inner += `<button class="reply-btn" data-msg-id="${escapeHtml(msg.id)}" data-speaker="${escapeHtml(msg.speaker)}" data-thread-id="${escapeHtml(msg.threadId || '')}">Reply</button>`;
    }

    div.innerHTML = inner;

    // Click handlers for thread label
    const tlEl = div.querySelector('.thread-label');
    if (tlEl) {
      tlEl.onclick = (e) => {
        e.stopPropagation();
        setThreadFilter(tlEl.dataset.threadId);
      };
    }

    // Click handler for reply bubble (scroll to original)
    const rbEl = div.querySelector('.reply-bubble');
    if (rbEl) {
      rbEl.onclick = () => {
        const target = messagesEl.querySelector(`[data-msg-id="${CSS.escape(String(rbEl.dataset.replyTo || ''))}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
    }

    // Click handler for reply button
    const replyBtn = div.querySelector('.reply-btn');
    if (replyBtn) {
      replyBtn.onclick = (e) => {
        e.stopPropagation();
        setReplyTo({
          id: replyBtn.dataset.msgId,
          speaker: replyBtn.dataset.speaker,
          content: (msg.content || '').slice(0, 80),
          threadId: replyBtn.dataset.threadId || null,
        });
      };
    }

    if (live) {
      live.bubble.replaceWith(div);
      liveMessages.delete(msg.turnId);
    } else {
      messagesEl.appendChild(div);
    }
    pruneMessagesDom();
    if (!liveMessages.size) setActivity('streaming', '');
    followLatest();
  }

  // ─── System messages — now rendered in the right-side #system-column ──────
  // Previously these were interleaved into #messages alongside agent and
  // operator messages. The operator pain was that high-volume system events
  // (cross-project pattern detected / anomaly stats / allocation summaries)
  // crowded out the agent transcript and made "scroll back to the last agent
  // message" tedious. Move semantics: system messages now go ONLY to the
  // right column, never to #messages. The right column resets on channel
  // switch via clearMessages() so each channel has its own scrollback.
  function parseTaskCompletedNotice(text, fallback = {}) {
    if (typeof text !== 'string') return null;
    if (!/^Task completed successfully[^!\n]*!/i.test(text.trim())) return null;
    const idMatch = text.match(/\bID:\s*`([^`\n]+)`/);
    if (!idMatch) return null;
    const titleMatch = text.match(/^\*\*(.+?)\*\*$/m);
    const projMatch = text.match(/^Project:\s*([^#\s\n]+)#([^\s\n]+)/m);
    const subLines = text.match(/^\d+\.\s+\[[ x~!>]\]/gm) || [];
    const doneLines = text.match(/^\d+\.\s+\[x\]/gmi) || [];
    const input = window.SynapseInput;
    return {
      taskId: idMatch[1].trim(),
      title: titleMatch ? titleMatch[1].trim() : idMatch[1].trim(),
      projectId: projMatch ? projMatch[1].trim() : (fallback.projectId || fallback.project || input?.activeProject || null),
      channel: projMatch ? projMatch[2].trim() : (fallback.channel || fallback.channelId || input?.activeChannel || 'general'),
      subtaskCount: subLines.length,
      subtasksDone: doneLines.length,
      threadId: fallback.threadId || null,
    };
  }

  function appendTaskCompletedCard(evt) {
    if (!messagesEl || !evt?.taskId) return;
    const input = window.SynapseInput;
    if (!input?.activeProject || !evt.projectId || evt.projectId !== input.activeProject) return;
    if ((evt.channel || 'general') !== (input.activeChannel || 'general')) return;
    if (messagesEl.querySelector(`.task-complete-card[data-task-id="${CSS.escape(String(evt.taskId))}"]`)) return;
    removeEmptyState();
    const total = Number(evt.subtaskCount) || 0;
    const done = Number(evt.subtasksDone ?? total) || 0;
    const countText = total > 0 ? `${done}/${total} subtasks` : 'All subtasks complete';
    const card = document.createElement('div');
    card.className = 'message system-card task-complete-card';
    card.dataset.taskId = String(evt.taskId);
    card.dataset.projectId = String(evt.projectId);
    if (evt.threadId) card.dataset.threadId = String(evt.threadId);
    if (activeThreadFilter && evt.threadId && evt.threadId !== activeThreadFilter) {
      card.classList.add('thread-hidden');
    }
    card.innerHTML =
      `<div class="task-complete-card-head">` +
        `<span class="task-complete-badge">✓ Task Completed</span>` +
        `<span class="task-complete-meta">${escapeHtml(countText)}</span>` +
      `</div>` +
      `<div class="task-complete-title">${escapeHtml(evt.title || evt.taskId)}</div>` +
      (evt.projectId
        ? `<div class="task-complete-actions"><button type="button" class="task-complete-view-btn">View task</button></div>`
        : '');
    const viewBtn = card.querySelector('.task-complete-view-btn');
    if (viewBtn) {
      viewBtn.addEventListener('click', () => {
        window.SynapseTasks?.openTaskDetail?.(evt.projectId, evt.taskId);
      });
    }
    messagesEl.appendChild(card);
    pruneMessagesDom();
    followLatest();
  }

  function parseComparableTimestamp(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'object' && typeof value.getTime === 'function') {
      const ms = value.getTime();
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function activityClearKey(project, channel) {
    return ACTIVITY_CLEAR_KEY_PREFIX +
      encodeURIComponent(String(project || '')) + ':' +
      encodeURIComponent(String(channel || 'general'));
  }

  function readActivityCutoff(project, channel) {
    const key = activityClearKey(project, channel);
    if (activityCutoffs.has(key)) return activityCutoffs.get(key);
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      activityCutoffs.set(key, parsed);
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function storeActivityCutoff(project, channel, cutoff) {
    const key = activityClearKey(project, channel);
    // Keep the in-memory cutoff even when storage is unavailable so this
    // session still suppresses replayed history after Clear.
    activityCutoffs.set(key, cutoff);
    try { localStorage.setItem(key, JSON.stringify(cutoff)); } catch (_) {}
  }

  function idsComparable(a, b) {
    const sa = String(a), sb = String(b);
    if (!sa || !sb) return false;
    return /^\d+$/.test(sa) === /^\d+$/.test(sb);
  }

  function compareOrderableId(a, b) {
    const sa = String(a), sb = String(b);
    if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
      const na = Number(sa), nb = Number(sb);
      if (Number.isSafeInteger(na) && Number.isSafeInteger(nb)) return na - nb;
    }
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  function isHistoricalSuppressed(cutoff, opts) {
    if (!cutoff) return false;
    if (cutoff.hideAll) return true;
    if (cutoff.timestamp != null) {
      const ts = parseComparableTimestamp(opts.timestamp);
      // A historical row with no comparable timestamp cannot be ordered
      // against the cutoff, so it stays hidden rather than throwing.
      if (ts == null) return true;
      return ts <= cutoff.timestamp;
    }
    if (cutoff.seq != null) {
      if (opts.seq == null || opts.seq === '') return true;
      const seq = Number(opts.seq);
      if (!Number.isFinite(seq)) return true;
      return seq <= cutoff.seq;
    }
    if (cutoff.id != null) {
      if (opts.id == null || opts.id === '') return true;
      if (!idsComparable(opts.id, cutoff.id)) return true;
      return compareOrderableId(opts.id, cutoff.id) <= 0;
    }
    return true;
  }

  function computeActivityCutoff(body) {
    const rows = body && body.children ? Array.from(body.children) : [];
    let newestTimestamp = null;
    let newestSeq = null;
    let newestId = null;
    for (const row of rows) {
      const ds = row && row.dataset ? row.dataset : {};
      const ts = ds.timestamp != null && ds.timestamp !== '' ? Number(ds.timestamp) : NaN;
      if (Number.isFinite(ts) && (newestTimestamp == null || ts > newestTimestamp)) newestTimestamp = ts;
      const seq = ds.seq != null && ds.seq !== '' ? Number(ds.seq) : NaN;
      if (Number.isFinite(seq) && (newestSeq == null || seq > newestSeq)) newestSeq = seq;
      if (ds.msgId != null && ds.msgId !== '') {
        if (newestId == null) newestId = String(ds.msgId);
        else if (idsComparable(ds.msgId, newestId)) {
          if (compareOrderableId(ds.msgId, newestId) > 0) newestId = String(ds.msgId);
        } else if (String(ds.msgId) > newestId) {
          newestId = String(ds.msgId);
        }
      }
    }
    if (newestTimestamp != null) return { v: 1, timestamp: newestTimestamp };
    if (newestSeq != null) return { v: 1, seq: newestSeq };
    if (newestId != null) return { v: 1, id: newestId };
    // Nothing in the column carried orderable keys: persist a timestamp
    // watermark so clearing an empty/keyless column never hides future
    // history indefinitely.
    return { v: 1, timestamp: Date.now() };
  }

  function formatSystemMsgTime(timestampMs) {
    const when = timestampMs != null ? new Date(timestampMs) : new Date();
    const sameDay = when.toDateString() === new Date().toDateString();
    return sameDay
      ? when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : when.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // Clear's cutoff is the max timestamp, seq, or id on the rows still in the
  // column. A collapsed row must keep those max keys, or the later duplicate
  // replays after reload. History can arrive newest-first, so never replace
  // a newer key with an older one.
  function advanceCollapsedOrderKeys(row, opts) {
    const incomingTs = parseComparableTimestamp(opts && opts.timestamp);
    const storedTsRaw = row.dataset.timestamp;
    const storedTs = storedTsRaw != null && storedTsRaw !== '' ? Number(storedTsRaw) : NaN;
    if (incomingTs != null && (!Number.isFinite(storedTs) || incomingTs > storedTs)) {
      row.dataset.timestamp = String(incomingTs);
      const timeEl = row.querySelector && row.querySelector('.system-msg-time');
      if (timeEl) timeEl.textContent = formatSystemMsgTime(incomingTs);
    }

    const incomingSeq = opts && opts.seq != null && opts.seq !== '' ? Number(opts.seq) : NaN;
    const storedSeqRaw = row.dataset.seq;
    const storedSeq = storedSeqRaw != null && storedSeqRaw !== '' ? Number(storedSeqRaw) : NaN;
    if (Number.isFinite(incomingSeq) && (!Number.isFinite(storedSeq) || incomingSeq > storedSeq)) {
      row.dataset.seq = String(opts.seq);
    }

    if (opts && opts.id != null && opts.id !== '') {
      const incomingId = String(opts.id);
      const storedId = row.dataset.msgId != null && row.dataset.msgId !== '' ? String(row.dataset.msgId) : '';
      const newer = !storedId
        || (idsComparable(incomingId, storedId)
          ? compareOrderableId(incomingId, storedId) > 0
          : incomingId > storedId);
      if (newer) row.dataset.msgId = incomingId;
    }
  }

  function appendSystem(text, threadId, opts = {}) {
    const systemBody = document.getElementById('system-column-body');
    if (!systemBody) return;

    const input = window.SynapseInput;
    const channel = (opts && opts.channel) || input?.activeChannel || 'general';

    const historical = opts && opts.historical === true;
    if (historical) {
      const project = opts.projectId || input?.activeProject || '';
      const cutoff = readActivityCutoff(project, channel);
      if (cutoff && isHistoricalSuppressed(cutoff, opts)) return;
    }

    const transientKey = opts && opts.transientKey;
    if (transientKey) {
      const existing = transientSystemMessages.get(transientKey);
      if (existing && existing.isConnected) {
        const contentEl = existing.querySelector('.system-msg-content') || existing;
        contentEl.innerHTML = renderMarkdown(text);
        if (threadId) existing.dataset.threadId = threadId;
        else delete existing.dataset.threadId;
        return;
      }
    }

    // Collapse consecutive identical permanent notices into the newest row.
    // Identity is exact raw text + channel + permanent kind; transientKey
    // notices keep their own in-place lifecycle and never merge here.
    if (!transientKey) {
      const newest = systemBody.children && systemBody.children[0];
      if (
        newest &&
        newest.classList.contains('system-msg') &&
        newest.dataset.kind === 'permanent' &&
        newest.dataset.noticeText === String(text) &&
        newest.dataset.channel === String(channel)
      ) {
        const count = Number(newest.dataset.count || 1) + 1;
        newest.dataset.count = String(count);
        let marker = newest.querySelector('.system-msg-count');
        if (!marker) {
          marker = document.createElement('span');
          marker.className = 'system-msg-count';
          newest.appendChild(marker);
        }
        marker.textContent = `x${count}`;
        advanceCollapsedOrderKeys(newest, opts);
        systemBody.scrollTop = 0;
        updateSystemCount();
        if (!historical && document.body.classList.contains('system-hidden')) {
          unreadActivityCount += 1;
          updateToggleButton();
        }
        return;
      }
    }

    const div = document.createElement('div');
    div.className = 'system-msg';
    div.dataset.kind = transientKey ? 'transient' : 'permanent';
    div.dataset.noticeText = String(text);
    div.dataset.channel = String(channel);
    div.dataset.count = '1';
    if (threadId) div.dataset.threadId = threadId;
    const timestampMs = parseComparableTimestamp(opts && opts.timestamp);
    if (timestampMs != null) div.dataset.timestamp = String(timestampMs);
    if (opts && opts.id != null && opts.id !== '') div.dataset.msgId = String(opts.id);
    if (opts && opts.seq != null && opts.seq !== '' && Number.isFinite(Number(opts.seq))) {
      div.dataset.seq = String(opts.seq);
    }
    // Use the message's own timestamp when replaying history — stamping
    // render time made old notices (e.g. an hours-old introduction failure)
    // look like they just happened. Falls back to now for live notices.
    const time = formatSystemMsgTime(timestampMs);
    div.innerHTML =
      `<span class="system-msg-time">${escapeHtml(time)}</span>` +
      `<div class="system-msg-content">${renderMarkdown(text)}</div>`;
    systemBody.prepend(div);
    if (transientKey) {
      div.dataset.transientKey = transientKey;
      transientSystemMessages.set(transientKey, div);
    }
    pruneSystemColumn();

    // Newest-first: keep the latest entry at the top of the drawer
    systemBody.scrollTop = 0;

    // Update the count badge
    updateSystemCount();
    if (!historical && document.body.classList.contains('system-hidden')) {
      unreadActivityCount += 1;
      updateToggleButton();
    }
  }

  function dismissSystem(transientKey) {
    if (!transientKey) return;
    const existing = transientSystemMessages.get(transientKey);
    if (!existing) return;
    transientSystemMessages.delete(transientKey);
    if (existing.parentNode) existing.parentNode.removeChild(existing);
    updateSystemCount();
  }

  function updateSystemCount() {
    const body = document.getElementById('system-column-body');
    const count = document.getElementById('system-column-count');
    if (body && count) count.textContent = body.children.length;
    const logCount = document.getElementById('activity-log-count');
    if (logCount && body) logCount.textContent = String(body.children.length);
  }

  function clearSystemColumn() {
    const body = document.getElementById('system-column-body');
    if (body) body.innerHTML = '';
    transientSystemMessages.clear();
    unreadActivityCount = 0;
    updateSystemCount();
    updateToggleButton();
  }

  function clearActivityColumn() {
    const body = document.getElementById('system-column-body');
    const input = window.SynapseInput;
    const project = input?.activeProject || '';
    const channel = input?.activeChannel || 'general';
    const cutoff = computeActivityCutoff(body);
    storeActivityCutoff(project, channel, cutoff);
    clearSystemColumn();
  }

  function appendVoteResult(msg) {
    if (!messagesEl) return;

    // use module-level escapeHtml (never identity)

    const div = document.createElement('div');
    div.className = 'vote-card';
    if (msg.threadId) div.dataset.threadId = msg.threadId;
    if (activeThreadFilter && msg.threadId && msg.threadId !== activeThreadFilter) {
      div.classList.add('thread-hidden');
    }
    const resultClass = (msg.result || '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '');
    const details = (msg.details || []).map(d => {
      const str = String(d);
      const posMatch = str.match(/^(\w+):\s*(YES|NO|ABSTAIN)/);
      if (!posMatch) return `<div class="vote-detail">${escapeHtml(str)}</div>`;
      const posClass = posMatch[2].toLowerCase();
      return `<div class="vote-detail"><span class="vote-pos ${escapeHtml(posClass)}">${escapeHtml(posMatch[2])}</span> ${escapeHtml(posMatch[1])}${escapeHtml(str.slice(posMatch[0].length))}</div>`;
    }).join('');
    div.innerHTML = `
      <div class="vote-question">${escapeHtml(msg.question)}</div>
      <span class="vote-result ${escapeHtml(resultClass)}">${escapeHtml(msg.result)}</span>
      <div class="vote-tally">YES: ${escapeHtml(msg.tally?.YES || 0)} / NO: ${escapeHtml(msg.tally?.NO || 0)} / ABSTAIN: ${escapeHtml(msg.tally?.ABSTAIN || 0)}</div>
      ${details}
    `;
    messagesEl.appendChild(div);
    pruneMessagesDom();
    followLatest();
  }

  function appendDeadlockNotice(msg) {
    if (!messagesEl) return;

    const div = document.createElement('div');
    div.className = 'deadlock-notice';
    if (msg.threadId) div.dataset.threadId = msg.threadId;
    div.innerHTML = `
      <div class="deadlock-title">Stalemate detected</div>
      <div class="deadlock-hint">Agents debated for ${escapeHtml(msg.responseCount || '?')} responses without converging. Try <code>/vote "question"</code> to force a decision.</div>
    `;
    messagesEl.appendChild(div);
    pruneMessagesDom();
    followLatest();
  }

  function clearMessages() {
    if (!messagesEl) return;
    messagesEl.innerHTML = '';
    messageCache.clear();
    liveMessages.clear();
    stickToBottom = true;
    setActivity('', '');
    transientSystemMessages.clear();
    activeThreadFilter = null;
    lastRenderedThreadId = null;
    if (threadFilterBar) threadFilterBar.classList.remove('visible');
    renderEmptyState();
    // Per-channel system column scrollback. Each channel switch reloads from
    // scratch — historical system messages come back through the same
    // appendSystem path when the server replays them.
    clearSystemColumn();
  }

  // ─── System column UX: toggle, resize, clear, persistence ─────────────────
  const SYS_COL_HIDDEN_KEY = 'synapse:ui:system-column-hidden';
  const SYS_COL_WIDTH_KEY = 'synapse:ui:system-column-width';
  const ACTIVITY_CLEAR_KEY_PREFIX = 'synapse:ui:activity-clear:';
  const activityCutoffs = new Map();

  const SYS_COL_MIN_PX = 220;
  const SYS_COL_MAX_PX = 800;

  function initSystemColumn() {
    // Restore the dragged width only. With no saved value the CSS default
    // (including the 1440px token) applies, and an inline value always wins.
    try {
      const raw = localStorage.getItem(SYS_COL_WIDTH_KEY);
      const w = parseInt(raw, 10);
      if (raw != null && !isNaN(w)) {
        const clamped = Math.max(SYS_COL_MIN_PX, Math.min(SYS_COL_MAX_PX, w));
        document.body.style.setProperty('--system-column-width', clamped + 'px');
      }
    } catch (_) {}

    // Closed until the operator opens it: the labelled tab carries the unread count.
    // Viewports <= 1024px always start closed and never overwrite desktop's persisted state.
    const syncSystemColumnForViewport = () => {
      try {
        if (window.innerWidth <= 1024) {
          document.body.classList.add('system-hidden');
        } else {
          document.body.classList.toggle('system-hidden', localStorage.getItem(SYS_COL_HIDDEN_KEY) !== '0');
        }
      } catch (_) {}
      updateToggleButton();
      window.SynapseSidebar?.syncMobileBackdrop?.();
    };
    syncSystemColumnForViewport();
    let lastCompactViewport = window.innerWidth <= 1024;
    window.addEventListener('resize', () => {
      const compactNow = window.innerWidth <= 1024;
      if (compactNow !== lastCompactViewport) {
        lastCompactViewport = compactNow;
        syncSystemColumnForViewport();
      }
    });

    // Toggle button
    const toggle = document.getElementById('system-column-toggle');
    if (toggle) {
      toggle.addEventListener('click', () => {
        const nowHidden = !document.body.classList.contains('system-hidden');
        document.body.classList.toggle('system-hidden', nowHidden);
        if (!nowHidden) unreadActivityCount = 0;
        if (window.innerWidth > 1024) {
          try { localStorage.setItem(SYS_COL_HIDDEN_KEY, nowHidden ? '1' : '0'); } catch (_) {}
        }
        updateToggleButton();
        window.SynapseSidebar?.syncMobileBackdrop?.();
      });
    }

    // Resize handle — drag the left edge of the column to widen/narrow.
    const handle = document.getElementById('system-column-resize');
    if (handle) {
      bindSystemColumnResize(handle);
    }

    // Clear button — wipes the COLUMN and records a per-project/channel
    // cutoff so replayed history at or before this point stays hidden across
    // reloads. Live events still render; useful for operator triage.
    const clearBtn = document.getElementById('system-column-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', clearActivityColumn);
    }
  }

  function updateToggleButton() {
    const toggle = document.getElementById('system-column-toggle');
    if (!toggle) return;
    const hidden = document.body.classList.contains('system-hidden');
    const chevron = toggle.querySelector('.toggle-chevron');
    if (chevron) {
      chevron.textContent = hidden ? '‹' : '›';
    } else {
      toggle.textContent = hidden ? '‹' : '›';
    }
    const badge = document.getElementById('system-toggle-badge');
    const violationsCount = window.SynapseGuardrails?.getViolationCount?.() || 0;
    const alertsCount = (window._synapseAlerts || []).length;
    const totalUnread = hidden ? (unreadActivityCount + violationsCount + alertsCount) : 0;
    if (badge) {
      badge.hidden = totalUnread <= 0;
      badge.textContent = totalUnread > 99 ? '99+' : String(totalUnread);
      badge.classList.toggle('has-violations', violationsCount + alertsCount > 0);
    }
    const titleSuffix = hidden && totalUnread > 0 ? ` (${totalUnread} unread)` : '';
    toggle.title = (hidden ? 'Show activity' : 'Hide activity') + titleSuffix;
    toggle.setAttribute('aria-label', hidden ? 'Show activity inspector' + titleSuffix : 'Hide activity inspector');
  }

  function resetSystemColumnWidth() {
    try { localStorage.removeItem(SYS_COL_WIDTH_KEY); } catch (_) {}
    document.body.style.removeProperty('--system-column-width');
  }

  function bindSystemColumnResize(handle) {
    let lastTouchAt = 0;
    handle.addEventListener('pointerdown', (e) => {
      if (window.innerWidth <= 1024) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const now = Date.now();
      const doubleTap = e.detail >= 2 || (e.pointerType !== 'mouse' && now - lastTouchAt < 400);
      if (e.pointerType !== 'mouse') lastTouchAt = now;
      if (doubleTap) {
        e.preventDefault();
        resetSystemColumnWidth();
        return;
      }
      const col = document.getElementById('system-column');
      if (!col) return;
      e.preventDefault();
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      handle.classList.add('dragging');
      document.body.classList.add('resizing-system-column');
      const startX = e.clientX;
      const startWidth = parseInt(getComputedStyle(document.body).getPropertyValue('--system-column-width'), 10) || col.offsetWidth;
      let live = startWidth;
      const onMove = (ev) => {
        // Grows when the left edge is dragged left.
        const next = startWidth + (startX - ev.clientX);
        live = Math.max(SYS_COL_MIN_PX, Math.min(SYS_COL_MAX_PX, next));
        document.body.style.setProperty('--system-column-width', live + 'px');
      };
      const onUp = () => {
        handle.classList.remove('dragging');
        document.body.classList.remove('resizing-system-column');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        try { localStorage.setItem(SYS_COL_WIDTH_KEY, String(live)); } catch (_) {}
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      resetSystemColumnWidth();
    });
  }

  function renderEmptyState() {
    if (!messagesEl) return;
    // Count rendered agent badges — initAgentBadges runs before
    // clearMessages on the init handshake (websocket.js init handler
    // order), so this read is accurate.
    const agentCount = document.querySelectorAll('#agent-badges .agent-badge').length;
    const div = document.createElement('div');
    div.className = 'chat-empty-state';
    if (agentCount === 0) {
      const heading = document.createElement('strong');
      heading.textContent = 'No agents yet';
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'chat-empty-add-agent-btn';
      addBtn.textContent = '+ Add Agent';
      addBtn.addEventListener('click', () => {
        document.getElementById('btn-add-agent')?.click();
      });
      div.append(
        heading,
        document.createTextNode('Click '),
        addBtn,
        document.createTextNode(' (or open ⋯ in the header) to register one. Agents respond to messages here.'),
      );
    } else {
      // U1: in a continuous-mode project, the first message you type becomes
      // the project's vision and Synapse plans a campaign from it. Nothing in
      // the UI says so — surface it here instead of leaving a dead "type a
      // message" prompt.
      let continuousHint = '';
      try {
        const SI = window.SynapseInput;
        const proj = SI?.projects?.find(p => p.id === SI.activeProject);
        if (proj && proj.mode === 'continuous' && proj.sealed !== true) {
          continuousHint = '<span class="chat-empty-vision-hint">This is a <strong>continuous</strong> project — '
            + 'describe your goal here and Synapse will set it as the vision and plan a campaign to deliver it.</span>';
        }
      } catch { /* defensive — fall back to the generic prompt */ }
      // On narrow screens the @agent sentence drops (`.wide-only`); the first
      // clause stands on its own.
      div.innerHTML = '<strong>No messages yet</strong>'
        + (continuousHint || 'Type below <span class="wide-only">or use <code>@agent-name</code></span> to start a conversation.');
    }
    messagesEl.appendChild(div);
  }

  function removeEmptyState() {
    if (!messagesEl) return;
    const ph = messagesEl.querySelector('.chat-empty-state');
    if (ph) ph.remove();
  }

  // --- Thread Filter ---
  function setThreadFilter(threadId) {
    if (!messagesEl || !threadFilterBar || !threadFilterLabel) return;

    // use module-level escapeHtml (never identity)

    activeThreadFilter = threadId;
    const slug = threadId.replace(/^thread_\d+_/, '').replace(/-/g, ' ');
    threadFilterLabel.textContent = slug;
    threadFilterBar.classList.add('visible');

    // Show/hide messages and separators
    for (const el of messagesEl.children) {
      if (el.classList.contains('thread-separator')) {
        el.classList.add('thread-hidden'); // hide all separators in filter mode
        continue;
      }
      const elThread = el.dataset?.threadId;
      if (!elThread) { el.classList.remove('thread-hidden'); continue; }
      el.classList.toggle('thread-hidden', elThread !== threadId);
    }
  }

  function clearThreadFilter() {
    if (!messagesEl || !threadFilterBar) return;

    activeThreadFilter = null;
    threadFilterBar.classList.remove('visible');
    for (const el of messagesEl.children) {
      el.classList.remove('thread-hidden');
    }
  }

  // --- Reply-to ---
  function setReplyTo(ref) {
    if (!replyPreview || !replyPreviewSpeaker || !replyPreviewText) return;

    pendingReplyTo = ref;
    replyPreviewSpeaker.textContent = ref.speaker;
    replyPreviewText.textContent = ref.content + (ref.content.length >= 80 ? '...' : '');
    replyPreview.classList.add('visible');

    const inputEl = document.getElementById('input');
    if (inputEl) inputEl.focus();
  }

  function clearReplyTo() {
    if (!replyPreview) return;

    pendingReplyTo = null;
    replyPreview.classList.remove('visible');
  }


  // --- Toast notification system ---
  function showToast(message, variant = 'info', options = {}) {
    if (!toastContainer) return;

    const toast = document.createElement('div');
    toast.className = `toast ${variant}`;
    toast.setAttribute('role', 'status');

    const text = document.createElement('span');
    text.className = 'toast-text';
    if (options.allowHtml) text.innerHTML = message;
    else text.textContent = message;

    // Only the dismiss control is clickable. The toast body must not
    // intercept taps on tabs and buttons underneath.
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'toast-dismiss';
    dismiss.textContent = 'Dismiss';
    dismiss.title = 'Dismiss';
    dismiss.addEventListener('click', () => toast.remove());
    toast.append(text, dismiss);

    toastContainer.appendChild(toast);

    // Auto-dismiss after 3.5 seconds (or custom duration) — same as settings toasts
    const duration = options.duration || 3500;
    setTimeout(() => {
      toast.classList.add('fade-out');
      setTimeout(() => {
        if (toast.parentNode) {
          toast.parentNode.removeChild(toast);
        }
      }, 300); // Wait for fade-out animation to complete
    }, duration);
  }

  function init() {
    messagesEl = document.getElementById('messages');
    threadFilterBar = document.getElementById('thread-filter-bar');
    threadFilterLabel = document.getElementById('thread-filter-label');
    closeThreadFilter = document.getElementById('close-thread-filter');
    replyPreview = document.getElementById('reply-preview');
    replyPreviewSpeaker = document.getElementById('reply-preview-speaker');
    replyPreviewText = document.getElementById('reply-preview-text');
    closeReplyBtn = document.getElementById('close-reply');
    toastContainer = document.getElementById('toast-container');

    // Wire the new system-messages column (toggle, resize, clear, persistence)
    initSystemColumn();

    // Bind close handlers (click + keyboard for role="button" spans)
    if (closeThreadFilter) {
      closeThreadFilter.onclick = clearThreadFilter;
      closeThreadFilter.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); clearThreadFilter(); }
      });
    }
    if (closeReplyBtn) {
      closeReplyBtn.onclick = clearReplyTo;
      closeReplyBtn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); clearReplyTo(); }
      });
    }

    if (messagesEl) {
      messagesEl.addEventListener('scroll', () => {
        stickToBottom = nearBottom();
        updateJump();
      }, { passive: true });
    }
    document.getElementById('jump-to-latest')?.addEventListener('click', jumpToLatest);
    document.addEventListener('click', (event) => {
      const copyButton = event.target.closest?.('.md-code-copy');
      if (!copyButton) return;
      event.preventDefault();
      const code = copyButton.closest('.md-codeblock')?.querySelector('code');
      if (!code || !navigator.clipboard?.writeText) return;
      navigator.clipboard.writeText(code.textContent || '').then(() => {
        copyButton.textContent = 'Copied';
        window.setTimeout(() => {
          if (copyButton.isConnected) copyButton.textContent = 'Copy';
        }, 1500);
      }).catch(() => {});
    });
  }

  // --- Public API ---
  window.SynapseMessages = {
    appendMessage,
    appendDelta,
    endDelta,
    clearDeltas,
    appendTaskCompletedCard,
    appendSystem,
    dismissSystem,
    appendVoteResult,
    appendDeadlockNotice,
    clearMessages,
    setThreadFilter,
    clearThreadFilter,
    setReplyTo,
    clearReplyTo,
    showToast,
    renderMarkdown,
    setActivity,
    updateSystemToggleBadge: updateToggleButton,
    get messageCache() { return messageCache; },
    get pendingReplyTo() { return pendingReplyTo; },
    set lastRenderedThreadId(value) { lastRenderedThreadId = value; },
    init,
  };
})();
