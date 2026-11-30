import { createHash, randomUUID } from 'node:crypto';

const MAX_SESSIONS = 2048;
const RESUME_FAILURE = /(?:session|thread|conversation|rollout)[\s\S]{0,160}(?:not found|no (?:such|rollout|response)|missing|invalid|expired|cannot|failed|unable)|(?:cannot|failed|unable|could not|no)[\s\S]{0,100}(?:resume|session|thread)/i;

export function createChatSessions() {
  const sessions = new Map();

  function open(agent, { projectId, channelId, threadId, agentId, workingDir, mode, project, contextConfig }) {
    const descriptor = agent.descriptor;
    const continuation = descriptor?.continuation;
    if (!threadId || !continuation?.chat) return null;

    // IDs at the normal entry point are path-safe Synapse IDs (no colons).
    const key = [projectId, channelId, threadId, agentId].map(encodeURIComponent).join(':');
    const fingerprint = createHash('sha256').update(JSON.stringify([
      workingDir, mode, descriptor.id, agent.provider, agent.model, agent.baseUrl,
      agent.cliPath, agent.cliArgs, agent.harnessOptions, agent.persona, agent._permissions,
      agent._denyActions, project?.systemInstructions, contextConfig,
    ])).digest('hex');

    const prior = sessions.get(key);
    const resumed = prior?.fingerprint === fingerprint;
    const minted = continuation.strategy === 'session-id-provided';
    const sessionId = resumed ? prior.id : minted ? randomUUID() : null;
    return {
      sessionId,
      resumed,
      invalidate() {
        if (sessions.get(key) === prior) sessions.delete(key);
      },
      save(reportedId) {
        // Another turn could have opened this scope before this one finished.
        if (sessions.has(key) && sessions.get(key) !== prior) return;
        const id = minted ? sessionId : reportedId || (resumed ? sessionId : null);
        if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/.test(id)) return;
        if (descriptor.id === 'codex' &&
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
        // A successful resume should refer to the session we explicitly opened.
        if (resumed && id !== sessionId) {
          this.invalidate();
          return;
        }
        sessions.delete(key);
        sessions.set(key, { id, fingerprint });
        if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      },
    };
  }

  return { open };
}

export function isChatResumeFailure(error) {
  return RESUME_FAILURE.test(error?.message || String(error));
}
