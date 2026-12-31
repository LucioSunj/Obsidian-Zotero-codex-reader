import { Component, ItemView, MarkdownRenderer, Menu, Notice, type WorkspaceLeaf } from 'obsidian';
import { button, copyText, icon, notifyError } from './controls';
import type ReaderPlugin from './main';
import { type Context, type Room, type Turn } from './reading';
import { wantsWrite } from './intent';

import { VIEW } from './reading-dock';
import { watchStatusBar } from './pane-folds';
import { ChatSelectors } from './chat-selectors';
import { chatLabel } from './chat-options';
import { snapshotLabel } from './snapshot';

export class ReaderView extends ItemView {
  private header!: HTMLElement;
  private contextBox!: HTMLElement;
  private feed!: HTMLElement;
  private compose!: HTMLElement;
  private tabs!: HTMLElement;
  private attachments!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private indicator!: HTMLElement;
  private send!: HTMLButtonElement;
  private mode!: HTMLElement;
  private selectors?: ChatSelectors;
  private room?: Room;
  private renders = new Component();
  private feedStamp = '';
  private contextStamp = '';
  private followNext = false;
  private rendering = 0;

  constructor(
    leaf: WorkspaceLeaf,
    readonly plugin: ReaderPlugin,
  ) {
    super(leaf);
    this.icon = 'book-open-text';
  }
  getViewType() {
    return VIEW;
  }
  getDisplayText() {
    return 'Codex Reader';
  }
  getIcon() {
    return 'book-open-text';
  }

