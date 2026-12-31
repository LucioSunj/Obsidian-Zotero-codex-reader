import type { View } from 'obsidian';
import { indexedKey, zotlitAttachment } from './zotlit';
import { snapshotOf, snapshotText, type SnapshotMeta } from './snapshot';

export type Paper = {
  id: string;
  title: string;
  path: string;
  page: number;
  pages: number;
  zoteroKey?: string;
  itemKey?: string;
  /** Web material uses the existing location fields as block ordinals. */
  snapshot?: SnapshotMeta;
};

type TextItem = {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
  width?: number;
  height?: number;
};
type PdfDocument = {
  numPages?: number;
  getPage(page: number): Promise<{
    getTextContent(): Promise<{ items: TextItem[] }>;
  }>;
};
type Viewer = {
  pdfDocument?: PdfDocument;
  currentPageNumber?: number;
  pagesCount?: number;
  pdfViewer?: Viewer;
};
type PdfView = View & {
  file?: { path?: string } | null;
  viewer?: { child?: { pdfViewer?: Viewer } };
};

const ROOT = '.workspace-leaf-content[data-type="pdf"]';
const PAGE = '.page[data-page-number]';
const MAX_PAGES = 24;
const MAX_CHARS = 60_000;
const MAX_PAGE_CHARS = 24_000;

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}

function pdfViewer(view: View): Viewer | undefined {
  return (view as PdfView).viewer?.child?.pdfViewer;
}

function cleanPath(value: string): { path: string; external: boolean } {
  let path = value.trim().replace(/\\/g, '/');
  const fileUrl = /^file:/i.test(path);
  if (fileUrl) {
    path = path.replace(/^file:/i, '').replace(/^\/\/localhost(?=\/)/i, '');
    if (path.startsWith('///')) path = path.replace(/^\/+/, '/');
    // Decode URLs only: a literal %20 in a vault filename is significant.
    path = path.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    path = path.replace(/^\/([a-z]:\/)/i, '$1');
  }
  path = path.normalize('NFC').replace(/^(?:\.\/)+/, '');
  return { path, external: fileUrl || /^(?:\/|[a-z]:\/)/i.test(path) };
}

