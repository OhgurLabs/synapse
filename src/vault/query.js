/**
 * VaultQuery — scores vault notes by relevance and injects compact context into agent prompts.
 *
 * Scoring factors:
 *   fileMatch (40): note is about a file the subtask touches
 *   recency  (20): note was recently updated
 *   severity (20): high-severity incidents/learnings
 *   links    (10): notes with more [[wikilinks]] = more connected
 *   roleWeight(10): role-specific boost (reviewer→severity, developer→recency, architect→patterns)
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { readdir as readdirAsync, stat as statAsync, readFile as readFileAsync } from 'fs/promises';
import { join, basename, sep } from 'path';
import { createLogger } from '../logger.js';
import { parseNote, pathToSlug } from './writer.js';
import { assertSafeProjectId } from '../safe-id.js';

const log = createLogger('vault-query');

const VAULT_SUBDIRS = ['modules', 'incidents', 'learnings', 'patterns', 'campaigns'];
const DEFAULT_INDEX_TTL_MS = 45_000;
const DEFAULT_MTIME_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_MAX_NOTE_CACHE_SIZE = 512;
const DEFAULT_TOP_K = 20;
const HOUR_MS = 1000 * 60 * 60;

export class VaultQuery {
  /**
   * @param {string} projectsDir - path to .synapse/projects/
   * @param {object} config - { maxChars: { claude: 2000, ... }, scoreThreshold: 5, indexTtlMs, mtimeCheckIntervalMs, maxNoteCacheSize, topK }
   */
  constructor(projectsDir, config = {}) {
    this._projectsDir = projectsDir;
    this._config = {
      maxChars: {
        claude: 2000,
        codex: 1500,
        gemini: 1500,
        ollama: 800,
        ...config.maxChars,
      },
      scoreThreshold: config.scoreThreshold ?? 5,
      indexTtlMs: config.indexTtlMs ?? DEFAULT_INDEX_TTL_MS,
      mtimeCheckIntervalMs: config.mtimeCheckIntervalMs ?? DEFAULT_MTIME_CHECK_INTERVAL_MS,
      maxNoteCacheSize: config.maxNoteCacheSize ?? config.noteCacheSize ?? DEFAULT_MAX_NOTE_CACHE_SIZE,
      topK: config.topK ?? DEFAULT_TOP_K,
    };
    // Bounded LRU cache: filePath → { slug, frontmatter, sections, title, mtime, size }
    this._noteCache = new Map();
    // Per-project in-memory VaultIndex: projectId → ProjectIndex
    this._projectIndexes = new Map();
  }

  // ─── LRU note cache helpers ───────────────────────────────

  _noteCacheGet(filePath) {
    const cached = this._noteCache.get(filePath);
    if (cached === undefined) return undefined;
    // Promote to MRU
    this._noteCache.delete(filePath);
    this._noteCache.set(filePath, cached);
    return cached;
  }

  _noteCacheSet(filePath, entry) {
    const maxSize = this._config.maxNoteCacheSize;
    if (maxSize <= 0) return;
    if (this._noteCache.has(filePath)) {
      this._noteCache.delete(filePath);
    }
    this._noteCache.set(filePath, entry);
    while (this._noteCache.size > maxSize) {
      const oldestKey = this._noteCache.keys().next().value;
      this._noteCache.delete(oldestKey);
    }
  }

  _pruneNoteCacheForProject(vaultDir, prevKnownPaths, seenPaths) {
    for (const prevPath of prevKnownPaths) {
      if (!seenPaths.has(prevPath)) {
        this._noteCache.delete(prevPath);
      }
    }
    const prefix = vaultDir.endsWith(sep) ? vaultDir : `${vaultDir}${sep}`;
    for (const key of this._noteCache.keys()) {
      if (key.startsWith(prefix) && !seenPaths.has(key)) {
        this._noteCache.delete(key);
      }
    }
  }

  // ─── Index lifecycle & invalidation ───────────────────────

  /**
   * Invalidate a project's in-memory index (called from VaultWriter write-hook fast-path)
   * and schedule a coalesced async refresh.
   */
  invalidate(projectId, filePath = null) {
    if (!projectId) {
      for (const pid of this._projectIndexes.keys()) {
        this.invalidate(pid, null);
      }
      return;
    }

    if (filePath) {
      this._noteCache.delete(filePath);
    }

    const idx = this._projectIndexes.get(projectId);
    if (!idx) return;

    idx.generation++;
    idx.dirty = true;
    if (filePath) {
      idx.dirtyFiles.add(filePath);
    } else {
      idx.forceReread = true;
    }
    this._scheduleAsyncRefresh(projectId);
  }

  _createEmptyIndex(projectId, vaultDir) {
    return {
      projectId,
      vaultDir,
      exists: false,
      entries: [],
      byPath: new Map(),
      knownPaths: new Set(),
      subdirMtimes: new Map(),
      builtAt: 0,
      lastMtimeCheckAt: 0,
      dirty: false,
      dirtyFiles: new Set(),
      forceReread: false,
      refreshPromise: null,
      mtimeCheckPromise: null,
      generation: 0,
    };
  }

  _computeFeatures(parsed, slug, filePath, mtime, size) {
    const fm = parsed.frontmatter || {};
    const sections = parsed.sections || {};
    const type = fm.type || '';
    const pathSlug = fm.path ? pathToSlug(fm.path) : '';
    const affectedMods = sections['Affected Modules'] || sections['Related Modules'] || '';
    const updatedMs = fm.updated ? (Date.parse(fm.updated) || 0) : 0;
    const severity = fm.severity || '';
    const lowerTags = Array.isArray(fm.tags)
      ? fm.tags.map(t => String(t).toLowerCase())
      : [];
    const allContent = Object.values(sections).join('\n');
    const linkMatches = allContent.match(/\[\[/g);
    const linkCount = linkMatches ? linkMatches.length : 0;
    const severityScore = severity === 'critical' ? 20
      : severity === 'serious' ? 15
      : severity === 'important' ? 10
      : 0;
    const linkScore = linkCount >= 5 ? 10 : linkCount * 2;

    return {
      slug,
      filePath,
      mtime,
      size,
      type,
      pathSlug,
      affectedMods,
      updatedMs,
      severity,
      lowerTags,
      linkCount,
      staticBaseScore: severityScore + linkScore,
      isSevere: severity === 'critical' || severity === 'serious',
      isArchType: type === 'pattern' || type === 'decision',
      isModuleWithPath: type === 'module' && pathSlug.length > 0,
      isIncidentOrLearningWithMods: (type === 'incident' || type === 'learning') && affectedMods.length > 0,
    };
  }

  _collectSubdirMtimesSync(vaultDir) {
    const mtimes = new Map();
    const dirs = [vaultDir, ...VAULT_SUBDIRS.map(s => join(vaultDir, s))];
    for (const d of dirs) {
      try {
        mtimes.set(d, statSync(d).mtimeMs);
      } catch {
        mtimes.set(d, 0);
      }
    }
    return mtimes;
  }

  async _collectSubdirMtimesAsync(vaultDir) {
    const mtimes = new Map();
    const dirs = [vaultDir, ...VAULT_SUBDIRS.map(s => join(vaultDir, s))];
    await Promise.all(dirs.map(async (d) => {
      try {
        const st = await statAsync(d);
        mtimes.set(d, st.mtimeMs);
      } catch {
        mtimes.set(d, 0);
      }
    }));
    return mtimes;
  }

  _subdomainsChanged(prevMtimes, nextMtimes) {
    if (prevMtimes.size !== nextMtimes.size) return true;
    for (const [dir, mtime] of nextMtimes) {
      if (prevMtimes.get(dir) !== mtime) return true;
    }
    return false;
  }

  _getOrBuildIndexSync(projectId) {
    const existing = this._projectIndexes.get(projectId);
    if (existing) return existing;

    const vaultDir = join(this._projectsDir, projectId, 'vault');
    const idx = this._createEmptyIndex(projectId, vaultDir);
    this._projectIndexes.set(projectId, idx);

    if (!existsSync(vaultDir)) {
      const now = Date.now();
      idx.exists = false;
      idx.builtAt = now;
      idx.lastMtimeCheckAt = now;
      return idx;
    }

    const entries = [];
    const byPath = new Map();
    const seenPaths = new Set();

    const walk = (dir) => {
      let dirEntries;
      try {
        dirEntries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of dirEntries) {
        if (entry.isDirectory() && !entry.name.startsWith('_')) {
          walk(join(dir, entry.name));
        } else if (entry.name.endsWith('.md') && !entry.name.startsWith('_')) {
          const filePath = join(dir, entry.name);
          try {
            const st = statSync(filePath);
            const content = readFileSync(filePath, 'utf8');
            const parsed = parseNote(content);
            const slug = basename(filePath, '.md');
            const features = this._computeFeatures(parsed, slug, filePath, st.mtimeMs, st.size);
            entries.push(features);
            byPath.set(filePath, features);
            seenPaths.add(filePath);
            this._noteCacheSet(filePath, {
              slug,
              frontmatter: parsed.frontmatter,
              sections: parsed.sections,
              title: parsed.title,
              mtime: st.mtimeMs,
              size: st.size,
            });
          } catch {
            // Skip unreadable/corrupt notes
          }
        }
      }
    };

    walk(vaultDir);
    const now = Date.now();
    idx.exists = true;
    idx.entries = entries;
    idx.byPath = byPath;
    idx.knownPaths = seenPaths;
    idx.subdirMtimes = this._collectSubdirMtimesSync(vaultDir);
    idx.builtAt = now;
    idx.lastMtimeCheckAt = now;
    return idx;
  }

  _maybeTriggerRefresh(idx) {
    const now = Date.now();
    if (idx.dirty) {
      this._scheduleAsyncRefresh(idx.projectId);
      return;
    }
    if (now - idx.builtAt >= this._config.indexTtlMs) {
      this._scheduleAsyncRefresh(idx.projectId);
      return;
    }
    if (now - idx.lastMtimeCheckAt >= this._config.mtimeCheckIntervalMs) {
      this._scheduleAsyncMtimeCheck(idx.projectId);
    }
  }

  _scheduleAsyncMtimeCheck(projectId) {
    const idx = this._projectIndexes.get(projectId);
    if (!idx || idx.mtimeCheckPromise || idx.refreshPromise) return idx?.mtimeCheckPromise || null;

    idx.mtimeCheckPromise = (async () => {
      try {
        const nextMtimes = await this._collectSubdirMtimesAsync(idx.vaultDir);
        idx.lastMtimeCheckAt = Date.now();
        if (this._subdomainsChanged(idx.subdirMtimes, nextMtimes)) {
          await this.refreshIndex(projectId);
        }
      } catch (err) {
        log.warn('Vault index mtime check failed', { projectId, error: err.message });
      } finally {
        idx.mtimeCheckPromise = null;
      }
    })();

    return idx.mtimeCheckPromise;
  }

  _scheduleAsyncRefresh(projectId) {
    const idx = this._projectIndexes.get(projectId);
    if (!idx) return Promise.resolve();
    if (idx.refreshPromise) return idx.refreshPromise;
    return this.refreshIndex(projectId);
  }

  /**
   * Asynchronously rebuild/update the per-project VaultIndex using fs/promises.
   * Reuses unchanged entries (by mtime+size) unless invalidated, and prunes deleted files from _noteCache.
   */
  async refreshIndex(projectId) {
    assertSafeProjectId(projectId);
    const vaultDir = join(this._projectsDir, projectId, 'vault');
    let idx = this._projectIndexes.get(projectId);
    if (!idx) {
      idx = this._createEmptyIndex(projectId, vaultDir);
      this._projectIndexes.set(projectId, idx);
    }

    if (idx.refreshPromise) {
      return idx.refreshPromise;
    }

    idx.refreshPromise = (async () => {
      try {
        // Loop if another invalidation lands while refreshing
        do {
          const startGen = idx.generation;
          const prevByPath = idx.byPath;
          const prevKnownPaths = idx.knownPaths;
          const dirtyFiles = new Set(idx.dirtyFiles);
          const forceReread = idx.forceReread;
          idx.dirtyFiles.clear();
          idx.forceReread = false;

          let dirExists = false;
          try {
            const st = await statAsync(vaultDir);
            dirExists = st.isDirectory();
          } catch {
            dirExists = false;
          }

          const now = Date.now();
          if (!dirExists) {
            this._pruneNoteCacheForProject(vaultDir, prevKnownPaths, new Set());
            idx.exists = false;
            idx.entries = [];
            idx.byPath = new Map();
            idx.knownPaths = new Set();
            idx.subdirMtimes = await this._collectSubdirMtimesAsync(vaultDir);
            idx.builtAt = now;
            idx.lastMtimeCheckAt = now;
            if (idx.generation === startGen) idx.dirty = false;
            continue;
          }

          const filePaths = [];
          const walk = async (dir) => {
            let dirEntries;
            try {
              dirEntries = await readdirAsync(dir, { withFileTypes: true });
            } catch {
              return;
            }
            for (const entry of dirEntries) {
              if (entry.isDirectory() && !entry.name.startsWith('_')) {
                await walk(join(dir, entry.name));
              } else if (entry.name.endsWith('.md') && !entry.name.startsWith('_')) {
                filePaths.push(join(dir, entry.name));
              }
            }
          };

          await walk(vaultDir);

          const entries = [];
          const byPath = new Map();
          const seenPaths = new Set();

          for (const filePath of filePaths) {
            try {
              const st = await statAsync(filePath);
              const prev = prevByPath.get(filePath);
              const mustReread = forceReread || dirtyFiles.has(filePath);
              if (prev && !mustReread && prev.mtime === st.mtimeMs && prev.size === st.size) {
                entries.push(prev);
                byPath.set(filePath, prev);
                seenPaths.add(filePath);
                continue;
              }

              const content = await readFileAsync(filePath, 'utf8');
              const parsed = parseNote(content);
              const slug = basename(filePath, '.md');
              const features = this._computeFeatures(parsed, slug, filePath, st.mtimeMs, st.size);
              entries.push(features);
              byPath.set(filePath, features);
              seenPaths.add(filePath);

              // Update cache if already cached or if newly dirty/small vault
              if (mustReread || this._noteCache.has(filePath) || this._noteCache.size < this._config.maxNoteCacheSize) {
                this._noteCacheSet(filePath, {
                  slug,
                  frontmatter: parsed.frontmatter,
                  sections: parsed.sections,
                  title: parsed.title,
                  mtime: st.mtimeMs,
                  size: st.size,
                });
              }
            } catch {
              // File deleted or unreadable mid-scan; exclude and prune below
            }
          }

          this._pruneNoteCacheForProject(vaultDir, prevKnownPaths, seenPaths);
          idx.exists = true;
          idx.entries = entries;
          idx.byPath = byPath;
          idx.knownPaths = seenPaths;
          idx.subdirMtimes = await this._collectSubdirMtimesAsync(vaultDir);
          idx.builtAt = Date.now();
          idx.lastMtimeCheckAt = idx.builtAt;

          if (idx.generation === startGen) {
            idx.dirty = false;
          }
        } while (idx.dirty);
      } catch (err) {
        log.warn('Vault index async refresh failed', { projectId, error: err.message });
      } finally {
        idx.refreshPromise = null;
      }
    })();

    return idx.refreshPromise;
  }

  // ─── Main query method ────────────────────────────────────

  /**
   * Find relevant vault notes for a subtask using the in-memory VaultIndex.
   * @param {object} opts - { projectId, subtaskText, taskFiles, agentRole, provider, topK }
   * @returns {object[]} Top-K scored notes: [{ slug, score, frontmatter, sections, ... }]
   */
  findRelevant({ projectId, subtaskText = '', taskFiles = [], agentRole = 'developer', provider = 'claude', topK = undefined }) {
    assertSafeProjectId(projectId);
    const idx = this._getOrBuildIndexSync(projectId);
    if (!idx || !idx.exists) {
      if (idx) this._maybeTriggerRefresh(idx);
      return [];
    }

    // Non-blocking freshness check (write-hook dirty flag, 5-subdir mtime check, or TTL fallback)
    this._maybeTriggerRefresh(idx);

    const fileSlugArr = taskFiles.length > 0
      ? taskFiles.map(f => pathToSlug(typeof f === 'string' ? f : f.path))
      : [];
    const fileSlugs = fileSlugArr.length > 0 ? new Set(fileSlugArr) : null;
    const keywords = this._extractKeywords(subtaskText);
    const threshold = this._config.scoreThreshold;
    const limit = Math.max(1, topK ?? this._config.topK);
    const now = Date.now();
    const cutoffs = {
      h24: now - 24 * HOUR_MS,
      h72: now - 72 * HOUR_MS,
      h168: now - 168 * HOUR_MS,
      h720: now - 720 * HOUR_MS,
    };
    const isReviewer = agentRole === 'reviewer';
    const isDev = agentRole === 'developer' || agentRole === 'implementer';
    const isArch = agentRole === 'architect';
    const context = { fileSlugs, fileSlugArr, keywords, agentRole, cutoffs, isReviewer, isDev, isArch };

    // Top-K selection directly over precomputed scoring features (no disk I/O)
    const top = [];
    const entries = idx.entries;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const score = this._scoreFeatures(entry, context, now);
      if (score < threshold) continue;
      if (top.length < limit || score > top[top.length - 1].score) {
        let pos = top.length;
        while (pos > 0 && top[pos - 1].score < score) {
          pos--;
        }
        top.splice(pos, 0, { entry, score });
        if (top.length > limit) top.pop();
      }
    }

    // Hydrate from lowest-ranked to highest-ranked so top-ranked notes remain MRU in bounded LRU _noteCache,
    // while preserving descending score order in the returned array.
    const hydratedDesc = new Array(top.length);
    for (let i = top.length - 1; i >= 0; i--) {
      const { entry, score } = top[i];
      const hydrated = this._hydrateNote(entry);
      if (!hydrated) {
        hydratedDesc[i] = null;
        continue;
      }
      hydratedDesc[i] = { ...hydrated, score, filePath: entry.filePath };
    }

    const results = [];
    for (let i = 0; i < hydratedDesc.length; i++) {
      if (hydratedDesc[i] !== null) results.push(hydratedDesc[i]);
    }

    return results;
  }

  _hydrateNote(entry) {
    const cached = this._noteCacheGet(entry.filePath);
    if (cached && cached.mtime === entry.mtime && cached.size === entry.size) {
      return cached;
    }

    try {
      const content = readFileSync(entry.filePath, 'utf8');
      const parsed = parseNote(content);
      const hydrated = {
        slug: entry.slug,
        frontmatter: parsed.frontmatter,
        sections: parsed.sections,
        title: parsed.title,
        mtime: entry.mtime,
        size: entry.size,
      };
      this._noteCacheSet(entry.filePath, hydrated);
      return hydrated;
    } catch {
      this._noteCache.delete(entry.filePath);
      return null;
    }
  }

  /**
   * Format scored notes into an injectable context string within budget.
   * @param {object[]} scoredNotes - from findRelevant()
   * @param {number} budgetChars - max characters
   * @returns {string} formatted vault context
   */
  formatForContext(scoredNotes, budgetChars) {
    if (scoredNotes.length === 0) return '';

    const lines = ['=== VAULT CONTEXT (institutional knowledge) ==='];
    let used = lines[0].length;

    for (const note of scoredNotes) {
      const block = this._compactRender(note);
      if (used + block.length + 2 > budgetChars) break;
      lines.push(block);
      used += block.length + 1;
    }

    lines.push('=== END VAULT ===');
    return lines.join('\n');
  }

  /**
   * Convenience: find + format in one call.
   */
  buildContext({ projectId, subtaskText, taskFiles, agentRole, provider }) {
    const prov = provider || 'claude';
    const budget = this._config.maxChars[prov] ?? this._config.maxChars.claude;
    const notes = this.findRelevant({ projectId, subtaskText, taskFiles, agentRole, provider: prov });
    return this.formatForContext(notes, budget);
  }

  // ─── Scoring ──────────────────────────────────────────────

  _scoreFeatures(feat, ctx, now = Date.now()) {
    let score = feat.staticBaseScore;
    const fileSlugs = ctx.fileSlugs;

    // ── fileMatch (0-40) ────────────────────────────────
    if (fileSlugs !== null) {
      if (feat.isModuleWithPath && fileSlugs.has(feat.pathSlug)) {
        score += 40;
      }
      if (feat.isIncidentOrLearningWithMods) {
        const arr = ctx.fileSlugArr || Array.from(fileSlugs);
        const affectedMods = feat.affectedMods;
        for (let i = 0; i < arr.length; i++) {
          if (affectedMods.includes(arr[i])) {
            score += 30;
            break;
          }
        }
      }
    }

    // ── recency (0-20) ──────────────────────────────────
    const updated = feat.updatedMs;
    const cutoffs = ctx.cutoffs;
    if (updated > 0) {
      if (cutoffs) {
        if (updated > cutoffs.h24) score += 20;
        else if (updated > cutoffs.h72) score += 15;
        else if (updated > cutoffs.h168) score += 10;
        else if (updated > cutoffs.h720) score += 5;
      } else {
        const ageHours = (now - updated) / HOUR_MS;
        if (ageHours < 24) score += 20;
        else if (ageHours < 72) score += 15;
        else if (ageHours < 168) score += 10;
        else if (ageHours < 720) score += 5;
      }
    }

    // ── tag/keyword match (0-10) ────────────────────────
    const lowerTags = feat.lowerTags;
    const keywords = ctx.keywords;
    if (lowerTags.length > 0 && keywords.length > 0) {
      let tagMatches = 0;
      for (let i = 0; i < keywords.length; i++) {
        const kw = keywords[i];
        for (let j = 0; j < lowerTags.length; j++) {
          if (lowerTags[j].includes(kw)) {
            tagMatches++;
            if (tagMatches >= 4) {
              score += 10;
              i = keywords.length;
            }
            break;
          }
        }
      }
      if (tagMatches < 4) {
        score += tagMatches * 3;
      }
    }

    // ── role weight (0-10) ──────────────────────────────
    const isReviewer = ctx.isReviewer ?? (ctx.agentRole === 'reviewer');
    if (isReviewer) {
      if (feat.isSevere) score += 10;
    } else if (ctx.isDev ?? (ctx.agentRole === 'developer' || ctx.agentRole === 'implementer')) {
      if (updated > 0 && (cutoffs ? updated > cutoffs.h72 : (now - updated) < 72 * HOUR_MS)) score += 10;
    } else if (ctx.isArch ?? (ctx.agentRole === 'architect')) {
      if (feat.isArchType) score += 10;
    }

    return score;
  }

  _score(note, context) {
    const feat = this._computeFeatures(note, note.slug || '', note.filePath || '', note.mtime || 0, note.size || 0);
    return this._scoreFeatures(feat, context, Date.now());
  }

  // ─── Compact rendering ────────────────────────────────────

  _compactRender(note) {
    const type = note.frontmatter.type || '?';
    const lines = [`[${type}] ${note.title || note.slug}`];

    // Show Gotchas for modules (most actionable section)
    if (note.sections.Gotchas) {
      lines.push(`  Gotchas: ${note.sections.Gotchas.substring(0, 300)}`);
    }

    // Show Contracts for modules
    if (note.sections.Contracts) {
      lines.push(`  Contracts: ${note.sections.Contracts.substring(0, 300)}`);
    }

    // Show Summary for incidents
    if (note.sections.Summary) {
      lines.push(`  Summary: ${note.sections.Summary.substring(0, 300)}`);
    }

    // Show Pattern + Correction for learnings
    if (note.sections.Pattern) {
      lines.push(`  Pattern: ${note.sections.Pattern.substring(0, 200)}`);
    }
    if (note.sections.Correction) {
      lines.push(`  Fix: ${note.sections.Correction.substring(0, 200)}`);
    }

    // Show Description for patterns
    if (note.sections.Description && type === 'pattern') {
      lines.push(`  Description: ${note.sections.Description.substring(0, 200)}`);
    }

    // Dependencies for modules
    if (note.sections.Dependencies) {
      lines.push(`  Deps: ${note.sections.Dependencies.substring(0, 150)}`);
    }

    return lines.join('\n');
  }

  // ─── Keyword extraction ───────────────────────────────────

  _extractKeywords(text) {
    if (!text) return [];
    // Extract meaningful words (3+ chars, lowercase)
    const words = text.toLowerCase()
      .replace(/[^a-z0-9_-]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3);
    // Deduplicate, keep first 20
    return [...new Set(words)].slice(0, 20);
  }
}
