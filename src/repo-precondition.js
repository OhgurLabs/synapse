/**
 * Observation-bound Git repository preconditions for MUTATING Loop effects (NVIDIA Control 2: bind the
 * action to the observed state).
 *
 * Dependency-free leaf: Node builtins only. Three fail-closed primitives:
 *   - `resolveRepoIdentity` pins the REAL repository: no symbolic link anywhere in the path, the directory
 *     is a work-tree root (`git rev-parse --show-toplevel`), `.git` is a real directory inside it, plus the
 *     `(dev, ino)` of both. A path alias that is switched from repository A to B never resolves to B.
 *     By policy (this phase) a linked worktree (`.git` FILE), a symlinked root or a subdirectory is refused
 *     outright: `REPO_PRECONDITION_INVALID`, 0 dispatches, no receipt. Ref storage must be the classic loose +
 *     `packed-refs` files (`extensions.refStorage=reftable` is refused, not written around).
 *   - `validateMutatingRepoPrecondition` re-reads the target ref (exact, direct) under a per-(repo, ref) lock
 *     and refuses unless it still resolves to the SHA the requester observed and approved.
 *   - `casUpdateRef` advances the ref with an expected-old-value compare-and-swap WITHOUT dereferencing
 *     symbolic refs. The verified `.git` directory is held by an open `O_DIRECTORY | O_NOFOLLOW` descriptor for the
 *     whole operation (fstat must equal the pinned `gitId`): git runs against `/proc/self/fd/<n>`, and the ref
 *     itself is read, locked and replaced UNDER that descriptor (`<ref>.lock` is git's own lock protocol). A
 *     repository moved into `repoDir` after validation can neither be read nor written. `authorize()` runs after
 *     every read, immediately before the write, with the ref lock held.
 */
import { execFile, spawn } from 'child_process';
import { closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'fs';
import { isAbsolute, parse, sep } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const SHA1_RE = /^[0-9a-f]{40}$/;
// A full ref name (`refs/heads/...`), never a short name, SHA, or revision expression. Characters that
// could turn the argument into a revision expression or a reflog lookup are refused outright.
const FULL_REF_RE = /^refs\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const REF_FORBIDDEN = ['..', '@{', '//', '?', '*', '[', '^', '~', ':', '\\', ' '];

/** Environment variables that would redirect git to another repository (or ref namespace) than `repoDir`. */
const REPO_REDIRECT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE',
];

export class RepoPreconditionError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RepoPreconditionError';
    this.code = code;
    this.statusCode = 409;
    this.details = details;
  }
}

const missing = (field) => new RepoPreconditionError(
  'REPO_PRECONDITION_MISSING', `Mutating effect requires repoPrecondition.${field} (observed state must be bound before dispatch)`,
);
const invalid = (detail) => new RepoPreconditionError('REPO_PRECONDITION_INVALID', `Invalid repo precondition: ${detail}`);

export function isValidFullRef(ref) {
  return typeof ref === 'string' && FULL_REF_RE.test(ref) && !ref.endsWith('/') && !ref.endsWith('.lock')
    && !REF_FORBIDDEN.some(token => ref.includes(token));
}

/** `repoDir` without trailing separators (`/tmp/repo///` → `/tmp/repo`; the root stays `/`): the one spelling every path comparison uses. */
export function normalizeRepoDir(repoDir) {
  const trimmed = repoDir.replace(/\/+$/, '');
  return trimmed === '' ? sep : trimmed;
}

