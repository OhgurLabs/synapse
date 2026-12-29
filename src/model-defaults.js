// Single source of truth for provider default models.
//
// Derived from src/harnesses/registry.js DESCRIPTORS (zero circular imports:
// registry.js imports only node builtins, descriptor-schema.js, and
// provider-inference.js). Shared by config.js and the setup wizard.
import { DESCRIPTORS } from './harnesses/registry.js';

// BYOK / local harnesses where no meaningful global default exists — the user
// supplies provider/model or the local server's model id.
const EMPTY_DEFAULT_PROVIDERS = new Set([
  'opencode', 'ollama', 'llama', 'llamacpp', 'llama-cpp', 'local', 'pi', 'omp', 'aider',
]);

// Legacy non-descriptor providers that still carry an explicit default model.
const LEGACY_PROVIDER_DEFAULTS = Object.freeze({
  glm: 'zai-coding-plan/glm-5.2',
});

const derived = {};
for (const d of DESCRIPTORS) {
  derived[d.id] = EMPTY_DEFAULT_PROVIDERS.has(d.id) ? '' : (d.defaultModels?.[0] ?? '');
}
for (const [provider, model] of Object.entries(LEGACY_PROVIDER_DEFAULTS)) {
  if (!(provider in derived)) derived[provider] = model;
}
for (const provider of EMPTY_DEFAULT_PROVIDERS) {
  if (!(provider in derived)) derived[provider] = '';
}

export const PROVIDER_DEFAULT_MODELS = Object.freeze(derived);
