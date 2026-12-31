import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import http from 'node:http';
import { basename, dirname, extname, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { indexedKey, zotlitPdfPath } from './zotlit';
import type { App, WorkspaceLeaf } from 'obsidian';

export interface ZoteroPaper {
  key: string;
  title: string;
  author: string;
  year: string;
  itemType?: 'forumPost' | 'webpage' | 'blogPost';
}

export interface ZoteroAttachment {
  key: string;
  title: string;
  filename: string;
}

export type ReadableAttachment = ZoteroAttachment & { kind: 'pdf' | 'snapshot' };

const ITEM_KEY = /^[A-Z0-9]{8}$/;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 4_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function itemKey(value: unknown): string | undefined {
  return typeof value === 'string' && ITEM_KEY.test(value) ? value : undefined;
}

function requireItemKey(key: string): void {
  if (!itemKey(key)) throw new Error('Zotero 附件编号无效。');
}

/** Parse only metadata supplied by the local API; never read a library file. */
export function parsePapers(value: unknown): ZoteroPaper[] {
  if (!Array.isArray(value)) throw new Error('Zotero 返回的文献列表格式无效。');
  const papers: ZoteroPaper[] = [];
  for (const entry of value) {
    const item = record(entry);
    const data = record(item?.data);
    const key = itemKey(item?.key ?? data?.key);
    if (
      !data ||
      !key ||
      !text(data.itemType) ||
      ['note', 'attachment', 'annotation'].includes(text(data.itemType))
    )
      continue;
    const itemType = data.itemType;
    const creators = Array.isArray(data.creators) ? data.creators.map(record).filter(Boolean) : [];
    const authors = creators.filter((creator) => creator?.creatorType === 'author');
    const names = (authors.length ? authors : creators)
      .map((creator) => text(creator?.lastName) || text(creator?.name) || text(creator?.firstName))
      .filter(Boolean);
    const date = text(data.date) || text(record(item?.meta)?.parsedDate);
    papers.push({
      key,
      ...(itemType === 'forumPost' || itemType === 'webpage' || itemType === 'blogPost' ? { itemType } : {}),
      title: text(data.title) || '未命名文献',
      author: names.length ? `${names.slice(0, 2).join('、')}${names.length > 2 ? ' 等' : ''}` : '作者未知',
      year: /\b\d{4}\b/.exec(date)?.[0] ?? '年份未知',
    });
  }
  return papers;
}

function personalItem(value: unknown, key: string): Record<string, unknown> | undefined {
  const item = record(value);
  const data = record(item?.data);
  if (
    !item ||
    !data ||
    (item.key ?? data.key) !== key ||
    (data.key !== undefined && data.key !== key) ||
    (item.library !== undefined && record(item.library)?.type !== 'user') ||
    data.deleted
  )
    return;
  return data;
}

function snapshotFilename(name: string): boolean {
  return !/[\\/\x00-\x1f\x7f:]/.test(name) && /^\.html?$/i.test(extname(name));
}

export function parseReadableAttachments(value: unknown, parentKey?: string): ReadableAttachment[] {
  if (!Array.isArray(value)) throw new Error('Zotero 返回的附件列表格式无效。');
  const attachments: ReadableAttachment[] = [];
  for (const entry of value) {
    const item = record(entry);
    const data = record(item?.data);
    const key = itemKey(item?.key ?? data?.key);
    if (!data || !key || data.itemType !== 'attachment' || data.linkMode === 'linked_url') continue;
    const filename = text(data.filename);
    const contentType = text(data.contentType).toLowerCase();
    if (contentType === 'application/pdf' || (!contentType && /\.pdf$/i.test(filename))) {
      attachments.push({ kind: 'pdf', key, title: text(data.title) || filename || 'PDF 附件', filename });
    } else if (
      contentType === 'text/html' &&
      data.linkMode === 'imported_url' &&
      filename === data.filename &&
      snapshotFilename(filename) &&
      personalItem(item, key) &&
      (data.parentItem === undefined || (itemKey(data.parentItem) && data.parentItem !== key)) &&
      (!parentKey || parentKey === data.parentItem)
    ) {
      attachments.push({ kind: 'snapshot', key, title: text(data.title) || filename, filename });
    }
  }
  return attachments;
}

export function parsePdfAttachments(value: unknown): ZoteroAttachment[] {
  return parseReadableAttachments(value)
    .filter((attachment) => attachment.kind === 'pdf')
    .map(({ key, title, filename }) => ({ key, title, filename }));
}

/** Only an absolute, hostless local PDF file URL may enter Obsidian's file bridge. */
export function localPdfPath(value: string): string {
  const input = value.trim();
  try {
    if (!/^file:\/\/\//i.test(input) || /[\r\n\0]/.test(input)) throw new Error();
    const url = new URL(input);
    if (url.protocol !== 'file:' || url.host || url.username || url.password || url.search || url.hash)
      throw new Error();
    const path = fileURLToPath(url);
    if (
      !isAbsolute(path) ||
      /[\r\n\0]/.test(path) ||
      /^[\\/]{2}/.test(path) ||
      /^\/[\\]/.test(path) ||
      extname(path).toLowerCase() !== '.pdf'
    ) {
      throw new Error();
    }
    return path;
  } catch {
    throw new Error('Zotero 没有返回安全的本机 PDF。请确认附件已下载到本机。');
  }
}

const SNAPSHOT_UNAVAILABLE = '找不到安全的本机网页快照。请在 Zotero 中确认快照已下载。';

/** Accept only Zotero's own storage/<attachment key>/<page>.html file URL. */
function localSnapshotPath(key: string, fileUrl: string): string {
  try {
    const input = fileUrl.trim();
    if (
      !/^file:\/\/\/(?!\/)/i.test(input) ||
      /[\\?#\x00-\x1f\x7f]|%5c/i.test(input) ||
      /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(input)
    )
      throw new Error();
    const path = fileURLToPath(input);
    const folder = dirname(path);
    if (
      !isAbsolute(path) ||
      /^[\\/]{2}|[\x00-\x1f\x7f]/.test(path) ||
      basename(dirname(folder)) !== 'storage' ||
      basename(folder) !== key ||
      !snapshotFilename(basename(path))
    )
      throw new Error();
    return path;
  } catch {
    throw new Error(SNAPSHOT_UNAVAILABLE);
  }
}

/** Zotero and ZotLit must pass the same file checks. Never load this HTML into a live document. */
export async function readSnapshotFile(key: string, fileUrl: string, signal?: AbortSignal): Promise<string> {
  requireItemKey(key);
  if (signal?.aborted) throw aborted();
  const path = localSnapshotPath(key, fileUrl);
  const tooLarge = new Error('网页快照超过 32 MiB，无法打开。');
  try {
    // Reject linked directories as well as links at the last path component.
    if ((await realpath(path)).normalize() !== path.normalize()) throw new Error();
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1) throw new Error();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error();
      if (stat.size > MAX_SNAPSHOT_BYTES) throw tooLarge;
      // Cap the read even if the file grows after stat, and check for cancellation between chunks.
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        if (signal?.aborted) throw aborted();
        const length = Math.min(256 * 1024, stat.size - offset);
        const { bytesRead } = await file.read(bytes, offset, length, offset);
        if (!bytesRead) throw new Error();
        offset += bytesRead;
      }
      if (signal?.aborted) throw aborted();
      const html = bytes.toString('utf8');
      if (!/^\s*</.test(html) || html.includes('\0')) throw new Error();
      return html;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (signal?.aborted) throw aborted();
    if (error === tooLarge) throw error;
    throw new Error(SNAPSHOT_UNAVAILABLE);
  }
}

function sourceUrl(value: unknown): string | undefined {
  const input = text(value);
  if (!/^https?:\/\/[^\\/]/i.test(input) || /[\\\x00-\x1f\x7f]/.test(input)) return;
  try {
    const url = new URL(input);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch {
    // The original link is optional. Never navigate to it while reading a saved snapshot.
  }
}

function aborted(): Error {
  const error = new Error('已取消 Zotero 读取。');
  error.name = 'AbortError';
  return error;
}

/** There is deliberately no configurable host, credential, redirect, or arbitrary endpoint. */
function localGet(path: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, body = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(body);
    };
    const request = http.get(
      {
        hostname: '127.0.0.1',
        port: 23119,
        method: 'GET',
        path,
        agent: false,
        headers: { Accept: 'application/json, text/plain' },
      },
      (response) => {
        response.on('error', () => finish(new Error('读取 Zotero 数据失败，请重试。')));
        response.on('aborted', () => finish(new Error('Zotero 连接中断，请重试。')));
        if (response.statusCode !== 200) {
          finish(
            new Error(
              response.statusCode === 403
                ? 'Zotero 拒绝了本机访问。请在 Zotero 设置中启用本地 API。'
                : `Zotero 本地 API 返回错误（${response.statusCode ?? '未知'}）。`,
            ),
          );
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            finish(new Error('Zotero 返回的数据过大，请缩小搜索范围。'));
            request.destroy();
            return;
          }
          chunks.push(buffer);
        });
        response.on('end', () => finish(undefined, Buffer.concat(chunks).toString('utf8')));
      },
    );
    const cancel = () => {
      finish(aborted());
      request.destroy();
    };
    request.on('error', () =>
      finish(
        signal?.aborted ? aborted() : new Error('无法连接 Zotero。请先打开 Zotero，并在设置中启用本地 API。'),
      ),
    );
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      finish(new Error('连接 Zotero 超时，请确认 Zotero 正在运行。'));
      request.destroy();
    }, REQUEST_TIMEOUT_MS);
  });
}

