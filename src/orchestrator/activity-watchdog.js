import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const EXPIRY_CHECK_DEADLINE_MS = 6_000;
const CACHE_MAX_ENTRIES = 256;
const CACHE_MAX_AGE_MS = 60_000;

const clampDelay = (ms) => Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.floor(Number(ms) || 1)));
const yieldEventLoop = () => new Promise(resolve => setImmediate(resolve));

// Shared short-TTL async worktree snapshot cache so multiple watchdogs
// (outer withTimeout + inner CliAgent) share one git status/walk poll while
// keeping independent per-consumer lastSig cursors.
const snapshotCache = new Map();

function pruneSnapshotCache(now) {
  for (const [k, entry] of snapshotCache) {
    if (!entry.inflight && (now - entry.at) > CACHE_MAX_AGE_MS) {
      snapshotCache.delete(k);
    }
  }
  while (snapshotCache.size >= CACHE_MAX_ENTRIES) {
    let evicted = false;
    for (const [k, entry] of snapshotCache) {
      if (!entry.inflight) {
        snapshotCache.delete(k);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }
}

export function _getSnapshotCacheSize() {
  return snapshotCache.size;
}

function parseGitStatusPaths(statusBuf, maxPaths = 2_000) {
  const paths = [];
  let pos = 0;
  while (pos < statusBuf.length && paths.length < maxPaths) {
    const nul = statusBuf.indexOf(0, pos);
    if (nul === -1) break;
    const entry = statusBuf.subarray(pos, nul).toString('utf8');
    pos = nul + 1;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (relPath) paths.push(relPath);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const oldNul = statusBuf.indexOf(0, pos);
      if (oldNul === -1) break;
      pos = oldNul + 1;
    }
  }
  return paths;
}

async function resolveGitHead(worktreePath) {
  try {
    const res = await execFileAsync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], {
      cwd: worktreePath,
      timeout: 3000,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    });
    return (res.stdout || '').trim() || 'unborn';
  } catch (err) {
    // Only treat genuine unborn repo (no commits yet) as 'unborn'; propagate timeouts/kills
    // so we fall back or fail cleanly rather than pretending HEAD changed.
    if (err?.killed || err?.signal === 'SIGKILL' || err?.code === 'ETIMEDOUT') throw err;
    const msg = String(err?.stderr || err?.message || '');
    if (/unknown revision|ambiguous argument 'HEAD'|needed a single revision/i.test(msg)) {
      return 'unborn';
    }
    throw err;
  }
}

async function sampleGitWorktreeAsync(worktreePath) {
  const [statusRes, headRes] = await Promise.all([
    execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      {
        cwd: worktreePath,
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'buffer',
      },
    ),
    resolveGitHead(worktreePath),
  ]);

  const statusBuf = Buffer.isBuffer(statusRes.stdout)
    ? statusRes.stdout
    : Buffer.from(statusRes.stdout || '', 'utf8');
  const statusHash = createHash('sha256').update(statusBuf).digest('hex').slice(0, 16);
  const paths = parseGitStatusPaths(statusBuf, 2_000);

  let newest = 0;
  let sumMtime = 0;
  let totalSize = 0;
  let count = 0;

  for (let i = 0; i < paths.length; i += 32) {
    const batch = paths.slice(i, i + 32);
    const stats = await Promise.all(
      batch.map(rel => lstat(join(worktreePath, rel)).catch(() => null))
    );
    for (const st of stats) {
      if (!st || st.isSymbolicLink()) continue;
      count++;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      sumMtime += Math.floor(st.mtimeMs);
      if (!st.isDirectory()) totalSize += Number(st.size) || 0;
    }
  }

  return `git:${headRes}:${statusHash}:${count}:${totalSize}:${newest}:${sumMtime}`;
}

async function walkDirectoryAsync(worktreePath, maxEntries = 20_000) {
  let newest = 0;
  let sumMtime = 0;
  let totalSize = 0;
  let count = 0;
  let sinceYield = 0;
  const queue = [worktreePath];

  while (queue.length > 0 && count < maxEntries) {
    const dir = queue.shift();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (count >= maxEntries) break;
      if (
        entry.name === '.git'
        || entry.name === 'node_modules'
        || entry.name === '.synapse-worktrees'
        || entry.isSymbolicLink()
      ) continue;
      count++;
      sinceYield++;
      const full = join(dir, entry.name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        sumMtime += Math.floor(st.mtimeMs);
        if (!st.isDirectory()) totalSize += Number(st.size) || 0;
        if (entry.isDirectory()) queue.push(full);
      } catch { /* ignore transient file race */ }
      if (sinceYield >= 100) {
        sinceYield = 0;
        await yieldEventLoop();
      }
    }
  }
  return `fs:${count}:${totalSize}:${newest}:${sumMtime}`;
}

/**
 * Compute an async, non-blocking worktree signature so file edits reset the
 * inactivity watchdog without blocking the Node.js event loop.
 */
