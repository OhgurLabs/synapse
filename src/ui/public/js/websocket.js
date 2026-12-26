/**
 * @module websocket.js
 * @domain WebSocket Connection & Message Routing
 * @description WebSocket lifecycle, exponential-backoff reconnection, message
 *   parsing and routing to domain modules. Also provides authFetch() used by
 *   all modules that call the REST API.
 *
 * @namespace window.SynapseWebSocket
 * @exports {
 *   authFetch(url: string, opts?: RequestInit): Promise<Response>,
 *   wsSend(data: Object): void,
 *   updateConnectionStatus(state: string): void,
 *   connectWS(): void
 * }
 * @depends window.SynapseMessages.appendMessage, appendSystem, appendVoteResult,
 *            appendDeadlockNotice, clearMessages
 *          window.SynapseAgents.initAgentBadges, updateAgentStatus, updateBadgeModel
 *          window.SynapseTasks.refreshTasks, markConversationUnread
 *          window.SynapseCampaigns.refreshCampaigns
 *          window.SynapseHealth.renderHealthPanel, refreshAlerts
 *          window.SynapseBudget.updateBudgetDisplay
 *          window.SynapseInput.updateContextLabel, renderSidebar
 *          window.SynapseOnboarding.handleValidationComplete
 *          window.SynapseGuardrails.handleViolation
 *          window.SynapseCheckpoints.handleCheckpoint, handleConnectionLost
 *          window.SynapseConversation.appendMessage, getCurrentThreadId, refetchIfOpen
 * @init init() — call last, after all other modules are initialized
 */
import { renderDrainBanner } from './drain-banner.js';

