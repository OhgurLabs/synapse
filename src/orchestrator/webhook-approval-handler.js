// Webhook Approval Handler — parses external approval payloads (Slack, generic webhooks)
// and extracts structured approval data for campaign milestone resumption.

import { createHmac, timingSafeEqual } from 'crypto';
import { createLogger } from '../logger.js';

const log = createLogger('webhook-approval-handler');

// Lowercase canonical header names for case-insensitive lookup
const SLACK_SIGNATURE_HEADER = 'x-slack-signature';
const SLACK_TIMESTAMP_HEADER = 'x-slack-request-timestamp';
const GENERIC_SIGNATURE_HEADER = 'x-signature';
const DELIVERY_ID_HEADER = 'x-delivery-id';
const USER_AGENT_HEADER = 'user-agent';

export const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300;
export const DEFAULT_REPLAY_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_REPLAY_CACHE_MAX_SIZE = 10000;

/**
 * Case-insensitive HTTP header lookup.
 * Returns a non-empty string if present, or undefined otherwise.
 * Rejects repeated multi-value headers to prevent header smuggling.
 */
function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = String(name).toLowerCase();
  let raw;
  if (Object.prototype.hasOwnProperty.call(headers, target)) {
    raw = headers[target];
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) {
        raw = v;
        break;
      }
    }
  }
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string') {
    return raw[0];
  }
  return undefined;
}

/**
 * Constant-time string comparison via crypto.timingSafeEqual after equal-length Buffer check.
 */
function safeCompare(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Resolve exact raw body bytes for HMAC computation.
 * Uses rawBody verbatim when supplied (Buffer or string) without re-serializing JSON.
 * Falls back to JSON.stringify(payload) only for direct legacy callers omitting rawBody.
 */
function resolveRawBodyBuffer(payload, rawBody) {
  if (Buffer.isBuffer(rawBody)) return rawBody;
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

/**
 * Create a bounded TTL replay cache keyed by delivery ID (or signature).
 */
export function createReplayCache({
  ttlMs = DEFAULT_REPLAY_TTL_MS,
  maxSize = DEFAULT_REPLAY_CACHE_MAX_SIZE,
} = {}) {
  const entries = new Map();

  function prune(nowMs) {
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= nowMs) {
        entries.delete(key);
      } else {
        // Insertion-ordered map with fixed TTL: first live entry means rest are live.
        break;
      }
    }
  }

  return {
    /**
     * Check whether key has already been seen within TTL. If unseen, record it.
     * Returns true if accepted (first sighting), false if replay detected.
     */
    checkAndRecord(key, nowMs = Date.now()) {
      if (!key) return true;
      prune(nowMs);
      const existingExpiry = entries.get(key);
      if (existingExpiry !== undefined && existingExpiry > nowMs) {
        return false;
      }
      if (entries.size >= maxSize) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) entries.delete(oldestKey);
      }
      entries.set(key, nowMs + ttlMs);
      return true;
    },
    has(key, nowMs = Date.now()) {
      prune(nowMs);
      const existingExpiry = entries.get(key);
      return existingExpiry !== undefined && existingExpiry > nowMs;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

const defaultReplayCache = createReplayCache();

function normalizeDeliveryId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertNotReplay(cacheKey, replayCache, nowMs) {
  if (!cacheKey || !replayCache) return;
  if (!replayCache.checkAndRecord(cacheKey, nowMs)) {
    const err = new Error('Duplicate webhook delivery rejected (replay detected)');
    err.code = 'WEBHOOK_REPLAY';
    err.statusCode = 409;
    throw err;
  }
}

/**
 * Parse Slack interactive message payloads (button clicks, modal submissions)
 * Expected payload formats:
 * 1. Button click: { type: 'block_actions', actions: [{ type: 'button', value: 'approve|reject:ms_...:proj_...' }] }
 * 2. Modal submission: { type: 'view_submission', view: { values: { milestoneId: {...}, decision: {...} } } }
 * 
 * @param {Object} payload - Slack webhook payload
 * @param {string} signingSecret - Slack signing secret for verification (optional; fails closed when set)
 * @param {Object} requestHeaders - HTTP headers for signature verification (case-insensitive)
 * @param {Object} options - Optional { rawBody, nowMs, maxTimestampSkewSeconds, replayCache, skipReplayCheck }
 * @returns {Object} Parsed approval data: { milestoneId, projectId, decision, operatorId, reason, source: 'slack', slackData: {...} }
 * @throws {Error} If payload format is invalid, signature verification fails, timestamp is stale, or replay is detected
 */
export function parseSlackPayload(payload, signingSecret = null, requestHeaders = {}, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid payload: expected object');
  }

  const {
    rawBody,
    nowMs = Date.now(),
    maxTimestampSkewSeconds = DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS,
    replayCache = defaultReplayCache,
    skipReplayCheck = false,
  } = options || {};

  const signature = getHeader(requestHeaders, SLACK_SIGNATURE_HEADER);
  const timestamp = getHeader(requestHeaders, SLACK_TIMESTAMP_HEADER);

  // Fail closed whenever a signing secret is configured
  if (signingSecret) {
    verifySlackSignatureStrict(payload, timestamp, signature, signingSecret, {
      rawBody,
      nowMs,
      maxTimestampSkewSeconds,
    });
  }

  let parsed = null;

  // Handle block_actions (button clicks)
  if (payload.type === 'block_actions') {
    parsed = parseSlackBlockActions(payload);
  }
  // Handle view_submission (modal submissions)
  else if (payload.type === 'view_submission') {
    parsed = parseSlackViewSubmission(payload);
  }
  // Handle interactive_message (legacy attachments)
  else if (payload.type === 'interactive_message') {
    parsed = parseSlackInteractiveMessage(payload);
  }
  else {
    throw new Error(`Unsupported Slack payload type: ${payload.type || 'unknown'}`);
  }

  // Validate required fields
  if (!parsed.milestoneId) {
    throw new Error('Missing milestoneId in payload');
  }
  if (!parsed.projectId) {
    throw new Error('Missing projectId in payload');
  }
  if (!['approve', 'reject'].includes(parsed.decision)) {
    throw new Error(`Invalid decision: ${parsed.decision}. Must be 'approve' or 'reject'`);
  }

  const deliveryId = normalizeDeliveryId(
    getHeader(requestHeaders, DELIVERY_ID_HEADER) || payload.deliveryId || payload.delivery_id
  );

  // Enforce replay protection AFTER signature verification and payload validation
  if (!skipReplayCheck) {
    if (deliveryId) {
      assertNotReplay(`slack:delivery:${deliveryId}`, replayCache, nowMs);
    } else if (signingSecret && signature) {
      assertNotReplay(`slack:sig:${signature}`, replayCache, nowMs);
    }
  }

  return {
    ...parsed,
    ...(deliveryId ? { deliveryId } : {}),
    source: 'slack',
    webhookProvider: 'slack',
    timestamp: new Date().toISOString(),
  };
}

