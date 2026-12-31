import type { App, CachedMetadata, TFile } from 'obsidian';

export type SearchHit = { path: string; excerpt: string; line: number; score: number };

type SearchOptions = {
  exclude?: string[];
  hint?: string;
  limit?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
};

type Term = { pattern: RegExp };
type Query = { phrase: string; terms: Term[] };
type Match = { terms: number[]; score: number; index: number };
type Candidate = { file: TFile; path: string; terms: number[]; score: number };
type CachedText = { text: string; mtime: number; size: number; bytes: number };

// These bounds apply per request. A cold search covers ordinary desktop vaults
// without reading enormous exports, retaining the entire vault, or blocking startup.
const MAX_FILES = 12_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_FILES = 2048;
const MAX_RESULTS = 30;
const EXCERPT_LENGTH = 420;
// Chinese prose often puts English names directly beside Chinese characters.
const WORD_BOUNDARY = '[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}_]';
const WORD_CHARACTER = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}_]/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const STOP_WORDS = new Set(
  'a an and are as at be been but by can could do does for from had has have how i in into is it its me my of on or our please related search find note notes that the their them these they this to us was we were what when where which who why will with would you your about'.split(
    ' ',
  ),
);

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function makeQuery(value: string): Query {
  const phrase = normalize(value.trim().slice(0, 512));
  const terms: Term[] = [];
  const seen = new Set<string>();
  const add = (text: string, word: boolean) => {
    if (!text || seen.has(text) || terms.length >= 24) return;
    seen.add(text);
    const forms = [text];
    // A small plural rule helps common English queries without a language model.
    if (word && /^[a-z]+$/.test(text) && text.length > 3) {
      if (text.endsWith('ies') && text.length > 4) forms.push(`${text.slice(0, -3)}y`);
      else if (text.endsWith('s') && !/(ss|us|is)$/.test(text)) forms.push(text.slice(0, -1));
      else if (!text.endsWith('s')) forms.push(text.endsWith('y') ? `${text.slice(0, -1)}ies` : `${text}s`);
    }
    const alternatives = forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    terms.push({
      pattern: new RegExp(
        word ? `(?<!${WORD_BOUNDARY})(?:${alternatives})(?!${WORD_BOUNDARY})` : alternatives,
        'gu',
      ),
    });
  };
  for (const token of phrase.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    // CJK bigrams also match compounds when a query has no spaces.
    const parts =
      token.match(
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
      ) ?? [];
    for (let part of parts) {
      if (!CJK.test(part)) {
        if (!STOP_WORDS.has(part)) add(part, true);
        continue;
      }
      part = part.replace(/如何|怎么|什么|哪些|为什么|关于|请问|搜索|查找|相关|笔记|以及|一个|我们/g, ' ');
      for (const group of part.split(/[\s的了是在和与我你他她它吗呢啊]+/u)) {
        const characters = [...group];
        if (characters.length === 1) add(group, false);
        for (let i = 0; i < characters.length - 1; i++) add(characters[i] + characters[i + 1], false);
      }
    }
  }
  return { phrase, terms };
}

function termPositions(text: string, term: Term): number[] {
  const positions: number[] = [];
  term.pattern.lastIndex = 0;
  while (positions.length < 3) {
    const match = term.pattern.exec(text);
    if (!match) break;
    positions.push(match.index);
  }
  return positions;
}

function phrasePosition(text: string, phrase: string): number {
  if (phrase.length < 2) return -1;
  let offset = 0;
  while (offset < text.length) {
    const index = text.indexOf(phrase, offset);
    if (index < 0) return -1;
    const end = index + phrase.length;
    if (
      (!WORD_CHARACTER.test(phrase[0]) || !index || !WORD_CHARACTER.test(text[index - 1])) &&
      (!WORD_CHARACTER.test(phrase.at(-1)!) || end === text.length || !WORD_CHARACTER.test(text[end]))
    )
      return index;
    offset = end;
  }
  return -1;
}