(function () {
  'use strict';

  // --- State ---
  function getAuthToken() {
    if (typeof document === 'undefined') return '';
    // api.js injects synapse-token for header/query auth; session cookie auth needs no token in URL
    const meta = document.querySelector('meta[name="synapse-token"]');
    return meta ? meta.getAttribute('content') : '';
  }

  let ws = null;
  let wsBackoff = 1000;
  let wsRetries = 0;
  const WS_MAX_BACKOFF = 30000;
  const WS_MAX_RETRIES = 50;
  let wsReconnectTimer = null;
  let wsReconnectSuspended = false;
  let connStatus = null;
  let campaignsBooted = false;
  let taskRefreshTimer = null;
  let visibilityResumeTimer = null;
  let visibilityBound = false;
  const TASK_REFRESH_DEBOUNCE_MS = 600;
  const VISIBILITY_RESUME_THRESHOLD_MS = 10_000;
  const VISIBILITY_JITTER_MIN_MS = 150;
  const VISIBILITY_JITTER_MAX_MS = 500;

  function isDocHidden() {
    return typeof document !== 'undefined' && (document.hidden === true || document.visibilityState === 'hidden');
  }

  let hiddenAt = isDocHidden() ? Date.now() : null;

  function wsOpenState() {
    return (typeof WebSocket !== 'undefined' && typeof WebSocket.OPEN === 'number') ? WebSocket.OPEN : 1;
  }

  function wsClosedState() {
    return (typeof WebSocket !== 'undefined' && typeof WebSocket.CLOSED === 'number') ? WebSocket.CLOSED : 3;
  }

  function isConnected() {
    return Boolean(ws && ws.readyState === wsOpenState());
  }

  function scheduleTaskRefresh() {
    if (taskRefreshTimer) clearTimeout(taskRefreshTimer);
    taskRefreshTimer = setTimeout(() => {
      taskRefreshTimer = null;
      window.SynapseTasks?.refreshTasks?.();
    }, TASK_REFRESH_DEBOUNCE_MS);
  }

  function normalizeTarget(msg) {
    const projectId = msg.projectId ?? msg.project;
    const channelId = msg.channelId ?? msg.channel;
    return {
      projectId: projectId === '' ? undefined : projectId,
      channelId: channelId === '' ? undefined : channelId,
    };
  }

  function matchesActiveTarget(input, projectId, channelId) {
    if (!input) return true;
    if (projectId != null && input.activeProject && projectId !== input.activeProject) return false;
    if (channelId != null && input.activeChannel && channelId !== input.activeChannel) return false;
    return true;
  }

  function refreshActiveSurface() {
    if (isDocHidden()) return;
    const activeView = window.SynapseShellNav?.current || 'projects';
    if (activeView === 'work') {
      window.SynapseTasks?.refreshTasks?.();
      window.SynapseCampaigns?.refreshCampaigns?.({ force: false });
    } else if (activeView === 'projects') {
      if (window.SynapseInput?.activeProject) {
        window.SynapseInput.refreshProjectTree?.().catch?.(() => {});
      }
      window.SynapseConversation?.refetchIfOpen?.();
    } else if (activeView === 'fleet') {
      window.SynapseHealth?.renderHealthPanel?.();
    }
    // Single coalesced /api/health refresh (2s TTL + inflight dedup).
    window.SynapseAgents?.refreshAgentHealth?.();
  }

  function resumeReconnectNow() {
    wsReconnectSuspended = false;
    wsBackoff = 1000;
    wsRetries = 0;
    connectWS();
  }

  function handleVisibilityChange() {
    if (isDocHidden()) {
      if (hiddenAt === null) hiddenAt = Date.now();
      if (visibilityResumeTimer) {
        clearTimeout(visibilityResumeTimer);
        visibilityResumeTimer = null;
      }
      return;
    }
    const elapsed = hiddenAt === null ? 0 : (Date.now() - hiddenAt);
    hiddenAt = null;
    if (elapsed < VISIBILITY_RESUME_THRESHOLD_MS) {
      if (!isConnected() && (!ws || ws.readyState === wsClosedState()) && (wsReconnectSuspended || !wsReconnectTimer)) {
        resumeReconnectNow();
      }
      return;
    }
    if (visibilityResumeTimer) clearTimeout(visibilityResumeTimer);
    const jitter = VISIBILITY_JITTER_MIN_MS + Math.floor(
      Math.random() * (VISIBILITY_JITTER_MAX_MS - VISIBILITY_JITTER_MIN_MS + 1)
    );
    visibilityResumeTimer = setTimeout(() => {
      visibilityResumeTimer = null;
      if (isDocHidden()) return;
      if (!isConnected() && (!ws || ws.readyState === wsClosedState())) {
        resumeReconnectNow();
      }
      refreshActiveSurface();
    }, jitter);
  }

  function bindVisibilityCoordinator() {
    if (visibilityBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    visibilityBound = true;
    hiddenAt = isDocHidden() ? Date.now() : null;
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  setInterval(() => {
    if (isDocHidden()) return;
    if (window.SynapseInput?.activeProject) {
      window.SynapseInput.refreshProjectTree?.().catch(() => {});
    }
  }, 60_000);

  // --- authFetch ---
  function authFetch(url, opts) {
    opts = opts || {};
    // Session-cookie auth needs no header; only legacy token-injected pages
    // (meta synapse-token) still send a bearer.
    const token = getAuthToken();
    if (token) {
      opts.headers = Object.assign({}, opts.headers || {}, {
        'Authorization': 'Bearer ' + token,
      });
    }
    return fetch(url, opts);
  }

  // --- Connection Status ---
  function updateConnectionStatus(state) {
    if (!connStatus) return;
    connStatus.className = state;
    const label = connStatus.querySelector('.label');
    if (label) {
      label.textContent = state === 'connected' ? 'Connected'
        : state === 'reconnecting' ? 'Reconnecting...'
        : 'Disconnected';
    }
  }

  // --- Send ---
  function wsSend(data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  // --- Message Router ---
  function handleWsMessage(event) {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    const type = msg.type || '';

    if (type === 'system:draining') {
      renderDrainBanner(msg);
    } else if (type === 'project_layout_changed') {
      if (window.SynapseInput) {
        authFetch('/api/projects').then(response => response.ok ? response.json() : null).then(projects => {
          if (projects) window.SynapseInput.projects = projects;
          return window.SynapseInput.refreshProjectTree();
        }).catch(() => {});
      }
    } else if (type === 'project_window_changed') {
      window.SynapseInput?.refreshProjectTree?.().catch(() => {});
    } else if (type === 'provider_quota_reset') {
      window.SynapseBudget?.renderBudgetPanel?.();
      document.getElementById('settings-panel-providers')?.refreshGauges?.().catch(() => {});
      if (msg.reset?.kind === 'auto_claim') window.SynapseMessages?.showToast?.('Banked reset applied to ' + msg.bucketKey, 'info');
    } else if (type === 'init') {
      renderDrainBanner(msg.drain || { draining: false });
      window.SynapseUiUpdateBanner?.checkUiBundleHash?.(msg.uiBundleHash);
      window.SynapseOperatorName = msg.operatorName || 'operator';
      if (window.SynapseAuth) {
        window.SynapseAuth.init({
          userId: msg.userId,
          userRole: msg.userRole
        });
      }
      // Render agent badges BEFORE switchChannel so the chat empty-state
      // placeholder can read the agent count and pick the right copy.
      // switchChannel calls clearMessages → renderEmptyState; without
      // agents being rendered first, the placeholder always says
      // "No agents yet" even when agents exist.
      if (window.SynapseAgents && msg.agents) window.SynapseAgents.initAgentBadges(msg.agents);
      if (window.SynapseInput) {
        window.SynapseInput.setProjectTreePrincipal?.(msg.userId || 'default');
        window.SynapseInput.setConversationProtocols?.(msg.conversationProtocols);
        const projects = msg.projects || [];
        window.SynapseInput.projects = projects;

        function hasServerChannel(pId, cId) {
          if (!pId || !cId) return false;
          const projObj = projects.find(p => p.id === pId);
          return Boolean(projObj && (projObj.channels || []).some(c => (typeof c === 'string' ? c : c.id) === cId));
        }

        // Channel resolution priority:
        //   1. tab-local activeProject + activeChannel if they still exist
        //      server-side (prevents another tab writing localStorage from
        //      hijacking a reconnecting tab)
        //   2. localStorage 'synapse_last_channel' if it still references
        //      a project + channel that exist server-side
        //   3. server-suggested activeProject + activeChannel from init
        //   4. first project's 'general' channel as a final fallback so
        //      the user always lands on something rather than empty chat
        let proj = null;
        let chan = null;
        if (hasServerChannel(window.SynapseInput.activeProject, window.SynapseInput.activeChannel)) {
          proj = window.SynapseInput.activeProject;
          chan = window.SynapseInput.activeChannel;
        } else {
          proj = msg.activeProject || null;
          chan = msg.activeChannel || null;
          try {
            const saved = JSON.parse(localStorage.getItem('synapse_last_channel') || 'null');
            if (saved && hasServerChannel(saved.project, saved.channel)) {
              proj = saved.project;
              chan = saved.channel;
            }
          } catch { /* localStorage / JSON failure — ignore and use server defaults */ }
        }

        if ((!proj || !chan) && projects.length > 0) {
          proj = projects[0].id;
          const firstChannels = projects[0].channels || [];
          const firstChan = firstChannels.find(c => (typeof c === 'string' ? c : c.id) === 'general') || firstChannels[0];
          if (firstChan) chan = typeof firstChan === 'string' ? firstChan : firstChan.id;
        }

        if (proj && chan) {
          // Use switchChannel so the WebSocket subscribes and the
          // sidebar highlights the active row. Setting state directly
          // would skip both.
          window.SynapseInput.switchChannel(proj, chan, { locate: false });
        } else {
          window.SynapseInput.activeProject = null;
          window.SynapseInput.activeChannel = null;
          window.SynapseInput.renderSidebar();
          window.SynapseInput.updateContextLabel();
        }
      }
      if (window.SynapseHealth) {
        window.SynapseHealth.renderHealthPanel();
        window.SynapseHealth.refreshAlerts?.();
      }
      if (window.SynapseTasks) window.SynapseTasks.refreshTasks();
      const isInitialCampaignBoot = !campaignsBooted;
      campaignsBooted = true;
      const treeReady = window.SynapseInput?.refreshProjectTree?.().catch(() => {}) || Promise.resolve();
      treeReady.then(() => {
        if (window.SynapseCampaigns) window.SynapseCampaigns.refreshCampaigns({ force: !isInitialCampaignBoot });
      });
      window.SynapseWorkspaceModel?.store?.loadCompletedTasks?.();
    } else if (type === 'channel_history') {
      const input = window.SynapseInput;
      const { projectId, channelId } = normalizeTarget(msg);
      if (!matchesActiveTarget(input, projectId, channelId)) return;
      if (window.SynapseMessages) {
        window.SynapseMessages.clearMessages();
        const chProj = projectId ?? input?.activeProject ?? null;
        const chName = channelId ?? input?.activeChannel ?? 'general';
        if (Array.isArray(msg.messages)) {
          msg.messages.forEach(m => {
            const msgTarget = normalizeTarget(m);
            const msgProj = msgTarget.projectId ?? chProj;
            const msgChan = msgTarget.channelId ?? chName;
            window.SynapseMessages.appendMessage({
              ...m,
              projectId: msgProj,
              channelId: msgChan,
              channel: msgChan,
              historical: true,
            });
          });
        }
      }
    } else if (type === 'message_delta' || type === 'message_delta_end') {
      const input = window.SynapseInput;
      const { projectId, channelId } = normalizeTarget(msg);
      if (matchesActiveTarget(input, projectId, channelId)) {
        if (type === 'message_delta') window.SynapseMessages?.appendDelta(msg);
        else window.SynapseMessages?.endDelta(msg.turnId);
      }
    } else if (type === 'message') {
      const input = window.SynapseInput;
      const { projectId, channelId } = normalizeTarget(msg);
      if (!matchesActiveTarget(input, projectId, channelId)) return;
      if (window.SynapseMessages) {
        window.SynapseMessages.appendMessage(
          projectId != null || channelId != null
            ? { ...msg, projectId: projectId ?? msg.projectId, channelId: channelId ?? msg.channelId, channel: msg.channel ?? channelId }
            : msg
        );
      }
      // Real-time conversation routing: if this message belongs to a thread
      // and the conversation panel is currently open for that thread, append
      // it live. Otherwise, mark the thread as unread if it has a threadId.
      if (window.SynapseConversation && msg.threadId) {
        if (window.SynapseConversation.getCurrentThreadId() === msg.threadId) {
          window.SynapseConversation.appendMessage(msg);
        } else if (window.SynapseTasks) {
          window.SynapseTasks.markConversationUnread(msg.threadId);
        }
      }
    } else if (type === 'system') {
      const input = window.SynapseInput;
      const { projectId, channelId } = normalizeTarget(msg);
      if (!matchesActiveTarget(input, projectId, channelId)) return;
      // Field is 'content' on the wire (transcript.jsonl, channel_history,
      // messages.js appendMessage system branch all use 'content').
      // 'text' was a typo that silently rendered every live system message
      // as an empty 28x20 div — including 'New thread: ...', 'Agent X
      // couldn't introduce itself', and any other server-emitted notice.
      if (window.SynapseMessages) {
        window.SynapseMessages.appendSystem(msg.content, msg.threadId, {
          timestamp: msg.timestamp,
          channel: channelId,
          projectId,
        });
      }
    } else if (type === 'vote_result') {
      if (window.SynapseMessages) window.SynapseMessages.appendVoteResult(msg);
    } else if (type === 'deadlock') {
      const input = window.SynapseInput;
      const { projectId, channelId } = normalizeTarget(msg);
      if (!matchesActiveTarget(input, projectId, channelId)) return;
      if (window.SynapseMessages) window.SynapseMessages.appendDeadlockNotice(msg);
    } else if (type === 'conversation_status_updated') {
      // Live conversation resolution / escalation broadcast from
      // channelBroadcast() in api.js (PUT /conversations/:id/status).
      // Drives the open conversation panel to re-render with the new status
      // (resolved / escalated) WITHOUT a page refresh, and refreshes the task
      // list so status badges update near-real-time. refetchIfOpen() no-ops
      // when the panel is closed. Ported from archive commit 8af83a1fb
      // (reconcile D.2 — main silently dropped this event).
      if (window.SynapseConversation && window.SynapseConversation.refetchIfOpen) {
        window.SynapseConversation.refetchIfOpen();
      }
      if (window.SynapseTasks && window.SynapseTasks.refreshTasks) {
        window.SynapseTasks.refreshTasks();
      }
    } else if (type === 'agents_updated') {
      if (window.SynapseAgents) window.SynapseAgents.initAgentBadges(msg.agents || []);
    } else if (type === 'agent_state_changed') {
      if (window.SynapseAgents?.refreshAgentHealth) window.SynapseAgents.refreshAgentHealth();
    } else if (type === 'project_created') {
      // Server emitted after a successful create_project. renderSidebar()
      // iterates over an in-memory `projects` list — without mutating it
      // first, re-rendering produces the same sidebar (Block #20).
      if (msg.project && window.SynapseInput) {
        const list = (window.SynapseInput.projects || []).slice();
        if (!list.some(p => p.id === msg.project.id)) list.push(msg.project);
        window.SynapseInput.projects = list;
        if (window.SynapseInput.renderSidebar) window.SynapseInput.renderSidebar();
        window.SynapseInput.refreshProjectTree?.().catch(() => {});
      }
      const name = msg.project?.displayName || msg.project?.id || 'project';
      if (window.SynapseMessages?.showToast) window.SynapseMessages.showToast(`Project "${name}" created`, 'success');
    } else if (type === 'channel_created') {
      // Companion to project_created. Server emits after create_channel.
      // Mutate the matching project's channels array in place.
      if (msg.project && msg.channel && window.SynapseInput) {
        const list = (window.SynapseInput.projects || []).map(p => {
          if (p.id !== msg.project) return p;
          const channels = (p.channels || []).slice();
          if (!channels.includes(msg.channel)) channels.push(msg.channel);
          return { ...p, channels };
        });
        window.SynapseInput.projects = list;
        if (window.SynapseInput.renderSidebar) window.SynapseInput.renderSidebar();
      }
      if (window.SynapseMessages?.showToast) window.SynapseMessages.showToast(`Channel "#${msg.channel}" created in ${msg.project}`, 'success');
    } else if (type === 'channels_updated') {
      // Server emits after channel DELETE with the authoritative list —
      // without this case a deleted channel stayed in the sidebar until a
      // full reload.
      if (msg.project && Array.isArray(msg.channels) && window.SynapseInput) {
        window.SynapseInput.projects = (window.SynapseInput.projects || []).map(p =>
          p.id === msg.project ? { ...p, channels: msg.channels } : p);
        if (window.SynapseInput.renderSidebar) window.SynapseInput.renderSidebar();
      }
    } else if (type === 'project_updated') {
      // Allocation/vision/repoConfig changed (possibly in another tab) —
      // keep the sidebar's in-memory list in sync.
      if (msg.projectId && window.SynapseInput) {
        window.SynapseInput.projects = (window.SynapseInput.projects || []).map(p => {
          if (p.id !== msg.projectId) return p;
          const next = { ...p, ...msg.changes };
          if (msg.allocation !== undefined) next.allocation = msg.allocation;
          if (msg.vision !== undefined) next.vision = msg.vision;
          if (msg.repoConfig !== undefined) next.repoConfig = msg.repoConfig;
          if (msg.agents !== undefined) next.agents = msg.agents; // RosterSpec or null
          if (msg.mode !== undefined) next.mode = msg.mode;
          if (msg.preview !== undefined) next.preview = msg.preview;
          return next;
        });
        if (window.SynapseInput.renderSidebar) window.SynapseInput.renderSidebar();
        if (msg.lifecycle) window.SynapseInput.refreshProjectTree?.().catch(() => {});
        window.dispatchEvent(new CustomEvent('synapse:project-updated', {
          detail: { projectId: msg.projectId, preview: msg.preview },
        }));
      }
    } else if (type === 'status') {
      if (msg.speaker) {
        // Pass the message through. Present task-label keys update storage;
        // absent keys are not invented, so stored labels survive.
        window.SynapseAgents?.updateAgentStatus(msg.speaker, msg.status, msg);
      } else if (msg.turnId) {
        const transientKey = 'chat-status:' + msg.turnId;
        if (msg.status === 'thinking') {
          window.SynapseMessages?.appendSystem('Processing your message…', msg.threadId, { transientKey });
          window.SynapseMessages?.setActivity?.('thinking', 'Thinking');
        } else {
          window.SynapseMessages?.dismissSystem(transientKey);
          window.SynapseMessages?.setActivity?.('thinking', '');
        }
      }
    } else if (type === 'routing') {
      if (window.SynapseAgents) window.SynapseAgents.updateBadgeModel(msg.agent, msg.model);
    } else if (type === 'dispatch_decision') {
      if (window.SynapseCampaigns) {
        window.SynapseCampaigns.appendLiveRoutingDecision(msg.projectId, msg.campaignId, msg);
      }
    } else if (type === 'task_completed') {
      if (msg.taskId && msg.projectId) {
        window.SynapseWorkspaceModel?.store?.recordCompletedTask?.(msg);
      }
      window.dispatchEvent(new CustomEvent('synapse:task-completed-preview', { detail: msg }));
      if (window.SynapseTasks) {
        scheduleTaskRefresh();
        window.SynapseTasks.refreshOpenDetailIfMatching?.(msg.taskId, msg.projectId);
      }
      if (msg.projectId && window.SynapseCampaigns) {
        window.SynapseCampaigns.refreshCampaigns({ force: true, projectId: msg.projectId });
      }
      if (window.SynapseMessages) {
        window.SynapseMessages.appendTaskCompletedCard?.(msg);
        const label = msg.title ? `"${msg.title}"` : (msg.taskId || 'Task');
        window.SynapseMessages.showToast?.(`Task completed: ${label}`, 'success');
      }
    } else if (type && type.startsWith('task_')) {
      if (window.SynapseTasks) {
        scheduleTaskRefresh();
        window.SynapseTasks.refreshOpenDetailIfMatching?.(msg.taskId, msg.projectId);
      }
    } else if (type && type.startsWith('campaign_')) {
      if (window.SynapseCampaigns) window.SynapseCampaigns.refreshCampaigns({ force: true, projectId: msg.projectId || null });
    } else if (type === 'health:update' || type === 'health:agents_updated' || type === 'health:circuit_breaker_updated') {
      if (window.SynapseHealth) window.SynapseHealth.renderHealthPanel();
    } else if (type === 'health:alerts_updated') {
      window.SynapseHealth?.refreshAlerts?.();
    } else if (type === 'health:routing_weights_updated') {
      window.SynapseHealth?.fetchRoutingWeights?.();
    } else if (type === 'budget_updated') {
      if (window.SynapseBudget) window.SynapseBudget.updateBudgetDisplay(msg.data);
    } else if (type === 'unread') {
      if (window.SynapseInput) {
        window.SynapseInput.updateUnreadBadge(msg.projectId, msg.channelId);
      }
    } else if (type === 'validation:complete') {
      if (window.SynapseOnboarding) {
        window.SynapseOnboarding.handleValidationComplete(msg);
      }
    } else if (type === 'reviewer_accuracy_update') {
      // Reviewer accuracy metrics updated (e.g., after rejection overturn)
      if (window.SynapseReviewerMetrics) {
        window.SynapseReviewerMetrics.handleReviewerAccuracyUpdate(msg.data);
      }
    } else if (type === 'guardrail:blocked' || type === 'guardrail:advisory') {
      if (window.SynapseGuardrails) {
        window.SynapseGuardrails.handleViolation(msg);
      }
    } else if (type === 'checkpoint') {
      // Checkpoint created/updated events
      if (window.SynapseCheckpoints) {
        window.SynapseCheckpoints.handleCheckpoint(msg);
      }
    } else if (type === 'checkpoint_replay') {
      // Checkpoint replay initiated, update checkpoint data and refresh timeline
      if (window.SynapseCheckpoints) {
        // Update checkpoint with replay status if checkpoint data is included
        if (msg.checkpoint) {
          window.SynapseCheckpoints.handleCheckpoint({
            ...msg.checkpoint,
            status: 'replayed',
            projectId: msg.projectId,
            campaignId: msg.campaignId,
          });
        } else {
          // Fallback: just refresh the timeline
          window.SynapseCheckpoints.renderCheckpointTimeline();
        }
      }
    } else if (type === 'steering_updated') {
      window.SynapseSteering?.onSteeringUpdated?.(msg);
    } else if (type === 'steering:action') {
      // Steering action events (replay, weight override, CB hold/reset, alert ack)
    } else if (type === 'analytics-refresh' || type === 'analytics:refresh') {
      // Analytics signals updated, refresh dashboard
    } else if (type === 'deliberation_request' || type === 'deliberation_feedback' || type === 'deliberation_revision') {
      // Deliberation events from timeline
    } else if (type === 'ws:disconnect') {
      // WebSocket disconnected, notify modules
      if (window.SynapseCheckpoints) {
        window.SynapseCheckpoints.handleConnectionLost();
      }
      if (window.SynapseGuardrails) {
        // Guardrails also handles connection state
      }
    }
  }

  // --- Connect ---
  function connectWS() {
    wsReconnectSuspended = false;
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getAuthToken();
    const wsUrl = protocol + '//' + location.host + '/ws' + (token ? '?token=' + encodeURIComponent(token) : '');

    ws = new WebSocket(wsUrl);

    ws.onopen = function () {
      wsReconnectSuspended = false;
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      wsBackoff = 1000;
      wsRetries = 0;
      updateConnectionStatus('connected');
      wsSend({ type: 'subscribe' });
      window.SynapseInput?.restoreComposerDraft?.();
      if (window.SynapseConversation) window.SynapseConversation.refetchIfOpen();
    };

    ws.onmessage = handleWsMessage;

    ws.onclose = function (event) {
      updateConnectionStatus('disconnected');
      window.SynapseMessages?.clearDeltas();
      if (event && event.code === 1001) {
        window.SynapseInput?.persistComposerDraft?.();
        window.SynapseInput?.restoreComposerDraft?.();
        wsBackoff = 1000;
      }
      if (isDocHidden() && wsRetries >= WS_MAX_RETRIES) {
        wsReconnectSuspended = true;
        return;
      }
      if (wsRetries < WS_MAX_RETRIES) wsRetries++;
      wsBackoff = Math.min(wsBackoff * 2, WS_MAX_BACKOFF);
      if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
      wsReconnectTimer = setTimeout(connectWS, wsBackoff);
    };

    ws.onerror = function (err) {
      // Log error; onclose will handle reconnect
    };
  }

  function init() {
    connStatus = document.getElementById('conn-status');
    bindVisibilityCoordinator();
    connectWS();
  }

  // --- Public API ---
  window.SynapseWebSocket = {
    authFetch,
    wsSend,
    isConnected,
    updateConnectionStatus,
    connectWS,
    renderDrainBanner,
    init,
  };
})();
