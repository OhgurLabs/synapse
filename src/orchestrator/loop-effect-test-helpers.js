/**
 * Test support: a disposable throwaway Git repository (under `mkdtemp`) for Loop effect tests that need an
 * observed `(repoDir, targetRef, expectedHeadSha)` precondition. Never touches any real checkout.
 * HEAD sits on a private `work` branch; `targetRef` (`refs/heads/<branch>`) is a second ref at the same
 * commit, so commits made by `commitObject` never move the ref under test.
 */
import { execFileSync } from 'child_process';
import { channel as diagnosticsChannel } from 'diagnostics_channel';

const childProcessChannel = diagnosticsChannel('child_process');
import { cpSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

export function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Creates a repo with one commit on `refs/heads/<branch>` and returns its observation triple. */
export function createThrowawayRepo(t, { branch = 'main', prefix = 'synapse-throwaway-repo-' } = {}) {
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  git(repoDir, ['init', '-q', '-b', 'work']);
  git(repoDir, ['config', 'user.email', 'test@synapse.local']);
  git(repoDir, ['config', 'user.name', 'Synapse Test']);
  // The path is in the content, so two throwaway repos never share a commit id.
  writeFileSync(join(repoDir, 'README.md'), `base ${repoDir}\n`);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'base']);
  const targetRef = `refs/heads/${branch}`;
  git(repoDir, ['update-ref', targetRef, 'HEAD']);
  return { repoDir, targetRef, headSha: git(repoDir, ['rev-parse', targetRef]) };
}

/** The observed triple as a mutating effect's `config.repoPrecondition`. */
export function precondition({ repoDir, targetRef, headSha }) {
  return { repoDir, targetRef, expectedHeadSha: headSha };
}

/** Commits `content` as `file` on the private `work` branch and returns the new commit id. */
export function commitObject(repoDir, file, content) {
  writeFileSync(join(repoDir, file), content);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', `add ${file}`]);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

/**
 * Round-3 race probes: runs `change()` SYNCHRONOUSLY when a git child whose spawn arguments contain every token
 * of `args` exits — after git did its work, before the parent observes the exit. Returns `{ ran, stop() }`.
 */
export function changeOnGitChildExit(args, change) {
  const proof = { ran: 0, seen: [] };
  // The channel publishes at construction (`spawnfile` / `spawnargs` are not set yet): match on the child's own `spawn` event.
  const onSpawn = ({ process: child }) => {
    child.once('spawn', () => {
      if (!String(child.spawnfile).endsWith('git')) return;
      proof.seen.push(child.spawnargs.join(' '));
      if (!args.every(token => child.spawnargs.includes(token))) return;
      child.once('exit', () => { proof.ran += 1; change(); });
    });
  };
  childProcessChannel.subscribe(onSpawn);
  return { proof, stop: () => childProcessChannel.unsubscribe(onSpawn) };
}

/** A second REAL repository (different `(dev, ino)`) with the same refs and commits as `repo`. */
export function twinRepository(t, repo) {
  const repoDir = `${repo.repoDir}-twin`;
  cpSync(repo.repoDir, repoDir, { recursive: true, verbatimSymlinks: true });
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  return { ...repo, repoDir };
}

/** Moves repository A aside and puts B at A's former path. Returns `{ restore() }`. */
export function swapIntoPath(a, b) {
  const moved = `${a.repoDir}-moved`;
  renameSync(a.repoDir, moved);
  renameSync(b.repoDir, a.repoDir);
  return {
    moved,
    restore: () => { renameSync(a.repoDir, b.repoDir); renameSync(moved, a.repoDir); },
  };
}