function matchText(text: string, query: Query, weight: number): Match {
  const terms: number[] = [];
  const positions: { index: number; term: number }[] = [];
  let score = 0;
  query.terms.forEach((term, i) => {
    const found = termPositions(text, term);
    if (!found.length) return;
    terms.push(i);
    score += weight + Math.min(found.length - 1, 2) * weight * 0.1;
    for (const index of found) positions.push({ index, term: i });
  });
  if (!terms.length) return { terms, score: 0, index: -1 };

  const phrase = phrasePosition(text, query.phrase);
  if (phrase >= 0) return { terms, score: score + weight * 1.5, index: phrase };
  positions.sort((a, b) => a.index - b.index);
  let index = positions[0].index;
  let best = 0;
  for (let start = 0; start < positions.length; start++) {
    const nearby = new Set<number>();
    for (
      let end = start;
      end < positions.length && positions[end].index - positions[start].index < 300;
      end++
    ) {
      nearby.add(positions[end].term);
    }
    if (nearby.size > best) {
      best = nearby.size;
      index = positions[start].index;
    }
  }
  return { terms, score, index };
}

function values(value: unknown): string[] {
  if (typeof value === 'string') return [value.slice(0, 2048)];
  return Array.isArray(value)
    ? value
        .slice(0, 128)
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.slice(0, 256))
    : [];
}

function metadataCandidate(file: TFile, metadata: CachedMetadata | null, query: Query): Candidate {
  const matched = new Set<number>();
  let score = 0;
  const field = (text: string, weight: number) => {
    const match = matchText(normalize(text), query, weight);
    score += match.score;
    for (const term of match.terms) matched.add(term);
  };
  field(file.basename, 12);
  field(file.path, 2);
  if (metadata) {
    field(
      [
        ...(metadata.tags ?? []).slice(0, 128).map((tag) => tag.tag.slice(0, 256)),
        ...values(metadata.frontmatter?.tags),
      ].join('\n'),
      7,
    );
    field(values(metadata.frontmatter?.aliases ?? metadata.frontmatter?.alias).join('\n'), 8);
    field(
      (metadata.headings ?? [])
        .slice(0, 128)
        .map((heading) => heading.heading.slice(0, 256))
        .join('\n'),
      5,
    );
    field(
      (metadata.links ?? [])
        .slice(0, 128)
        .map((link) => link.link.slice(0, 256))
        .join('\n'),
      4,
    );
  }
  return { file, path: file.path, terms: [...matched], score };
}

function cleanPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+$/, '');
}