  async onOpen() {
    this.contentEl.empty();
    const root = this.contentEl;
    root.addClass('cr-shell');
    this.register(watchStatusBar(root, root, '--cr-safe-bottom'));
    this.addChild(this.renders);
    this.header = root.createDiv({ cls: 'cr-head' });
    const brand = this.header.createDiv({ cls: 'cr-brand' });
    icon(brand, 'book-open-text');
    brand.createSpan({ text: 'Codex' });
    button(
      this.header,
      'library',
      '从 Zotero 打开 PDF、推文或网页快照',
      () => this.plugin.pick(),
      'cr-library',
      'Zotero',
    );
    button(this.header, 'square-pen', '新对话', () => this.reset(), 'cr-new');
    button(this.header, 'ellipsis', '更多操作', (e) => this.options(e));
    this.contextBox = root.createDiv({ cls: 'cr-context' });
    this.feed = root.createDiv({
      cls: 'cr-feed',
      attr: { role: 'log', 'aria-label': '对话内容', 'aria-live': 'polite' },
    });
    // Keep the last response in sight when a note opens below the chat.
    // Readers looking at an older answer keep their own scroll position.
    let atEnd = true;
    const feed = this.feed;
    this.registerDomEvent(feed, 'scroll', () => {
      if (feed.clientHeight) atEnd = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 8;
    });
    const resize = new ResizeObserver(() => {
      if (atEnd && feed.clientHeight && this.room?.turns.length) feed.scrollTop = feed.scrollHeight;
    });
    resize.observe(feed);
    this.register(() => resize.disconnect());
    this.compose = root.createDiv({ cls: 'cr-compose' });
    this.tabs = this.compose.createDiv({ cls: 'cr-tabs' });
    this.attachments = this.compose.createDiv({ cls: 'cr-attachments' });
    this.indicator = this.compose.createDiv({ cls: 'cr-indicator' });
    const field = this.compose.createDiv({ cls: 'cr-field' });
    this.input = field.createEl('textarea', {
      cls: 'cr-input',
      attr: { rows: '2', 'aria-label': '向 Codex 提问', spellcheck: 'false' },
    });
    this.input.addEventListener('input', () => {
      if (!this.room) return;
      this.room.draft = this.input.value;
      if (!this.room.draft) this.room.suppressWrite = false;
      this.fit();
      this.updateAction();
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!this.room?.pending && this.input.value.trim()) void this.submit().catch(notifyError);
      }
    });
    const foot = field.createDiv({ cls: 'cr-foot' });
    this.selectors = new ChatSelectors(this.plugin, foot);
    this.mode = foot.createDiv({ cls: 'cr-mode' });
    this.send = button(
      foot,
      'arrow-up',
      '发送',
      () => {
        void this.submit().catch(notifyError);
      },
      'cr-send',
    );
    this.refresh();
  }
  async onClose() {
    this.selectors?.destroy();
    this.selectors = undefined;
    this.rendering++;
    this.removeChild(this.renders);
    this.contentEl.empty();
    this.contentEl.removeClass('cr-shell');
  }

  focusInput() {
    this.input?.focus({ preventScroll: true });
    if (this.input) this.input.setSelectionRange(this.input.value.length, this.input.value.length);
  }
  private fit() {
    this.input.style.height = 'auto';
    this.input.style.height = Math.min(this.input.scrollHeight, 172) + 'px';
  }
  private reset() {
    const room = this.room;
    if (!room || room.pending) return;
    room.turns.length = 0;
    room.clips.length = 0;
    room.draft = '';
    room.suppressWrite = false;
    this.input.value = '';
    this.feedStamp = '';
    this.refresh();
    this.focusInput();
  }
  private options(e: MouseEvent) {
    const menu = new Menu(),
      p = this.plugin;
    menu.addItem((i) =>
      i
        .setIcon('library')
        .setTitle('打开 ZotLit 文献库')
        .onClick(() => p.zotlit()),
    );
    menu.addItem((i) =>
      i
        .setIcon('languages')
        .setTitle('PDF 和快照划选自动翻译')
        .setChecked(p.data.settings.translation)
        .onClick(() => p.toggleTranslation().catch(notifyError)),
    );
    if (p.context.paper) {
      const paper = p.context.paper;
      menu.addItem((i) =>
        i
          .setIcon('file-plus-2')
          .setTitle(paper.snapshot ? '查找或新建阅读笔记' : '查找或新建论文笔记')
          .onClick(() => p.newNote(paper)),
      );
      if (p.data.bindings[paper.id]) {
        menu.addItem((i) =>
          i
            .setIcon('folder-input')
            .setTitle('移动关联笔记…')
            .onClick(() => p.movePaper(paper)),
        );
        menu.addItem((i) =>
          i
            .setIcon('unlink')
            .setTitle('解除笔记关联')
            .onClick(() => p.unlink(paper).catch(notifyError)),
        );
      }
    }
    if (p.reading.notes.last)
      menu.addItem((i) =>
        i
          .setIcon('undo-2')
          .setTitle('撤销最近一次追加')
          .onClick(() => p.undo().catch(notifyError)),
      );
    menu.addSeparator();
    menu.addItem((i) =>
      i
        .setIcon('settings')
        .setTitle('模型与设置')
        .onClick(() => p.openSettings()),
    );
    menu.showAtMouseEvent(e);
  }
  private setDraft(value: string) {
    if (!this.room) return;
    this.room.draft = value;
    this.room.suppressWrite = false;
    this.input.value = value;
    this.refresh();
    this.focusInput();
  }

  refresh() {
    if (!this.input || !this.plugin.reading) return;
    this.selectors?.refresh();
    const p = this.plugin,
      ctx = p.context,
      room = p.reading.getRoom(ctx.id);
    const switched = this.room !== room;
    if (switched) {
      this.room = room;
      this.feedStamp = '';
      this.contextStamp = '';
      this.input.value = room.draft;
    }
    if (this.input.value !== room.draft) this.input.value = room.draft;
    const destination = p.reading.destination(ctx)?.file;
    const related = ctx.note
      ? Object.entries(p.data.bindings).filter(([, b]) => b.path === ctx.note?.path)
      : [];
    const contextStamp = JSON.stringify([
      ctx.id,
      ctx.title,
      ctx.paper?.page,
      ctx.paper?.pages,
      destination?.path,
      related,
      p.data.settings.translation,
    ]);
    if (contextStamp !== this.contextStamp) {
      this.contextStamp = contextStamp;
      this.contextBox.empty();
      this.drawContext(ctx, related);
    }
    // Do not replace an answer (or its text selection) just because the PDF scrolled.
    const stamp = JSON.stringify([
      ctx.id,
      destination?.path,
      p.data.settings.search,
      room.turns.map((t) => [
        t.prompt,
        t.chatRoute,
        t.status,
        t.answer?.length,
        t.error,
        t.receipt?.undone,
        t.dest?.file.path,
        t.query,
        t.hits.length,
      ]),
    ]);
    if (stamp !== this.feedStamp) {
      this.feedStamp = stamp;
      this.drawFeed(ctx, room, switched);
    }
    this.drawComposer(ctx, room);
    this.fit();
    this.updateAction();
  }

  private drawContext(ctx: Context, related: [string, { title: string }][]) {
    const box = this.contextBox,
      p = this.plugin;
    box.toggleClass('cr-context-empty', !ctx.note && !ctx.paper);
    if (!ctx.note && !ctx.paper) return;
    const line = box.createDiv({ cls: 'cr-context-row' });
    icon(line, ctx.paper?.snapshot ? 'newspaper' : ctx.paper ? 'file-text' : 'notebook');
    const title = line.createDiv({ cls: 'cr-title', text: ctx.title });
    title.title = ctx.note?.path || ctx.title;
    if (ctx.paper) {
      const paper = ctx.paper;
      line.createSpan({
        cls: 'cr-page',
        text: paper.snapshot ? `第 ${paper.page} 段` : `${paper.page} / ${paper.pages}`,
      });
      const translate = p.data.settings.translation;
      const toggle = button(
        line,
        'languages',
        translate ? '划选翻译已开启，点击暂停' : '点击开启划选翻译',
        () => p.toggleTranslation(),
        'cr-translate-toggle',
      );
      toggle.toggleClass('is-active', translate);
      toggle.setAttribute('aria-pressed', String(translate));
      const link = box.createDiv({ cls: 'cr-link-row' });
      const linked = p.reading.destination(ctx)?.file;
      if (linked) {
        button(
          link,
          'link-2',
          '在对话旁编辑 ' + linked.path,
          () => p.editNote(ctx),
          'cr-linked',
          linked.basename,
        );
        button(link, 'folder-input', '移动笔记到其他文件夹', () => p.movePaper(paper, linked), 'cr-move');
        button(link, 'arrow-left-right', '更换关联笔记', () => p.link(paper), 'cr-switch');
      } else {
        button(link, 'link-2', '关联已有笔记', () => p.link(paper), 'cr-link', '关联笔记');
        button(
          link,
          'folder-search',
          '先查找同一篇文章的笔记，找不到时智能新建',
          () => p.newNote(paper),
          'cr-create',
          '查找或新建',
        );
      }
    } else {
      line.createSpan({ cls: 'cr-page', text: '当前笔记' });
      if (related.length) {
        const links = box.createDiv({ cls: 'cr-link-row' });
        button(
          links,
          'book-open',
          '打开关联原文',
          (e) => {
            if (related.length === 1) return p.backToPaper(related[0][0]);
            const menu = new Menu();
            for (const [id, b] of related)
              menu.addItem((i) => i.setTitle(b.title).onClick(() => p.backToPaper(id).catch(notifyError)));
            menu.showAtMouseEvent(e);
          },
          'cr-linked',
          related.length === 1
            ? related[0][0].startsWith('snapshot:')
              ? '回到原文'
              : '回到论文'
            : `关联原文 · ${related.length}`,
        );
        button(
          links,
          'folder-input',
          '移动这篇笔记',
          () => p.movePaper(undefined, ctx.note),
          'cr-move',
          '移动',
        );
      }
    }
  }

  private drawFeed(ctx: Context, room: Room, switched: boolean) {
    const f = this.feed;
    const old = f.scrollTop,
      follow = switched || this.followNext || f.scrollHeight - old - f.clientHeight < 95;
    this.followNext = false;
    this.removeChild(this.renders);
    this.renders = new Component();
    this.addChild(this.renders);
    f.empty();
    const renderId = ++this.rendering;
    if (!room.turns.length) this.welcome(ctx);
    else {
      for (const turn of room.turns) this.drawTurn(turn, renderId, follow);
    }
    if (follow && room.turns.length) this.bottom(renderId);
    else if (!room.turns.length) f.scrollTop = 0;
    else f.scrollTop = old;
  }
  private bottom(id: number) {
    this.feed.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (this.rendering === id) this.feed.scrollTop = this.feed.scrollHeight;
    });
  }

  private welcome(ctx: Context) {
    const wrap = this.feed.createDiv({ cls: 'cr-welcome' });
    const paper = ctx.paper;
    const mark = wrap.createDiv({ cls: 'cr-welcome-mark' });
    icon(mark, paper ? 'book-open-text' : 'messages-square');
    const title = paper?.snapshot
      ? '一起读这篇' + snapshotLabel(paper.snapshot)
      : paper
        ? '一起读这篇论文'
        : ctx.note
          ? '聊聊这篇笔记'
          : '从哪里开始？';
    wrap.createDiv({ cls: 'cr-welcome-title', text: title });
    wrap.createDiv({
      cls: 'cr-hint',
      text: paper
        ? '划选原文即可翻译。点 Add to Codex，围绕选段继续提问。'
        : ctx.note
          ? '已带上当前笔记。选中文字后点 Add to Codex，可以聚焦其中一段。'
          : '打开笔记、PDF 或 Zotero 里保存的推文，Codex 会跟随当前阅读内容。',
    });
    const list = wrap.createDiv({ cls: 'cr-prompts' });
    const prompt = (glyph: string, label: string, value: string) => {
      const b = button(list, glyph, label, () => this.setDraft(value), 'cr-prompt', label);
      icon(b, 'arrow-up-left');
    };
    if (paper?.snapshot) {
      prompt(
        'list-tree',
        '梳理作者观点',
        '请通读原文，概括作者的核心观点、依据和仍值得追问的地方，引用时注明段号。',
      );
      prompt('scan-text', '解释当前段落', '请结合上下文，用容易理解的语言解释当前段落。');
    } else if (paper) {
      prompt('scan-text', '解释当前页', '用容易理解的语言解释当前页，保留关键术语。');
      prompt(
        'list-tree',
        '梳理论文要点',
        '请通读这篇论文，概括它的问题、方法、实验结论和局限，并标出相关页码。',
      );
    } else if (ctx.note) {
      prompt('list-tree', '总结这篇笔记', '总结这篇笔记，提取关键观点和待解决的问题。');
      prompt('text-cursor-input', '帮我补充思路', '基于这篇笔记，有哪些值得继续探索的想法？');
    } else {
      button(
        list,
        'library',
        '打开 Zotero 文献或推文',
        () => this.plugin.pick(),
        'cr-prompt',
        '打开 Zotero 文献或推文',
      );
    }
    if (this.plugin.data.settings.search !== 'off') {
      prompt(
        'search',
        '查找相关笔记',
        ctx.note || paper ? '在仓库中查找与当前内容相关的笔记，说明它们之间的联系。' : '/查找 ',
      );
    }
  }
  private drawTurn(t: Turn, id: number, follow: boolean) {
    const p = this.plugin;
    const article = this.feed.createEl('article', { cls: 'cr-turn' });
    if (t.clips.length) {
      const clip = article.createDiv({ cls: 'cr-turn-clips' });
      for (const c of t.clips) {
        const row = clip.createEl('details', { cls: 'cr-old-clip' });
        row.createEl('summary', {
          text: `${c.page ? '第 ' + c.page + (t.context.paper?.snapshot ? ' 段 · ' : ' 页 · ') : ''}${c.text.slice(0, 55)}${c.text.length > 55 ? '…' : ''}`,
        });
        row.createDiv({ cls: 'selectable', text: c.text });
      }
    }
    article.createDiv({ cls: 'cr-user selectable', text: t.prompt });
    const tag = article.createDiv({ cls: 'cr-ai-label' });
    icon(tag, 'book-open-text');
    tag.createSpan({ text: 'Codex' });
    if (t.chatRoute) {
      const label = chatLabel(t.chatRoute);
      tag.createSpan({ cls: 'cr-used-model', text: label, attr: { title: label } });
    }
    if (t.source) tag.createSpan({ cls: 'cr-source', text: t.source });
    if (t.query) {
      const ref = article.createEl('details', { cls: 'cr-references' });
      const summary = ref.createEl('summary', { text: `查找「${t.query}」 · ${t.hits.length} 篇笔记` });
      summary.title = t.query;
      for (const h of t.hits) {
        const b = button(
          ref,
          'file-text',
          h.path,
          async () => {
            const file = p.app.vault.getFileByPath(h.path);
            if (!file) return new Notice('这篇笔记已移动。');
            await p.openNote(file, h.line);
          },
          'cr-result',
          h.path.split('/').pop()!.replace(/\.md$/i, '') + ' · L' + h.line,
        );
        b.title = h.excerpt;
        ref.createDiv({ cls: 'cr-excerpt', text: h.excerpt });
      }
    }
    if (t.answer) {
      const response = article.createDiv({ cls: 'cr-answer markdown-rendered selectable' });
      void MarkdownRenderer.render(this.app, t.answer, response, t.dest?.file.path ?? '', this.renders)
        .then(() => {
          if (follow) this.bottom(id);
        })
        .catch(() => {
          response.setText(t.answer!);
        });
    }
    if (t.status) {
      const wait = article.createDiv({ cls: 'cr-working' });
      icon(wait, 'loader-circle');
      wait.createSpan({ text: t.status });
    }
    if (t.error) article.createDiv({ cls: 'cr-error selectable', text: t.error });
    if (!t.status) {
      const actions = article.createDiv({ cls: 'cr-actions' });
      if (t.answer) {
        if (t.receipt && !t.receipt.undone) {
          const rec = t.receipt;
          button(
            actions,
            'check',
            '打开 ' + rec.file.path,
            () => p.openNote(rec.file),
            'cr-saved',
            '已写入 ' + rec.file.basename,
          );
          button(actions, 'undo-2', '撤销这次追加', () => p.undo(rec), 'cr-undo');
        } else {
          // Automatic saves use the original binding. A deliberate click can use a newly
          // chosen destination, always labeled before the click and revalidated on save.
          const target = p.reading.destination(t.context);
          const moved = Boolean(t.dest && target && t.dest.file !== target.file);
          const save = async () => {
            const dest = target ?? p.reading.destination(t.context);
            await p.reading.save(t, dest);
            if (t.receipt) p.saved(t.receipt);
            p.redraw();
          };
          if (target || t.context.paper) {
            button(
              actions,
              'notebook-pen',
              target ? '追加到 ' + target.file.path : '关联后写入笔记',
              () => (target ? save() : p.link(t.context.paper, () => void save().catch(notifyError))),
              'cr-append',
              target ? (moved ? '写入 ' + target.file.basename : '写入笔记') : '关联并写入',
            );
          }
        }
        button(actions, 'copy', '复制正文', () => copyText(t.answer!), 'cr-copy');
      } else if (t.error) {
        button(
          actions,
          'rotate-ccw',
          '恢复原问题和选段',
          () => {
            if (!this.room) return;
            this.room.clips = t.clips.slice();
            this.setDraft(t.prompt);
          },
          '',
          '重新编辑',
        );
      }
    }
  }

  private drawComposer(ctx: Context, room: Room) {
    const p = this.plugin;
    this.tabs.empty();
    const target = p.reading.destination(ctx);
    const hint = ctx.paper
      ? target
        ? '保留对话，同时编辑 ' + target.file.path
        : '关联或新建笔记后开始编辑'
      : '在当前笔记中编辑 Markdown';
    if (ctx.paper || ctx.note)
      button(this.tabs, 'notebook-pen', hint, () => p.editNote(ctx), 'cr-edit-note', '记笔记');
    if (p.data.settings.search !== 'off')
      button(
        this.tabs,
        'search',
        '指定关键词查仓库',
        () => {
          this.setDraft('/查找 ' + room.draft.replace(/^\/查找\s*/, ''));
        },
        'cr-lookup',
        '查库',
      );
    this.attachments.empty();
    for (const [index, clip] of room.clips.entries()) {
      const row = this.attachments.createDiv({ cls: 'cr-clip' });
      icon(row, 'quote');
      const label = row.createSpan({
        text:
          (clip.page ? (ctx.paper?.snapshot ? '第 ' + clip.page + ' 段' : 'p.' + clip.page) + ' · ' : '') +
          clip.text.slice(0, 100),
      });
      label.title = clip.label + '\n' + clip.text.slice(0, 1200);
      button(row, 'x', '移除选段', () => {
        room.clips.splice(index, 1);
        this.refresh();
      });
    }
    this.input.placeholder = room.clips.length
      ? '关于选段，想问什么？'
      : ctx.paper
        ? '向 Codex 提问…'
        : '问问 Codex…';
    const mode = this.mode;
    mode.empty();
    if (ctx.paper) {
      const labels = ctx.paper.snapshot
        ? { auto: '自动范围', page: '当前段落', whole: '整篇文章' }
        : { auto: '自动范围', page: '当前页', whole: '整篇论文' };
      const b = button(
        mode,
        'scan-text',
        '选择阅读上下文范围',
        (evt) => {
          const menu = new Menu();
          for (const [key, title] of Object.entries(labels)) {
            menu.addItem((i) =>
              i
                .setTitle(
                  key === 'auto'
                    ? ctx.paper?.snapshot
                      ? '自动 · 优先使用全文'
                      : '自动判断当前页或整篇'
                    : title,
                )
                .setChecked(room.scope === key)
                .onClick(() => {
                  room.scope = key as Room['scope'];
                  this.refresh();
                }),
            );
          }
          menu.showAtMouseEvent(evt);
        },
        'cr-scope',
        labels[room.scope],
      );
      icon(b, 'chevron-down');
    } else {
      icon(mode, 'shield-check');
      mode.createSpan({ text: 'Codex 套餐' });
    }
  }

  private updateAction() {
    const room = this.room;
    if (!room) return;
    const p = this.plugin,
      dest = p.reading.destination(p.context);
    const writes = !room.suppressWrite && wantsWrite(this.input.value);
    this.indicator.empty();
    if (writes) {
      if (dest) {
        icon(this.indicator, 'corner-down-right');
        const s = this.indicator.createSpan({ text: '回答将写入 ' + dest.file.basename });
        s.title = dest.file.path;
        button(this.indicator, 'x', '这次只回复，不写入', () => {
          room.suppressWrite = true;
          this.updateAction();
          this.focusInput();
        });
      } else if (p.context.paper) {
        button(this.indicator, 'link-2', '先关联或新建笔记', () => p.link(), 'cr-link', '先关联或新建笔记');
      } else this.indicator.createSpan({ text: '请先打开一篇笔记' });
    }
    const busy = !!room.pending;
    const writing = busy && room.turns.at(-1)?.status === '写入笔记…';
    this.send.disabled =
      writing || (!busy && (!this.input.value.trim() || (writes && !dest && !p.context.paper)));
    this.send.empty();
    icon(this.send, busy ? 'square' : 'arrow-up');
    this.send.setAttribute('aria-label', busy ? '停止' : writes ? '生成并写入笔记' : '发送');
    this.send.toggleClass('is-busy', busy);
  }

  private async submit() {
    if (this.room?.pending) {
      this.room.pending.abort();
      return;
    }
    const p = this.plugin;
    const current = this.room;
    const value = this.input.value.trim();
    if (!value || !current) return;
    p.sync(false);
    if (this.room !== current) {
      new Notice('阅读内容已切换，请确认后发送。');
      return;
    }
    const ctx = p.context;
    const write = !current.suppressWrite && wantsWrite(value);
    if (write && !p.reading.destination(ctx) && ctx.paper) {
      p.link(ctx.paper, () => this.focusInput());
      return;
    }
    this.followNext = true;
    const answer = p.reading.submit(ctx, value);
    this.focusInput();
    const turn = await answer;
    if (turn?.receipt) p.saved(turn.receipt);
    if (turn?.error && current !== this.room) new Notice(turn.error, 4500);
  }
}