function externalId(path: string): string {
  // Local identity only; external paths must not become prompt labels.
  let hash = 0xcbf29ce484222325n;
  for (const character of path) {
    hash ^= BigInt(character.codePointAt(0)!);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `external:${hash.toString(16).padStart(16, '0')}`;
}

/** Read metadata only. No text extraction or document loading occurs here. */
export function paperFromView(view: View): Paper | null {
  try {
    const saved = snapshotOf(view);
    if (saved) return { ...saved.paper };
    if (view.getViewType() !== 'pdf') return null;
    let state: Record<string, unknown> = {};
    try {
      state = view.getState() ?? {};
    } catch {
      /* A loading view can lack state. */
    }
    const file = (view as PdfView).file?.path;
    const rawPath =
      typeof file === 'string' && file.trim() ? file : typeof state.file === 'string' ? state.file : '';
    if (!rawPath.trim()) return null;
    const { path, external } = cleanPath(rawPath);
    if (!path) return null;
    const match = external ? zotlitAttachment(view.app, path) : undefined;
    const zoteroKey =
      match?.key ??
      (external ? /(?:^|\/)storage\/([a-z0-9]{8})\/[^/]+$/i.exec(path)?.[1]?.toUpperCase() : undefined);
    const viewer = pdfViewer(view);
    const current =
      positive(viewer?.pdfViewer?.currentPageNumber) ??
      positive(viewer?.currentPageNumber) ??
      positive(state.page) ??
      1;
    const pages =
      positive(viewer?.pdfDocument?.numPages) ??
      positive(viewer?.pdfViewer?.pagesCount) ??
      positive(viewer?.pagesCount) ??
      current;
    return {
      id: zoteroKey ? `zotero:${zoteroKey}` : external ? externalId(path) : `vault:${path}`,
      title:
        (path.split('/').pop() ?? 'PDF')
          .replace(/\.pdf$/i, '')
          .replace(/\s+/gu, ' ')
          .trim() || 'PDF',
      path,
      page: Math.min(current, pages),
      pages,
      ...(zoteroKey ? { zoteroKey } : {}),
      ...(match?.itemKey ? { itemKey: match.itemKey } : {}),
    };
  } catch {
    return null;
  }
}

function labelText(text: string): string {
  return text.replace(/[\r\n\t]/g, ' ').replace(/([\\[\]|])/g, '\\$1');
}

/** A personal-library Zotero link or a vault wikilink, without local file URLs. */
export function paperSource(paper: Paper): string {
  if (paper.snapshot) {
    const key = paper.itemKey ?? paper.zoteroKey;
    return indexedKey(key) ? '[Zotero 条目](zotero://select/library/items/' + key + ')' : '网页快照';
  }
  const page = positive(paper.page) ?? 1;
  const label = `${labelText(paper.title)} · 第 ${page} 页`;
  if (indexedKey(paper.zoteroKey)) {
    const [key, group] = paper.zoteroKey.split('g');
    const library = group ? 'groups/' + group : 'library';
    return `[${label}](zotero://open-pdf/${library}/items/${key}?page=${page})`;
  }
  if (cleanPath(paper.path).external) return label;
  const target = paper.path
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D')
    .replace(/\|/g, '%7C')
    .replace(/[\r\n]/g, '');
  return `[[${target}#page=${page}|${label}]]`;
}

function abortError(): Error {
  return new DOMException('PDF context extraction was aborted.', 'AbortError');
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(abortError());
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}

function cut(text: string, limit: number): string {
  const result = text.slice(0, Math.max(0, limit));
  const last = result.charCodeAt(result.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? result.slice(0, -1) : result;
}

function normalizeText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pageContent(items: TextItem[]): string {
  let text = '';
  let truncated = false;
  let previous: TextItem | undefined;
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (typeof item.str !== 'string') continue;
    const value = item.str.replace(/\u0000/g, '');
    const y = item.transform?.[5];
    const oldY = previous?.transform?.[5];
    const newLine =
      typeof y === 'number' &&
      typeof oldY === 'number' &&
      Math.abs(y - oldY) > Math.max(2, Math.abs(item.height ?? item.transform?.[3] ?? 10) * 0.5);
    if (text && !/\s$/u.test(text) && !/^\s/u.test(value) && value) {
      if (newLine) text += '\n';
      else if (
        !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(text) ||
        !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value)
      ) {
        const x = item.transform?.[4];
        const end = previous?.transform?.[4];
        const touching =
          typeof x === 'number' &&
          typeof end === 'number' &&
          typeof previous?.width === 'number' &&
          Math.abs(x - end - previous.width) < 0.5;
        if (!touching && !/[-‐‑([{“‘]$/u.test(text) && !/^[,.;:!?，。；：！？、)\]}”’]/u.test(value))
          text += ' ';
      }
    }
    const piece = cut(value, MAX_PAGE_CHARS - text.length);
    text += piece;
    if (piece.length < value.length) truncated = true;
    if (item.hasEOL) text += '\n';
    previous = item;
    if (text.length >= MAX_PAGE_CHARS) {
      if (index < items.length - 1) truncated = true;
      break;
    }
  }
  return normalizeText(text) + (truncated ? '…' : '');
}

async function readPage(document: PdfDocument, page: number, signal?: AbortSignal): Promise<string> {
  checkAbort(signal);
  try {
    const proxy = await abortable(document.getPage(page), signal);
    checkAbort(signal);
    const content = await abortable(proxy.getTextContent(), signal);
    checkAbort(signal);
    return Array.isArray(content.items) ? pageContent(content.items) : '';
  } catch (error) {
    checkAbort(signal);
    if (error instanceof Error && error.name === 'AbortError') throw error;
    // A broken/password-protected/scanned page should not block the reading UI.
    return '';
  }
}

function queryTerms(query: string): string[] {
  const terms = new Set(
    query
      .normalize('NFC')
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) ?? [],
  );
  for (const run of query.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    const chars = [...run];
    for (let index = 0; index < chars.length - 1 && terms.size < 32; index++)
      terms.add(chars.slice(index, index + 2).join(''));
  }
  return [...terms].slice(0, 32);
}

function score(text: string, terms: string[]): number {
  const lower = text.toLocaleLowerCase();
  return terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
}

function excerpt(text: string, limit: number, terms: string[]): string {
  if (text.length <= limit) return text;
  if (limit <= 1) return limit ? '…' : '';
  const lower = text.toLocaleLowerCase();
  let start = 0;
  let best = 0;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index < 0) continue;
    const candidate = Math.max(0, Math.min(text.length - limit + 2, index - Math.floor(limit / 3)));
    const value = score(text.slice(candidate, candidate + limit - 2), terms);
    if (value > best) {
      best = value;
      start = candidate;
    }
  }
  // Avoid splitting a UTF-16 pair at either boundary.
  if (start && /[\uDC00-\uDFFF]/u.test(text[start]!)) start++;
  const prefix = start ? '…' : '';
  const body = cut(text.slice(start), limit - prefix.length - 1).trim();
  return `${prefix}${body}…`;
}

