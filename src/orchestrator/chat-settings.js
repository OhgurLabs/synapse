import { controlPlaneError, requireRecord } from './atomic-json-store.js';

export function readChatSettings(config) {
  return {
    chatTimeoutMs: config.chat?.chatTimeoutMs ?? config.agents?.chatTimeoutMs ?? 180_000,
    localChatTimeoutMs: config.chat?.localChatTimeoutMs ?? config.agents?.localChatTimeoutMs ?? 900_000,
    localChatThinking: config.chat?.localChatThinking ?? config.agents?.localChatThinking ?? 'off',
    ragBudget: config.chat?.ragBudget ?? config.embeddings?.ragBudget ?? 4000,
  };
}

export function validateChatSettings(body) {
  const patch = {};
  for (const [key, value] of Object.entries(requireRecord(body))) {
    if (['chatTimeoutMs', 'localChatTimeoutMs'].includes(key) &&
        Number.isSafeInteger(value) && value >= 1000 && value <= 1_800_000) {
      patch[key] = value;
    } else if (key === 'localChatThinking' && ['off', 'low', 'medium', 'high', 'on'].includes(value)) {
      patch[key] = value;
    } else if (key === 'ragBudget' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000) {
      patch[key] = value;
    } else {
      throw controlPlaneError(400, 'INVALID_CHAT_SETTING', 'Invalid chat setting: ' + key);
    }
  }
  return patch;
}
