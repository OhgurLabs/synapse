// Project-local snapshot envelopes for campaign, task, and channel state.
import {
  readFileSync, writeFileSync, readdirSync, lstatSync, mkdirSync, unlinkSync, renameSync, realpathSync, mkdtempSync, rmSync,
  openSync, readSync, closeSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertSafeProjectId } from './safe-id.js';
import { assertRegularProjectFile, withProjectLocalDb } from './persistence/project-local-db.js';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const STATE_FILES = [
  'config.json', 'campaigns.json', 'campaign-events.jsonl', 'tasks.json', 'task-events.jsonl',
  'telemetry.jsonl', 'learnings.jsonl', 'permission-audit.jsonl', 'threads.json',
];
const PROJECT_METADATA = ['displayName', 'description', 'channels', 'defaultChannel', 'vision', 'visionHistory'];
const SNAPSHOT_ID = /^snap_\d+_[a-f0-9]{8}$/;
const TRANSCRIPT = /^channels\/[a-zA-Z0-9_-]{1,100}\/transcript\.jsonl$/;
// Listing and pruning read only the envelope header (and, for legacy files, the keys that follow
// `data`): a full snapshot is 170–200 MB in production and parsing every stored body to read four
// header fields exhausted the V8 heap during a campaign resume.
const EDGE_READ_BYTES = 1024 * 1024;
const DATA_KEY_MARKER = '\n  "data": ';
const DATA_END_MARKER = '\n  ]';

function recoveryError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function unsafeSnapshot() {
  return recoveryError('RECOVERY_UNSAFE_SNAPSHOT', 'Snapshot or project storage failed recovery validation', 400);
}

function directoryExists(path) {
  try {
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw unsafeSnapshot();
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') {
      directoryExists(dirname(path));
      return false;
    }
    throw err;
  }
}

export function assertRecoveryFile(path) {
  try { return directoryExists(dirname(path)) && assertRegularProjectFile(path); }
  catch { throw unsafeSnapshot(); }
}

export function assertRecoveryStateDb(projectDir) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    assertRecoveryFile(join(projectDir, 'state.sqlite' + suffix));
  }
}

export function prepareRecoveryConfig(snapshotConfig, currentConfig, projectId) {
  if (snapshotConfig.name != null && snapshotConfig.name !== projectId) throw unsafeSnapshot();
  if ((snapshotConfig.channels !== undefined && (!Array.isArray(snapshotConfig.channels) ||
      snapshotConfig.channels.some(channel => typeof channel !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(channel)))) ||
      (snapshotConfig.defaultChannel !== undefined && (typeof snapshotConfig.defaultChannel !== 'string' ||
       !/^[a-zA-Z0-9_-]{1,100}$/.test(snapshotConfig.defaultChannel)))) throw unsafeSnapshot();
  const config = { ...currentConfig, name: projectId };
  for (const field of PROJECT_METADATA) {
    if (Object.hasOwn(snapshotConfig, field)) config[field] = snapshotConfig[field];
    else delete config[field];
  }
  return config;
}

/** Read the live execution contract (including processes still exiting) and running Loop records. */
export function listProjectRecoveryAttempts(projectId, { executionContract, loopStore } = {}) {
  const attempts = [];
  for (const attemptId of executionContract?.getActiveAttemptIds() ?? []) {
    const attempt = executionContract.getAttempt(attemptId);
    if (attempt?.projectId === projectId) {
      attempts.push({ attemptId, taskId: attempt.taskId, subtaskId: attempt.subtaskId, status: attempt.status });
    }
  }
  for (const run of loopStore?.listRuns() ?? []) {
    if (run.provenance?.scope?.projectId === projectId && ['running', 'cancelling', 'finalizing'].includes(run.phase)) {
      attempts.push({ runId: run.runId, status: run.phase });
    }
  }
  return attempts;
}

export function assertRecoveryIdle(blockingLiveAttempts) {
  if (!Array.isArray(blockingLiveAttempts)) throw recoveryError('RECOVERY_ATTEMPTS_UNAVAILABLE', 'Could not verify live runtime attempts');
  if (blockingLiveAttempts.length) {
    throw Object.assign(recoveryError('RECOVERY_BLOCKED_LIVE_ATTEMPTS', 'Project has live runtime attempts'), { blockingLiveAttempts });
  }
}

