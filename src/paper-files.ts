import type { App, TFile } from 'obsidian';
import type { PaperEvidence } from './evidence';
import type { Paper } from './pdf';
import { pageSource } from './reading';
import { indexedKey } from './zotlit';
import { externalLink } from './snapshot';
import { safeFolder } from './folder-path';
import {
  changeBindings,
  suggestName,
  validNote,
  verifyDestination,
  type Data,
  type Destination,
} from './notes';

export function fileNameFor(e: PaperEvidence) {
  const title = e.title === 'PDF' ? (e.arxiv ?? e.doi ?? e.zoteroKey ?? e.title) : e.title;
  return (
    suggestName(title.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\.pdf$/i, ''))
      .replace(/\s+/g, '-')
      .replace(/[-‐‑–—]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '') || '阅读笔记'
  );
}
function localDay(now: Date) {
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
}
function plain(s: string) {
  return s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}
function heading(text: string) {
  return plain(text)
    .replace(/\\/g, '\\\\')
    .replace(/([[\]<>`*_!|])/g, '\\$1');
}
function zoteroUri(key: string) {
  const [id, group] = key.split('g');
  return `zotero://select/${group ? 'groups/' + group : 'library'}/items/${id}`;
}

export function paperNoteText(app: App, paper: Paper, e: PaperEvidence, now = new Date(), folder = '') {
  const title = plain(e.title) || '阅读笔记';
  const lines = ['---'];
  const prop = (name: string, value?: string) => {
    if (value && plain(value)) lines.push(name + ': ' + JSON.stringify(plain(value)));
  };
  prop('title', title);
  prop('date', localDay(now));
  if (folder) prop('domain', folder.split('/').at(-1));
  prop('authors', e.authors?.join(', '));
  prop('year', e.year);
  if (e.arxiv) prop('paper_id', 'arXiv:' + e.arxiv.replace(/^arxiv:\s*/i, ''));
  if (e.doi) prop('doi', e.doi);
  if (indexedKey(e.itemKey)) lines.push('zotero_items:', '  - ' + JSON.stringify(zoteroUri(e.itemKey)));
  if (indexedKey(e.zoteroKey)) prop('zotero_attachment', e.zoteroKey);
  lines.push('tags:', paper.snapshot ? '  - 阅读笔记' : '  - 论文笔记');
  prop('created', localDay(now));
  prop('updated', localDay(now));
  lines.push('status: reading', '---', '', '# ' + heading(title), '', '## 核心信息', '');
  if (e.authors?.length)
    lines.push('- 作者　' + heading(e.authors.join('、')) + (e.year ? '（' + heading(e.year) + '）' : ''));
  if (indexedKey(e.itemKey)) lines.push('- [Zotero 文献](' + zoteroUri(e.itemKey) + ')');
  const url = externalLink(paper.snapshot?.url);
  if (url) lines.push('- [查看原文](<' + url + '>)');
  lines.push('- ' + pageSource(app, { ...paper, title: title.replace(/[<>`]/g, '') }));
  return lines.join('\n') + '\n';
}

export function notePath(folder: string, name: string) {
  const stem = name.trim().replace(/\.md$/i, '').trim();
  if (
    !stem ||
    /^[.]|[\\/:*?"<>|#\[\]^\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(
      stem,
    ) ||
    stem.endsWith('.') ||
    Buffer.byteLength(stem, 'utf8') > 248
  )
    throw new Error('请输入有效的笔记名称，文件夹请单独选择。');
  const path = (folder ? folder + '/' : '') + stem + '.md';
  if (!safeFolder(folder) || !validNote(path)) throw new Error('请选择仓库内的有效文件夹。');
  return path;
}

export function ensureDestination(app: App, folder: string, path: string) {
  if (!safeFolder(folder) || (folder && !app.vault.getFolderByPath(folder)))
    throw new Error('目标文件夹不存在了，请重新选择。');
  if (app.vault.getAbstractFileByPath(path))
    throw new Error('目标文件夹有同名文件，已停止操作，没有覆盖原文件。');
}

export async function moveNote(
  app: App,
  data: Data,
  dest: Destination,
  source: string,
  folder: string,
  persist: () => Promise<void>,
  alive: () => boolean = () => true,
) {
  const file = dest.file;
  const check = () => {
    if (!alive()) throw new Error('操作已取消。');
    if (source !== file.path) throw new Error('笔记位置已变化，请重新打开移动窗口。');
    verifyDestination(app, data, dest);
  };
  check();
  const path = (folder ? folder + '/' : '') + file.name;
  if (!safeFolder(folder) || !validNote(path) || folder === file.parent?.path || path === source)
    throw new Error('请选择其他有效文件夹。');
  ensureDestination(app, folder, path);
  // On a case-insensitive volume an unindexed case-only collision is possible.
  if (await app.vault.adapter.exists(path)) throw new Error('目标位置已有同名文件，已取消移动。');
  check();
  ensureDestination(app, folder, path);
  await app.fileManager.renameFile(file, path);
  if (file.path !== path || app.vault.getFileByPath(path) !== file)
    throw new Error('无法确认移动结果，请检查笔记当前位置。');
  // The vault rename event normally did this synchronously; this call also
  // covers delayed event delivery, and persists every PDF sharing the file.
  changeBindings(data, source, path);
  try {
    await persist();
  } catch {
    throw new Error('笔记已移动，但关联设置未能保存。请重新关联该笔记。');
  }
  return path;
}

export function createPaperNote(app: App, folder: string, name: string, content: string): Promise<TFile> {
  const path = notePath(folder, name);
  ensureDestination(app, folder, path);
  return app.vault.create(path, content);
}