export async function localJson(path: string, signal?: AbortSignal): Promise<unknown> {
  const body = await localGet(path, signal);
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error('Zotero 返回的数据格式无效，请重试。');
  }
}

export async function searchZoteroPapers(query = '', signal?: AbortSignal): Promise<ZoteroPaper[]> {
  const parameters = new URLSearchParams({
    limit: '50',
    sort: 'dateModified',
    direction: 'desc',
    itemType: '-note',
  });
  if (query.trim()) parameters.set('q', query.trim());
  return parsePapers(await localJson(`/api/users/0/items/top?${parameters}`, signal));
}

export async function getPdfAttachments(key: string, signal?: AbortSignal): Promise<ZoteroAttachment[]> {
  requireItemKey(key);
  return parsePdfAttachments(await localJson(`/api/users/0/items/${key}/children`, signal));
}

export async function getReadableAttachments(
  key: string,
  signal?: AbortSignal,
): Promise<ReadableAttachment[]> {
  requireItemKey(key);
  return parseReadableAttachments(await localJson(`/api/users/0/items/${key}/children`, signal), key);
}

export async function readSnapshot(
  key: string,
  signal?: AbortSignal,
): Promise<{ html: string; paper: ZoteroPaper; url?: string }> {
  requireItemKey(key);
  const item = await localJson(`/api/users/0/items/${key}`, signal);
  const data = personalItem(item, key);
  const [attachment] = parseReadableAttachments([item]);
  if (!data || attachment?.kind !== 'snapshot') {
    throw new Error('这不是 Zotero 个人文库中保存的网页快照。');
  }
  let paper: ZoteroPaper = { key, title: attachment.title, author: '作者未知', year: '年份未知' };
  let url = sourceUrl(data.url);
  const parentKey = itemKey(data.parentItem);
  if (parentKey) {
    const parent = await localJson(`/api/users/0/items/${parentKey}`, signal);
    const parentData = personalItem(parent, parentKey);
    const [parentPaper] = parsePapers([parent]);
    if (!parentData || parentData.parentItem !== undefined || !parentPaper) {
      throw new Error('无法确认这份网页快照的父条目。请在 Zotero 中检查附件。');
    }
    paper = parentPaper;
    url = sourceUrl(parentData.url) ?? url;
  }
  const fileUrl = await localGet(`/api/users/0/items/${key}/file/view/url`, signal);
  if (basename(localSnapshotPath(key, fileUrl)).normalize() !== attachment.filename.normalize()) {
    throw new Error('网页快照文件名与 Zotero 附件不一致。');
  }
  const html = await readSnapshotFile(key, fileUrl, signal);
  return { html, paper, ...(url ? { url } : {}) };
}

