// Exact-call frozen consent (NVIDIA Control 4).
//
// A dangerous call is approved for ONE exact execution descriptor, by ONE operator, until ONE
// expiry, and may be consumed exactly once. The descriptor is canonicalized and hashed so the
// approval can be re-verified against the LIVE descriptor immediately before dispatch: any change
// to project, subject, target, cwd, environment, operation, ordered args, executable digest,
// secret version references or observed state fails closed.
//
// Secret values never enter the record: environment values are reduced to per-key SHA-256 digests
// and secrets are referenced by version only.
import { createHash, randomBytes } from 'crypto';

/** Descriptor fields covered by the exact-call hash, in canonical order. */
export const EXACT_CALL_FIELDS = Object.freeze([
  'projectId', 'subjectId', 'subjectVersion', 'target', 'cwd', 'envDigests',
  'operation', 'args', 'executableDigest', 'secretVersionRefs', 'observedSha',
]);

const REQUIRED_STRINGS = ['projectId', 'target', 'operation'];
const NULLABLE_STRINGS = ['subjectId', 'subjectVersion', 'cwd', 'executableDigest', 'observedSha'];
const SHA256_HEX = /^[a-f0-9]{64}$/;

export const EXACT_CALL_CONSENT_CODES = Object.freeze([
  'EXACT_CALL_HASH_MISMATCH', 'CONSENT_EXPIRED', 'CONSENT_ALREADY_CONSUMED', 'CONSENT_MISSING_OPERATOR',
  'LEGACY_UNBOUND_CONSENT', 'CONSENT_RECORD_INVALID', 'EXACT_CALL_DESCRIPTOR_INVALID', 'CONSENT_EXPIRY_INVALID',
  'LIVE_DESCRIPTOR_REQUIRED',
]);

export class ExactCallConsentError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'ExactCallConsentError';
    this.code = code;
    this.detail = detail;
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Deterministic JSON: object keys sorted at every depth. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function invalid(detail) {
  throw new ExactCallConsentError('EXACT_CALL_DESCRIPTOR_INVALID', `Invalid exact-call descriptor: ${detail}`, { detail });
}

function normalizeArgs(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map(a => {
    if (a === null || !['string', 'number', 'boolean'].includes(typeof a)) invalid('args must be strings');
    return String(a);
  });
}

/**
 * Canonical payload of an execution descriptor. Accepts a raw environment object (`env`, reduced
 * to per-key digests — raw values are discarded) or an already-digested `envDigests` map, never both.
 * @returns {object} plain (unfrozen) canonical payload; hashing it again is idempotent.
 */
export function canonicalExactCallPayload(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) invalid('descriptor must be an object');

  const out = {};
  for (const field of REQUIRED_STRINGS) {
    if (typeof descriptor[field] !== 'string' || !descriptor[field]) invalid(`${field} must be a non-empty string`);
    out[field] = descriptor[field];
  }
  for (const field of NULLABLE_STRINGS) {
    const v = descriptor[field];
    if (v !== undefined && v !== null && typeof v !== 'string') invalid(`${field} must be a string or null`);
    out[field] = v ?? null;
  }

  const rawEnvironment = descriptor.env;
  const hasRawEnvironment = rawEnvironment !== undefined && rawEnvironment !== null;
  const givenDigests = descriptor.envDigests;
  const hasDigests = givenDigests !== undefined && givenDigests !== null;
  if (hasRawEnvironment && hasDigests) invalid('pass either env or envDigests, not both');
  // No prototype: an own environment key named `__proto__` or `constructor` is an ordinary key.
  const envDigests = Object.create(null);
  if (hasRawEnvironment) {
    if (typeof rawEnvironment !== 'object' || Array.isArray(rawEnvironment)) invalid('env must be an object');
    for (const key of Object.keys(rawEnvironment).sort()) {
      const value = rawEnvironment[key];
      if (value === undefined || value === null) continue;
      if (!['string', 'number', 'boolean'].includes(typeof value) && (typeof value !== 'object' || Array.isArray(value))) {
        invalid(`env.${key} must be a string, number, boolean or plain object`);
      }
      envDigests[key] = sha256(typeof value === 'string' ? value : stableStringify(value));
    }
  } else if (hasDigests) {
    if (typeof givenDigests !== 'object' || Array.isArray(givenDigests)) invalid('envDigests must be an object');
    for (const key of Object.keys(givenDigests).sort()) {
      const digest = givenDigests[key];
      if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) invalid(`envDigests.${key} must be a sha256 hex digest`);
      envDigests[key] = digest;
    }
  }
  out.envDigests = envDigests;

  out.args = normalizeArgs(descriptor.args);
  const refs = descriptor.secretVersionRefs ?? [];
  if (!Array.isArray(refs) || refs.some(r => typeof r !== 'string')) invalid('secretVersionRefs must be an array of strings');
  out.secretVersionRefs = [...refs].sort();
  return out;
}