/** Shape-only normalisation (no filesystem access): `{ repoDir, targetRef, expectedHeadSha }` or throws. */
export function normalizeRepoPrecondition(input) {
  const obj = input != null && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const { targetRef, expectedHeadSha } = obj;
  if (obj.repoDir === undefined || obj.repoDir === null || obj.repoDir === '') throw missing('repoDir');
  if (typeof obj.repoDir !== 'string' || !isAbsolute(obj.repoDir)) throw invalid('repoDir must be an absolute path');
  const repoDir = normalizeRepoDir(obj.repoDir);
  if (targetRef === undefined || targetRef === null || targetRef === '') throw missing('targetRef');
  if (expectedHeadSha === undefined || expectedHeadSha === null || expectedHeadSha === '') throw missing('expectedHeadSha');
  if (!isValidFullRef(targetRef)) throw invalid(`targetRef "${String(targetRef)}" must be a full ref name such as refs/heads/<name>`);
  if (typeof expectedHeadSha !== 'string' || !SHA1_RE.test(expectedHeadSha)) {
    throw invalid(`expectedHeadSha "${String(expectedHeadSha)}" must be a 40-hex lowercase object id`);
  }
  return Object.freeze({ repoDir, targetRef, expectedHeadSha });
}

// ── Per-(repo, ref) lock ────────────────────────────────────────────────
// Observation and CAS for the same ref are serialised inside this process; writers in OTHER processes are
// excluded by git's own expected-old-value check inside `casUpdateRef`, not by this lock.
const refLocks = new Map();

async function withRefLock(key, fn) {
  const previous = refLocks.get(key) || Promise.resolve();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => held);
  refLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (refLocks.get(key) === tail) refLocks.delete(key);
  }
}

function gitEnv() {
  const env = { ...process.env };
  for (const name of REPO_REDIRECT_ENV) delete env[name];
  return env;
}

function runGit(repoDir, args) {
  return execFileAsync('git', ['-C', repoDir, '--no-optional-locks', ...args], {
    env: gitEnv(), encoding: 'utf8', maxBuffer: 1024 * 1024,
    timeout: 30_000,
  });
}