export async function sampleWorktreeActivityAsync(worktreePath, maxEntries = 20_000) {
  if (!worktreePath) return null;
  const hasGit = await lstat(join(worktreePath, '.git')).then(() => true, () => false);
  if (hasGit) {
    try {
      return await sampleGitWorktreeAsync(worktreePath);
    } catch { /* fall back to async directory walk */ }
  }
  return walkDirectoryAsync(worktreePath, maxEntries);
}

async function getSharedWorktreeSnapshot(worktreePath, ttlMs = 5_000) {
  const now = Date.now();
  const cached = snapshotCache.get(worktreePath);
  if (cached?.inflight) return cached.inflight;
  if (ttlMs > 0 && cached?.sig && (now - cached.at) < ttlMs) return cached.sig;

  pruneSnapshotCache(now);

  const inflight = sampleWorktreeActivityAsync(worktreePath)
    .then((sig) => {
      snapshotCache.set(worktreePath, { sig, at: Date.now(), inflight: null });
      return sig;
    })
    .catch((err) => {
      if (snapshotCache.get(worktreePath)?.inflight === inflight) {
        snapshotCache.delete(worktreePath);
      }
      throw err;
    });

  snapshotCache.set(worktreePath, {
    sig: cached?.sig ?? null,
    at: cached?.at ?? 0,
    inflight,
  });
  return inflight;
}

const sigPrefix = (sig) => {
  const idx = typeof sig === 'string' ? sig.indexOf(':') : -1;
  return idx >= 0 ? sig.slice(0, idx + 1) : '';
};

export function createWorktreeActivityChecker(worktreePath, { ttlMs: defaultTtlMs = 5_000 } = {}) {
  if (!worktreePath) return null;
  let lastSig = null;
  // Eagerly capture pre-spawn baseline asynchronously so edits during [0, pollMs)
  // are caught on the first poll instead of swallowed as baseline initialization.
  let baselinePromise = getSharedWorktreeSnapshot(worktreePath, 0)
    .then((sig) => {
      if (lastSig === null && sig) lastSig = sig;
      return sig;
    })
    .catch(() => null);

  return async (opts = {}) => {
    if (baselinePromise) {
      await baselinePromise;
      baselinePromise = null;
    }
    const ttlMs = Number.isFinite(Number(opts?.ttlMs)) ? Number(opts.ttlMs) : defaultTtlMs;
    const sig = await getSharedWorktreeSnapshot(worktreePath, ttlMs);
    if (!sig) return false;
    if (lastSig === null) {
      lastSig = sig;
      return false;
    }
    if (sigPrefix(sig) !== sigPrefix(lastSig)) {
      // Transient git: <-> fs: mode switch: re-baseline silently without false reset.
      lastSig = sig;
      return false;
    }
    if (sig !== lastSig) {
      lastSig = sig;
      return true;
    }
    return false;
  };
}

const EVIDENCE_MAX_ENTRIES = 4_096;
const EVIDENCE_MAX_COUNTERS = 512;
const EVIDENCE_MAX_ID_LINES = 512;
const EVIDENCE_ID_LINE_REPEATS = 3;
const EVIDENCE_LINE_CHARS = 64 * 1024;
const EVIDENCE_SEGMENT_CHARS = 256;
const EVIDENCE_MIN_NOVEL = 3;
const TOOL_LOOP_SPAN = 12;
const EVIDENCE_MAX_OPEN_CALLS = 64;
const FILE_SAMPLE_MAX_FILES = 200;
const FILE_SAMPLE_HEAD_BYTES = 512 * 1024;
const FILE_SAMPLE_TOTAL_BYTES = 16 * 1024 * 1024;

const KEEPALIVE_TYPE_RE = /^(?:ping|heartbeat|keep-?alive)$/i;
const KEEPALIVE_TEXT_RE = /\b(?:heartbeat|keep-?alive|still (?:running|working|alive|waiting))\b/i;
const TOOL_CALL_RE = /^(?:tool_?use|tool_?call|function_call|tool_execution_start|command_execution|mcp_tool_call)$/i;
const TOOL_RESULT_RE = /^(?:tool_?result|function_call_output|tool_execution_(?:update|end)|tool_output)$/i;
// Envelopes whose tool calls are half-parsed previews or replays of earlier turns.
const CALL_ECHO_RE = /^(?:message_start|content_block_start|turn_end|agent_end)$/;
const CALL_DONE_RE = /^(?:completed|failed|declined|error)$/;
const CALL_OUTPUT_KEY_RE = /^(?:aggregated_output|output|result|error)$/;
const VOLATILE_KEY_RE = /^(?:id|uuid|ts|time|type|role|model|provider|usage|cost|signature|status|.*(?:_id|Id|_at|At|_ms|Ms)|timestamp|duration.*)$/;
// Free-text labels a harness attaches beside an operative argument. They name
// a call rather than change what it does, so they must not distinguish a loop
// or count as novel generation. A tool whose payload is the description alone
// keeps it.
const DESCRIPTIVE_ARG_KEY_RE = /^(?:description|summary|label)$/i;
const CALL_META_KEY_RE = /^(?:name|toolName|tool_name|server|tool|exit_code|is_error)$/i;
const isDescriptiveKey = (key) => DESCRIPTIVE_ARG_KEY_RE.test(key);
const hasOperativeArg = (obj) => Object.keys(obj).some(key => (
  !VOLATILE_KEY_RE.test(key) && !CALL_META_KEY_RE.test(key) && !isDescriptiveKey(key)));