/**
 * Parse Slack block_actions payloads (button clicks)
 * Value format: "approve:ms_123:proj_456" or "reject:ms_123:proj_456"
 */
function parseSlackBlockActions(payload) {
  const actions = payload.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new Error('No actions found in block_actions payload');
  }

  const action = actions[0];
  if (!action.value) {
    throw new Error('Action value is empty');
  }

  // Parse value format: "decision:ms_id:proj_id" or "decision:ms_id:proj_id:reason"
  const parts = action.value.split(':');
  if (parts.length < 3) {
    throw new Error('Invalid action value format. Expected: decision:ms_id:proj_id[:reason]');
  }

  const [decision, milestoneId, projectId, ...reasonParts] = parts;
  const reason = reasonParts.length > 0 ? reasonParts.join(':') : null;

  return {
    milestoneId,
    projectId,
    decision,
    operatorId: payload.user?.id || payload.user?.name || 'unknown',
    reason,
    slackData: {
      actionId: action.action_id,
      blockId: action.block_id,
      channelId: payload.channel?.id,
      responseUrl: payload.response_url,
      triggerId: payload.trigger_id,
    },
  };
}

/**
 * Parse Slack view_submission payloads (modal submissions)
 */
function parseSlackViewSubmission(payload) {
  const view = payload.view;
  const values = view.values || {};

  // Extract values from modal fields
  const extractValue = (blockId, actionId) => {
    const block = values[blockId];
    if (!block) return null;
    const field = block[actionId];
    return field ? field.value : null;
  };

  // Try common field names
  const milestoneId = extractValue('milestoneBlock', 'milestoneId') ||
                     extractValue('milestone', 'id') ||
                     extractValue('meta', 'milestoneId') ||
                     payload.user?.id; // fallback (not ideal)
  
  const projectId = extractValue('projectBlock', 'projectId') ||
                    extractValue('project', 'id') ||
                    extractValue('meta', 'projectId');

  const decision = extractValue('decisionBlock', 'decision') ||
                   extractValue('decision', 'select');

  const reason = extractValue('reasonBlock', 'reason') ||
                 extractValue('reason', 'textarea') ||
                 extractValue('feedback', 'textarea');

  if (!milestoneId || !projectId || !decision) {
    throw new Error('Missing required fields in view_submission. Expected milestoneId, projectId, and decision blocks.');
  }

  return {
    milestoneId,
    projectId,
    decision,
    operatorId: payload.user?.id || payload.user?.name || 'unknown',
    reason,
    slackData: {
      viewId: view.id,
      viewType: view.type,
      channelId: payload.team?.id,
      responseUrl: payload.response_url,
      triggerId: payload.trigger_id,
    },
  };
}

