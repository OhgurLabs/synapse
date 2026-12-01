// Instance-level transport restrictions, checked before any CLI dispatch.
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function loadRoutingPolicy(projectDir) {
  let raw;
  try {
    raw = readFileSync(join(projectDir, '.synapse', 'routing-policy.json'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const policy = JSON.parse(raw);
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)
      || policy.geminiTransport !== 'antigravity-only') {
    throw new Error('Invalid routing policy: geminiTransport must be "antigravity-only".');
  }
  return policy;
}

export function assertGeminiTransport(agent, policy) {
  if (policy.geminiTransport !== 'antigravity-only') return;
  const harness = agent.descriptor?.id;
  const model = String(agent.model || '').trim();
  const modelIsGoogleOrAntigravity = value =>
    /^google(?:-antigravity|-gemini-cli|-generative-ai)?\//.test(value)
    || /^gemini(?:[-_. :\d]|$)/i.test(value.split('/').at(-1));
  const extraArgs = agent.cliArgs || [];
  let overrideSelectsGoogle = false;
  let incompleteOverride = false;
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    const flag = /^(--model|--provider|-m)$/.exec(arg);
    const attached = /^(--model=|--provider=|-m)(.*)$/.exec(arg);
    if (!flag && !attached) continue;
    const value = flag ? extraArgs[++i] : attached[2];
    if (!value || value.startsWith('-')) { incompleteOverride = true; continue; }
    if ((flag?.[1] === '--provider' || attached?.[1] === '--provider=')
        ? ['google', 'google-gemini-cli', 'google-antigravity', 'antigravity', 'gemini'].includes(value)
        : modelIsGoogleOrAntigravity(value)) overrideSelectsGoogle = true;
  }
  const binary = basename(agent.cliPath || agent._defaultCliPath || '').toLowerCase();
  const googleOrAntigravity = [
    'gemini', 'google', 'google-gemini-cli', 'antigravity', 'google-antigravity',
  ].includes(agent.provider)
    || ['gemini', 'gemini-cli', 'antigravity'].includes(harness)
    || ['gemini', 'gemini.exe'].includes(binary)
    || modelIsGoogleOrAntigravity(model) || overrideSelectsGoogle || incompleteOverride;
  if (!googleOrAntigravity) return;

  // Google Antigravity ToS Clause 6: only the native unmodified Antigravity CLI (agy)
  // is permitted for Google/Antigravity routes; third-party OAuth wrappers (e.g. omp
  // with google-antigravity/*) are strictly prohibited.
  const nativeAntigravity = harness === 'antigravity'
    && !model.startsWith('google-antigravity/')
    && ['agy', 'agy.exe', 'antigravity', 'antigravity.exe'].includes(binary);
  const routeOverride = extraArgs.some(arg =>
    /^(?:--(?:model|provider|config|extension|plugin-dir|api-key)(?:=|$)|-m|-e)/.test(arg));
  if (!nativeAntigravity || routeOverride) {
    const error = new Error('Google/Antigravity dispatch blocked: this instance requires the native Antigravity CLI (agy) without transport overrides. Third-party wrappers such as omp with google-antigravity/* are prohibited.');
    error.code = 'GEMINI_TRANSPORT_BLOCKED';
    throw error;
  }
}
