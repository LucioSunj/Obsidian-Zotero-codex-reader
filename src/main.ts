import { Notice, Plugin, TFile, type MarkdownView, type View, type WorkspaceLeaf } from 'obsidian';
import { button, LinkModal, notifyError, ReaderSettings } from './controls';
import { PaperDialog } from './paper-dialog';
import { FolderTree } from './folder-tree';
import { moveNote } from './paper-files';
import { loadState, changeBindings, validNote, type Data, type Receipt } from './notes';
import { contextFor, emptyContext, Reading, type Context } from './reading';
import { NoteEditor } from './note-editor';
import { paperFromView, type Paper } from './pdf';
import { Overlay } from './overlay';
import { pickPaper } from './picker';
import { openZoteroPdf } from './zotero';
import { indexedKey } from './zotlit';
import { ReaderView } from './sidebar';
import { VIEW } from './reading-dock';
import { PaneFolds } from './pane-folds';
import { SNAPSHOT_VIEW, snapshotKey } from './snapshot';
import { SnapshotView, openSnapshot } from './snapshot-view';

export default class ReaderPlugin extends Plugin {
  data!: Data;
  reading!: Reading;
  private noteEditor!: NoteEditor;
  private panes!: PaneFolds;
  context = emptyContext();
  overlay!: Overlay;
  paperDialog?: PaperDialog;
  private moveDialog?: FolderTree;
  private persistQueue: Promise<void> = Promise.resolve();
  private headers = new Map<View, HTMLElement>();
  private noteBars = new Map<
    MarkdownView,
    { file: TFile; el: HTMLElement; name: HTMLElement; insert: HTMLElement; link?: string }
  >();
  private closing = false;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private warmedContext = '';