/**
 * Parse legacy interactive_message payloads
 */
function parseSlackInteractiveMessage(payload) {
  const callbackId = payload.callback_id;
  const actions = payload.actions || [];

  // Extract from callback_id format: "approve:ms_123:proj_456"
  if (callbackId && callbackId.includes(':')) {
    const parts = callbackId.split(':');
    if (parts.length >= 3) {
      const [prefix, milestoneId, projectId] = parts;
      const action = actions[0];
      const decision = action?.value || (payload.selected_option?.value || 'approve');
      
      return {
        milestoneId,
        projectId,
        decision,
        operatorId: payload.user?.id || payload.user?.name || 'unknown',
        reason: null,
        slackData: {
          callbackId,
          channelId: payload.channel?.id,
        },
      };
    }
  }

  throw new Error('Unable to parse interactive_message payload');
}

/**
 * Verify Slack signature strictly using HMAC-SHA256 over raw body bytes,
 * timing-safe comparison, and timestamp skew validation.
 * Throws on any missing/invalid parameter, stale timestamp, or mismatch.
 */
function verifySlackSignatureStrict(payload, timestamp, signature, signingSecret, options = {}) {
  if (!signingSecret) {
    throw new Error('Slack signature verification failed: missing signing secret');
  }
  if (!signature) {
    log.warn('Missing X-Slack-Signature header');
    throw new Error('Slack signature verification failed: missing X-Slack-Signature header');
  }
  if (!timestamp) {
    log.warn('Missing X-Slack-Request-Timestamp header');
    throw new Error('Slack signature verification failed: missing X-Slack-Request-Timestamp header');
  }

  const maxSkewSeconds = typeof options.maxTimestampSkewSeconds === 'number' && options.maxTimestampSkewSeconds >= 0
    ? options.maxTimestampSkewSeconds
    : DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS;
  const parsedTimestamp = Number(timestamp);
  if (!Number.isFinite(parsedTimestamp) || parsedTimestamp <= 0) {
    log.warn('Invalid X-Slack-Request-Timestamp header');
    throw new Error('Slack signature verification failed: invalid X-Slack-Request-Timestamp header');
  }
  const nowSeconds = (typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()) / 1000;
  if (Math.abs(nowSeconds - parsedTimestamp) > maxSkewSeconds) {
    log.warn('Stale Slack request timestamp rejected', {
      skewSeconds: Math.round(Math.abs(nowSeconds - parsedTimestamp)),
      maxSkewSeconds,
    });
    throw new Error('Slack signature verification failed: timestamp outside allowed skew window');
  }

  const rawBodyBuf = resolveRawBodyBuffer(payload, options.rawBody);
  const sigBase = Buffer.concat([
    Buffer.from(`${timestamp}:`, 'utf8'),
    rawBodyBuf,
  ]);
  const expectedSignature = `v0=${createHmac('sha256', signingSecret).update(sigBase).digest('hex')}`;

  if (!safeCompare(signature, expectedSignature)) {
    throw new Error('Slack signature verification failed');
  }
}

/**
 * Parse generic webhook payloads (custom approval systems, REST APIs)
 * Expected payload format:
 * {
 *   milestoneId: string,
 *   projectId: string,
 *   decision: 'approve' | 'reject',
 *   operatorId: string (optional),
 *   reason: string (optional),
 *   deliveryId: string (optional, for webhook tracking),
 *   metadata: Object (optional, provider-specific data)
 * }
 * 
 * @param {Object} payload - Generic webhook payload
 * @param {string} webhookSecret - Shared secret for HMAC verification (optional; fails closed when set)
 * @param {Object} requestHeaders - HTTP headers including X-Signature (case-insensitive)
 * @param {Object} options - Optional { rawBody, nowMs, replayCache, skipReplayCheck }
 * @returns {Object} Parsed approval data: { milestoneId, projectId, decision, operatorId, reason, source: 'webhook', webhookData: {...} }
 * @throws {Error} If payload format is invalid, signature verification fails, or replay is detected
 */
