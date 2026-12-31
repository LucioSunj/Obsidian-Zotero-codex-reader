import type { App, MarkdownView, TFile } from 'obsidian';
import type { PaperEvidence } from './evidence';
import { makeMatcher, type NoteMatch } from './note-match';
import { zotlitNotes } from './zotlit';
import { contentNote, folderPolicy, notePriority, type Topic, type Candidate } from './placement';

type RecordEntry = {
  file: TFile;
  path: string;
  mtime: number;
  size: number;
  live?: string;
  indexed: boolean;
  match: NoteMatch;
  title: string;
};
export type Scan = {
  hits: Candidate[];
  nearby: Candidate[];
  topics: Topic[];
  skipped: number;
  count: number;
  policy: ReturnType<typeof folderPolicy>;
};
const byStrength = { strong: 2, possible: 1, none: 0 };
const order = (a: Candidate, b: Candidate) =>
  byStrength[b.strength] - byStrength[a.strength] ||
  Number(!!a.collection) - Number(!!b.collection) ||
  b.score - a.score ||
  notePriority(b.path) - notePriority(a.path) ||
  a.path.localeCompare(b.path);
const byTopic = (a: Candidate, b: Candidate) => b.topic - a.topic || order(a, b);
const parent = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const LIMIT = 12000,
  MAX_BYTES = 128 * 1024 * 1024,
  MAX_NOTE = 2 * 1024 * 1024;
const yieldUI = () => new Promise<void>((r) => setTimeout(r, 0));

/** A per-dialog index. Rechecking after a slow classification only rereads
 * files that changed and includes unsaved editor buffers. No disk database. */