/** SHA-256 (hex) over the canonical payload of `descriptor`. */
export function computeExactCallHash(descriptor) {
  return sha256(stableStringify(canonicalExactCallPayload(descriptor)));
}

/** Consumption key: one consent record (hash + nonce) maps to exactly one consumption. */
export function exactCallConsumeKey(consent) {
  return `${consent?.exactCallHash}:${consent?.nonce}`;
}

/**
 * In-process single-use store. `consume` is synchronous, so exactly one caller ever gets `true`
 * per key, however many consumers race. Swap in a durable store with the same contract where
 * consumption must survive a restart.
 */
export function createMemoryConsumeStore() {
  const consumed = new Map();
  return {
    has: (key) => consumed.has(key),
    get: (key) => consumed.get(key) ?? null,
    consume: (key, consumedAt) => {
      if (consumed.has(key)) return false;
      consumed.set(key, consumedAt ?? null);
      return true;
    },
    /** Give a consumption back when the write it was spent on did not commit. */
    release: (key) => consumed.delete(key),
  };
}

function deepFreeze(value) {
  for (const v of Object.values(value)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(value);
}

/**
 * Mint the immutable consent record an operator issues after reviewing the exact call.
 * `binding` identifies the approval request the operator is answering (e.g. `{ requestId, milestoneId,
 * campaignId }`); a consumer compares it on every write so a replacement request needs fresh consent.
 * @throws {ExactCallConsentError} CONSENT_MISSING_OPERATOR / CONSENT_EXPIRY_INVALID / EXACT_CALL_DESCRIPTOR_INVALID
 */
export function createFrozenConsent({ descriptor, operatorId, expiresAt, nonce = null, issuedAt = Date.now(), binding = null }) {
  const payload = canonicalExactCallPayload(descriptor);
  if (typeof operatorId !== 'string' || !operatorId.trim()) {
    throw new ExactCallConsentError('CONSENT_MISSING_OPERATOR', 'Exact-call consent requires an operator');
  }
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt) {
    throw new ExactCallConsentError('CONSENT_EXPIRY_INVALID', 'Exact-call consent expiry must be after issue time');
  }
  if (binding !== null && (typeof binding !== 'object' || Array.isArray(binding))) {
    throw new ExactCallConsentError('CONSENT_RECORD_INVALID', 'Consent binding must be an object');
  }
  return deepFreeze({
    exactCallHash: sha256(stableStringify(payload)),
    reviewedFields: payload,
    operatorId,
    nonce: nonce ?? randomBytes(16).toString('hex'),
    issuedAt,
    expiresAt,
    consumedAt: null,
    binding: binding ? { ...binding } : null,
  });
}

const fail = (code, message, detail = {}) => ({ ok: false, code, message, ...detail });

