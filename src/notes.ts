import type { App, MarkdownView, TFile } from 'obsidian';
import { validEffort, validSpeed, type ChatSpeed } from './chat-options';

export interface Binding {
  path: string;
  title: string;
}
export interface Settings {
  translation: boolean;
  translateNotes: boolean;
  language: string;
  search: 'auto' | 'ask' | 'off';
  exclusions: string;
  model: string;
  chatSpeed: ChatSpeed;
  chatEffort: string;
  translateModel: string;
  selectionToolbar: boolean;
  folder: string;
  noteFlow: 'auto' | 'confirm' | 'choose';
}
export interface Data {
  settings: Settings;
  bindings: Record<string, Binding>;
}
export const defaults: Settings = {
  translation: true,
  translateNotes: false,
  language: '简体中文',
  search: 'auto',
  exclusions: '',
  model: 'auto',
  chatSpeed: 'standard',
  chatEffort: 'medium',
  translateModel: 'auto',
  selectionToolbar: true,
  folder: '论文笔记',
  noteFlow: 'auto',
};

export function validNote(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    /\.md$/i.test(path) &&
    !/[:\\\0]/.test(path) &&
    path.split('/').every((part) => part.length && !part.startsWith('.'))
  );
}
export function loadState(input: Partial<Data> | null): Data {
  const settings = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof Settings)[]) {
    const value = input?.settings?.[key];
    if (typeof value === typeof defaults[key]) Object.assign(settings, { [key]: value });
  }
  if (!['auto', 'ask', 'off'].includes(settings.search)) settings.search = 'auto';
  if (!['auto', 'confirm', 'choose'].includes(settings.noteFlow)) settings.noteFlow = 'auto';
  if (!validSpeed(settings.chatSpeed)) settings.chatSpeed = defaults.chatSpeed;
  if (!validEffort(settings.chatEffort)) settings.chatEffort = defaults.chatEffort;
  const bindings = Object.create(null) as Record<string, Binding>;
  for (const [key, b] of Object.entries(input?.bindings ?? {})) {
    if (
      (/^(vault|zotero|external|file|pdf):/.test(key) || /^snapshot:[A-Z0-9]{8}$/.test(key)) &&
      validNote(b?.path) &&
      typeof b.title === 'string'
    ) {
      bindings[key] = { path: b.path, title: b.title };
    }
  }
  return { settings, bindings };
}

function below(path: string, parent: string) {
  return path === parent || path.startsWith(parent + '/');
}
export function changeBindings(data: Data, oldPath: string, newPath?: string): boolean {
  let changed = false;
  for (const [id, b] of Object.entries(data.bindings)) {
    const paperPath = id.startsWith('vault:') ? id.slice(6) : null;
    if (below(b.path, oldPath)) {
      changed = true;
      const updated = newPath && newPath + b.path.slice(oldPath.length);
      if (!validNote(updated)) {
        delete data.bindings[id];
        continue;
      }
      b.path = updated;
    }
    if (paperPath && below(paperPath, oldPath)) {
      changed = true;
      delete data.bindings[id];
      const next = newPath && newPath + paperPath.slice(oldPath.length);
      if (next && /\.pdf$/i.test(next)) data.bindings['vault:' + next] = b;
    }
  }
  return changed;
}