export class PaperLibrary {
  private entries = new Map<TFile, RecordEntry>();
  private readonly matcher: ReturnType<typeof makeMatcher>;
  constructor(
    private app: App,
    private evidence: PaperEvidence,
    private excluded: string,
  ) {
    this.matcher = makeMatcher(evidence);
  }
  private editors() {
    const live = new Map<TFile, string>();
    for (const l of this.app.workspace.getLeavesOfType('markdown')) {
      const v = l.view as MarkdownView;
      if (
        v.file &&
        v.editor &&
        v.getMode?.() === 'source' &&
        (!live.has(v.file) || l === this.app.workspace.activeLeaf)
      ) {
        live.set(v.file, v.editor.getValue());
      }
    }
    return live;
  }
  async scan(signal: AbortSignal, progress?: (done: number, total: number) => void): Promise<Scan> {
    signal.throwIfAborted();
    const vault = this.app.vault;
    const folders = vault
      .getAllFolders()
      .map((d) => d.path)
      .filter((p) => p && p !== '/');
    const policy = folderPolicy(folders, this.excluded);
    const all = vault.getMarkdownFiles().filter((f) => contentNote(f.path) && !policy.deny(f.path));
    const indexed = new Set(zotlitNotes(this.app, this.evidence.itemKey));
    all.sort(
      (a, b) =>
        Number(indexed.has(b)) - Number(indexed.has(a)) || notePriority(b.path) - notePriority(a.path),
    );
    const live = this.editors();
    let bytes = 0,
      skipped = 0;
    const list = all.filter((f, i) => {
      const size = Math.max(0, f.stat.size, live.has(f) ? Buffer.byteLength(live.get(f)!, 'utf8') : 0);
      if (i >= LIMIT || size > MAX_NOTE || bytes + size > MAX_BYTES) {
        skipped++;
        return false;
      }
      bytes += size;
      return true;
    });
    const next = new Map<TFile, RecordEntry>();
    const inspect = async (file: TFile) => {
      const path = file.path,
        mtime = file.stat.mtime,
        size = file.stat.size,
        buffer = live.get(file),
        zotlit = indexed.has(file);
      const old = this.entries.get(file);
      if (
        old &&
        old.path === path &&
        old.mtime === mtime &&
        old.size === size &&
        old.live === buffer &&
        old.indexed === zotlit
      ) {
        next.set(file, old);
        return;
      }
      let body: string;
      try {
        body = buffer ?? (await vault.cachedRead(file));
      } catch {
        skipped++;
        return;
      }
      signal.throwIfAborted();
      if (
        file.path !== path ||
        mtime !== file.stat.mtime ||
        file.stat.size !== size ||
        vault.getFileByPath(path) !== file ||
        body.length > 2_000_000
      ) {
        skipped++;
        return;
      }
      // Avoid applying stale frontmatter from the on-disk version to an edited note.
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      // For an open editor the raw YAML fallback always wins, including when
      // a field was just deleted but its former value survives in a citation.
      const frontmatter = buffer === undefined ? fm : undefined;
      const title = typeof frontmatter?.title === 'string' ? frontmatter.title.slice(0, 240) : file.basename;
      const match = this.matcher({ path, basename: file.basename, body, frontmatter, zotlit });
      next.set(file, { file, path, mtime, size, live: buffer, indexed: zotlit, match, title });
    };
    let cursor = 0,
      finished = 0,
      lastYield = performance.now(),
      pause: Promise<void> | undefined;
    const worker = async () => {
      while (cursor < list.length) {
        signal.throwIfAborted();
        const file = list[cursor++];
        await inspect(file);
        finished++;
        if (finished % 64 === 0 || finished === list.length) progress?.(finished, list.length);
        if (!pause && performance.now() - lastYield > 13)
          pause = yieldUI().then(() => {
            lastYield = performance.now();
            pause = undefined;
          });
        if (pause) await pause;
      }
    };
    progress?.(0, list.length);
    await Promise.all(Array.from({ length: Math.min(10, list.length) }, worker));
    signal.throwIfAborted();
    this.entries = next;
    const hits: Candidate[] = [],
      nearby: Candidate[] = [];
    const byFolder = new Map<string, Candidate[]>();
    const frequency = new Map<string, number>();
    for (const { match } of next.values()) {
      if (match.fragmentOnly) frequency.set(match.fragmentOnly, (frequency.get(match.fragmentOnly) ?? 0) + 1);
    }
    for (const v of next.values()) {
      const { file, path, title, match, mtime, size } = v;
      const row = { file, path, title, mtime, size, ...match };
      // Repeated discipline-specific phrases (e.g. "long-horizon robotic
      // manipulation") describe a topic. Still consider them during placement.
      const commonPhrase = match.fragmentOnly && (frequency.get(match.fragmentOnly) ?? 0) >= 3;
      if (match.strength !== 'none' && !commonPhrase) hits.push(row);
      if (match.topic > 0 && match.excerpt && file.stat.size > 40) nearby.push(row);
      const pathFolder = parent(path);
      if (pathFolder === file.basename || pathFolder.endsWith('/' + file.basename)) continue;
      const siblings = byFolder.get(pathFolder) ?? [];
      siblings.push(row);
      byFolder.set(pathFolder, siblings);
    }
    hits.sort(order);
    nearby.sort(byTopic);
    const topics: Topic[] = [];
    for (const path of folders) {
      if (!policy.allowed(path)) continue;
      const rows = (byFolder.get(path) ?? []).sort(byTopic);
      const pathScore = this.matcher({
        path: path + '/_.md',
        basename: path.split('/').pop() ?? '',
        body: '',
      }).topic;
      const score = pathScore + rows.slice(0, 3).reduce((total, x, i) => total + x.topic / (i + 1), 0);
      topics.push({
        path,
        count: rows.length,
        score,
        examples: rows
          .filter((n) => n.topic > 0)
          .slice(0, 2)
          .map((n) => n.title),
      });
    }
    return { hits, nearby: nearby.slice(0, 8), topics, skipped, count: next.size, policy };
  }
  /** Called synchronously immediately before a potential bind/create. */
  current(scan: Scan) {
    const live = this.editors();
    let count = 0;
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!contentNote(f.path) || scan.policy.deny(f.path)) continue;
      count++;
      const e = this.entries.get(f);
      if (
        !e ||
        e.path !== f.path ||
        e.mtime !== f.stat.mtime ||
        e.size !== f.stat.size ||
        e.live !== live.get(f)
      )
        return false;
    }
    return count === this.entries.size;
  }
}

export function sameCandidate(a: Candidate, b: Candidate) {
  return (
    a.file === b.file &&
    a.path === b.path &&
    a.mtime === b.mtime &&
    a.size === b.size &&
    a.excerpt === b.excerpt &&
    a.title === b.title
  );
}