/**
 * Re-verify a frozen consent against the LIVE descriptor and consume it, immediately before
 * dispatch. Fails closed on any mismatch; never consumes on a failed verification.
 * The record must be complete (operator, nonce, reviewed fields matching the hash, finite times) and
 * inside its validity window (`issuedAt <= now < expiresAt`).
 * @param {object} consent
 * @param {object} liveDescriptor
 * @param {{ now?: number, consumeStore?: object, requireExactCall?: boolean, consume?: boolean }} [options]
 *   `consume: false` performs every check (including "already consumed") without consuming.
 *   `consumeStore.release(key)` (optional) hands back a consumption whose write did not commit.
 * @returns {{ ok: boolean, code: string, message?: string, exactCallHash?: string, consumedAt?: number, operatorId?: string, nonce?: string }}
 */
export function verifyAndConsumeExactCallConsent(consent, liveDescriptor, { now = Date.now(), consumeStore = null, requireExactCall = true, consume = true } = {}) {
  const bound = !!consent && typeof consent.exactCallHash === 'string' && !!consent.exactCallHash;
  if (!bound) {
    return requireExactCall
      ? fail('LEGACY_UNBOUND_CONSENT', 'Approval is not bound to an exact call')
      : { ok: true, code: 'EXACT_CALL_NOT_REQUIRED' };
  }
  if (typeof consent.operatorId !== 'string' || !consent.operatorId.trim()) {
    return fail('CONSENT_MISSING_OPERATOR', 'Exact-call consent has no operator of record');
  }
  // A record is complete or it is nothing: a nonce, the reviewed fields, and finite issue/expiry times.
  if (typeof consent.nonce !== 'string' || !consent.nonce) {
    return fail('CONSENT_RECORD_INVALID', 'Consent record has no nonce');
  }
  if (!consent.reviewedFields || typeof consent.reviewedFields !== 'object' || Array.isArray(consent.reviewedFields)) {
    return fail('CONSENT_RECORD_INVALID', 'Consent record carries no reviewed fields');
  }
  let reviewedHash;
  try {
    reviewedHash = computeExactCallHash(consent.reviewedFields);
  } catch {
    reviewedHash = null;
  }
  if (reviewedHash !== consent.exactCallHash) {
    return fail('CONSENT_RECORD_INVALID', 'Consent record does not match its reviewed fields', { expected: consent.exactCallHash });
  }
  if (!Number.isFinite(consent.issuedAt) || !Number.isFinite(consent.expiresAt)) {
    return fail('CONSENT_RECORD_INVALID', 'Consent record has no finite issue and expiry time');
  }
  // Valid only inside its own window: issuedAt <= now < expiresAt.
  if (now < consent.issuedAt) {
    return fail('CONSENT_EXPIRED', 'Exact-call consent is not valid yet (issued after now)', { exactCallHash: consent.exactCallHash });
  }

  let liveHash;
  try {
    liveHash = computeExactCallHash(liveDescriptor);
  } catch (err) {
    return fail('EXACT_CALL_HASH_MISMATCH', `Live exact call cannot be canonicalized: ${err.message}`, { expected: consent.exactCallHash, actual: null });
  }
  if (liveHash !== consent.exactCallHash) {
    return fail('EXACT_CALL_HASH_MISMATCH', 'Live exact call differs from the reviewed exact call', { expected: consent.exactCallHash, actual: liveHash });
  }
  if (!Number.isFinite(consent.expiresAt) || !(now < consent.expiresAt)) {
    return fail('CONSENT_EXPIRED', 'Exact-call consent expired', { exactCallHash: consent.exactCallHash });
  }

  const key = exactCallConsumeKey(consent);
  const store = consumeStore ?? defaultConsumeStore;
  if (consent.consumedAt != null || store.has(key)) {
    return fail('CONSENT_ALREADY_CONSUMED', 'Exact-call consent was already consumed', { exactCallHash: consent.exactCallHash });
  }
  if (consume && !store.consume(key, now)) {
    return fail('CONSENT_ALREADY_CONSUMED', 'Exact-call consent was already consumed', { exactCallHash: consent.exactCallHash });
  }
  return {
    ok: true, code: consume ? 'CONSUMED' : 'VERIFIED', exactCallHash: consent.exactCallHash,
    consumedAt: consume ? now : null, operatorId: consent.operatorId, nonce: consent.nonce,
  };
}

const defaultConsumeStore = createMemoryConsumeStore();