export async function resolvePdfPath(key: string, signal?: AbortSignal): Promise<string> {
  requireItemKey(key);
  return localPdfPath(await localGet(`/api/users/0/items/${key}/file/view/url`, signal));
}

export interface PaperSearchResult {
  papers: ZoteroPaper[];
  error?: Error;
  cancelled?: boolean;
}

/** Settles cancelled calls immediately so a late response can never replace newer results. */
export class DebouncedPaperSearch {
  private pending?: {
    controller: AbortController;
    timer: ReturnType<typeof setTimeout>;
    finish: (result: PaperSearchResult) => void;
  };

  constructor(
    private readonly search: typeof searchZoteroPapers = searchZoteroPapers,
    private readonly delayMs = 220,
  ) {}

  run(query: string): Promise<PaperSearchResult> {
    this.cancel();
    return new Promise((resolve) => {
      const controller = new AbortController();
      const pending = {
        controller,
        finish: resolve,
        timer: setTimeout(
          () => {
            void this.search(query, controller.signal)
              .then((papers) => {
                if (this.pending !== pending) return;
                this.pending = undefined;
                resolve({ papers });
              })
              .catch((error: unknown) => {
                if (this.pending !== pending) return;
                this.pending = undefined;
                resolve({
                  papers: [],
                  error: error instanceof Error ? error : new Error('搜索 Zotero 失败，请重试。'),
                });
              });
          },
          query.trim() ? this.delayMs : 0,
        ),
      };
      this.pending = pending;
    });
  }

