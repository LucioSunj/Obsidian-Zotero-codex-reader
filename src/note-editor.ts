import type { App, MarkdownView, TFile, View, WorkspaceLeaf } from 'obsidian';
import { verifyDestination, type Data, type Destination } from './notes';
import { contextFor, inlinePageLink, type Context } from './reading';
import { ReadingDock, visible } from './reading-dock';
import { SNAPSHOT_VIEW } from './snapshot';

function represents(leaf: WorkspaceLeaf, file: TFile) {
  if (leaf.isDeferred) {
    const state = leaf.getViewState();
    return state.type === 'markdown' && state.state?.file === file.path;
  }
  return leaf.view.getViewType() === 'markdown' && (leaf.view as MarkdownView).file === file;
}

/** The editor is a standard Obsidian MarkdownView. No shadow buffer, message,
 * automatic insertion, file save or model call belongs to the open action. */
export class NoteEditor {
  private dock: ReadingDock;
  private opening?: { file: TFile; task: Promise<WorkspaceLeaf> };
  private sources = new WeakMap<WorkspaceLeaf, { leaf: WorkspaceLeaf; id: string; file: TFile }>();

  constructor(
    private app: App,
    private data: Data,
    private alive: () => boolean,
    private revealNote?: (leaf: WorkspaceLeaf) => void,
  ) {
    this.dock = new ReadingDock(app.workspace, alive);
  }

  private sideNotes() {
    const w = this.app.workspace;
    return w.getLeavesOfType('markdown').filter((l) => l.getRoot() === w.rightSplit);
  }

  private companion(leaves: WorkspaceLeaf[]) {
    const known = leaves.find((l) => {
      const source = this.sources.get(l);
      return source && represents(l, source.file);
    });
    if (known || !leaves.length) return known;
    // During a cold start an unopened side tab only has its saved path.
    // Use it for placement only, never as permission to read or write a file.
    const paths = new Set(Object.values(this.data.bindings).map((b) => b.path));
    return leaves.find((l) => {
      const path = l.isDeferred ? l.getViewState().state?.file : (l.view as MarkdownView).file?.path;
      return typeof path === 'string' && paths.has(path);
    });
  }

  showChat() {
    const w = this.app.workspace;
    const notes = this.sideNotes().filter((l) => w.rightSplit.collapsed || visible(l));
    const anchor = this.companion(notes) ?? notes.find((l) => l === w.activeLeaf);
    return this.dock.show(anchor);
  }

  // Obsidian restores native leaves after a restart. Reconnect only an exact,
  // unambiguous pair already on screen, without opening tabs or moving focus.
  restore() {
    const notes = this.sideNotes().filter(visible);
    const restored: MarkdownView[] = [];
    if (!notes.length) return restored;
    const papers = ['pdf', SNAPSHOT_VIEW]
      .flatMap((type) => this.app.workspace.getLeavesOfType(type))
      .filter(visible)
      .map((l) => contextFor(l.view));
    for (const leaf of notes) {
      const view = leaf.view as MarkdownView;
      const file = view.file;
      if (!file) continue;
      const matches = papers.filter((ctx) => ctx?.paper && this.data.bindings[ctx.id]?.path === file.path);
      const ctx = matches.length === 1 && matches[0];
      if (!ctx || !ctx.view || this.app.vault.getFileByPath(file.path) !== file) continue;
      this.sources.set(leaf, { leaf: ctx.view.leaf, id: ctx.id, file });
      this.dock.rememberNote(leaf);
      restored.push(view);
    }
    return restored;
  }

  // A sidebar note is part of its visible PDF reading session. Returning to
  // Codex should reveal the paper's conversation, clips and unsent question.
  context(view?: View): Context | null {
    const current = contextFor(view);
    if (!current?.note || !view?.leaf) return current;
    const w = this.app.workspace;
    const source = this.sources.get(view.leaf);
    if (
      !source ||
      current.note !== source.file ||
      view.leaf.getRoot() !== w.rightSplit ||
      this.data.bindings[source.id]?.path !== source.file.path
    )
      return current;
    const pdf = source.leaf.view;
    if (!pdf.containerEl.isConnected || !pdf.containerEl.getClientRects().length) return current;
    const paper = contextFor(pdf);
    return paper?.paper && paper.id === source.id ? paper : current;
  }