function evidenceHash(data, absentFiles, evidence) {
  return createHash('sha256').update(JSON.stringify({ data, absentFiles, evidence })).digest('hex');
}

function readText(path) {
  return assertRecoveryFile(path) ? readFileSync(path, 'utf8') : null;
}

/** The first (offset 0) or last (offset null) `bytes` of a regular project file, as UTF-8 text. */
function readEdge(path, bytes, { tail = false } = {}) {
  if (!assertRecoveryFile(path)) return null;
  const size = lstatSync(path).size;
  const length = Math.min(size, bytes);
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, length, tail ? size - length : 0);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path, content) {
  const tmp = path + '.tmp.' + randomUUID();
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, path);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { unlinkSync(tmp); } catch { /* error preserved */ }
    }
    throw err;
  }
}

/** Sidecar holding the SHA-256 of a snapshot file's exact bytes, written with the snapshot. */
const digestSidecar = (path) => `${path}.sha256`;

/**
 * Whether a snapshot file is intact, without parsing its body: the sidecar digest is compared against a
 * streaming hash of the file (bounded memory). A file without a readable, matching sidecar is UNVERIFIED —
 * legacy files and damaged files alike — and never enters a destructive retention decision.
 */
function fileDigestMatches(path, expected) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  let fd;
  try { fd = openSync(path, 'r'); } catch { return false; }
  try {
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      hash.update(chunk.subarray(0, n));
    }
  } catch { return false; } finally { closeSync(fd); }
  return hash.digest('hex') === expected;
}