  cancel(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.controller.abort();
    pending.finish({ papers: [], cancelled: true });
  }
}

/** Open through ZotLit's local-file bridge, preserving the user's splits and sidebars. */
export async function openZoteroPdf(app: App, key: string, page = 1): Promise<void> {
  if (!indexedKey(key)) throw new Error('Zotero 附件编号无效。');
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('PDF 页码必须是正整数。');
  // ZotLit also resolves group libraries and linked files while Zotero is closed.
  const knownPath = zotlitPdfPath(app, key);
  if (!knownPath && key.includes('g')) throw new Error('请等 ZotLit 加载完群组文库，再打开这篇论文。');
  const path =
    knownPath && isAbsolute(knownPath) && !/^[\\/]{2}/.test(knownPath)
      ? localPdfPath(pathToFileURL(knownPath).href)
      : await resolvePdfPath(key);
  const virtualPath = `file:${path}`;
  const file = app.vault.getFileByPath(virtualPath);
  if (!file) throw new Error('无法打开这个 PDF。请确认 ZotLit 已启用，且附件已下载到本机。');
  let existing: WorkspaceLeaf | undefined;
  app.workspace.iterateAllLeaves((leaf) => {
    const leafPath = leaf.getViewState().state?.file;
    if (!existing && (leafPath === virtualPath || leafPath === file.path)) existing = leaf;
  });
  const leaf = existing ?? app.workspace.getLeaf('tab');
  await leaf.openFile(file, { active: true, eState: { subpath: `#page=${page}&zt-attachment=${key}` } });
  if (existing) await app.workspace.revealLeaf(leaf);
}