export function exclusions(patterns: string[]): (path: string) => boolean {
  const literals: string[] = [];
  const globs: RegExp[] = [];
  for (const value of patterns) {
    if (['/', '.', './'].includes(value)) return () => true;
    const pattern = cleanPath(value).toLowerCase();
    if (!pattern) continue;
    if (!/[?*]/.test(pattern)) {
      literals.push(pattern);
      continue;
    }
    let source = '';
    for (let i = 0; i < pattern.length; i++) {
      const character = pattern[i];
      if (character === '*' && pattern[i + 1] === '*') {
        while (pattern[i + 1] === '*') i++;
        if (pattern[i + 1] === '/') {
          source += '(?:.*/)?';
          i++;
        } else source += '.*';
      } else if (character === '*') source += '[^/]*';
      else if (character === '?') source += '[^/]';
      else source += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    globs.push(new RegExp(`^${source}(?:/.*)?$`, 'i'));
  }
  return (path) => {
    const normalized = cleanPath(path).toLowerCase();
    return (
      literals.some((value) => normalized === value || normalized.startsWith(`${value}/`)) ||
      globs.some((pattern) => pattern.test(normalized))
    );
  };
}

function visibleMarkdown(file: TFile): boolean {
  return (
    file.extension.toLowerCase() === 'md' &&
    !cleanPath(file.path)
      .split('/')
      .some(
        (part) =>
          part.startsWith('.') || part.toLowerCase() === 'node_modules' || part.toLowerCase() === '__macosx',
      )
  );
}

function excerptStart(text: string): { start: number; frontmatterEnd: number } {
  const first = text.search(/\S/);
  if (first < 0) return { start: text.length, frontmatterEnd: 0 };
  let end = text.indexOf('\n', first);
  if (end < 0) end = text.length;
  if (text.slice(first, end).trim() !== '---') return { start: first, frontmatterEnd: 0 };

  // For title-only hits, front matter is metadata rather than useful context.
  // An unclosed leading YAML block has no safe body excerpt.
  let start = Math.min(text.length, end + 1);
  while (start < text.length) {
    end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    if (/^(?:---|\.\.\.)$/.test(text.slice(start, end).trim())) {
      const after = Math.min(text.length, end + 1);
      const nonempty = text.slice(after).search(/\S/);
      return { start: nonempty < 0 ? text.length : after + nonempty, frontmatterEnd: after };
    }
    start = end + 1;
  }
  return { start: text.length, frontmatterEnd: text.length };
}

function excerpt(text: string, normalized: string, index: number): { excerpt: string; line: number } {
  const content = excerptStart(text);
  if (index < 0) {
    index = content.start;
    normalized = text;
  }
  let line = 1;
  let normalizedStart = 0;
  let rawStart = 0;
  let next = normalized.indexOf('\n');
  while (next >= 0 && next < index) {
    line++;
    normalizedStart = next + 1;
    rawStart = text.indexOf('\n', rawStart) + 1;
    next = normalized.indexOf('\n', normalizedStart);
  }
  // Normalization can change character widths, but preserves line breaks.
  // Locate the matching part within its original line for long paragraphs.
  let end = text.indexOf('\n', rawStart);
  if (end < 0) end = text.length;
  const rawLine = text.slice(rawStart, end).replace(/\r$/, '');
  const normalizedOffset = Math.max(0, index - normalizedStart);
  const followingEnd = text.indexOf('\n', end + 1);
  const followingLine = text.slice(end + 1, followingEnd < 0 ? text.length : followingEnd);
  const heading = /^\s{0,3}#{1,6}(?:\s|$)/.test(rawLine) || /^ {0,3}(?:=+|-+)[\t ]*\r?$/.test(followingLine);
  // Reserve room for the paragraph after a heading, even for a very long title.
  const width = heading ? 200 : EXCERPT_LENGTH;
  const start = Math.max(0, Math.min(normalizedOffset - 100, rawLine.length - width));
  let result = rawLine.slice(start, start + width).trim();
  if (start > 0) result = `…${result}`;
  if (start + width < rawLine.length) result += '…';

  // A metadata match may keep its actual line, but following context must not
  // pull in unrelated YAML properties on its way to the note body.
  let cursor = rawStart < content.frontmatterEnd ? content.start : end + 1;
  let blank = cursor !== end + 1;
  while (
    (heading || rawLine.length <= EXCERPT_LENGTH) &&
    result.length < EXCERPT_LENGTH &&
    cursor < text.length
  ) {
    end = text.indexOf('\n', cursor);
    if (end < 0) end = text.length;
    const following = text.slice(cursor, end).trimEnd();
    cursor = end + 1;
    if (!following.trim()) {
      blank = true;
      continue;
    }
    // Collapse blank runs so they cannot consume the entire context budget.
    const separator = result ? (blank ? '\n\n' : '\n') : '';
    const available = EXCERPT_LENGTH - result.length - separator.length;
    if (available <= 0) break;
    result += separator + following.slice(0, available);
    if (following.length > available) {
      result += '…';
      break;
    }
    blank = false;
  }
  return { excerpt: result, line };
}

function yieldToUI(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return undefined;
  return new Promise((resolve) => {
    const aborted = () => {
      signal.removeEventListener('abort', aborted);
      resolve(undefined);
    };
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', aborted);
        resolve(value);
      },
      () => {
        signal.removeEventListener('abort', aborted);
        resolve(undefined);
      },
    );
  });
}

/** Local, on-demand Markdown retrieval. No files are read by the constructor. */
export class VaultSearch {
  private readonly cache = new Map<string, CachedText>();
  private cacheBytes = 0;
  private revision = 0;

  constructor(private readonly app: App) {}

  /**
   * Exclusions accept files, folder prefixes, and *, **, ? globs. Hint words or
   * a source-note path only boost notes already matching the query.
   * Cancellation returns []; read failures and notes over 1 MiB are skipped.
   */
  async search(query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const parsed = makeQuery(query);
    const requestedLimit = opts.limit ?? 6;
    if (!parsed.terms.length || opts.signal?.aborted || requestedLimit <= 0) return [];
    const limit = Number.isFinite(requestedLimit) ? Math.min(MAX_RESULTS, Math.floor(requestedLimit)) : 6;
    if (!limit) return [];
    const revision = this.revision;
    const stopped = () => !!opts.signal?.aborted || revision !== this.revision;
    const excluded = exclusions(opts.exclude ?? []);
    const candidates: Candidate[] = [];
    const files = this.app.vault.getMarkdownFiles();
    for (let i = 0; i < files.length && candidates.length < MAX_FILES; i++) {
      if (stopped()) return [];
      const file = files[i];
      if (visibleMarkdown(file) && !excluded(file.path)) {
        candidates.push(metadataCandidate(file, this.app.metadataCache.getFileCache(file), parsed));
      }
      if ((i + 1) % 128 === 0) await yieldToUI();
    }
    // Read warm entries first within a metadata rank, so a full scan cannot
    // evict every warm entry before reaching it on the next request.
    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        Number(this.cache.has(b.path)) - Number(this.cache.has(a.path)) ||
        a.path.localeCompare(b.path),
    );
    const total = candidates.length;
    const progress = (done: number) => {
      // A consumer callback must not make local search fail.
      try {
        opts.onProgress?.(done, total);
      } catch {
        /* caller owns its callback */
      }
    };
    progress(0);