/** True when git reports the name as a symbolic ref; false when it is not (or does not exist). */
async function isSymbolicRef(repoDir, ref) {
  try {
    await runGit(repoDir, ['symbolic-ref', '-q', '--', ref]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Value of an EXACT, DIRECT ref (`git show-ref --verify --hash`), or null when the ref is missing or
 * symbolic. Never falls back to a similarly named ref (`refs/refs/heads/x`) or a revision expression.
 */
async function readDirectRef(repoDir, ref) {
  if (await isSymbolicRef(repoDir, ref)) return null;
  try {
    // `--verify` IS the exact-path mode ("requires exact ref path"); git has no `--exact` flag.
    const { stdout } = await runGit(repoDir, ['show-ref', '--verify', '--hash', '--', ref]);
    const sha = stdout.trim();
    return SHA1_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function gitObjectType(repoDir, sha) {
  try {
    const { stdout } = await runGit(repoDir, ['cat-file', '-t', '--', sha]);
    return stdout.trim();
  } catch {
    return null;
  }
}

async function requireValidRefSyntax(repoDir, ref) {
  try {
    await runGit(repoDir, ['check-ref-format', ref]);
  } catch {
    throw invalid(`targetRef "${ref}" is not a valid Git ref name`);
  }
}

const fileId = (stats) => `${stats.dev}:${stats.ino}`;

/** Every component of `absPath` must exist and must not be a symbolic link. */
function assertNoSymlinkComponents(absPath) {
  const { root } = parse(absPath);
  let current = root;
  for (const part of absPath.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    current = current.endsWith('/') ? `${current}${part}` : `${current}/${part}`;
    let stats;
    try { stats = lstatSync(current); } catch { stats = null; }
    if (!stats) throw invalid(`repoDir "${absPath}" is not reachable: "${current}" does not exist`);
    if (stats.isSymbolicLink()) {
      throw invalid(`repoDir "${absPath}" is a mutable alias: "${current}" is a symbolic link`);
    }
  }
}

const mismatch = (repoDir, pinned, actual, extra = {}) => new RepoPreconditionError(
  'REPO_IDENTITY_MISMATCH',
  `Repository "${repoDir}" is no longer the pinned repository (pinned ${pinned.repoDir} ${pinned.gitId}; found ${actual?.repoDir ?? '<unresolved>'} ${actual?.gitId ?? ''})`,
  { pinned, actual: actual ?? null, ...extra },
);

/**
 * Pins the identity of the repository at `repoDir`:
 *   - `repoDir` (and every path component above it) is a real directory, not a symbolic link;
 *   - it is a work-tree ROOT (`git rev-parse --show-toplevel`), never a subdirectory of a repository;
 *   - `<root>/.git` is a real directory and is exactly `git rev-parse --absolute-git-dir`;
 *   - `(dev, ino)` of both directories are recorded, so a directory swapped underneath the path is detected.
 * Throws RepoPreconditionError('REPO_PRECONDITION_INVALID') otherwise.
 */
export async function resolveRepoIdentity(repoDir) {
  assertNoSymlinkComponents(repoDir);
  let rootStats;
  try { rootStats = statSync(repoDir, { bigint: true }); } catch { rootStats = null; }
  if (!rootStats || !rootStats.isDirectory()) throw invalid(`repoDir "${repoDir}" is not an existing directory`);
  const realRepoDir = realpathSync(repoDir);

  let toplevel;
  let gitDir;
  try {
    ({ stdout: toplevel } = await runGit(realRepoDir, ['rev-parse', '--show-toplevel']));
    ({ stdout: gitDir } = await runGit(realRepoDir, ['rev-parse', '--absolute-git-dir']));
  } catch (err) {
    throw invalid(`repoDir "${realRepoDir}" is not a Git work tree: ${String(err.message).split('\n')[0]}`);
  }
  toplevel = toplevel.trim();
  gitDir = gitDir.trim();
  if (toplevel !== realRepoDir) {
    throw invalid(`repoDir "${repoDir}" is not the repository root (git reports "${toplevel}"); bind the work-tree root itself`);
  }
  const expectedGitDir = `${realRepoDir.replace(/\/$/, '')}/.git`;
  if (gitDir !== expectedGitDir) {
    throw invalid(`repository "${realRepoDir}" keeps its Git directory at "${gitDir}", not a real ".git" directory inside the root`);
  }
  assertNoSymlinkComponents(expectedGitDir);
  let gitStats;
  try { gitStats = lstatSync(expectedGitDir, { bigint: true }); } catch { gitStats = null; }
  if (!gitStats || gitStats.isSymbolicLink() || !gitStats.isDirectory()) {
    throw invalid(`"${expectedGitDir}" is not a real Git directory`);
  }
  return Object.freeze({
    repoDir: realRepoDir,
    gitDir: expectedGitDir,
    rootId: fileId(rootStats),
    gitId: fileId(gitStats),
  });
}

export function sameRepoIdentity(a, b) {
  return !!a && !!b && a.repoDir === b.repoDir && a.gitDir === b.gitDir && a.rootId === b.rootId && a.gitId === b.gitId;
}

/** Synchronous check that the PATHS of the pinned identity still name the pinned directories (no git involved). */
function pathStillPinned(identity) {
  let root;
  let git;
  try {
    root = lstatSync(identity.repoDir, { bigint: true });
    git = lstatSync(identity.gitDir, { bigint: true });
  } catch {
    return false;
  }
  return root.isDirectory() && git.isDirectory() && fileId(root) === identity.rootId && fileId(git) === identity.gitId;
}

/**
 * Re-reads `targetRef` under the per-(repoDir, targetRef) lock. Resolves with the observation when the ref
 * is an exact direct ref still at `expectedHeadSha`; otherwise throws `RepoPreconditionError`:
 *   REPO_PRECONDITION_MISSING / REPO_PRECONDITION_INVALID (malformed request or unpinnable repository),
 *   REPO_IDENTITY_MISMATCH (when `input.repoIdentity` is pinned and the repository is no longer that one),
 *   REPO_HEAD_DRIFT (the ref is not a direct ref at the approved SHA; details carry both SHAs).
 */
export async function validateMutatingRepoPrecondition(input) {
  const precondition = normalizeRepoPrecondition(input);
  const { targetRef, expectedHeadSha } = precondition;
  const identity = await resolveRepoIdentity(precondition.repoDir);
  if (input.repoIdentity && !sameRepoIdentity(identity, input.repoIdentity)) {
    throw mismatch(precondition.repoDir, input.repoIdentity, identity);
  }
  const repoDir = identity.repoDir;
  await requireValidRefSyntax(repoDir, targetRef);
  return withRefLock(`${repoDir}\0${targetRef}`, async () => {
    const observedHeadSha = await readDirectRef(repoDir, targetRef);
    if (observedHeadSha !== expectedHeadSha) {
      throw new RepoPreconditionError(
        'REPO_HEAD_DRIFT',
        `Ref ${targetRef} in ${repoDir} is at ${observedHeadSha ?? '<unresolved>'}, not the approved ${expectedHeadSha}`,
        { repoDir, targetRef, expectedHeadSha, observedHeadSha },
      );
    }
    return Object.freeze({ ok: true, repoDir, targetRef, expectedHeadSha, observedHeadSha, repoIdentity: identity });
  });
}

// ── Pinned Git directory ───────────────────────────────────────────────
// Linux `/proc/self/fd/<n>` turns an open directory descriptor into a path that cannot name anything else:
// a descriptor on repository A's `.git` keeps addressing A after A is renamed aside and another repository is
// put at its former path. Every git child inherits the descriptor as stdio slot 3 and runs with
// `GIT_DIR=/proc/self/fd/3`; file access under the descriptor uses the same spelling.

const PINNED_FD_SLOT = 3;
const under = (dirFd, name) => `/proc/self/fd/${dirFd}/${name}`;

/** Opens `repoDir/.git` and requires its `(dev, ino)` to be the pinned `gitId` — or nothing is opened. */
function openPinnedGitDir(identity) {
  let fd;
  try {
    fd = openSync(identity.gitDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
  } catch (err) {
    throw mismatch(identity.repoDir, identity, null, { reason: 'pinned .git directory can no longer be opened' });
  }
  try {
    if (fileId(fstatSync(fd, { bigint: true })) !== identity.gitId) {
      throw mismatch(identity.repoDir, identity, null, { reason: 'opened .git directory is not the pinned one' });
    }
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** `git <args>` against the pinned `.git` descriptor only. Resolves with trimmed stdout. */
function gitPinned(gitDirFd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', ...args], {
      cwd: '/',
      env: { ...gitEnv(), GIT_DIR: `/proc/self/fd/${PINNED_FD_SLOT}` },
      stdio: ['ignore', 'pipe', 'pipe', gitDirFd],
      timeout: 30_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) return resolve(stdout.trim());
      reject(Object.assign(new Error(`git ${args[0]} failed (${signal ?? code}): ${stderr.trim().split('\n')[0] ?? ''}`), { gitExit: code, gitSignal: signal }));
    });
  });
}

/** Walks `parts` from `dirFd` one component at a time, each opened `O_DIRECTORY | O_NOFOLLOW` (true openat semantics). */
function openDirChain(dirFd, parts, { create = false } = {}) {
  let fd = dirFd;
  let opened = -1;
  try {
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (create) {
        try { mkdirSync(under(fd, part), 0o777); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      try {
        const next = openSync(under(fd, part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
        if (opened >= 0) closeSync(opened);
        opened = next;
        fd = next;
      } catch (err) {
        if (!create && err.code === 'ENOENT') {
          if (opened >= 0) closeSync(opened);
          return null;
        }
        throw err;
      }
    }
    return fd;
  } catch (err) {
    if (opened >= 0) closeSync(opened);
    if (create) throw Object.assign(new Error(`cannot open ${parts.join('/')}: ${err.message}`), { cause: err });
    return null;
  }
}

/** The loose ref file under its parent descriptor: `{ absent }`, `{ symbolic }`, `{ sha }` or `{ unreadable }`. */
function readLooseRef(parentFd, leaf) {
  let fd;
  try {
    fd = openSync(under(parentFd, leaf), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
  } catch (err) {
    if (err.code === 'ENOENT') return { absent: true };
    return { unreadable: true };
  }
  try {
    if (!fstatSync(fd).isFile()) return { unreadable: true };
    let text;
    try { text = readFileSync(fd, 'utf8'); } catch { return { unreadable: true }; }
    if (text.startsWith('ref:')) return { symbolic: true };
    const match = /^([0-9a-f]{40})(?:\r?\n)?$/.exec(text);
    return match ? { sha: match[1] } : { unreadable: true };
  } finally {
    closeSync(fd);
  }
}

/** Exact entry for `ref` in `packed-refs` under the pinned descriptor, or null. Loose refs override it. */
function readPackedRef(gitDirFd, ref) {
  let text;
  try { text = readFileSync(under(gitDirFd, 'packed-refs'), 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || line.startsWith('^')) continue;
    const space = line.indexOf(' ');
    if (space === 40 && line.slice(space + 1) === ref && SHA1_RE.test(line.slice(0, 40))) return line.slice(0, 40);
  }
  return null;
}

function parseBool(value) {
  if (value === 'always') return true;
  return /^(?:1|true|yes|on)$/i.test(value ?? '');
}

/**
 * Expected-old-value compare-and-swap on an exact DIRECT ref.
 * Inside the per-(repo, ref) lock: the repository identity is re-verified and its `.git` directory is pinned by an
 * open descriptor; `newSha` must be a commit object of THAT repository; git's own `<ref>.lock` is acquired
 * exclusively; with the lock held the loose ref (or its packed-refs entry) must be a DIRECT ref still at
 * `expectedOldSha`; then — and only then — `authorize()` runs again and the ref file is replaced atomically,
 * with git's reflog line appended. Any failure below writes nothing:
 *   REPO_PRECONDITION_INVALID / REPO_IDENTITY_MISMATCH / REF_NOT_DIRECT / CAS_HANDLE_REVOKED,
 *   REF_CAS_CONFLICT (ref not at the expected old SHA), REF_CAS_FAILED (operational: lock or reflog held/refused
 *   while the ref still was at the expected SHA),
 *   REF_CAS_UNVERIFIED (replaced but the ref does not read back as `newSha`).
 */
export async function casUpdateRef({ repoDir, targetRef, expectedOldSha, newSha, reason = null, repoIdentity = null, authorize = null }) {
  repoDir = normalizeRepoDir(repoDir);
  if (!isValidFullRef(targetRef)) throw invalid(`targetRef "${String(targetRef)}" must be a full ref name such as refs/heads/<name>`);
  if (typeof expectedOldSha !== 'string' || !SHA1_RE.test(expectedOldSha)) throw invalid('expectedOldSha must be a 40-hex lowercase object id');
  if (typeof newSha !== 'string' || !SHA1_RE.test(newSha)) throw invalid('newSha must be a 40-hex lowercase object id');
  if (reason !== null && (typeof reason !== 'string' || reason.length > 200 || /[\r\n\0]/.test(reason))) throw invalid('reason must be a short single-line string');
  if (authorize !== null && typeof authorize !== 'function') throw invalid('authorize must be a function');
  if (repoIdentity && repoDir !== repoIdentity.repoDir) throw mismatch(repoDir, repoIdentity, null);
  const conflict = (message, details) => new RepoPreconditionError('REF_CAS_CONFLICT', message, { repoDir, targetRef, expectedOldSha, newSha, ...details });
  const notDirect = () => new RepoPreconditionError('REF_NOT_DIRECT', `Ref ${targetRef} in ${repoDir} is a symbolic ref; refusing to write through or over it`, { repoDir, targetRef, expectedOldSha, newSha });
  const operational = (message, observedHeadSha) => new RepoPreconditionError('REF_CAS_FAILED', message, { repoDir, targetRef, expectedOldSha, newSha, observedHeadSha });
  const parts = targetRef.split('/');
  const leaf = parts[parts.length - 1];

  return withRefLock(`${repoDir}\0${targetRef}`, async () => {
    const identity = repoIdentity ?? await resolveRepoIdentity(repoDir);
    if (!pathStillPinned(identity)) {
      const actual = await resolveRepoIdentity(repoDir).catch(() => null);
      throw mismatch(repoDir, identity, actual);
    }
    // A dead handle is refused before any work; the SAME fence runs again after the reads, immediately before the write.
    if (authorize) await authorize();
    const gitDirFd = openPinnedGitDir(identity);
    // Every descriptor this call opens is closed in the `finally` below, whatever the exit path (lock contention,
    // a missing directory, a failed write): nothing depends on an intermediate `try` block for its release.
    let logFdParent = null;
    let parentFd = null;
    try {
      // ── Pre-write reads, every one against the pinned repository only. ──
      let syntax;
      try { syntax = await gitPinned(gitDirFd, ['check-ref-format', targetRef]); } catch { syntax = null; }
      if (syntax !== '') throw invalid(`targetRef "${targetRef}" is not a valid Git ref name`);
      let objectType;
      try { objectType = await gitPinned(gitDirFd, ['cat-file', '-t', '--', newSha]); } catch { objectType = null; }
      if (objectType !== 'commit') throw invalid(`newSha "${newSha}" is not a commit object in ${repoDir}`);
      // Ref storage other than the classic loose + `packed-refs` files is not written directly.
      const refStorage = await gitPinned(gitDirFd, ['config', '--get', 'extensions.refStorage']).catch(err => { if (err.gitExit === 1) return ''; throw err; });
      if (refStorage) throw invalid(`repository "${repoDir}" uses the "${refStorage}" ref storage, which this CAS does not write directly`);
      // Reflog policy (git's own defaults): explicit `core.logAllRefUpdates`, else an existing log file, else
      // branch / remote-tracking / notes refs of a non-bare repository.
      const logSetting = await gitPinned(gitDirFd, ['config', '--get', 'core.logAllRefUpdates']).catch(err => { if (err.gitExit === 1) return null; throw err; });
      const logParts = ['logs', ...parts];
      let wantLog;
      if (logSetting !== null) {
        wantLog = parseBool(logSetting);
      } else {
        const bare = (await gitPinned(gitDirFd, ['rev-parse', '--is-bare-repository']).catch(() => 'false')) === 'true';
        let hasLog = false;
        const existingLogParent = openDirChain(gitDirFd, logParts.slice(0, -1));
        if (existingLogParent !== null) {
          try { statSync(under(existingLogParent, leaf)); hasLog = true; } catch {}
          if (existingLogParent !== gitDirFd) closeSync(existingLogParent);
        }
        wantLog = hasLog || (!bare && /^(?:refs\/heads\/|refs\/remotes\/|refs\/notes\/)/.test(targetRef));
      }
      let committerIdent = null;
      if (wantLog) {
        committerIdent = await gitPinned(gitDirFd, ['var', 'GIT_COMMITTER_IDENT']).catch(() => null);
        if (!committerIdent) throw operational(`cannot determine the committer identity needed for the reflog of ${targetRef} in ${repoDir}: nothing written`, expectedOldSha);
        try {
          logFdParent = openDirChain(gitDirFd, logParts.slice(0, -1), { create: true });
        } catch (err) {
          throw operational(`cannot open the reflog directory of ${targetRef} in ${repoDir}: ${err.message}`, expectedOldSha);
        }
      }

      // ── Acquire git's own exclusive lock on the ref. Nobody can change the ref while it is held. ──
      try {
        parentFd = openDirChain(gitDirFd, parts.slice(0, -1), { create: true });
      } catch (err) {
        throw operational(`cannot open the ref directory of ${targetRef} in ${repoDir}: ${err.message}`, expectedOldSha);
      }
      let refLockFd = null;
      // True once `<ref>.lock` exists because THIS call created it: only then may this call remove it.
      let refLocked = false;
      try {
        refLockFd = openSync(under(parentFd, `${leaf}.lock`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_CLOEXEC, 0o666);
        refLocked = true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw operational(`cannot lock ${targetRef} in ${repoDir}: ${err.message}`, expectedOldSha);
        const loose = readLooseRef(parentFd, leaf);
        const observed = loose.sha ?? (loose.absent ? readPackedRef(gitDirFd, targetRef) : null);
        if (observed !== expectedOldSha) throw conflict(`Ref ${targetRef} in ${repoDir} is locked and at ${observed ?? '<unresolved>'}, not the expected ${expectedOldSha}`, { observedHeadSha: observed });
        throw operational(`Ref ${targetRef} in ${repoDir} is locked by another writer while still at ${expectedOldSha}: nothing written`, expectedOldSha);
      }
      let refRenamed = false;
      let logLockFd = null;
      let logRenamed = false;
      try {
        // ── Under the lock: the ref must be a DIRECT ref at exactly `expectedOldSha`. ──
        const loose = readLooseRef(parentFd, leaf);
        if (loose.symbolic) throw notDirect();
        const observed = loose.sha ?? (loose.absent ? readPackedRef(gitDirFd, targetRef) : null);
        if (observed !== expectedOldSha) {
          throw conflict(`Ref ${targetRef} in ${repoDir} is at ${observed ?? '<unresolved>'}, not the expected ${expectedOldSha}: nothing written`, { observedHeadSha: loose.unreadable ? null : observed });
        }
        // ── Authorization fence, second pass: after every read, with the lock held, immediately before the write. ──
        if (authorize) await authorize();
        if (!pathStillPinned(identity)) {
          const actual = await resolveRepoIdentity(repoDir).catch(() => null);
          throw mismatch(repoDir, identity, actual);
        }
        // ── Write: the lock file becomes the ref by rename (atomic), then git's reflog line is appended the same way. ──
        if (committerIdent !== null) {
          try {
            logLockFd = openSync(under(logFdParent, `${leaf}.lock`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_CLOEXEC, 0o666);
          } catch (err) {
            throw operational(`cannot lock the reflog of ${targetRef} in ${repoDir} while the ref is still at ${expectedOldSha}: ${err.message}`, expectedOldSha);
          }
          try {
            let previous = '';
            try { previous = readFileSync(under(logFdParent, leaf), 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
            writeSync(logLockFd, previous);
            writeSync(logLockFd, `${expectedOldSha} ${newSha} ${committerIdent}\t${reason ?? ''}\n`);
            fdatasyncSync(logLockFd);
          } finally {
            closeSync(logLockFd);
          }
        }
        writeSync(refLockFd, `${newSha}\n`);
        fdatasyncSync(refLockFd);
        renameSync(under(parentFd, `${leaf}.lock`), under(parentFd, leaf));
        refRenamed = true;
        if (logLockFd !== null) {
          renameSync(under(logFdParent, `${leaf}.lock`), under(logFdParent, leaf));
          logRenamed = true;
        }
        try { fsyncSync(parentFd); } catch {}
        const after = readLooseRef(parentFd, leaf);
        if (after.sha !== newSha) {
          throw new RepoPreconditionError('REF_CAS_UNVERIFIED', `Ref ${targetRef} in ${repoDir} is at ${after.sha ?? '<unresolved>'} after update, expected ${newSha}`, { repoDir, targetRef, expectedOldSha, newSha, observedHeadSha: after.sha ?? null });
        }
        if (!pathStillPinned(identity)) {
          // The pinned repository received the write, but the configured path now names something else: never a success.
          const actual = await resolveRepoIdentity(repoDir).catch(() => null);
          throw mismatch(repoDir, identity, actual, { written: true });
        }
        return Object.freeze({ ok: true, repoDir, targetRef, previousSha: expectedOldSha, newSha });
      } finally {
        // Descriptor release and lock-file removal are decided separately: a rename that throws leaves the
        // lock THIS call created removed (never a permanently locked ref), whatever the descriptor's state.
        if (refLockFd !== null) {
          try { closeSync(refLockFd); } catch {}
        }
        if (refLocked && !refRenamed) {
          try { unlinkSync(under(parentFd, `${leaf}.lock`)); } catch {}
        }
        if (logLockFd !== null && !logRenamed) {
          try { unlinkSync(under(logFdParent, `${leaf}.lock`)); } catch {}
        }
      }
    } finally {
      if (parentFd !== null && parentFd !== gitDirFd) closeSync(parentFd);
      if (logFdParent !== null && logFdParent !== gitDirFd) closeSync(logFdParent);
      closeSync(gitDirFd);
    }
  });
}