function parseObject(content) {
  let data;
  try { data = JSON.parse(content); } catch { throw unsafeSnapshot(); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unsafeSnapshot();
  return data;
}

export function createSnapshotManager({ stateManager, campaignManager, taskManager, listLiveAttempts = () => [] }) {
  const managed = new Map([
    ['campaigns.json', { manager: campaignManager, key: 'campaigns' }],
    ['tasks.json', { manager: taskManager, key: 'tasks' }],
  ]);

  function projectDir(projectId) {
    return resolve(stateManager.projectsDir, assertSafeProjectId(projectId));
  }

  function snapshotsDir(projectId) {
    return join(projectDir(projectId), 'snapshots');
  }

  function assertEntry(projDir, path) {
    if (typeof path !== 'string' || (!STATE_FILES.includes(path) && !TRANSCRIPT.test(path))) throw unsafeSnapshot();
    assertRecoveryFile(join(projDir, path));
    if (managed.get(path)?.manager) assertRecoveryStateDb(projDir);
  }

  function discoverTranscripts(projDir) {
    const channels = join(projDir, 'channels');
    if (!directoryExists(channels)) return [];
    return readdirSync(channels, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => `channels/${entry.name}/transcript.jsonl`)
      .filter(path => TRANSCRIPT.test(path));
  }

  function captureFiles(projectId, paths) {
    const projDir = projectDir(projectId);
    const data = [];
    const absentFiles = [];
    // Finish path validation before loading either state manager.
    for (const path of paths) assertEntry(projDir, path);
    for (const path of paths) {
      const entry = managed.get(path);
      let content;
      if (entry?.manager) {
        const current = entry.manager.load(projectId);
        if (current?._loadFailed || !Array.isArray(current?.[entry.key])) {
          throw recoveryError('RECOVERY_BACKUP_FAILED', 'Project state could not be captured');
        }
        content = JSON.stringify(current);
      } else {
        content = readText(join(projDir, path));
      }
      if (content === null) absentFiles.push(path);
      else data.push({ path, content });
    }
    return { data, absentFiles };
  }

  function writeSnapshot(projectId, { data, absentFiles, reason, verify = false, evidence = null, fixedId = null }) {
    const projDir = projectDir(projectId);
    const snapDir = snapshotsDir(projectId);
    if (!directoryExists(projDir) && verify) throw unsafeSnapshot();
    if (!directoryExists(snapDir)) mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    if (!directoryExists(snapDir)) throw unsafeSnapshot();
    const snapshotId = fixedId ?? `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const metadata = {
      snapshotId, projectId, createdAt: new Date().toISOString(), reason: reason || null, files: data.map(f => f.path),
    };
    if (evidence) metadata.pinned = true;
    // `data` is written last so that header-only readers never need the body.
    const envelope = { ...metadata, ...(absentFiles?.length ? { absentFiles } : {}), ...(evidence ? { evidence } : {}), data };
    const path = join(snapDir, `${snapshotId}.json`);
    const serialized = JSON.stringify(envelope, null, 2) + '\n';
    // The digest sidecar is written first: a snapshot is only ever accompanied by a digest of its exact bytes.
    atomicWrite(digestSidecar(path), createHash('sha256').update(serialized).digest('hex') + '\n');
    atomicWrite(path, serialized);
    if (verify && readText(path) !== serialized) {
      throw recoveryError('RECOVERY_BACKUP_FAILED', 'Pre-restore snapshot failed read-back verification');
    }
    return metadata;
  }

  function createSnapshot(projectId, { reason } = {}) {
    const projDir = projectDir(projectId);
    const { data } = captureFiles(projectId, [...STATE_FILES, ...discoverTranscripts(projDir)]);
    const metadata = writeSnapshot(projectId, { data, reason });
    pruneSnapshots(projectId);
    return metadata;
  }

  function createProjectEvidence(projectId, { operationId, reason, kind, loopRuns = [], prs = [] }) {
    const fixedId = 'snap_0_' + createHash('sha256').update(operationId).digest('hex').slice(0, 8);
    const previous = getSnapshot(projectId, fixedId);
    if (previous && previous.evidence?.operationId === operationId && verifyProjectEvidence(projectId, fixedId)) {
      return { snapshotId: fixedId, pinned: true };
    }
    const projDir = projectDir(projectId);
    const { data, absentFiles } = captureFiles(projectId, [...STATE_FILES, ...discoverTranscripts(projDir)]);
    const attachments = [];
    const capture = (name, path) => {
      if (!assertRegularProjectFile(path)) return;
      const bytes = readFileSync(path);
      attachments.push({ name, content: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') });
    };
    const walk = (directory, name) => {
      let info;
      try { info = lstatSync(directory); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      if (info.isDirectory() && realpathSync(directory) === directory) {
        for (const child of readdirSync(directory)) walk(join(directory, child), name + '/' + child);
      } else if (info.isFile()) {
        capture(name, directory);
      } else {
        throw recoveryError('EVIDENCE_UNSAFE_FILE', 'Evidence contains an unsupported file: ' + name);
      }
    };
    const temp = mkdtempSync(join(tmpdir(), 'synapse-evidence-'));
    const git = (cwd, args) => execFileSync('git', ['--no-replace-objects', ...args], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
    }).trim();
    let gitRefs = {};
    let gitHead = null;
    try {
      // VACUUM INTO captures a consistent image including committed WAL pages.
      for (const file of readdirSync(projDir).filter(name => /^[a-z0-9][a-z0-9.-]{0,63}\.sqlite$/.test(name))) {
        if (assertRegularProjectFile(join(projDir, file)) && lstatSync(join(projDir, file)).size > 0) {
          const exportPath = join(temp, file);
          withProjectLocalDb(dirname(dirname(projDir)), projectId, file, {}, db => {
            db.prepare('VACUUM INTO ?').run(exportPath);
          });
          capture('state/' + file, exportPath);
        }
      }
      const workspace = stateManager.getProject(projectId)?.projectDir;
      if (workspace) {
        const canonical = realpathSync(workspace);
        walk(join(canonical, 'vault'), 'workspace/vault');
        const configuredRoot = stateManager.getProject(projectId)?.gitRepoRoot;
        let hasGit = false;
        try { hasGit = Boolean(lstatSync(join(configuredRoot || canonical, '.git'))); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (hasGit) {
          const root = git(canonical, ['rev-parse', '--show-toplevel']);
          const sharedRepo = root !== canonical || (stateManager.listProjects?.() ?? []).some(project =>
            project.id !== projectId && project.projectDir && (project.gitRepoRoot === root ||
              project.projectDir === root || project.projectDir.startsWith(root + '/')));
          try { gitHead = git(canonical, ['rev-parse', '--verify', 'HEAD']); } catch { /* Unborn repository. */ }
          const refs = sharedRepo ? '' : git(canonical, ['for-each-ref', '--format=%(refname) %(objectname)']);
          gitRefs = Object.fromEntries(refs.split('\n').filter(Boolean).map(line => line.split(' ')));
          // Bundles from a shared repository would export unrelated projects.
          if (kind === 'archived' && !sharedRepo && (gitHead || refs)) {
            const bundle = join(temp, 'workspace.bundle');
            git(canonical, ['bundle', 'create', bundle, '--all', ...(gitHead ? ['HEAD'] : [])]);
            git(canonical, ['bundle', 'verify', bundle]);
            capture('workspace/workspace.bundle', bundle);
          }
        }
      }
      walk(join(projDir, 'prs'), 'state/prs');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    const evidence = { operationId, kind, attachments, gitRefs, gitHead,
      loopRuns: loopRuns.map(({ runId, phase, pin }) => ({ runId, phase, pin })), prs };
    evidence.sha256 = evidenceHash(data, absentFiles, evidence);
    const metadata = writeSnapshot(projectId, { data, absentFiles, reason, verify: true, evidence, fixedId });
    if (!verifyProjectEvidence(projectId, metadata.snapshotId)) throw recoveryError('EVIDENCE_VERIFICATION_FAILED', 'Project evidence could not be verified');
    return metadata;
  }

  function verifyProjectEvidence(projectId, snapshotId) {
    try { return hasVerifiedEvidence(readEnvelope(projectId, snapshotId)); }
    catch { return false; }
  }

  function hasVerifiedEvidence(snapshot) {
    if (!snapshot?.pinned || !snapshot.evidence) return false;
    const { sha256, ...evidence } = snapshot.evidence;
    return sha256 === evidenceHash(snapshot.data, snapshot.absentFiles ?? [], evidence);
  }

  function assertEnvelopeIdentity(envelope, projectId, snapshotId) {
    // `Date.parse` coerces arrays and numbers to a date: only a real ISO string is a usable creation time
    // (the listing sorts on it).
    if (envelope.projectId !== projectId || envelope.snapshotId !== snapshotId ||
        typeof envelope.createdAt !== 'string' || !Number.isFinite(Date.parse(envelope.createdAt))) throw unsafeSnapshot();
    return envelope;
  }

  function readEnvelope(projectId, snapshotId) {
    if (typeof snapshotId !== 'string' || !SNAPSHOT_ID.test(snapshotId)) throw unsafeSnapshot();
    const raw = readText(join(snapshotsDir(projectId), `${snapshotId}.json`));
    if (raw === null) return null;
    return assertEnvelopeIdentity(parseObject(raw), projectId, snapshotId);
  }

  /**
   * The envelope without its `data` body: metadata keys that precede `data`, merged with any keys
   * that follow it (`absentFiles`, `evidence` in the pre-reorder layout). Never parses the body.
   */
  function readEnvelopeHeader(projectId, snapshotId) {
    if (typeof snapshotId !== 'string' || !SNAPSHOT_ID.test(snapshotId)) throw unsafeSnapshot();
    const path = join(snapshotsDir(projectId), `${snapshotId}.json`);
    const head = readEdge(path, EDGE_READ_BYTES);
    if (head === null) return null;
    const cut = head.indexOf(DATA_KEY_MARKER);
    // Header longer than the read window: fall back to the full read rather than guess.
    if (cut === -1) return readEnvelope(projectId, snapshotId);
    const header = parseObject(head.slice(0, cut).trimEnd().replace(/,$/, '') + '\n}');
    const tail = readEdge(path, EDGE_READ_BYTES, { tail: true });
    const afterData = tail.slice(tail.lastIndexOf(DATA_END_MARKER) + DATA_END_MARKER.length);
    if (afterData.trim() !== '}' && !afterData.startsWith(',')) throw unsafeSnapshot();
    const trailing = afterData.startsWith(',') ? parseObject('{' + afterData.slice(1)) : {};
    if (trailing.data !== undefined) throw unsafeSnapshot();
    return assertEnvelopeIdentity({ ...trailing, ...header }, projectId, snapshotId);
  }

  function readEnvelopeHeaderOrNull(projectId, snapshotId) {
    try { return readEnvelopeHeader(projectId, snapshotId); } catch { return null; }
  }

  const snapshotSummary = ({ snapshotId, projectId, createdAt, reason, files, pinned }) =>
    ({ snapshotId, projectId, createdAt, reason, files, ...(pinned ? { pinned } : {}) });

  function getSnapshot(projectId, snapshotId) {
    try {
      const snapshot = readEnvelope(projectId, snapshotId);
      if (snapshot?.pinned && !hasVerifiedEvidence(snapshot)) return null;
      return snapshot;
    } catch { return null; }
  }

  function listSnapshots(projectId) {
    const snapDir = snapshotsDir(projectId);
    if (!directoryExists(snapDir)) return [];
    return readdirSync(snapDir)
      .filter(filename => filename.endsWith('.json'))
      .map(filename => {
        const snapshotId = filename.slice(0, -5);
        // Per-file isolation: one damaged file (even a pinned one) is skipped, never aborts the listing.
        try {
          const header = readEnvelopeHeaderOrNull(projectId, snapshotId);
          // Pinned evidence is only listed when its full body still verifies.
          if (!header || (header.pinned && !hasVerifiedEvidence(readEnvelope(projectId, snapshotId)))) return null;
          return snapshotSummary(header);
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function inspectRestore({ projectId, snapshotId }) {
    const projDir = projectDir(projectId);
    const snapshot = readEnvelope(projectId, snapshotId);
    const blockingLiveAttempts = listLiveAttempts(projectId);
    if (!Array.isArray(blockingLiveAttempts)) assertRecoveryIdle(blockingLiveAttempts);
    const entries = new Map();
    if (snapshot) {
      const { files, data, createdAt, absentFiles = [] } = snapshot;
      if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) || !Array.isArray(data) || !Array.isArray(absentFiles) ||
          !Array.isArray(files) || files.length !== data.length) throw unsafeSnapshot();
      for (const [i, entry] of data.entries()) {
        const { path, content } = entry ?? {};
        assertEntry(projDir, path);
        if (files[i] !== path || entries.has(path) || typeof content !== 'string') throw unsafeSnapshot();
        const parsed = path.endsWith('.json') ? parseObject(content) : null;
        const spec = managed.get(path);
        if (spec && !Array.isArray(parsed[spec.key])) throw unsafeSnapshot();
        if (path === 'config.json') {
          const currentText = readText(join(projDir, path));
          const current = currentText === null ? stateManager.getProject?.(projectId) : parseObject(currentText);
          const safeConfig = prepareRecoveryConfig(parsed, current, projectId);
          entries.set(path, { content: JSON.stringify(safeConfig, null, 2) + '\n', parsed: safeConfig });
        } else {
          entries.set(path, { content, parsed });
        }
      }
      for (const path of absentFiles) {
        assertEntry(projDir, path);
        if (entries.has(path) || managed.get(path)?.manager) throw unsafeSnapshot();
        entries.set(path, null);
      }
    }
    return { entries, preview: {
      projectId, snapshotId, exists: Boolean(snapshot), safeToRestore: Boolean(snapshot) && !blockingLiveAttempts.length,
      willReplace: [...entries.keys()], blockingLiveAttempts, scope: 'project-local-only', preRestoreSnapshotWillBeCreated: true,
    } };
  }

  function previewProjectRestore(options) {
    return inspectRestore(options).preview;
  }

  function createPreRestoreSnapshot(projectId, paths, restoredSnapshotId) {
    const captured = captureFiles(projectId, paths);
    const backup = writeSnapshot(projectId, {
      ...captured, reason: `pre-restore: ${restoredSnapshotId}`, verify: true,
    });
    const { preview } = inspectRestore({ projectId, snapshotId: backup.snapshotId });
    assertRecoveryIdle(preview.blockingLiveAttempts);
    if (!preview.exists || preview.willReplace.length !== paths.length) {
      throw recoveryError('RECOVERY_BACKUP_FAILED', 'Pre-restore snapshot failed recovery validation');
    }
    return { ...captured, preRestoreSnapshotId: backup.snapshotId };
  }

  function applyEntry(projectId, path, entry) {
    const projDir = projectDir(projectId);
    assertEntry(projDir, path);
    const manager = managed.get(path)?.manager;
    if (manager) {
      manager.restoreState(projectId, entry.parsed);
      return;
    }
    const target = join(projDir, path);
    if (entry) {
      mkdirSync(dirname(target), { recursive: true });
      atomicWrite(target, entry.content);
    } else if (assertRecoveryFile(target)) {
      unlinkSync(target);
    }
  }

  function restoreSnapshot(projectId, snapshotId) {
    const { entries, preview } = inspectRestore({ projectId, snapshotId });
    if (!preview.exists) throw recoveryError('RECOVERY_SNAPSHOT_NOT_FOUND', 'Snapshot not found', 404);
    assertRecoveryIdle(preview.blockingLiveAttempts);
    const paths = [...entries.keys()];
    const { data, preRestoreSnapshotId } = createPreRestoreSnapshot(projectId, paths, snapshotId);
    const original = new Map(data.map(({ path, content }) => [path, {
      content, parsed: managed.get(path)?.manager ? parseObject(content) : null,
    }]));
    const applied = [];
    try {
      for (const [path, entry] of entries) {
        applied.push(path);
        applyEntry(projectId, path, entry);
      }
      if (entries.get('config.json')) stateManager._loadProject?.(projectId);
      taskManager?._requeueCounts?.clear?.();
      taskManager?._completedSinceAudit?.delete?.(projectId);
    } catch {
      let rollbackFailed = false;
      for (const path of applied.reverse()) {
        try { applyEntry(projectId, path, original.get(path) ?? null); }
        catch { rollbackFailed = true; }
      }
      if (!rollbackFailed) {
        taskManager?._requeueCounts?.clear?.();
        taskManager?._completedSinceAudit?.delete?.(projectId);
      }
      throw Object.assign(recoveryError('RECOVERY_RESTORE_FAILED', rollbackFailed
        ? 'Restore failed and rollback was incomplete' : 'Restore failed and was rolled back', 500), { preRestoreSnapshotId });
    }
    return {
      restored: paths.length, files: paths,
      versions: {
        campaigns: entries.get('campaigns.json')?.parsed?.version ?? null,
        tasks: entries.get('tasks.json')?.parsed?.version ?? null,
      },
      restoredSnapshotId: snapshotId, preRestoreSnapshotId,
    };
  }

  function deleteSnapshot(projectId, snapshotId) {
    let header;
    try { header = readEnvelopeHeaderOrNull(projectId, snapshotId); } catch { return false; }
    if (!header || header.pinned) return false;
    const path = join(snapshotsDir(projectId), `${snapshotId}.json`);
    try { unlinkSync(path); } catch { return false; }
    try { unlinkSync(digestSidecar(path)); } catch { /* no sidecar to remove */ }
    return true;
  }

  /**
   * Intact (digest-verified) or not. `cache` is owned by ONE prune, keyed by file identity (size, mtime,
   * inode), so a prune hashes each file at most once and never trusts a verdict from an earlier prune: a
   * body or sidecar rewritten in place with the same size, inode and mtime is re-hashed on the next prune.
   */
  function isSnapshotIntact(projectId, snapshotId, cache) {
    const path = join(snapshotsDir(projectId), `${snapshotId}.json`);
    let stat;
    try { stat = lstatSync(path); } catch { return false; }
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const identity = `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
    const cached = cache.get(path);
    if (cached && cached.identity === identity) return cached.intact;
    let intact = false;
    try {
      intact = fileDigestMatches(path, readText(digestSidecar(path))?.trim());
    } catch { intact = false; }
    cache.set(path, { identity, intact });
    return intact;
  }

  /**
   * Retention counts only intact, unpinned snapshots. An unverified or damaged file is neither a recovery
   * point nor a retention slot: it is left in place (an operator decides) and can never evict a readable
   * older backup. Never parses a snapshot body.
   */
  function pruneSnapshots(projectId, maxCount = 10) {
    let deleted = 0;
    const intactCache = new Map();
    const eligible = listSnapshots(projectId)
      .filter(snapshot => !snapshot.pinned && isSnapshotIntact(projectId, snapshot.snapshotId, intactCache))
      .slice(maxCount);
    for (const { snapshotId } of eligible) {
      if (deleteSnapshot(projectId, snapshotId)) deleted++;
    }
    return deleted;
  }

  return {
    createSnapshot, createProjectEvidence, verifyProjectEvidence, listSnapshots, getSnapshot, listLiveAttempts, previewProjectRestore,
    createPreRestoreSnapshot, restoreSnapshot, deleteSnapshot, pruneSnapshots,
  };
}
