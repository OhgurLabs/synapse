/**
 * Fail-closed executor for Loop effect nodes (shell / http / webhook).
 *
 * Separation of Authority (NVIDIA Control 1): the ONLY programs a Loop can run are the operations registered
 * here, from the exact pinned file bytes, with fixed arguments and a fixed environment. Nothing a caller
 * supplies — manifest config, run params, packet data — can name a program, an argument or an environment
 * variable; a config that tries is refused before any child exists. Reconciliation Instead of Replay
 * (Control 3): receipt reconciliation lives in the engine (loops.js), which replays a committed
 * `effect_receipts` row for the stable sideEffectKey and never calls this adapter for it. Only errors
 * raised before a child existed carry `dispatchProvenAbsent`, and the engine releases a claim ONLY for those.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LoopError } from './loops.js';
import { MAX_OUTPUT_BYTES, MAX_VERIFIED_FILE_BYTES, runVerifiedFile } from './verified-exec.js';

const SHA256_RE = /^[a-f0-9]{64}$/;

/** Host ceiling on any single effect execution, regardless of the node's own timeoutMs. */
export const MAX_EFFECT_TIMEOUT_MS = 180_000;

/** Config keys that would let a caller choose WHAT runs, WHERE, or under WHICH environment. */
export const FORBIDDEN_CONFIG_KEYS = Object.freeze(['command', 'args', 'argv', 'path', 'executablePath', 'env', 'cwd', 'shell']);

/** Compiles one registration into an immutable allowlist entry, or refuses to construct the executor. */
function compileRegistration(operationId, spec) {
  const refuse = (detail) => { throw new Error(`Effect registration "${operationId}" is not executable: ${detail}`); };
  if (typeof spec?.executablePath !== 'string' || !spec.executablePath.startsWith('/')) refuse('executablePath must be an absolute path');
  if (typeof spec.digest !== 'string' || !SHA256_RE.test(spec.digest)) refuse('digest must be a 64-hex SHA-256');
  if (spec.effect !== 'read-only') refuse('only read-only effects may be executed');
  if (!Array.isArray(spec.fixedArgs) || spec.fixedArgs.some(arg => typeof arg !== 'string')) refuse('fixedArgs must be an array of strings');
  return Object.freeze({
    operationId,
    executablePath: spec.executablePath,
    digest: spec.digest,
    fixedArgs: Object.freeze([...spec.fixedArgs]),
  });
}

/** A refusal raised before any child existed: the engine may release the receipt claim for it. */
function refuseAbsent(code, message) {
  return Object.assign(new LoopError(code, message, { statusCode: 400 }), { dispatchProvenAbsent: true });
}

/**
 * @param {Record<string, object>} operations - `effectRegistry.operations`-shaped entries. Entries without an
 *   `executablePath` (in-process template adapters) are not executable and are not allowlisted.
 * @param {{ maxTimeoutMs?: number }} [options] - host ceiling on one execution (default MAX_EFFECT_TIMEOUT_MS).
 * @returns {Function} the `executeEffect` adapter for createLoopEngine.
 */
export function createEffectExecutor(operations = {}, { maxTimeoutMs = MAX_EFFECT_TIMEOUT_MS } = {}) {
  const ceiling = Math.max(100, Number(maxTimeoutMs) || MAX_EFFECT_TIMEOUT_MS);
  const allowlist = new Map();
  for (const [operationId, spec] of Object.entries(operations)) {
    if (typeof spec?.executablePath !== 'string') continue;
    allowlist.set(operationId, compileRegistration(operationId, spec));
  }

  return async function executeEffect({ operationId, effect, config = {}, signal = null, timeoutMs = null }) {
    if (config != null && typeof config !== 'object') {
      throw refuseAbsent('EFFECT_OVERRIDE_FORBIDDEN', `Effect "${operationId}" config must be an object`);
    }
    const override = Object.keys(config || {}).find(key => FORBIDDEN_CONFIG_KEYS.includes(key));
    if (override !== undefined) {
      throw refuseAbsent('EFFECT_OVERRIDE_FORBIDDEN', `Effect "${operationId}" config may not set "${override}": programs, arguments and environments are fixed by registration`);
    }
    const reg = allowlist.get(operationId);
    if (!reg) {
      throw refuseAbsent('EFFECT_NOT_ALLOWLISTED', `Operation "${operationId}" is not a registered executable effect`);
    }
    if (effect !== 'read-only') {
      throw refuseAbsent('EFFECT_NOT_READ_ONLY', `Operation "${operationId}" may only run as a read-only effect, not "${effect}"`);
    }
    const requested = Number(timeoutMs);
    const limit = Math.min(Number.isFinite(requested) && requested > 0 ? requested : ceiling, ceiling);
    try {
      return await runVerifiedFile({
        path: reg.executablePath,
        digest: reg.digest,
        label: `Effect "${operationId}"`,
        args: [...reg.fixedArgs],
        timeoutMs: limit,
        signal,
        maxBuffer: MAX_OUTPUT_BYTES,
        maxBytes: MAX_VERIFIED_FILE_BYTES,
      });
    } catch (err) {
      if (err?.dispatchProvenAbsent === true) {
        if (err.code === 'EXEC_DIGEST_MISMATCH') throw refuseAbsent('EFFECT_DIGEST_MISMATCH', err.message);
        throw refuseAbsent('EFFECT_FILE_REFUSED', err.message);
      }
      const code = {
        EXEC_TIMEOUT: 'EFFECT_TIMEOUT',
        EXEC_ABORTED: 'EFFECT_ABORTED',
        EXEC_OUTPUT_TOO_LARGE: 'EFFECT_OUTPUT_TOO_LARGE',
        EXEC_FAILED: 'EFFECT_FAILED',
      }[err.code] || 'EFFECT_FAILED';
      throw Object.assign(new LoopError(code, `Effect "${operationId}" ${err.message}`, { statusCode: 500 }), {
        childSettled: err.childSettled === true,
      });
    }
  };
}

/** The staged Synapse hygiene audit, as a read-only Loop effect (pinned bytes, fixed args).
 *  digest is sha256 of ops/scripts/synapse-hygiene-audit.sh; deploy copies that file to executablePath.
 *  Defaults to ~/.local/bin/synapse-hygiene-audit.sh; override via SYNAPSE_HYGIENE_AUDIT_PATH. */
export const HYGIENE_AUDIT_EFFECT = Object.freeze({
  operationId: 'synapse-hygiene-audit.sh',
  executablePath: process.env.SYNAPSE_HYGIENE_AUDIT_PATH || join(homedir(), '.local', 'bin', 'synapse-hygiene-audit.sh'),
  digest: '3a92465cd7f298c422b14ac86e30b1f4503cd670da7f0b52fa6ad78985a43041',
  effect: 'read-only',
  fixedArgs: Object.freeze(['--no-timestamp']),
});

/**
 * The pinned Synapse hygiene anchor runner. It lives in the repository like every other anchor runner
 * (fixtures/loops/<loop>/…); the orchestrator registers it under PROJECT_DIR and the engine verifies these
 * bytes before every run.
 */
export const HYGIENE_AUDIT_ANCHOR = Object.freeze({
  runnerId: 'synapse-hygiene-audit',
  runnerFile: 'fixtures/loops/synapse-hygiene-audit/synapse-hygiene-anchor.mjs',
  digest: '45ea9e930e6fc3baab2a0f4a3574867a27a91edbfd1ff777ce0bdcc48ea9927a',
});