const stripDescriptiveArgs = (args) => {
  if (args === null || typeof args !== 'object' || Array.isArray(args) || !hasOperativeArg(args)) return args;
  const kept = {};
  for (const [key, value] of Object.entries(args)) {
    if (!isDescriptiveKey(key)) kept[key] = value;
  }
  return kept;
};
// Counters whose value is a duration, clock time, date or percentage are tickers.
// The leading \d stops a match from backing off to a shorter number.
const NOT_A_COUNT = String.raw`(?!\d|[:/]\d|\s*(?:%|(?:ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|days?)\b))`;
const WORK_UNITS = String.raw`tests?|specs?|suites?|cases?|assertions?|files?|modules?|packages?|crates?|targets?|objects?|steps?|tasks?|items?|rows?|records?|documents?|pages?|chunks?|batch(?:es)?|epochs?|shards?|examples?|migrations?`;
const FINISHED_WORK = String.raw`pass(?:ed|ing)?|completed|done|finished|processed|compiled|built`;
const COUNT = String.raw`(?<![\d/:])(\d+)`;
const COUNT_TOTAL = String.raw`\s*(?:\/|\bof\b)\s*\d+`;
const FINISHED_COUNTER_RE = new RegExp(
  String.raw`${COUNT}(?:${COUNT_TOTAL})?\s+(?:(?:${WORK_UNITS})\s+)?(?:${FINISHED_WORK})\b`, 'gi',
);
const CONTEXT_COUNTER_RES = [
  new RegExp(String.raw`${COUNT}${COUNT_TOTAL}${NOT_A_COUNT}`, 'i'),
  new RegExp(String.raw`\b(?:pass(?:ed)?|completed):?\s+(\d+)${NOT_A_COUNT}`, 'i'),
];
// Bare ratios need context: "Compiling 3 of 90 modules" vs "Retrying... step 3 of 90".
const WORK_COUNTER_RE = new RegExp(
  String.raw`\b(?:${WORK_UNITS}|${FINISHED_WORK}|complete|progress|compiling|build|building|linking)\b`, 'i',
);
const STALL_COUNTER_RE = /retr(?:y|ies)|attempt|\btr(?:y|ies|ying)\b|reconnect|error|exception|econn|refused|timeout|timed out|unavailable|unreachable|back-?off|\bwait|\bsleep|\bpoll|elapsed|uptime|remaining/i;
const ZERO_STALL_RE = /\b(?:0|no|zero)\s+(?:errors?|exceptions?|retries|timeouts?)\b/gi;
const countsWork = (line) => WORK_COUNTER_RE.test(line) && !STALL_COUNTER_RE.test(line.replace(ZERO_STALL_RE, ''));

function readWorkCounter(segment, countable) {
  FINISHED_COUNTER_RE.lastIndex = 0;
  // Only the lead-in to this counter can qualify it as a retry or wait.
  // Other fields, like ", 2 errors" or ", elapsed 30s", don't qualify it.
  for (let match; (match = FINISHED_COUNTER_RE.exec(segment));) {
    const fieldStart = segment.lastIndexOf(',', match.index) + 1;
    if (!STALL_COUNTER_RE.test(segment.slice(fieldStart, match.index))) return Number(match[1]);
  }
  if (countable) {
    for (const re of CONTEXT_COUNTER_RES) {
      const match = re.exec(segment);
      if (match) return Number(match[1]);
    }
  }
  return NaN;
}
const NOISE_FILE_RE = /(?:^|\/)(?:\.synapse|coverage)\/|\.(?:log|tmp|pid|swp)$/i;

const fingerprint = (text) => createHash('sha256').update(text).digest('base64').slice(0, 16);

// Drop the parts of a line that differ between identical iterations.
const maskVolatile = (text) => text
  .replace(/\/tmp\/\S+/g, '#')
  .replace(/\b(?:toolu|call|msg|ses|att|req|chatcmpl)[_-][\w-]+/g, '#')
  .replace(/\b[0-9a-f]{8,}(?:-[0-9a-f]{4,})*\b/gi, '#')
  .replace(/\d+/g, '#')
  .replace(/\s+/g, ' ')
  .trim();