  page(view: MarkdownView) {
    const paper = this.context(view)?.paper;
    if (!paper || view.getMode() !== 'source') return;
    const link = inlinePageLink(this.app, paper);
    if (link) return { link, number: paper.page, unit: paper.snapshot ? ' 段' : ' 页' };
  }

  insertPage(view: MarkdownView, file: TFile, expected: string) {
    const current = this.page(view);
    if (
      !this.alive() ||
      view.leaf.view !== view ||
      view.file !== file ||
      !current ||
      current.link !== expected ||
      this.app.vault.getFileByPath(file.path) !== file
    )
      throw new Error('阅读位置或笔记已变化，请确认后再插入。');
    const ed = view.editor;
    // Insert after a selection. A page citation must never replace selected prose.
    const end = ed.getCursor('to');
    const offset = ed.posToOffset(end);
    ed.replaceRange(current.link, end);
    ed.setCursor(ed.offsetToPos(offset + current.link.length));
    ed.focus();
  }

  open(ctx: Context, dest: Destination) {
    if (this.opening) {
      if (this.opening.file === dest.file) return this.opening.task;
      return Promise.reject(new Error('正在打开另一篇笔记，请稍后再试。'));
    }
    const task = this.edit(ctx, dest).finally(() => {
      this.opening = undefined;
    });
    this.opening = { file: dest.file, task };
    return task;
  }

  private async edit(ctx: Context, dest: Destination): Promise<WorkspaceLeaf> {
    const { file } = dest;
    const w = this.app.workspace;
    const check = () => {
      if (!this.alive()) throw new Error('已停止打开笔记。');
      verifyDestination(this.app, this.data, dest);
      if (ctx.paper) {
        if (ctx.id !== dest.paperId || (ctx.view && contextFor(ctx.view)?.id !== ctx.id))
          throw new Error('阅读内容已经切换，请重新点击记笔记。');
      } else if (ctx.note !== file) throw new Error('当前笔记已切换，请重新打开。');
    };
    check();
    const leaves = ctx.paper ? this.sideNotes() : w.getLeavesOfType('markdown');
    // A background tab in the PDF's own tab group must stay in the background.
    // Revealing it would hide the paper. Only reuse the matching side tab.
    const existing = ctx.paper
      ? (leaves.find((l) => visible(l) && represents(l, file)) ?? leaves.find((l) => represents(l, file)))
      : ctx.view?.leaf && represents(ctx.view.leaf, file)
        ? ctx.view.leaf
        : leaves.find((l) => represents(l, file));
    const leaf = existing ?? (ctx.paper ? this.dock.newNote(this.companion(leaves)) : null);
    if (!leaf) throw new Error(ctx.paper ? '无法打开右侧栏，请展开右侧栏后重试。' : '请先打开这篇笔记。');
    const prior = this.sources.get(leaf);
    if (ctx.paper && ctx.view?.leaf) this.sources.set(leaf, { leaf: ctx.view.leaf, id: ctx.id, file });
    try {
      if (leaf.getRoot() === w.rightSplit) {
        await this.dock.show(leaf);
        check();
      }
      if (!existing) {
        if (leaf.view.getViewType() !== 'empty') throw new Error('笔记标签已更换，请重新打开。');
        await leaf.openFile(file, { active: false, state: { mode: 'source' } });
      }
      check();
      await w.revealLeaf(leaf);
      check();
      this.revealNote?.(leaf);
      if (!represents(leaf, file)) throw new Error('笔记标签已更换，请重新打开。');
      if ((leaf.view as MarkdownView).getMode() !== 'source') {
        const current = leaf.getViewState();
        await leaf.setViewState({
          ...current,
          state: { ...current.state, file: file.path, mode: 'source' },
          active: true,
        });
        check();
      }
      const view = leaf.view as MarkdownView;
      if (!represents(leaf, file) || view.getMode() !== 'source' || !view.editor)
        throw new Error('无法进入 Markdown 编辑模式。');
      w.setActiveLeaf(leaf, { focus: true });
      const editor = view.editor;
      if (!existing) {
        const line = editor.lastLine();
        const end = { line, ch: editor.getLine(line).length };
        editor.setCursor(end);
        editor.scrollIntoView({ from: end, to: end }, false);
      }
      editor.focus();
      return leaf;
    } catch (error) {
      if (prior) this.sources.set(leaf, prior);
      else this.sources.delete(leaf);
      if (!existing && leaf.view.getViewType() === 'empty') leaf.detach();
      throw error;
    }
  }
}
