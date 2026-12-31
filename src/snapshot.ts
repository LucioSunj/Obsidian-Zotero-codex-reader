import type { View } from 'obsidian';
import type { Paper } from './pdf';
import type { SnapshotContent } from './snapshot-content';
import type { ZoteroPaper } from './zotero';
import { clipContent } from './intent';

export const SNAPSHOT_VIEW = 'codex-reader-snapshot';

export type SnapshotMeta = {
  kind: SnapshotContent['kind'];
  author: string;
  year: string;
  url?: string;
};

// Keep the text and image data on the reading tab only. A saved source, chat
// turn or workspace state never retains the DOM, HTML or embedded images.
export type SnapshotDocument = { paper: Paper; paragraphs: string[] };

export function snapshotKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z0-9]{8}$/.test(value);
}

export function externalLink(raw?: string) {
  if (!raw || raw.length > 4096 || !/^https?:\/\//i.test(raw) || /[\u0000-\u001f\u007f]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.username || url.password || !url.hostname) return;
    return url.href;
  } catch {
    return;
  }
}

export function snapshotDocument(
  key: string,
  source: { paper: ZoteroPaper; url?: string },
  content: SnapshotContent,
): SnapshotDocument {
  if (!snapshotKey(key)) throw new Error('无效的 Zotero 快照编号。');
  const paragraphs = content.blocks.flatMap((b) => (b.kind === 'image' ? [] : [b.text]));
  if (!paragraphs.some((p) => p.trim()))
    throw new Error('快照里没有可读正文。请在 Zotero 重新保存含正文的网页快照。');
  const { paper } = source;
  const title = (content.title || paper.title || '网页快照').replace(/\s+/g, ' ').trim().slice(0, 420);
  return {
    paragraphs,
    paper: {
      id: 'snapshot:' + key,
      title,
      path: '',
      page: 1,
      pages: paragraphs.length,
      zoteroKey: key,
      itemKey: snapshotKey(paper.key) ? paper.key : undefined,
      snapshot: {
        kind: content.kind,
        author: paper.author === '作者未知' ? '' : paper.author,
        year: paper.year === '年份未知' ? '' : paper.year,
        url: externalLink(content.savedPost ?? source.url),
      },
    },
  };
}

export function snapshotOf(view: View): SnapshotDocument | undefined {
  return view.getViewType() === SNAPSHOT_VIEW
    ? (view as View & { snapshotDoc?: SnapshotDocument }).snapshotDoc
    : undefined;
}

export function snapshotLabel(meta: SnapshotMeta) {
  return meta.kind === 'article' ? 'X 长文' : meta.kind === 'post' ? '推文' : '网页快照';
}

export function positionLabel(paper: Paper, position = paper.page) {
  return '第 ' + position + (paper.snapshot ? ' 段' : ' 页');
}

// A paragraph number is the ordinal of a text block, never of an image or
// toolbar. The same ordinal is used for selections, citations and navigation.
export function snapshotText(view: View, paper: Paper, limit: number, whole: boolean) {
  const doc = snapshotOf(view);
  if (!doc || doc.paper.id !== paper.id || !paper.snapshot || limit < 1) return '';
  const index = paper.page - 1;
  if (!Number.isSafeInteger(index) || index < 0 || index >= doc.paragraphs.length) return '';
  const current = '[第 ' + paper.page + ' 段]\n' + doc.paragraphs[index];
  if (!whole) return current.slice(0, limit);
  const text = doc.paragraphs.map((s, i) => '[第 ' + (i + 1) + ' 段]\n' + s).join('\n\n');
  const header = '[快照正文]\n';
  if (text.length + header.length <= limit) return header + text;
  const prefix = '[正文节选]\n';
  if (limit < 240) return (prefix + current).slice(0, limit);
  return prefix + clipContent(text, limit - prefix.length, text.indexOf(current));
}

export function snapshotSelection(doc: Document) {
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const at = (node: Node) => (node.nodeType === 1 ? (node as Element) : node.parentElement);
  const start = at(range.startContainer);
  const end = at(range.endContainer);
  const body = start?.closest('.cr-snap-content');
  const root = body?.closest<HTMLElement>('.workspace-leaf-content[data-type="' + SNAPSHOT_VIEW + '"]');
  if (!body || !root || end?.closest('.cr-snap-content') !== body) return null;
  const block =
    start?.closest<HTMLElement>('[data-cr-paragraph]') ??
    (range.startContainer === body ? body.children[range.startOffset] : null);
  const page = Number(block?.getAttribute('data-cr-paragraph'));
  if (!Number.isSafeInteger(page) || page < 1) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const rect = range.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return { root, text, rect, page };
}
