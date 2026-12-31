import { Modal, Notice, setIcon, type View, type TFile } from 'obsidian';
import { PaperFlow, type Result } from './paper-flow';
import { FolderTree } from './folder-tree';
import type { Paper } from './pdf';
import { errorText } from './reading';
import { notifyError } from './controls';
import type ReaderPlugin from './main';

function action(parent: HTMLElement, text: string, cb: () => void, primary = false) {
  const b = parent.createEl('button', { text, cls: primary ? 'mod-cta' : '' });
  b.type = 'button';
  b.onclick = cb;
  return b;
}
export class PaperDialog extends Modal {
  private controller = new AbortController();
  private flow: PaperFlow;
  private done = false;
  private pending = false;
  private picker?: FolderTree;
  private title!: HTMLElement;
  private body!: HTMLElement;
  private footer!: HTMLElement;
  private label?: HTMLElement;
  private progress?: HTMLProgressElement;
  private skip?: HTMLButtonElement;
  constructor(
    private owner: ReaderPlugin,
    private paper: Paper,
    view: View | undefined,
    private after?: () => void,
  ) {
    super(owner.app);
    this.flow = new PaperFlow(
      {
        app: owner.app,
        data: owner.data,
        codex: owner.reading.codex,
        paper,
        view,
        bind: (p, f) => owner.bind(p, f, false),
        alive: () => !this.done && this.owner.paperDialog === this,
        status: (s, i, n) => this.status(s, i, n),
      },
      this.controller.signal,
    );
  }
  onOpen() {
    this.modalEl.addClass('cr-paper-dialog');
    this.setTitle(this.paper.snapshot ? '查找阅读笔记' : '查找论文笔记');
    const head = this.contentEl.createDiv({ cls: 'cr-pd-head' });
    setIcon(head.createSpan(), 'file-text');
    this.title = head.createDiv({ text: this.paper.title });
    this.body = this.contentEl.createDiv({ cls: 'cr-pd-body' });
    this.footer = this.contentEl.createDiv({ cls: 'cr-pd-footer' });
    void this.run(() => this.flow.start());
  }
  onClose() {
    this.done = true;
    this.controller.abort();
    this.picker?.close();
    this.contentEl.empty();
    if (this.owner.paperDialog === this) this.owner.paperDialog = undefined;
  }
  close() {
    if (!this.flow.busy || this.done) super.close();
  }
  stop() {
    this.done = true;
    this.close();
  }
  private reset(title: string) {
    this.label = undefined;
    this.skip = undefined;
    this.progress = undefined;
    this.setTitle(title);
    this.body.empty();
    this.footer.empty();
    this.title.setText(this.flow.evidence?.title || this.paper.title);
  }
  private status(text: string, done?: number, total?: number) {
    if (this.done) return;
    if (!this.label || this.flow.busy || !!this.skip !== this.flow.selecting) {
      this.reset(this.flow.selecting ? '选择主题文件夹' : this.flow.busy ? '保存笔记' : '查找笔记');
      const row = this.body.createDiv({ cls: 'cr-pd-step' });
      setIcon(row.createSpan(), 'loader-circle');
      this.label = row.createDiv({ attr: { role: 'status' } });
      this.progress = this.body.createEl('progress', { attr: { 'aria-label': '查找进度' } });
      if (this.flow.selecting) {
        this.body.createDiv({
          cls: 'cr-pd-help',
          text: `已核对 ${this.flow.inspected.toLocaleString()} 篇笔记。可以继续等待，也可以自己选位置。`,
        });
        this.skip = action(this.footer, '自己选位置', () => this.flow.chooseManually());
      }
      if (!this.flow.busy) action(this.footer, '取消', () => this.close());
    }
    this.title.setText(this.flow.evidence?.title || this.paper.title);
    if (this.progress && total && done !== undefined) {
      this.progress.max = total;
      this.progress.value = done;
      this.label.setText(text + '　' + done.toLocaleString() + ' / ' + total.toLocaleString());
    } else {
      this.progress?.removeAttribute('value');
      this.label.setText(text);
    }
  }
  private async run(work: () => Promise<Result>, inlineError?: HTMLElement) {
    if (this.pending || this.done) return;
    this.pending = true;
    try {
      const result = await work();
      if (this.done) return;
      if (result.kind === 'matches') this.matches(result);
      else if (result.kind === 'editor') this.edit(result);
      else {
        const created = result.kind === 'created';
        this.close();
        this.notice(result.file, created, result.reason);
        this.after?.();
      }
    } catch (e) {
      if (this.done) return;
      if (inlineError?.isConnected) {
        inlineError.setText(errorText(e));
        return;
      }
      this.reset(this.paper.snapshot ? '阅读笔记' : '论文笔记');
      this.body.createDiv({ cls: 'cr-pd-error', text: errorText(e) });
      action(this.footer, '关闭', () => this.close());
      action(this.footer, '手动关联', () => this.manualLink());
      action(
        this.footer,
        '重新查找',
        () => {
          this.close();
          this.owner.newNote(this.paper, this.after);
        },
        true,
      );
    } finally {
      this.pending = false;
    }
  }
  private manualLink() {
    this.close();
    this.owner.link(this.paper, this.after);
  }
  private matches(r: Extract<Result, { kind: 'matches' }>) {
    this.reset('核对已有笔记');
    this.body.createDiv({ cls: 'cr-pd-help', text: r.message + ' 关联不会改动正文。' });
    const list = this.body.createDiv({ cls: 'cr-pd-matches' });
    let offset = 0;
    const nextPage = () => {
      for (const hit of r.hits.slice(offset, offset + 12)) {
        const card = list.createEl('button', { cls: 'cr-pd-match' });
        card.type = 'button';
        const row = card.createDiv({ cls: 'cr-pd-hit' });
        row.createEl('strong', { text: hit.title });
        const choice = row.createSpan({ text: '关联' });
        setIcon(choice.createSpan(), 'arrow-up-right');
        card.createDiv({ cls: 'cr-pd-path', text: hit.path });
        if (hit.reasons.length)
          card.createDiv({
            cls: 'cr-pd-reasons',
            text: hit.reasons.slice(0, 3).join(' · '),
            attr: { title: hit.reasons.join(' · ') },
          });
        if (hit.excerpt) card.createDiv({ cls: 'cr-pd-excerpt', text: hit.excerpt });
        card.onclick = () => void this.run(() => this.flow.link(hit));
      }
      offset += 12;
      if (offset < r.hits.length) {
        const more = action(list, `再看 ${Math.min(12, r.hits.length - offset)} 条候选`, () => {
          more.remove();
          nextPage();
        });
      }
    };
    nextPage();
    action(this.footer, '取消', () => this.close());
    action(this.footer, '手动关联', () => this.manualLink());
    action(this.footer, '都不是，继续新建', () => void this.run(() => this.flow.propose(true)));
  }
  private edit(r: Extract<Result, { kind: 'editor' }>) {
    this.reset('新建并关联笔记');
    let folder = r.folder;
    if (r.reason) this.body.createDiv({ cls: 'cr-pd-help', text: r.reason });
    if (r.error) this.body.createDiv({ cls: 'cr-pd-error', text: r.error });
    const label = this.body.createEl('label', { cls: 'cr-pd-field' });
    label.createSpan({ text: '笔记名称' });
    const input = label.createEl('input', {
      type: 'text',
      cls: 'cr-pd-name',
      value: r.name,
      attr: { 'aria-label': '笔记名称' },
    });
    this.body.createEl('label', { cls: 'cr-pd-field', text: '保存到' });
    const picker = this.body.createEl('button', { cls: 'cr-pd-folder' });
    setIcon(picker.createSpan(), 'folder-open');
    const path = picker.createSpan();
    setIcon(picker.createSpan(), 'chevron-down');
    if (this.flow.scoped)
      this.body.createDiv({
        cls: 'cr-pd-help',
        text: '选择 Robot 或 Artificial Intelligence 下的主题文件夹。',
      });
    const err = this.body.createDiv({ cls: 'cr-pd-error' });
    action(this.footer, '取消', () => this.close());
    const save = action(
      this.footer,
      '新建并关联',
      () => {
        if (folder === undefined || this.pending) return;
        const chosen = folder;
        err.empty();
        void this.run(() => this.flow.create(chosen, input.value, r.reason), err);
      },
      true,
    );
    const refresh = () => {
      path.setText(folder === undefined ? '选择文件夹…' : folder || '仓库根目录');
      save.disabled = folder === undefined || !input.value.trim();
    };
    picker.onclick = () => {
      if (this.pending) return;
      this.picker = new FolderTree(this.app, {
        title: '选择保存位置',
        initial: folder ?? '',
        filename: input.value.trim().replace(/\.md$/i, '') + '.md',
        submitText: '选用此文件夹',
        allowed: this.flow.allowed,
        onChoose: (chosen) => {
          folder = chosen;
          err.empty();
          refresh();
        },
      });
      this.picker.open();
    };
    input.oninput = refresh;
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing && !save.disabled) {
        e.preventDefault();
        save.click();
      }
    };
    refresh();
    input.focus();
    input.select();
  }
  private notice(file: TFile, created: boolean, reason: string) {
    const root = document.createDocumentFragment();
    root.createEl('strong', { text: created ? '已新建并关联' : '已找到并关联' });
    root.createDiv({ cls: 'cr-pd-notice-path', text: file.path });
    if (reason) root.createDiv({ cls: 'cr-pd-notice-why', text: reason });
    const open = root.createEl('a', { text: '打开笔记' });
    root.createSpan({ text: '　' });
    const move = root.createEl('a', { text: '移动到…' });
    const toast = new Notice(root, 9000);
    open.onclick = () => {
      toast.hide();
      void this.owner.openNote(file).catch(notifyError);
    };
    move.onclick = () => {
      toast.hide();
      this.owner.movePaper(this.paper, file);
    };
  }
}