export function parseGenericWebhookPayload(payload, webhookSecret = null, requestHeaders = {}, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid payload: expected object');
  }

  const {
    rawBody,
    nowMs = Date.now(),
    replayCache = defaultReplayCache,
    skipReplayCheck = false,
  } = options || {};

  const signature = getHeader(requestHeaders, GENERIC_SIGNATURE_HEADER);

  // Fail closed whenever a webhook secret is configured
  if (webhookSecret) {
    if (!signature) {
      log.warn('Missing X-Signature header');
      throw new Error('Webhook signature verification failed: missing X-Signature header');
    }
    if (!verifyGenericSignature(payload, signature, webhookSecret, rawBody)) {
      throw new Error('Webhook signature verification failed');
    }
  }

  // Extract and validate required fields
  const milestoneId = payload.milestoneId || payload.milestone_id;
  const projectId = payload.projectId || payload.project_id;
  const decision = payload.decision;
  const operatorId = payload.operatorId || payload.operator_id || payload.userId || payload.user_id || 'webhook';
  const reason = payload.reason || payload.comment || null;
  const deliveryId = normalizeDeliveryId(
    payload.deliveryId || payload.delivery_id || getHeader(requestHeaders, DELIVERY_ID_HEADER)
  );
  const userAgent = getHeader(requestHeaders, USER_AGENT_HEADER) || null;

  if (!milestoneId) {
    throw new Error('Missing milestoneId in payload');
  }
  if (!projectId) {
    throw new Error('Missing projectId in payload');
  }
  if (!['approve', 'reject'].includes(decision)) {
    throw new Error(`Invalid decision: ${decision}. Must be 'approve' or 'reject'`);
  }

  // Enforce replay protection AFTER signature verification and payload validation
  if (!skipReplayCheck && deliveryId) {
    assertNotReplay(`generic:delivery:${deliveryId}`, replayCache, nowMs);
  }

  return {
    milestoneId,
    projectId,
    decision,
    operatorId,
    reason,
    source: 'webhook',
    webhookProvider: 'generic',
    deliveryId,
    timestamp: new Date().toISOString(),
    webhookData: {
      headers: {
        'X-Delivery-ID': deliveryId,
        'User-Agent': userAgent,
      },
      metadata: payload.metadata || {},
    },
  };
}

/**
 * Verify generic webhook signature using HMAC-SHA256 over raw body bytes
 * and constant-time comparison via crypto.timingSafeEqual.
 * @param {Object} payload - Request body as JSON
 * @param {string} signature - X-Signature header value
 * @param {string} secret - Shared secret
 * @param {Buffer|string} [rawBody] - Exact raw HTTP request body bytes
 * @returns {boolean}
 */
function verifyGenericSignature(payload, signature, secret, rawBody) {
  if (!signature || !secret) {
    log.warn('Missing signature verification parameters');
    return false;
  }

  const rawBodyBuf = resolveRawBodyBuffer(payload, rawBody);
  const expectedSignature = `sha256=${createHmac('sha256', secret).update(rawBodyBuf).digest('hex')}`;

  return safeCompare(signature, expectedSignature);
}

/**
 * Unified approval parser that auto-detects payload type
 * @param {Object} payload - Webhook payload
 * @param {Object} options - Parsing options including secrets, headers, rawBody, replayCache, etc.
 * @returns {Object} Parsed approval data with source identification
 */
export function parseApprovalPayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid payload: expected object');
  }

  const {
    slackSigningSecret,
    webhookSecret,
    requestHeaders = {},
    rawBody,
    nowMs,
    maxTimestampSkewSeconds,
    replayCache,
    skipReplayCheck,
  } = options;

  // Auto-detect Slack payloads (case-insensitive header lookup)
  const hasSlackSignatureHeader = Boolean(getHeader(requestHeaders, SLACK_SIGNATURE_HEADER));
  const isSlack = payload.type === 'block_actions' ||
      payload.type === 'view_submission' ||
      payload.type === 'interactive_message' ||
      hasSlackSignatureHeader;

  if (isSlack) {
    // Prevent provider-confusion bypass when only webhookSecret is configured
    if (!slackSigningSecret && webhookSecret) {
      throw new Error('Slack signature verification failed: Slack signing secret is not configured');
    }
    return parseSlackPayload(payload, slackSigningSecret, requestHeaders, {
      rawBody,
      nowMs,
      maxTimestampSkewSeconds,
      replayCache,
      skipReplayCheck,
    });
  }

  // Prevent provider-confusion bypass when only slackSigningSecret is configured
  if (!webhookSecret && slackSigningSecret) {
    throw new Error('Webhook signature verification failed: webhook signing secret is not configured');
  }

  // Default to generic webhook parser
  return parseGenericWebhookPayload(payload, webhookSecret, requestHeaders, {
    rawBody,
    nowMs,
    replayCache,
    skipReplayCheck,
  });
}