// The value after "request id" and similar labels is an id whatever it looks like.
const LABELLED_ID_RE = new RegExp(
  String.raw`(?<![a-z])((?:request|req|trace|correlation|span|session|transaction|operation|activity)[\s_-]?id(?![a-z0-9])["'\\\s:=(\[<]+(?:is\s+)?)`
  + String.raw`[\w+/~-]+(?:[.:=][\w+/~-]+)*=*`, 'gi',
);
const LONG_TOKEN_RE = /[\w+/-]{16,}/g;
const LONG_PIECE_RE = /[\w-]{16,}/g;
// A plain word between slashes marks a path or URL, not base64: judge its parts.
const PATH_WORD_RE = /(?:^|\/)[a-z]{3,}(?:\/|$)/;
// Letter-class changes inside a token, and its word-like runs. Identifiers change
// class once per word; random ids change every two or three characters.
const CLASS_CHANGE_RE = /(?<=[a-z])[A-Z]|(?<=[A-Za-z])\d|(?<=\d)[A-Za-z]|(?<=[A-Z]{2})[a-z]/g;
const WORD_RUN_RE = /[A-Z][a-z]{2,}|[a-z]{3,}|[A-Z]{4,}/g;

const changesClass = (token, rate) => (token.match(CLASS_CHANGE_RE)?.length ?? 0) >= token.length * rate;

// Tuned on this repo's 18,870 long identifiers: 0.4% look random, against 99.6% of
// random 22-character ids. noteText catches most of the rest from their siblings.
function looksRandom(token) {
  if (!changesClass(token, 0.15)) return false;
  const words = (token.match(WORD_RUN_RE) ?? []).join('').length / token.length;
  // Several digit groups are rare in names, so those need clearer words.
  return words < (/\d\D+\d/.test(token) ? 0.9 : 0.8);
}
// Nearly every random id passes this, but so does one identifier in five.
const maybeRandom = (token) => changesClass(token, 0.12);

// Drop ids from a whole line, before it is cut into segments that could split one.
// Not used for call signatures, where collapsing two arguments would fake a loop.
const maskIds = (line, isId = looksRandom) => line
  .replace(LABELLED_ID_RE, '$1#')
  .replace(LONG_TOKEN_RE, (token) => (!PATH_WORD_RE.test(token) && isId(token)
    ? '#' : token.replace(LONG_PIECE_RE, (piece) => (isId(piece) ? '#' : piece))));

const callIdOf = (node) => node.toolCallId ?? node.tool_call_id ?? node.tool_use_id ?? node.call_id
  ?? node.part?.callID ?? node.id ?? null;

/**
 * Signature of a tool call from its name and operative arguments only.
 * Harnesses announce one call in several shapes and attach output, status,
 * exit code and descriptive labels to some.
 */
function callSignature(node) {
  const name = node.toolName ?? node.name ?? node.function?.name ?? node.tool ?? node.part?.tool ?? node.type;
  let args = node.arguments ?? node.args ?? node.input ?? node.parameters ?? node.command
    ?? node.function?.arguments ?? node.part?.state?.input;
  if (typeof args === 'string' && args[0] === '{') {
    try { args = JSON.parse(args); } catch { /* keep the raw string */ }
  }
  // Unknown shape: compare everything except what the call produced.
  if (args === undefined) args = node;
  const fromNode = args === node;
  args = stripDescriptiveArgs(args);
  const stable = JSON.stringify([node.server, name, args], (k, v) => (
    k && (VOLATILE_KEY_RE.test(k) || (fromNode && (CALL_OUTPUT_KEY_RE.test(k) || k === 'exit_code'))) ? undefined : v));
  return fingerprint(maskVolatile(stable));
}

/** Remember a key in a bounded LRU map. Returns true when it was not known. */
function rememberNovel(seen, key, max = EVIDENCE_MAX_ENTRIES) {
  const known = seen.delete(key);
  seen.set(key, true);
  if (seen.size > max) seen.delete(seen.keys().next().value);
  return !known;
}

/**
 * Bounded, async content sample: the committed tree plus a hash of each dirty
 * file. Unlike sampleWorktreeActivityAsync this ignores mtimes, so rewriting a
 * file with the same bytes is not evidence. Returns opaque keys, or null.
 */
export async function sampleWorktreeContentAsync(worktreePath) {
  if (!worktreePath) return null;
  const git = (args) => execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: worktreePath, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, encoding: 'buffer',
  });
  let statusBuf;
  const keys = [];
  try {
    const [status, tree] = await Promise.all([
      git(['status', '--porcelain=v1', '-z', '--untracked-files=all']),
      git(['rev-parse', 'HEAD^{tree}']).catch(() => null),
    ]);
    statusBuf = status.stdout;
    if (tree) keys.push(`tree:${tree.stdout.toString('utf8').trim()}`);
  } catch {
    return null;
  }
  let budget = FILE_SAMPLE_TOTAL_BYTES;
  const paths = parseGitStatusPaths(statusBuf).filter(p => !NOISE_FILE_RE.test(p)).slice(0, FILE_SAMPLE_MAX_FILES);
  for (const rel of paths) {
    const full = join(worktreePath, rel);
    const hash = createHash('sha256').update(rel).update('\0');
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        hash.update(await readlink(full));
      } else if (st.isFile()) {
        const length = Math.min(st.size, FILE_SAMPLE_HEAD_BYTES);
        if (length > budget) break;
        budget -= length;
        const handle = await open(full, 'r');
        try {
          const buf = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buf, 0, length, 0);
          hash.update(String(st.size)).update('\0').update(buf.subarray(0, bytesRead));
        } finally {
          await handle.close();
        }
      } else continue;
    } catch (err) {
      if (err?.code !== 'ENOENT') continue;
      hash.update('absent');
    }
    keys.push(`file:${hash.digest('base64').slice(0, 22)}`);
  }
  return keys;
}