export function suggestName(title: string) {
  const clean = title
    .normalize('NFC')
    .replace(
      /[\\/:*?"<>|#\[\]^\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  const chars = [...clean].slice(0, 140);
  while (chars.length && Buffer.byteLength(chars.join(''), 'utf8') > 220) chars.pop();
  let result = chars.join('');
  if (result.length < clean.length && /[a-z0-9]/i.test(clean[result.length])) {
    const end = result.lastIndexOf(' ');
    if (end > result.length * 0.65) result = result.slice(0, end);
  }
  return result.trim() || '阅读笔记';
}

export type Destination = { file: TFile; paperId?: string; binding?: Binding };
export type Receipt = { file: TFile; beforeLength: number; addition: string; undone: boolean };
function liveView(app: App, file: TFile): MarkdownView | undefined {
  const candidates = app.workspace
    .getLeavesOfType('markdown')
    .map((l) => l.view as MarkdownView)
    .filter((v) => v.file === file && v.getMode?.() === 'source' && v.editor);
  return (
    candidates.find((v) => v.leaf === app.workspace.activeLeaf) ??
    candidates.find((v) => v.containerEl?.getClientRects().length) ??
    candidates[0]
  );
}

export async function readNote(app: App, file: TFile): Promise<string> {
  if (!validNote(file.path) || app.vault.getFileByPath(file.path) !== file)
    throw new Error('找不到这篇笔记，请重新选择。');
  return liveView(app, file)?.editor.getValue() ?? (await app.vault.cachedRead(file));
}

export function appendPart(current: string, body: string): string {
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const spacer = !current || current.endsWith(eol + eol) ? '' : current.endsWith(eol) ? eol : eol + eol;
  return spacer + body.trim().replace(/\r?\n/g, eol) + eol;
}

export function verifyDestination(app: App, data: Data, dest: Destination) {
  if (!validNote(dest.file.path) || app.vault.getFileByPath(dest.file.path) !== dest.file)
    throw new Error('目标笔记已删除或已被替换，内容保留在侧栏。');
  if (
    dest.paperId &&
    (!dest.binding || data.bindings[dest.paperId] !== dest.binding || dest.binding.path !== dest.file.path)
  ) {
    throw new Error('论文关联已更改，这次没有写入。请检查目标笔记。');
  }
}

export class Notes {
  last?: Receipt;
  private writing = false;
  constructor(
    private app: App,
    private data: Data,
  ) {}

  destination(paperId: string): Destination | undefined {
    const binding = this.data.bindings[paperId];
    const file = binding && this.app.vault.getFileByPath(binding.path);
    if (file && validNote(file.path)) return { file, binding, paperId };
  }

  private async edit(file: TFile, change: (source: string) => string) {
    if (this.writing) throw new Error('笔记正在保存，请稍后重试。');
    this.writing = true;
    try {
      const check = () => {
        if (!validNote(file.path) || this.app.vault.getFileByPath(file.path) !== file)
          throw new Error('找不到原来的目标笔记，已停止写入。');
      };
      check();
      const view = liveView(this.app, file);
      if (view) {
        // Preserve the live (possibly unsaved) buffer, selection, undo history and scroll.
        const ed = view.editor;
        const current = ed.getValue();
        const updated = change(current);
        const offset = Math.min(current.length, updated.length);
        ed.replaceRange(updated.slice(offset), ed.offsetToPos(offset), ed.offsetToPos(current.length));
        await view.save();
      } else {
        await this.app.vault.process(file, (old) => {
          check();
          return change(old);
        });
      }
    } finally {
      this.writing = false;
    }
  }

  async append(dest: Destination, text: string): Promise<Receipt> {
    if (!text.trim()) throw new Error('还没有可写入的内容。');
    verifyDestination(this.app, this.data, dest);
    const receipt: Receipt = { file: dest.file, beforeLength: 0, addition: '', undone: false };
    await this.edit(dest.file, (current) => {
      verifyDestination(this.app, this.data, dest);
      receipt.beforeLength = current.length;
      receipt.addition = appendPart(current, text);
      return current + receipt.addition;
    });
    this.last = receipt;
    return receipt;
  }

  async undo(receipt = this.last) {
    if (!receipt || receipt.undone) throw new Error('没有可以撤销的写入。');
    await this.edit(receipt.file, (current) => {
      if (
        current.length !== receipt.beforeLength + receipt.addition.length ||
        !current.endsWith(receipt.addition)
      )
        throw new Error('笔记后来有改动，已保留现有内容。请在笔记里检查并撤销。');
      return current.slice(0, receipt.beforeLength);
    });
    receipt.undone = true;
    if (receipt === this.last) this.last = undefined;
  }
}