function sampledPages(total: number, current: number, count: number): number[] {
  if (total <= count) return Array.from({ length: total }, (_, index) => index + 1);
  const pages = new Set<number>();
  for (const page of [current, 1, total]) if (pages.size < count) pages.add(page);
  for (let index = 1; index < count - 1 && pages.size < count; index++) {
    pages.add(1 + Math.round((index * (total - 1)) / (count - 1)));
  }
  for (let page = 2; pages.size < count; page++) pages.add(page);
  return [...pages].sort((a, b) => a - b);
}

/** Uses the existing viewer only; never opens files, performs OCR, or sends data. */
export async function paperText(
  view: View,
  paper: Paper,
  opts: { query?: string; maxChars?: number; signal?: AbortSignal; whole?: boolean } = {},
): Promise<string> {
  checkAbort(opts.signal);
  const limit =
    typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars)
      ? Math.max(0, Math.min(MAX_CHARS, Math.floor(opts.maxChars)))
      : 18_000;
  if (!limit) return '';
  if (paper.snapshot) return snapshotText(view, paper, limit, !!opts.whole);
  const document = pdfViewer(view)?.pdfDocument;
  if (!document || typeof document.getPage !== 'function' || paperFromView(view)?.id !== paper.id) return '';
  const total = positive(document.numPages) ?? positive(paper.pages) ?? 1;
  const current = Math.min(positive(paper.page) ?? 1, total);
  const stillCurrent = () =>
    pdfViewer(view)?.pdfDocument === document && paperFromView(view)?.id === paper.id;
  if (!opts.whole) {
    const text = await readPage(document, current, opts.signal);
    if (!text || !stillCurrent()) return '';
    const label = `[第 ${current} 页]\n`;
    return cut(label + excerpt(text, Math.max(0, limit - label.length), []), limit);
  }
  const terms = queryTerms(opts.query ?? '');
  const pages = sampledPages(total, current, Math.min(MAX_PAGES, Math.max(1, Math.floor(limit / 160))));
  const sections: { page: number; text: string; label: string; weight: number; budget: number }[] = [];
  for (const page of pages) {
    const text = await readPage(document, page, opts.signal);
    if (!stillCurrent()) return '';
    if (text)
      sections.push({
        page,
        text,
        label: `[第 ${page} 页]\n`,
        weight: 1 + Math.min(8, score(text, terms)),
        budget: 0,
      });
  }
  if (!sections.length) return '';
  const header =
    sections.length < total
      ? `[全文抽样：共 ${total} 页，覆盖 ${sections.length} 页]\n`
      : `[全文节选：共 ${total} 页]\n`;
  let remaining =
    limit -
    header.length -
    sections.reduce((sum, section) => sum + section.label.length, 0) -
    (sections.length - 1) * 2;
  if (remaining <= 0) return cut(header, limit);
  const baseline = Math.min(160, Math.floor(remaining / sections.length));
  for (const section of sections) {
    section.budget = Math.min(section.text.length, baseline);
    remaining -= section.budget;
  }
  while (remaining > 0) {
    const available = sections.filter((section) => section.budget < section.text.length);
    if (!available.length) break;
    const weight = available.reduce((sum, section) => sum + section.weight, 0);
    const share = remaining;
    for (const section of available) {
      const extra = Math.min(
        remaining,
        section.text.length - section.budget,
        Math.max(1, Math.floor((share * section.weight) / weight)),
      );
      section.budget += extra;
      remaining -= extra;
    }
  }
  checkAbort(opts.signal);
  return cut(
    header +
      sections.map((section) => section.label + excerpt(section.text, section.budget, terms)).join('\n\n'),
    limit,
  );
}

function parentElement(node: Node | null): Element | null {
  return node?.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null);
}

/** Browser selections already normalize forward/backward ranges into DOM order. */
export function pdfSelection(
  doc: Document,
): { text: string; rect: DOMRect; page: number; root: HTMLElement } | null {
  try {
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
    const anchor = parentElement(selection.anchorNode);
    const focus = parentElement(selection.focusNode);
    const root = anchor?.closest<HTMLElement>(ROOT);
    if (
      !root ||
      focus?.closest(ROOT) !== root ||
      !anchor?.closest('.textLayer') ||
      !focus?.closest('.textLayer')
    )
      return null;
    const range = selection.getRangeAt(0);
    const start = parentElement(range.startContainer);
    const end = parentElement(range.endContainer);
    if (start?.closest(ROOT) !== root || end?.closest(ROOT) !== root) return null;
    const pageElement = start.closest(PAGE);
    const page = Number(pageElement?.getAttribute('data-page-number'));
    if (!Number.isSafeInteger(page) || page < 1) return null;
    const text = normalizeText(selection.toString());
    if (!text) return null;
    let rect = range.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) {
      const visible = Array.from(range.getClientRects()).find((item) => item.width > 0 && item.height > 0);
      if (!visible) return null;
      rect = visible;
    }
    return { text, rect, page, root };
  } catch {
    return null;
  }
}