/**
 * Bounded evidence of meaningful progress for one agent run. Keeps only hashes,
 * counters and timestamps, never content.
 *
 * Renews on: distinct file contents, rising counters of finished work, novel tool
 * results, or novel generated text. Does not renew on: heartbeats, timestamp
 * churn, retry or elapsed-time counters, output or errors repeated with new ids,
 * or a tool loop cycling through <= 2 calls.
 * A run that shows neither progress nor repetition (a long read, slow
 * inference) gets one grace window; real progress re-arms it. Grace never
 * suspends the inactivity watchdog, so a quiet hang still dies there.
 */
export function createProgressEvidence({ worktreePath = null, windowMs = 900_000 } = {}) {
  const seenText = new Map();
  const seenFiles = new Map();
  const counters = new Map();
  const idLines = new Map(); // masked line -> times seen with a random-looking id
  const streams = new Map();
  const novelAt = { text: [], result: [] };
  const repeatAt = [];
  const toolCalls = [];
  const openCalls = new Map(); // call id -> its entry, until the call settles
  let generated = '';
  let fileAt = null;
  let counterAt = null;
  let baselined = false;
  let graceUsed = false;
  let stopped = false;
  let inflight = null;

  const push = (ring) => { ring.push(Date.now()); if (ring.length > EVIDENCE_MIN_NOVEL) ring.shift(); };
  const fresh = (at) => at !== null && at !== undefined && (Date.now() - at) <= windowMs;
  const enough = (ring) => ring.length >= EVIDENCE_MIN_NOVEL && fresh(ring[0]);

  // Returns 1 for novel text, 0 for known text, null for nothing to judge.
  function noteSegment(raw, kind, countable) {
    const masked = maskVolatile(raw);
    if (!/[^\s#\W]/.test(masked)) return null;
    if (KEEPALIVE_TEXT_RE.test(masked)) return 0;
    const key = fingerprint(masked);
    const value = readWorkCounter(raw, countable);
    if (Number.isFinite(value)) {
      const prior = counters.get(key);
      if (prior !== undefined && value > prior) counterAt = Date.now();
      if (prior === undefined || value > prior) {
        counters.delete(key);
        counters.set(key, value);
        if (counters.size > EVIDENCE_MAX_COUNTERS) counters.delete(counters.keys().next().value);
      }
    }
    if (!rememberNovel(seenText, key)) return 0;
    push(novelAt[kind]);
    return 1;
  }

  // True when a line that kept all its tokens matches one that keeps repeating with
  // random ids: its odd token is then another id that happened to look like a name.
  function repeatsIdLine(rawLine, line) {
    const loose = maskIds(rawLine, maybeRandom);
    const hasId = line !== rawLine;
    if (!hasId && loose === line) return false;
    const key = fingerprint(maskVolatile(loose));
    const count = idLines.get(key) ?? 0;
    if (!hasId) return count >= EVIDENCE_ID_LINE_REPEATS;
    idLines.delete(key);
    idLines.set(key, count + 1);
    if (idLines.size > EVIDENCE_MAX_ID_LINES) idLines.delete(idLines.keys().next().value);
    return false;
  }

  function noteText(text, kind) {
    let novel = 0;
    let known = 0;
    for (const rawLine of text.split('\n')) {
      const line = maskIds(rawLine);
      if (repeatsIdLine(rawLine, line)) { known++; continue; }
      // Judged per line: "Retrying... step 3 of 9" splits into two segments.
      const countable = countsWork(line);
      for (const part of line.split(/[.!?;]+/)) {
        for (let i = 0; i < part.length; i += EVIDENCE_SEGMENT_CHARS) {
          const res = noteSegment(part.slice(i, i + EVIDENCE_SEGMENT_CHARS), kind, countable);
          if (res === 1) novel++;
          else if (res === 0) known++;
        }
      }
    }
    return { novel, known };
  }

  // Token deltas are judged per completed sentence, not per token.
  function noteDelta(text) {
    generated += text;
    const cut = Math.max(...['\n', '.', '!', '?', ';'].map(c => generated.lastIndexOf(c)));
    let ready = '';
    if (cut >= 0) {
      ready = generated.slice(0, cut + 1);
      generated = generated.slice(cut + 1);
    } else if (generated.length >= EVIDENCE_SEGMENT_CHARS) {
      ready = generated;
      generated = '';
    }
    return ready ? noteText(ready, 'text') : { novel: 0, known: 0 };
  }

  function findDelta(node, depth = 0) {
    if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 3) return null;
    const d = node.delta;
    if (typeof d === 'string') return d;
    if (d && typeof d === 'object') {
      const text = d.text ?? d.thinking ?? d.partial_json ?? d.content;
      return typeof text === 'string' ? text : null;
    }
    for (const value of Object.values(node)) {
      const found = findDelta(value, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }

  // One entry per logical call: a later sighting of an open call refines it.
  function noteCall(node) {
    const id = callIdOf(node);
    let entry = id === null ? undefined : openCalls.get(id);
    if (!entry) {
      entry = {};
      toolCalls.push(entry);
      if (toolCalls.length > TOOL_LOOP_SPAN) toolCalls.shift();
      if (id !== null) {
        openCalls.set(id, entry);
        if (openCalls.size > EVIDENCE_MAX_OPEN_CALLS) openCalls.delete(openCalls.keys().next().value);
      }
    }
    entry.sig = callSignature(node);
    entry.at = Date.now();
    // Some providers reuse ids, so a settled id may name a new call later.
    if (CALL_DONE_RE.test(node.status ?? node.part?.state?.status ?? '')) openCalls.delete(id);
  }

  function noteNode(node, kind, tally, depth = 0, { echo = false, inCall = false, produced = false } = {}) {
    if (typeof node === 'string') {
      const r = noteText(node, kind);
      tally.novel += r.novel;
      tally.known += r.known;
      return;
    }
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) noteNode(item, kind, tally, depth + 1, { echo, inCall, produced });
      return;
    }
    const type = String(node.type || '');
    const isResult = TOOL_RESULT_RE.test(type);
    const isCall = TOOL_CALL_RE.test(type);
    const scope = {
      echo: echo || CALL_ECHO_RE.test(type),
      inCall: inCall || isCall,
      produced: produced || isResult,
    };
    if (isCall && !scope.echo) noteCall(node);
    else if (isResult && !/update$/i.test(type)) openCalls.delete(callIdOf(node));
    const labelOnly = scope.inCall && !scope.produced && hasOperativeArg(node);
    for (const [k, v] of Object.entries(node)) {
      if (VOLATILE_KEY_RE.test(k)) continue;
      if (labelOnly && isDescriptiveKey(k)) continue;
      const isOutput = scope.inCall && !scope.produced && CALL_OUTPUT_KEY_RE.test(k);
      noteNode(v, isResult || isOutput ? 'result' : kind, tally, depth + 1,
        isOutput ? { ...scope, produced: true } : scope);
    }
  }

  function noteLine(line) {
    const text = line.trim();
    if (!text) return;
    let event = null;
    if (text[0] === '{') {
      try { event = JSON.parse(text); } catch { event = null; }
    }
    const tally = { novel: 0, known: 0 };
    if (event) {
      if (KEEPALIVE_TYPE_RE.test(String(event.type || ''))) {
        push(repeatAt);
        return;
      }
      const delta = findDelta(event);
      if (delta !== null) Object.assign(tally, noteDelta(delta));
      else noteNode(event, 'text', tally);
    } else {
      Object.assign(tally, noteText(text, 'text'));
    }
    if (!tally.novel && tally.known) push(repeatAt);
  }

  function observeOutput(chunk, streamName = 'stdout') {
    if (stopped || !chunk) return;
    let s = streams.get(streamName);
    if (!s) {
      s = { decoder: new StringDecoder('utf8'), buf: '', skipping: false };
      streams.set(streamName, s);
    }
    const parts = (typeof chunk === 'string' ? chunk : s.decoder.write(chunk)).split('\n');
    for (let i = 0; i < parts.length; i++) {
      const lineEnds = i < parts.length - 1;
      if (!s.skipping) {
        s.buf += parts[i];
        // An unterminated line stays bounded: judge its head, skip the rest.
        // Plain text has no frame to wait for, so it is judged sooner.
        const structured = /^\s*\{/.test(s.buf);
        if (s.buf.length > EVIDENCE_LINE_CHARS || (!structured && !lineEnds && s.buf.length > 1024)) {
          noteLine(s.buf.slice(0, EVIDENCE_LINE_CHARS));
          s.skipping = s.buf.length > EVIDENCE_LINE_CHARS;
          s.buf = '';
        }
      }
      if (lineEnds) {
        if (!s.skipping) noteLine(s.buf);
        s.buf = '';
        s.skipping = false;
      }
    }
  }

  function sample() {
    if (stopped || !worktreePath) return Promise.resolve();
    // Join a running sample, then take a new one so a checkpoint sees now.
    const prior = inflight ?? Promise.resolve();
    const run = prior.then(async () => {
      const keys = await sampleWorktreeContentAsync(worktreePath);
      if (stopped || !keys) return;
      let novel = false;
      for (const key of keys) novel = rememberNovel(seenFiles, key) || novel;
      if (novel && baselined) fileAt = Date.now();
      baselined = true;
    }).catch(() => {}).finally(() => { if (inflight === run) inflight = null; });
    inflight = run;
    return run;
  }

  function decide() {
    const tail = toolCalls.slice(-TOOL_LOOP_SPAN);
    const toolLoop = tail.length === TOOL_LOOP_SPAN
      && fresh(tail[tail.length - 1].at)
      && new Set(tail.map(c => c.sig)).size <= 2;
    let reason = null;
    if (fresh(fileAt)) reason = 'distinct_file_content';
    else if (fresh(counterAt)) reason = 'advancing_results';
    else if (enough(novelAt.result)) reason = 'novel_tool_results';
    else if (!toolLoop && enough(novelAt.text)) reason = 'novel_generation';
    if (reason) {
      graceUsed = false;
      return { renew: true, reason };
    }
    if (toolLoop) return { renew: false, reason: 'tool_loop' };
    if (enough(repeatAt)) return { renew: false, reason: 'repeated_output' };
    if (graceUsed) return { renew: false, reason: 'grace_exhausted' };
    graceUsed = true;
    return { renew: true, reason: 'quiet_grace' };
  }

  // Sample through the run so evidence carries a time; otherwise an edit from
  // minute 2 would look fresh at the first checkpoint.
  void sample();
  const timer = worktreePath
    ? setInterval(() => { if (!inflight) void sample(); }, clampDelay(windowMs / 3))
    : null;
  timer?.unref?.();

  return {
    observeOutput,
    sample,
    decide,
    stop() { stopped = true; if (timer) clearInterval(timer); },
    _sizes: () => ({ text: seenText.size, files: seenFiles.size, counters: counters.size, idLines: idLines.size, tools: toolCalls.length, openCalls: openCalls.size }),
  };
}

/**
 * Resolve the ordinary limit and outer bound for one default task run.
 * `renewable` is false whenever an explicit operator cap governs the run; then
 * the bound equals the ordinary limit and nothing changes for that run.
 */
export function resolveRunBounds({
  ceilingMs,
  tasks = {},
  sandbox = {},
  isVerbatim = false,
  agentTimeoutExplicit = false,
  providerTimeoutExplicit = false,
} = {}) {
  const fixed = { renewable: false, boundMs: ceilingMs, windowMs: null };
  const emergencyMs = Number(tasks?.emergencyCeilingMs);
  const windowMs = Number(tasks?.progressWindowMs);
  if (isVerbatim || !(emergencyMs > 0) || !(windowMs > 0)) return fixed;
  if (tasks.hardCeilingConfigured === true || agentTimeoutExplicit) return fixed;
  if (providerTimeoutExplicit && tasks.emergencyCeilingConfigured !== true) return fixed;
  const lifetimeCapMs = sandbox?.maxProcessLifetimeConfigured === true
    ? Number(sandbox.maxProcessLifetimeMs) - 300_000
    : Infinity;
  const boundMs = Math.min(emergencyMs, lifetimeCapMs);
  return boundMs > ceilingMs ? { renewable: true, boundMs, windowMs } : fixed;
}

/**
 * Create an activity-resetting stall watchdog bounded by a hard safety ceiling.
 * - Resets inactivity timer whenever touch(bytes) is called or async checkActivity() reports true.
 * - Joins any in-flight poll on expiry, forces a fresh ttlMs=0 check, and guards against touch() mid-await.
 * - With checkpointMs + progress, asks for evidence at the ordinary limit and
 *   renews one window at a time; hardCeilingMs is then the emergency bound.
 * - Distinguishes 'stall' ("stalled (no activity for Xs)") from 'ceiling' ("hit hard ceiling after Xs").
 */
export function createActivityWatchdog({
  inactivityTimeoutMs = null,
  hardCeilingMs = null,
  label = 'agent',
  onTimeout,
  onProgress = null,
  checkActivity = null,
  checkpointMs = null,
  checkpointWindowMs = null,
  progress = null,
  onCheckpoint = null,
} = {}) {
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let hadActivity = false;
  let totalActivityBytes = 0;
  let stopped = false;
  let inflightCheck = null;
  let inactivityTimer = null;
  let ceilingTimer = null;
  let checkpointTimer = null;
  let renewals = 0;
  let pollTimer = null;

  const hasInactivity = Number.isFinite(Number(inactivityTimeoutMs)) && Number(inactivityTimeoutMs) > 0;
  const hasCeiling = Number.isFinite(Number(hardCeilingMs)) && Number(hardCeilingMs) > 0;
  const effInactivity = hasInactivity ? Number(inactivityTimeoutMs) : null;
  const effCeiling = hasCeiling ? Number(hardCeilingMs) : null;
  const pollMs = effInactivity ? clampDelay(Math.min(30_000, Math.max(50, Math.floor(effInactivity / 4)))) : null;
  const snapshotTtlMs = pollMs ? Math.min(5_000, Math.max(15, Math.floor(pollMs / 2))) : 5_000;

  function stop() {
    stopped = true;
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    if (ceilingTimer) { clearTimeout(ceilingTimer); ceilingTimer = null; }
    if (checkpointTimer) { clearTimeout(checkpointTimer); checkpointTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    progress?.stop?.();
  }

  function makeError(kind, ms) {
    const secs = Math.max(1, Math.round(ms / 1000));
    const msg = kind === 'stall'
      ? `${label} stalled (no activity for ${secs}s)`
      : kind === 'no_progress'
        ? `${label} timed out after ${secs}s without fresh progress`
        : `${label} hit hard ceiling after ${secs}s`;
    const err = new Error(msg);
    err.code = 'AGENT_TIMEOUT';
    err.timeoutKind = kind;
    err.timeoutMs = ms;
    err.hadActivity = hadActivity;
    err.outputBytes = totalActivityBytes;
    return err;
  }

  async function runCheck({ forceFresh = false } = {}) {
    if (stopped || typeof checkActivity !== 'function') return false;
    let deadlineTimer = null;
    const withDeadline = (p) => {
      const deadline = new Promise(resolve => {
        deadlineTimer = setTimeout(() => resolve(false), EXPIRY_CHECK_DEADLINE_MS);
        deadlineTimer.unref?.();
      });
      return Promise.race([p, deadline]).finally(() => {
        if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      });
    };

    if (inflightCheck) {
      const inFlightProgressed = await withDeadline(inflightCheck);
      if (inFlightProgressed) return true;
      if (!forceFresh || stopped || (Date.now() - lastActivityAt) < effInactivity) return false;
    }

    const ttlMs = forceFresh ? 0 : snapshotTtlMs;
    const p = Promise.resolve()
      .then(() => checkActivity({ ttlMs }))
      .then(Boolean)
      .catch(() => false)
      .finally(() => { if (inflightCheck === p) inflightCheck = null; });
    inflightCheck = p;
    return withDeadline(p);
  }

  function scheduleInactivity() {
    if (stopped || !effInactivity) return;
    if (inactivityTimer) clearTimeout(inactivityTimer);
    const remaining = clampDelay(effInactivity - (Date.now() - lastActivityAt));
    inactivityTimer = setTimeout(() => {
      void (async () => {
        if (stopped) return;
        if (typeof checkActivity === 'function') {
          const progressed = await runCheck({ forceFresh: true });
          if (stopped) return;
          if (progressed) {
            touch(1);
            try { onProgress?.(1); } catch {}
            return;
          }
        }
        if (stopped) return;
        if ((Date.now() - lastActivityAt) < effInactivity) {
          scheduleInactivity();
          return;
        }
        const err = makeError('stall', effInactivity);
        stop();
        onTimeout?.(err);
      })();
    }, remaining);
    inactivityTimer.unref?.();
  }

  function touch(bytes = 0) {
    if (stopped) return;
    lastActivityAt = Date.now();
    if (Number(bytes) > 0) totalActivityBytes += Number(bytes);
    hadActivity = true;
    if (effInactivity) scheduleInactivity();
  }

  if (effInactivity) {
    scheduleInactivity();
    if (typeof checkActivity === 'function' && pollMs) {
      pollTimer = setInterval(() => {
        void (async () => {
          if (stopped || inflightCheck) return;
          const progressed = await runCheck({ forceFresh: false });
          if (stopped) return;
          if (progressed) {
            touch(1);
            try { onProgress?.(1); } catch {}
          }
        })();
      }, pollMs);
      pollTimer.unref?.();
    }
  }

  if (effCeiling) {
    ceilingTimer = setTimeout(() => {
      if (stopped) return;
      const err = makeError('ceiling', effCeiling);
      stop();
      onTimeout?.(err);
    }, clampDelay(effCeiling));
    ceilingTimer.unref?.();
  }

  const effCheckpoint = Number(checkpointMs) > 0 && Number.isFinite(Number(checkpointMs)) ? Number(checkpointMs) : null;
  const effWindow = Number(checkpointWindowMs) > 0 && Number.isFinite(Number(checkpointWindowMs)) ? Number(checkpointWindowMs) : null;

  async function runCheckpoint() {
    let deadlineTimer = null;
    const deadline = new Promise(resolve => {
      deadlineTimer = setTimeout(resolve, EXPIRY_CHECK_DEADLINE_MS);
      deadlineTimer.unref?.();
    });
    await Promise.race([Promise.resolve().then(() => progress.sample()).catch(() => {}), deadline]);
    clearTimeout(deadlineTimer);
    if (stopped) return; // cancellation, stall or the emergency bound won meanwhile
    const verdict = progress.decide();
    const elapsedMs = Date.now() - startedAt;
    if (verdict.renew) renewals++;
    try { onCheckpoint?.({ ...verdict, elapsedMs, renewals, emergencyMs: effCeiling }); } catch { /* observer only */ }
    if (stopped) return;
    if (verdict.renew) {
      scheduleCheckpoint(effWindow);
      return;
    }
    const err = makeError('no_progress', elapsedMs);
    err.reasonCode = verdict.reason;
    stop();
    onTimeout?.(err);
  }

  function scheduleCheckpoint(ms) {
    checkpointTimer = setTimeout(() => { void runCheckpoint(); }, clampDelay(ms));
    checkpointTimer.unref?.();
  }

  // No emergency ceiling means no renewal: a renewable run must stay bounded.
  if (effCheckpoint && effWindow && progress && effCeiling && effCheckpoint < effCeiling) {
    scheduleCheckpoint(effCheckpoint);
  }

  return {
    touch,
    stop,
    getStats: () => ({
      startedAt,
      lastActivityAt,
      hadActivity,
      totalActivityBytes,
      stopped,
    }),
  };
}