  async onload() {
    this.closing = false;
    this.data = loadState(await this.loadData());
    this.reading = new Reading(this.app, this.data, () => this.redraw());
    this.panes = new PaneFolds(this.app.workspace);
    this.noteEditor = new NoteEditor(
      this.app,
      this.data,
      () => !this.closing,
      (leaf) => this.panes.reveal('note', leaf),
    );
    this.overlay = new Overlay(this);
    this.registerView(VIEW, (leaf) => new ReaderView(leaf, this));
    this.registerView(SNAPSHOT_VIEW, (leaf) => new SnapshotView(leaf, this));
    this.addSettingTab(new ReaderSettings(this));
    this.addRibbonIcon('book-open-text', '打开 Codex 研读侧栏', () => this.show(true).catch(notifyError));
    this.commands();
    const { workspace: w, vault } = this.app;
    this.registerEvent(
      w.on('active-leaf-change', (leaf) => {
        this.follow(leaf);
        if (!this.closing) this.panes.sync(this.noteBars.keys());
      }),
    );
    this.registerEvent(
      w.on('file-open', () => {
        this.follow(w.activeLeaf);
        this.deferRefresh();
      }),
    );
    this.registerEvent(w.on('layout-change', () => this.deferRefresh()));
    this.registerEvent(w.on('window-open', (_, win) => this.overlay.attach(win.document)));
    this.registerEvent(w.on('window-close', (_, win) => this.overlay.detach(win.document)));
    this.registerEvent(
      w.on('editor-menu', (menu, editor, info) => {
        const text = editor.getSelection().trim();
        if (!text || !info.file || !validNote(info.file.path)) return;
        const file = info.file;
        const ctx = contextFor(
          w.getLeavesOfType('markdown').find((l) => (l.view as MarkdownView).editor === editor)?.view,
        ) ?? { id: 'note:' + file.path, title: file.basename, note: file };
        menu.addItem((item) =>
          item
            .setTitle('Add to Codex')
            .setIcon('message-square-plus')
            .onClick(() => this.addClip(ctx, text).catch(notifyError)),
        );
        menu.addItem((item) =>
          item
            .setTitle('悬浮翻译')
            .setIcon('languages')
            .onClick(() => this.overlay.fromCommand('translate')),
        );
      }),
    );
    this.registerEvent(
      w.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || !validNote(file.path)) return;
        const paper = this.context.paper;
        if (paper)
          menu.addItem((item) =>
            item
              .setTitle(paper.snapshot ? '将当前快照关联到这篇笔记' : '将当前 PDF 关联到这篇笔记')
              .setIcon('link-2')
              .onClick(() => this.bind(paper, file).catch(notifyError)),
          );
      }),
    );
    this.registerEvent(
      vault.on('modify', (file) => {
        if (file instanceof TFile && file.extension.toLowerCase() === 'md')
          this.reading.search.invalidate(file.path);
      }),
    );
    this.registerEvent(
      vault.on('rename', (file, old) => {
        this.reading.search.invalidate(old);
        this.reading.search.invalidate(file.path);
        if (changeBindings(this.data, old, file.path)) void this.persist().catch(notifyError);
        for (const [id, room] of [...this.reading.rooms]) {
          for (const prefix of ['note:', 'vault:']) {
            if (id === prefix + old || id.startsWith(prefix + old + '/')) {
              this.reading.rooms.delete(id);
              this.reading.rooms.set(prefix + file.path + id.slice(prefix.length + old.length), room);
            }
          }
        }
        this.sync(true);
      }),
    );
    this.registerEvent(
      vault.on('delete', (file) => {
        this.reading.search.invalidate(file.path);
        if (changeBindings(this.data, file.path)) void this.persist().catch(notifyError);
        for (const prefix of ['note:', 'vault:']) {
          const base = prefix + file.path;
          for (const [id, room] of this.reading.rooms) {
            if (id === base || id.startsWith(base + '/')) {
              room.pending?.abort();
              this.reading.rooms.delete(id);
            }
          }
        }
        this.deferRefresh();
      }),
    );
    this.registerObsidianProtocolHandler('codex-reader', (params) => {
      if (params.vault && params.vault !== this.app.vault.getName()) return;
      if (params.snapshot !== undefined) {
        if (!snapshotKey(params.snapshot) || params.item || !/^[1-9]\d{0,5}$/.test(params.block ?? '1'))
          return;
        void openSnapshot(this.app, params.snapshot, params.block ? Number(params.block) : undefined)
          .then(() => this.afterOpen())
          .catch(notifyError);
        return;
      }
      if (!params.item) {
        void this.show(true).catch(notifyError);
        return;
      }
      if (!indexedKey(params.item) || !/^\d{1,6}$/.test(params.page ?? '1')) return;
      void openZoteroPdf(this.app, params.item, Number(params.page ?? 1))
        .then(() => this.afterOpen())
        .catch(notifyError);
    });
    w.onLayoutReady(() => {
      if (this.closing) return;
      this.overlay.attach(document);
      w.iterateAllLeaves((l) => this.overlay.attach(l.view.containerEl.ownerDocument));
      this.sync(true);
    });
    this.registerInterval(
      window.setInterval(() => {
        if (this.context.paper && w.getLeavesOfType(VIEW).length) this.sync(false);
      }, 650),
    );
  }

  private commands() {
    const command = (id: string, name: string, action: () => unknown) =>
      this.addCommand({
        id,
        name,
        callback: () => {
          void Promise.resolve().then(action).catch(notifyError);
        },
      });
    command('open', '打开 Codex 侧栏', () => this.show(true));
    command('open-zotero', '从 Zotero 打开 PDF、推文或网页快照', () => this.pick());
    command('zotlit-library', '打开 ZotLit 文献库', () => this.zotlit());
    command('add-selection', 'Add to Codex · 添加选段', () => this.overlay.fromCommand('add'));
    command('translate', '悬浮翻译选段', () => this.overlay.fromCommand('translate'));
    command('toggle-translation', '开关 PDF 和快照的划选自动翻译', () => this.toggleTranslation());
    command('link-note', '关联当前 PDF 或快照到笔记', () => this.link());
    command('new-paper-note', '为当前 PDF 或快照查找或新建笔记', () => this.newNote());
    command('move-paper-note', '移动关联笔记到文件夹', () => this.movePaper());
    command('open-note', '打开 PDF 或快照的关联笔记', () => this.editNote());
    command('quick-note', '记笔记 · 打开 Markdown 编辑器', () => this.editNote());
    for (const kind of ['chat', 'note'] as const) {
      this.addCommand({
        id: 'toggle-' + kind + '-pane',
        name: kind === 'chat' ? '收起或展开对话栏' : '收起或展开笔记栏',
        checkCallback: (checking) => {
          if (!this.panes.available(kind)) return false;
          if (!checking) this.panes.toggle(kind);
          return true;
        },
      });
    }
    command('search', '在仓库中查找相关笔记', async () => {
      this.sync(true);
      const room = this.reading.getRoom(this.context.id);
      room.draft = '/查找 ' + room.draft.replace(/^\/查找\s*/, '');
      await this.show(true);
    });
    command('undo', '撤销最近一次追加', () => this.undo());
  }

  persist() {
    const snapshot = JSON.parse(JSON.stringify(this.data));
    const save = this.persistQueue.then(() => this.saveData(snapshot));
    this.persistQueue = save.catch(() => {});
    return save;
  }

  private follow(leaf: WorkspaceLeaf | null) {
    if (this.closing || !leaf) return;
    const ctx = this.noteEditor.context(leaf.view);
    if (ctx) {
      if (ctx.id !== this.context.id) this.overlay.dismiss();
      this.context = ctx;
      this.redraw();
    } else if (leaf.getRoot() === this.app.workspace.rootSplit) {
      this.context = emptyContext();
      this.overlay.dismiss();
      this.redraw();
    }
    this.deferRefresh();
  }
  private deferRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.sync(true), 120);
  }

  sync(force: boolean) {
    if (this.closing) return;
    const w = this.app.workspace,
      active = w.activeLeaf;
    if (force) {
      for (const view of this.noteEditor.restore()) {
        if (view.file && this.noteBars.get(view)?.file !== view.file) this.attachNoteBar(view, view.file);
      }
    }
    const old = this.context;
    const activeCtx = this.noteEditor.context(active?.view);
    const last = old.view?.containerEl.isConnected ? this.noteEditor.context(old.view) : null;
    const ctx =
      activeCtx ??
      last ??
      (active?.getRoot() === w.rootSplit ? null : contextFor(w.getMostRecentLeaf(w.rootSplit)?.view));
    this.context = ctx ?? emptyContext();
    this.prepareReading();
    if (force) this.installHeaders();
    if (
      force ||
      old.id !== this.context.id ||
      old.paper?.page !== ctx?.paper?.page ||
      old.paper?.pages !== ctx?.paper?.pages
    )
      this.redraw();
    if (force) this.panes.sync(this.noteBars.keys());
  }

  // Opening a document with automatic translation enabled can prepare the
  // connection, but does not supply the page, title, note, or any selected text.
  prepareReading() {
    const s = this.data.settings;
    const enabled = this.context.paper ? s.translation : this.context.note && s.translateNotes;
    const key = enabled ? this.context.id + '\n' + s.translateModel : '';
    if (key === this.warmedContext || this.closing) return;
    this.warmedContext = key;
    if (enabled) this.reading.codex.prepareTranslation(s.translateModel);
  }

  private installHeaders() {
    const leaves = this.app.workspace.getLeavesOfType('pdf');
    for (const [view, el] of this.headers) {
      if (!leaves.some((l) => l.view === view) || !el.isConnected) {
        el.remove();
        this.headers.delete(view);
      }
    }
    for (const { view } of leaves) {
      if (this.headers.has(view) || !('addAction' in view) || typeof view.addAction !== 'function') continue;
      const button = view.addAction('book-open-text', 'Codex · 关联笔记 / 打开侧栏', () => {
        const ctx = contextFor(view);
        if (!ctx?.paper) return;
        if (this.app.workspace.activeLeaf !== view.leaf)
          this.app.workspace.setActiveLeaf(view.leaf, { focus: false });
        this.context = ctx;
        void this.show(false)
          .then(() => {
            if (!this.reading.destination(ctx)) this.link(ctx.paper);
          })
          .catch(notifyError);
      }) as HTMLElement;
      button.addClass('cr-pdf-button');
      this.headers.set(view, button);
    }
  }
  redraw() {
    if (this.closing) return;
    this.updateNoteBars();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW))
      if (leaf.view instanceof ReaderView) leaf.view.refresh();
  }

  async show(focus = false) {
    if (this.closing) return;
    const leaf = await this.noteEditor.showChat();
    this.panes.reveal('chat', leaf);
    this.sync(true);
    if (focus && leaf.view instanceof ReaderView) leaf.view.focusInput();
  }

  async addClip(ctx: Context, text: string) {
    this.overlay.dismiss();
    const session = ctx.note && ctx.view ? (this.noteEditor.context(ctx.view) ?? ctx) : ctx;
    const room = this.reading.getRoom(session.id);
    if (room.clips.length >= 6) throw new Error('一次最多添加 6 个选段。');
    if (text.length > 8000) throw new Error('选段超过 8,000 字，请分几段加入。');
    if (!room.clips.some((c) => c.text === text && c.page === ctx.paper?.page)) {
      room.clips.push({ text, label: ctx.title, page: ctx.paper?.page, path: ctx.note?.path });
    }
    this.context = session;
    if (session.view && session.view.leaf !== this.app.workspace.activeLeaf)
      this.app.workspace.setActiveLeaf(session.view.leaf, { focus: false });
    await this.show(true);
  }
  pick() {
    pickPaper(
      this.app,
      () => this.afterOpen(),
      (key) => openSnapshot(this.app, key),
    );
  }
  private afterOpen() {
    if (this.closing) return;
    this.sync(true);
    void this.show(false).catch(notifyError);
  }
  zotlit() {
    const w = this.app as unknown as { commands: { executeCommandById: (id: string) => boolean } };
    if (!w.commands.executeCommandById('zotlit:open-library-view')) new Notice('请先启用 ZotLit。');
  }
  toggleTranslation() {
    const s = this.data.settings;
    s.translation = !s.translation;
    this.overlay.dismiss();
    this.prepareReading();
    this.redraw();
    new Notice(s.translation ? '已开启 PDF 和快照的划选翻译' : '已暂停自动翻译，仍可手动翻译', 2500);
    return this.persist();
  }
  link(paper = this.context.paper, after?: () => void) {
    if (!paper) throw new Error('请先打开 PDF 或网页快照。');
    new LinkModal(this, paper, after).open();
  }
  newNote(paper = this.context.paper, after?: () => void) {
    if (!paper) throw new Error('请先打开 PDF 或网页快照。');
    if (this.closing) return;
    if (this.paperDialog) {
      new Notice('已有条目正在查找或新建笔记。');
      return;
    }
    const view = this.app.workspace
      .getLeavesOfType(paper.snapshot ? SNAPSHOT_VIEW : 'pdf')
      .find((l) => paperFromView(l.view)?.id === paper.id)?.view;
    this.paperDialog = new PaperDialog(this, paper, view, after);
    this.paperDialog.open();
  }
  movePaper(paper = this.context.paper, expected?: TFile) {
    if (this.closing) return;
    const note = this.context.note;
    const linkedId =
      paper?.id ??
      (note && Object.keys(this.data.bindings).find((id) => this.data.bindings[id].path === note.path));
    const dest = linkedId ? this.reading.notes.destination(linkedId) : undefined;
    if (!dest || (expected && dest.file !== expected)) {
      new Notice('请先打开已关联的阅读内容或对应笔记。');
      return;
    }
    const file = dest.file,
      source = file.path,
      folder = source.slice(0, Math.max(0, source.lastIndexOf('/')));
    this.moveDialog?.close();
    const picker: FolderTree = new FolderTree(this.app, {
      title: '移动关联笔记',
      initial: folder,
      disabledPath: folder,
      filename: file.name,
      submitText: '移动到这里',
      onChoose: async (next) => {
        const path = await moveNote(
          this.app,
          this.data,
          dest,
          source,
          next,
          () => this.persist(),
          () => !this.closing && this.moveDialog === picker && picker.modalEl.isConnected,
        );
        this.sync(true);
        new Notice('笔记已移动，关联已保留\n' + path, 5000);
      },
    });
    this.moveDialog = picker;
    picker.open();
  }
  async bind(paper: Paper, file: TFile, announce = true) {
    if (!validNote(file.path) || this.app.vault.getFileByPath(file.path) !== file)
      throw new Error('请选择仓库中的 Markdown 笔记。');
    const previous = this.data.bindings[paper.id];
    this.data.bindings[paper.id] = { path: file.path, title: paper.title };
    try {
      await this.persist();
    } catch (e) {
      if (previous) this.data.bindings[paper.id] = previous;
      else delete this.data.bindings[paper.id];
      throw e;
    }
    this.redraw();
    if (announce) new Notice('已关联到「' + file.basename + '」', 2400);
  }
  async unlink(paper: Paper) {
    delete this.data.bindings[paper.id];
    await this.persist();
    this.redraw();
    new Notice('已解除关联，笔记内容保留。', 2200);
  }
  async editNote(expected?: Context) {
    if (this.closing) return;
    this.sync(false);
    const ctx = this.context;
    if (expected && ctx.id !== expected.id) throw new Error('阅读内容已切换，请重新点击记笔记。');
    const dest = this.reading.destination(ctx);
    if (!dest) {
      if (!ctx.paper) throw new Error('请先打开笔记、PDF 或网页快照。');
      this.link(ctx.paper, () => {
        void this.editNote(ctx).catch(notifyError);
      });
      return;
    }
    this.overlay.dismiss();
    const leaf = await this.noteEditor.open(ctx, dest);
    if (ctx.paper && leaf.getRoot() === this.app.workspace.rightSplit)
      this.attachNoteBar(leaf.view as MarkdownView, dest.file);
    this.sync(true);
  }
  private attachNoteBar(view: MarkdownView, file: TFile) {
    const previous = this.noteBars.get(view);
    if (previous?.file === file && previous.el.isConnected) {
      this.updateNoteBars();
      return;
    }
    previous?.el.remove();
    // Side tabs hide the standard view header. Keep navigation outside the
    // editor so Markdown, completion, selections, undo and saving stay native.
    const el = view.contentEl.ownerDocument.createElement('div');
    el.className = 'cr-note-bar';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', '关联笔记');
    button(
      el,
      'message-square',
      '将光标移到 Codex 输入框',
      () => this.show(true),
      'cr-focus-chat',
      '聚焦对话',
    );
    const name = el.createSpan({ cls: 'cr-note-name' });
    const insert = el.createSpan({ cls: 'cr-insert-source' });
    view.contentEl.before(el);
    this.noteBars.set(view, { file, el, name, insert });
    this.updateNoteBars();
  }
  private updateNoteBars() {
    for (const [view, bar] of this.noteBars) {
      if (
        !bar.el.isConnected ||
        view.leaf.view !== view ||
        view.file !== bar.file ||
        view.leaf.getRoot() !== this.app.workspace.rightSplit
      ) {
        bar.el.remove();
        this.noteBars.delete(view);
        continue;
      }
      if (bar.name.title !== bar.file.path) {
        bar.name.setText(bar.file.basename);
        bar.name.title = bar.file.path;
      }
      const page = this.noteEditor.page(view);
      if (bar.link === page?.link) continue;
      bar.link = page?.link;
      bar.insert.empty();
      if (page)
        button(
          bar.insert,
          'link-2',
          '在光标处插入第 ' + page.number + page.unit + '的链接',
          () => this.noteEditor.insertPage(view, bar.file, page.link),
          'cr-insert-page',
          '插入第 ' + page.number + page.unit + '链接',
        );
    }
  }
  async openNote(file: TFile, line?: number) {
    if (!line && this.context.paper && this.reading.destination(this.context)?.file === file)
      return this.editNote(this.context);
    const w = this.app.workspace;
    const existing = w.getLeavesOfType('markdown').find((l) => (l.view as MarkdownView).file === file);
    const leaf = existing ?? w.getLeaf('tab');
    await leaf.openFile(file, { active: true, eState: line ? { line: Math.max(0, line - 1) } : undefined });
    await w.revealLeaf(leaf);
  }
  async backToPaper(id: string) {
    const w = this.app.workspace;
    if (id.startsWith('snapshot:')) {
      await openSnapshot(this.app, id.slice('snapshot:'.length));
      this.sync(true);
      return;
    }
    const existing = w.getLeavesOfType('pdf').find((l) => paperFromView(l.view)?.id === id);
    if (existing) {
      await w.revealLeaf(existing);
      w.setActiveLeaf(existing);
      return;
    }
    if (id.startsWith('zotero:')) {
      await openZoteroPdf(this.app, id.slice(7));
      return;
    }
    const file = id.startsWith('vault:') && this.app.vault.getFileByPath(id.slice(6));
    if (file && file.extension.toLowerCase() === 'pdf') {
      await w.getLeaf('tab').openFile(file);
      return;
    }
    throw new Error('请从 Zotero 重新打开这篇论文。');
  }
  saved(receipt: Receipt) {
    const node = document.createDocumentFragment();
    node.createSpan({ text: '已写入「' + receipt.file.basename + '」 ' });
    const btn = node.createEl('a', { text: '撤销', href: '#' });
    const toast = new Notice(node, 6500);
    btn.onclick = (e) => {
      e.preventDefault();
      toast.hide();
      void this.undo(receipt).catch(notifyError);
    };
  }
  async undo(receipt?: Receipt) {
    await this.reading.notes.undo(receipt);
    this.redraw();
    new Notice('已撤销这次追加', 2000);
  }
  openSettings() {
    const settings = (
      this.app as unknown as { setting: { open: () => void; openTabById: (id: string) => void } }
    ).setting;
    settings.open();
    settings.openTabById(this.manifest.id);
  }
  onunload() {
    this.closing = true;
    this.paperDialog?.stop();
    this.moveDialog?.close();
    clearTimeout(this.refreshTimer);
    this.overlay?.destroy();
    this.panes?.destroy();
    this.reading?.dispose();
    for (const button of this.headers.values()) button.remove();
    this.headers.clear();
    for (const bar of this.noteBars.values()) bar.el.remove();
    this.noteBars.clear();
  }
}