    const hint = makeQuery(opts.hint ?? '');
    const hintPath = cleanPath(opts.hint ?? '');
    const hintFolder = hintPath.includes('/') ? hintPath.slice(0, hintPath.lastIndexOf('/')) : '';
    const hits: SearchHit[] = [];
    let cursor = 0;
    let done = 0;
    let scanBytes = 0;
    const worker = async () => {
      let batch = 0;
      while (cursor < total && !stopped()) {
        const candidate = candidates[cursor++];
        const file = candidate.file;
        const size = Math.max(256, file.stat.size);
        if (
          file.stat.size <= MAX_FILE_BYTES &&
          scanBytes + size <= MAX_SCAN_BYTES &&
          file.path === candidate.path
        ) {
          scanBytes += size;
          const text = await this.read(file, opts.signal);
          if (stopped()) return;
          if (text !== undefined && text.length <= MAX_FILE_BYTES) {
            scanBytes += Math.max(0, text.length - size);
            const normalized = normalize(text);
            const body = matchText(normalized, parsed, 2);
            const matched = new Set([...candidate.terms, ...body.terms]);
            const coverage = matched.size / parsed.terms.length;
            if (coverage >= 0.6) {
              let score = (candidate.score + body.score) * coverage * coverage;
              if (hint.terms.length)
                score += Math.min(2, matchText(normalize(candidate.path), hint, 0.5).score);
              if (hintFolder && candidate.path.startsWith(`${hintFolder}/`)) score += 1;
              hits.push({
                path: candidate.path,
                ...excerpt(text, normalized, body.index),
                score: Math.round(score * 1000) / 1000,
              });
              hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
              if (hits.length > limit) hits.length = limit;
            }
          }
        }
        done++;
        if (done % 32 === 0 || done === total) progress(done);
        if (++batch % 16 === 0) await yieldToUI();
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, total) }, worker));
    return stopped() ? [] : hits;
  }

  /** Invalidate both old and new paths for rename events; folders are supported. */
  invalidate(path: string): void {
    const prefix = cleanPath(path);
    if (!prefix || prefix === '.') {
      this.clear();
      return;
    }
    this.revision++;
    for (const key of this.cache.keys()) {
      if (key === prefix || key.startsWith(`${prefix}/`)) this.evict(key);
    }
  }

  clear(): void {
    this.revision++;
    this.cache.clear();
    this.cacheBytes = 0;
  }

  private evict(path: string): void {
    const cached = this.cache.get(path);
    if (cached) this.cacheBytes -= cached.bytes;
    this.cache.delete(path);
  }

  private async read(file: TFile, signal?: AbortSignal): Promise<string | undefined> {
    const path = file.path;
    const mtime = file.stat.mtime;
    const size = file.stat.size;
    const cached = this.cache.get(path);
    if (cached?.mtime === mtime && cached.size === size) {
      this.cache.delete(path);
      this.cache.set(path, cached);
      return cached.text;
    }
    this.evict(path);
    const revision = this.revision;
    let pending: Promise<string | undefined>;
    try {
      pending = this.app.vault.cachedRead(file).catch(() => undefined);
    } catch {
      return undefined;
    }
    const text = await abortable(pending, signal);
    if (
      text === undefined ||
      signal?.aborted ||
      revision !== this.revision ||
      file.path !== path ||
      file.stat.mtime !== mtime ||
      file.stat.size !== size
    )
      return undefined;
    const bytes = text.length * 2;
    if (text.length <= MAX_FILE_BYTES && bytes <= MAX_CACHE_BYTES) {
      this.evict(path);
      this.cache.set(path, { text, mtime, size, bytes });
      this.cacheBytes += bytes;
      while (this.cacheBytes > MAX_CACHE_BYTES || this.cache.size > MAX_CACHE_FILES) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.evict(oldest);
      }
    }
    return text;
  }
}
