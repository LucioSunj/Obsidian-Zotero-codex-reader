import type { View } from 'obsidian';
import { paperFromView, paperText, type Paper } from './pdf';
import { localJson } from './zotero';
import { indexedKey } from './zotlit';
import { snapshotOf } from './snapshot';
import { clipContent } from './intent';

export type PaperEvidence = {
  title: string;
  alternateTitles?: string[];
  abstract?: string;
  text?: string;
  doi?: string;
  arxiv?: string;
  authors?: string[];
  year?: string;
  itemKey?: string;
  zoteroKey?: string;
  id?: string;
};

type Identifier = { key: string; group?: string; indexed: string };
type Metadata = { data: Record<string, unknown>; meta?: Record<string, unknown>; key: string };
const MAX_CONTENT = 11_000;
const TIMEOUT_MS = 6_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function cut(value: string, limit: number): string {
  const result = value.slice(0, Math.max(0, limit));
  return /[\uD800-\uDBFF]$/u.test(result) ? result.slice(0, -1) : result;
}

function abortError(): Error {
  return new DOMException('Paper evidence collection was aborted.', 'AbortError');
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function identifier(value: unknown): Identifier | undefined {
  if (!indexedKey(value)) return;
  const [key, group] = value.split('g');
  return { key: key!, ...(group ? { group } : {}), indexed: value };
}

function scopeItem(paper: Paper): { attachment?: Identifier; item?: Identifier } {
  const attachment = identifier(paper.zoteroKey);
  let item = identifier(paper.itemKey);
  if (attachment && item) {
    // ZotLit can supply a bare parent key for a group attachment. Never look
    // that key up in the personal library, or cross into a different group.
    if (attachment.group && !item.group)
      item = { ...item, group: attachment.group, indexed: `${item.key}g${attachment.group}` };
    else if (attachment.group !== item.group) item = undefined;
  }
  return { attachment, item };
}

function endpoint(id: Identifier): string {
  return `/api/${id.group ? `groups/${id.group}` : 'users/0'}/items/${id.key}`;
}

async function localMetadata(
  item: Identifier | undefined,
  attachment: Identifier | undefined,
  signal: AbortSignal,
): Promise<Metadata | undefined> {
  const seen = new Set<string>();
  const get = async (id: Identifier): Promise<Metadata | undefined> => {
    if (seen.has(id.indexed) || seen.size >= 3 || signal.aborted) return;
    seen.add(id.indexed);
    try {
      const entry = object(await localJson(endpoint(id), signal));
      const data = object(entry?.data);
      if (!data || (entry?.key !== undefined && entry.key !== id.key)) return;
      if (data.key !== undefined && data.key !== id.key) return;
      const library = object(entry?.library);
      if (library) {
        if (id.group && (library.type !== 'group' || String(library.id) !== id.group)) return;
        if (!id.group && library.type !== 'user') return;
      }
      if (data.itemType === 'attachment') {
        const parent = identifier(data.parentItem);
        if (!parent || (parent.group && parent.group !== id.group)) return;
        return get({
          key: parent.key,
          ...(id.group ? { group: id.group } : {}),
          indexed: id.group ? `${parent.key}g${id.group}` : parent.key,
        });
      }
      if (!string(data.itemType) || ['note', 'annotation'].includes(string(data.itemType))) return;
      return { data, meta: object(entry?.meta), key: id.indexed };
    } catch {
      // Offline Zotero and unavailable parent records leave the PDF fallback.
      return;
    }
  };
  return (item ? await get(item) : undefined) ?? (attachment ? await get(attachment) : undefined);
}

function cleanText(value: unknown, paper: Paper, limit: number, html = false): string {
  let result = string(value).normalize('NFC');
  if (html) result = result.replace(/<[^>]*>/g, ' ');
  const paths = new Set([paper.path, paper.path.replace(/\\/g, '/')]);
  for (const path of [...paths]) {
    try {
      paths.add(decodeURIComponent(path));
    } catch {
      // Literal percent characters in filenames are valid.
    }
  }
  for (const path of [...paths].sort((a, b) => b.length - a.length))
    if (/[\\/]/.test(path)) result = result.split(path).join('[local path]');
  result = result
    .replace(/file:(?:\/\/)?[^\s<>"']+/gi, '[local path]')
    .replace(/\b[A-Za-z]:[\\/][^\s<>"'()[\]{}]+/g, '[local path]')
    .replace(/(?<![\w:/])\/(?:[^/\s<>"'()[\]{}]+\/)+[^/\s<>"'()[\]{}]+/g, '[local path]')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);/gi, (entity) => {
      const entities: Record<string, string> = {
        '&amp;': '&',
        '&lt;': '<',
        '&gt;': '>',
        '&quot;': '"',
        '&apos;': "'",
        '&nbsp;': ' ',
      };
      return entities[entity.toLowerCase()] ?? entity;
    })
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cut(result, limit);
}

function filenameTitle(paper: Paper): string {
  const basename = (paper.title || paper.path).replace(/\\/g, '/').split('/').pop() ?? '';
  return (
    cleanText(
      basename
        .replace(/\.pdf$/i, '')
        .replace(/^.+?\s+[-–—]\s+(?:18|19|20)\d{2}[a-z]?\s+[-–—]\s+/i, '')
        .replace(/^(?:18|19|20)\d{2}[a-z]?\s+[-–—]\s+/i, ''),
      paper,
      500,
    ) || 'PDF'
  );
}

function doi(value: unknown): string | undefined {
  let result = string(value)
    .trim()
    .replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '')
    .replace(/[.,;]+$/, '');
  while (result.endsWith(')') && (result.match(/\)/g)?.length ?? 0) > (result.match(/\(/g)?.length ?? 0))
    result = result.slice(0, -1);
  return result.length <= 220 &&
    /^10\.\d{4,9}\/[^\s\u0000-\u001F\u007F<>"?#\\]+$/i.test(result) &&
    !/\/(?:Users|home|private|Volumes|tmp|var|mnt)\//i.test(result)
    ? result.toLowerCase()
    : undefined;
}

function arxiv(value: unknown): string | undefined {
  const result = string(value)
    .trim()
    .replace(/^(?:arxiv(?:\s+id)?:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)/i, '')
    .replace(/\.pdf$/i, '')
    .replace(/[.,;]+$/, '');
  return /^(?:\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}|[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{2}(?:0[1-9]|1[0-2])\d{3})(?:v[1-9]\d*)?$/i.test(
    result,
  )
    ? result
    : undefined;
}

function extraField(extra: string, name: string): string {
  return new RegExp(`(?:^|\\n)\\s*${name}\\s*:\\s*([^\\n]+)`, 'i').exec(extra)?.[1] ?? '';
}

function beforeReferences(text: string): string {
  return (
    text.split(
      /\n\s*(?:\d+[.)]?\s+)?(?:references|bibliography|literature cited|参考文献)\s*(?:\n|$)/iu,
    )[0] ?? ''
  );
}

async function pdfSamples(paper: Paper, view: View | undefined, signal: AbortSignal): Promise<string[]> {
  if (!view || paperFromView(view)?.id !== paper.id) return [];
  const total = Number.isSafeInteger(paper.pages) && paper.pages > 0 ? paper.pages : 1;
  const pages = [...new Set([1, Math.min(2, total), Math.ceil(total / 2), Math.max(1, total - 2)])];
  const samples: string[] = [];
  for (const page of pages) {
    if (signal.aborted) break;
    try {
      const content = await paperText(
        view,
        { ...paper, page },
        {
          maxChars: page === 1 ? 4_600 : 2_200,
          signal,
        },
      );
      if (paperFromView(view)?.id !== paper.id) return [];
      if (content) samples.push(beforeReferences(cleanText(content, paper, 4_600)).trim());
    } catch {
      if (signal.aborted) break;
    }
  }
  return paperFromView(view)?.id === paper.id ? samples.filter(Boolean) : [];
}

/** Read only the open viewer and Zotero's fixed localhost API; never open files. */
export async function paperEvidence(
  paper: Paper,
  view: View | undefined,
  signal: AbortSignal,
): Promise<PaperEvidence> {
  checkAbort(signal);
  if (paper.snapshot) {
    const doc = view && snapshotOf(view);
    if (!doc || doc.paper.id !== paper.id) throw new Error('原快照已关闭或切换，请重新查找笔记。');
    const { author, year } = paper.snapshot;
    // A cited DOI/arXiv identifier in a post is not the post's identifier.
    return {
      title: cleanText(paper.title, paper, 500, true),
      text: cleanText(clipContent(doc.paragraphs.join('\n\n'), MAX_CONTENT), paper, MAX_CONTENT),
      ...(author ? { authors: [cleanText(author, paper, 160, true)] } : {}),
      ...(year ? { year } : {}),
      itemKey: paper.itemKey,
      zoteroKey: paper.zoteroKey,
      id: paper.id,
    };
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, TIMEOUT_MS);
  const { attachment, item } = scopeItem(paper);
  try {
    const [metadata, collected] = await Promise.all([
      localMetadata(item, attachment, controller.signal),
      pdfSamples(paper, view, controller.signal),
    ]);
    checkAbort(signal);
    const samples = view && paperFromView(view)?.id === paper.id ? collected : [];
    const data = metadata?.data ?? {};
    const fallback = filenameTitle(paper);
    const title = cleanText(data.title, paper, 500, true) || fallback;
    const alternatives = [cleanText(data.shortTitle, paper, 500, true), fallback].filter(Boolean);
    const seen = new Set([title.toLocaleLowerCase().replace(/\s+/g, ' ')]);
    const alternateTitles = alternatives.filter((value) => {
      const normalized = value.toLocaleLowerCase().replace(/\s+/g, ' ');
      if (seen.has(normalized)) return false;
      seen.add(normalized);
      return value !== 'PDF';
    });
    const first =
      samples.find((sample) => sample.startsWith('[第 1 页]'))?.replace(/^\[第 1 页\]\n/, '') ?? '';
    // Identifiers in body text or a bibliography can describe a cited paper.
    const header = cut(
      first.split(/\b(?:abstract|introduction|references|bibliography)\b|摘要|引言|参考文献/iu)[0] ?? '',
      2_000,
    );
    const headerDoi = /(?:\bdoi\s*:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^\s<>"?#]+)/i.exec(
      header,
    )?.[1];
    const headerArxiv =
      /(?:\barxiv\s*:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)([^\s<>"?#]+)/i.exec(header)?.[1];
    const extra = string(data.extra);
    const currentDoi = doi(data.DOI) ?? doi(extraField(extra, 'DOI')) ?? doi(headerDoi);
    const currentArxiv =
      arxiv(data.archiveID) ??
      arxiv(data.archiveLocation) ??
      arxiv(extraField(extra, 'arXiv(?: ID)?')) ??
      arxiv(data.url) ??
      arxiv(headerArxiv);
    const abstractMatch = /(?:^|\n)\s*(?:abstract\b|摘要)\s*[:.\-—]?\s*([\s\S]+)/iu.exec(first)?.[1];
    const pdfAbstract = abstractMatch?.split(
      /\n\s*(?:\d+(?:\.\d+)*[.)]?\s+)?(?:introduction\b|keywords\b|key words\b|引言|关键词)/iu,
    )[0];
    const abstract = cleanText(data.abstractNote, paper, 2_500, true) || cleanText(pdfAbstract, paper, 2_500);
    const text = cut(samples.join('\n\n'), MAX_CONTENT - abstract.length);
    const creators = Array.isArray(data.creators) ? data.creators.map(object) : [];
    const authors = creators
      .filter((creator) => creator?.creatorType === 'author')
      .map((creator) =>
        cleanText(
          string(creator?.name) ||
            [string(creator?.firstName), string(creator?.lastName)].filter(Boolean).join(' '),
          paper,
          160,
        ),
      )
      .filter(Boolean)
      .slice(0, 16);
    const year =
      /\b(?:18|19|20)\d{2}\b/.exec(string(data.date) || string(metadata?.meta?.parsedDate))?.[0] ??
      /(?:^|\s[-–—]\s)((?:18|19|20)\d{2})[a-z]?(?:\s[-–—]\s|$)/i.exec(paper.title)?.[1];
    const safeId = attachment
      ? `zotero:${attachment.indexed}`
      : /^external:[a-f0-9]{16}$/.test(paper.id)
        ? paper.id
        : undefined;
    return {
      title,
      ...(alternateTitles.length ? { alternateTitles } : {}),
      ...(abstract ? { abstract } : {}),
      ...(text ? { text } : {}),
      ...(currentDoi ? { doi: currentDoi } : {}),
      ...(currentArxiv ? { arxiv: currentArxiv } : {}),
      ...(authors.length ? { authors } : {}),
      ...(year ? { year } : {}),
      ...(metadata?.key || item ? { itemKey: metadata?.key ?? item!.indexed } : {}),
      ...(attachment ? { zoteroKey: attachment.indexed } : {}),
      ...(safeId ? { id: safeId } : {}),
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
