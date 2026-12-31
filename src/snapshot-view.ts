import { ItemView, Menu, Modal, Notice, type App, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { button, copyText, icon } from './controls';
import { readSnapshot, readSnapshotFile } from './zotero';
import { zotlitSnapshot } from './zotlit';
import { errorText, inlinePageLink, contextFor } from './reading';
import { extractSnapshot, type SnapshotBlock } from './snapshot-content';
import {
  SNAPSHOT_VIEW,
  externalLink,
  snapshotKey,
  snapshotLabel,
  snapshotDocument,
  type SnapshotDocument,
} from './snapshot';
import type ReaderPlugin from './main';

async function loadSource(app: App, key: string, signal: AbortSignal) {
  try {
    return await readSnapshot(key, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!/无法连接 Zotero|连接 Zotero 超时/.test(errorText(error))) throw error;
    const indexed = zotlitSnapshot(app, key);
    if (!indexed || !isAbsolute(indexed.path)) throw error;
    const html = await readSnapshotFile(key, pathToFileURL(indexed.path).href, signal);
    return { html, paper: { key: indexed.itemKey, title: '', author: '', year: '' }, url: undefined };
  }
}

function external(parent: HTMLElement, url: string, text: string) {
  return parent.createEl('a', {
    text,
    href: url,
    attr: { target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' },
  });
}

class Picture extends Modal {
  constructor(
    app: App,
    private image: HTMLImageElement,
  ) {
    super(app);
  }
  onOpen() {
    this.modalEl.addClass('cr-snap-zoom');
    this.setTitle(this.image.alt || '文中配图');
    const img = this.contentEl.createEl('img', { attr: { src: this.image.src, alt: this.image.alt } });
    img.onclick = () => this.close();
  }
  onClose() {
    this.contentEl.empty();
  }
}

// Construct only the elements used for reading. A saved site never becomes
// a webview, an active page, or a piece of HTML pasted into the workspace.
function renderText(parent: HTMLElement, block: Exclude<SnapshotBlock, { kind: 'image' }>, n: number) {
  const tag =
    block.kind === 'quote'
      ? 'blockquote'
      : block.kind === 'code'
        ? 'pre'
        : block.kind === 'li'
          ? 'p'
          : block.kind;
  const node = parent.createEl(tag, {
    cls: 'cr-snap-block',
    attr: { 'data-cr-paragraph': String(n), dir: 'auto' },
  });
  if (block.kind === 'li') node.addClass('cr-snap-item');
  if (!block.runs?.length) node.setText(block.text);
  else
    for (const run of block.runs) {
      let target: HTMLElement = node;
      const url = externalLink(run.href);
      if (url) target = external(node, url, '');
      if (run.bold) target = target.createEl('strong');
      if (run.italic) target = target.createEl('em');
      if (run.code) target = target.createEl('code');
      target.appendText(run.text);
    }
  return node;
}

const validBlock = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 999999;

export class SnapshotView extends ItemView {
  snapshotDoc?: SnapshotDocument;
  private key = '';
  private job?: AbortController;
  private offset = 0;
  private scale = 18;
  private viewport?: HTMLElement;
  private blocks: HTMLElement[] = [];
  private stop?: () => void;
  private restore?: { block: number; ready: boolean };

  constructor(
    leaf: WorkspaceLeaf,
    private owner: ReaderPlugin,
  ) {
    super(leaf);
    this.icon = 'newspaper';
  }
  getViewType() {
    return SNAPSHOT_VIEW;
  }
  getDisplayText() {
    return this.snapshotDoc?.paper.title || 'Zotero 网页快照';
  }
  getIcon() {
    return 'newspaper';
  }
  getState() {
    return { key: this.key, block: this.offset, scale: this.scale };
  }
  async setState(state: { key?: string; block?: number; scale?: number }, result: ViewStateResult) {
    if (!snapshotKey(state?.key)) {
      this.clear();
      this.key = '';
      this.contentEl.setText('请从 Codex 侧栏的 Zotero 入口打开已保存的快照。');
      return;
    }
    this.scale = [16, 18, 20, 22].includes(state.scale ?? 0) ? state.scale! : 18;
    if (state.key !== this.key || !this.snapshotDoc) {
      this.key = state.key;
      this.offset = validBlock(state.block) ? state.block : 0;
      await this.loadArticle();
    } else if (validBlock(state.block)) this.jump(state.block);
    await super.setState(state, result);
  }
  private clear() {
    this.job?.abort();
    this.stop?.();
    this.stop = undefined;
    this.restore = undefined;
    this.snapshotDoc = undefined;
    this.blocks = [];
    this.viewport = undefined;
    this.contentEl.empty();
  }
  async onClose() {
    this.clear();
    this.contentEl.removeClass('cr-snap-view');
  }
  private async loadArticle() {
    const root = this.contentEl;
    this.clear();
    root.addClass('cr-snap-view');
    const job = (this.job = new AbortController());
    const loading = root.createDiv({ cls: 'cr-snap-status', attr: { role: 'status' } });
    loading.createSpan({ text: '正在读取本机快照…' });
    try {
      const source = await loadSource(this.app, this.key, job.signal);
      job.signal.throwIfAborted();
      const doc = extractSnapshot(source.html, { title: source.paper.title, url: source.url });
      this.snapshotDoc = snapshotDocument(this.key, source, doc);
      loading.remove();
      this.draw(doc.blocks);
    } catch (err) {
      if (job.signal.aborted) return;
      this.snapshotDoc = undefined;
      root.empty();
      const status = root.createDiv({ cls: 'cr-snap-status', attr: { role: 'alert' } });
      icon(status, 'file-warning');
      status.createEl('strong', { text: '无法打开这份快照' });
      status.createSpan({ text: errorText(err) });
      button(status, 'refresh-cw', '重新读取快照', () => this.loadArticle(), '', '重试');
      button(status, 'library', '选择其他文献', () => this.owner.pick(), '', '打开 Zotero 文献库');
    }
    if (!job.signal.aborted) this.owner.sync(true);
  }

  /** Preserve the scroll position for an existing tab unless a link names a block. */
  jump(n: number) {
    if (!validBlock(n) || !this.viewport || !this.snapshotDoc) return;
    const node = this.blocks[n - 1];
    if (!node) {
      new Notice('快照的段落有变化，无法定位到第 ' + n + ' 段。');
      return;
    }
    this.snapshotDoc.paper.page = this.offset = n;
    if (this.restore) this.restore.block = n;
    else if (this.viewport.clientHeight === 0) this.restore = { block: n, ready: true };
    this.viewport.scrollTop = Math.max(0, node.offsetTop - 32);
    this.pinnedTop = this.viewport.scrollTop;
    this.mark(node);
    this.app.workspace.requestSaveLayout();
  }
  private pinnedTop?: number;
  private mark(node: HTMLElement) {
    this.viewport?.querySelector('.is-jump')?.removeClass('is-jump');
    node.addClass('is-jump');
  }
  private draw(blocks: SnapshotBlock[]) {
    const paper = this.snapshotDoc!.paper,
      meta = paper.snapshot!;
    const root = this.contentEl;
    const win = root.ownerDocument.defaultView!;
    const bar = root.createDiv({ cls: 'cr-snap-bar' });
    const provider = bar.createDiv({ cls: 'cr-snap-provider' });
    icon(provider, 'newspaper');
    provider.createSpan({ text: 'Zotero' });
    provider.createSpan({ text: snapshotLabel(meta) });
    const status = bar.createSpan({ cls: 'cr-snap-percent' });
    const headings: { n: number; title: string }[] = [];
    const toc = button(
      bar,
      'list-tree',
      '文章目录',
      (evt) => {
        const menu = new Menu();
        menu.addItem((i) =>
          i
            .setTitle('回到开头')
            .setIcon('arrow-up-to-line')
            .onClick(() => {
              this.restore = undefined;
              this.pinnedTop = undefined;
              viewport.scrollTop = 0;
              this.offset = 0;
              paper.page = 1;
              this.app.workspace.requestSaveLayout();
            }),
        );
        for (const { n, title } of headings)
          menu.addItem((i) => i.setTitle(title).onClick(() => this.jump(n)));
        menu.showAtMouseEvent(evt);
      },
      'cr-snap-toc',
      '目录',
    );
    button(bar, 'type', '调整阅读字号', (evt) => {
      const menu = new Menu();
      for (const px of [16, 18, 20, 22])
        menu.addItem((i) =>
          i
            .setTitle(px + ' px')
            .setChecked(this.scale === px)
            .onClick(() => {
              this.scale = px;
              body.style.setProperty('--cr-article-size', px + 'px');
              if (this.offset) this.jump(this.offset);
              this.app.workspace.requestSaveLayout();
            }),
        );
      menu.showAtMouseEvent(evt);
    });
    button(bar, 'link-2', '复制当前段落的 Obsidian 链接', async () => {
      const link = inlinePageLink(this.app, paper);
      if (link) await copyText(link);
    });
    button(bar, 'messages-square', '在侧栏与 Codex 对话', () => {
      this.app.workspace.setActiveLeaf(this.leaf, { focus: false });
      this.owner.sync(false);
      return this.owner.show(true);
    });
    button(
      bar,
      'notebook-pen',
      '在侧栏编辑关联笔记',
      () => {
        const context = contextFor(this);
        if (!context?.paper) return;
        this.app.workspace.setActiveLeaf(this.leaf, { focus: false });
        return this.owner.editNote(context);
      },
      'cr-snap-notes',
      '记笔记',
    );
    const progress = bar.createDiv({ cls: 'cr-snap-progress' });
    const viewport = (this.viewport = root.createDiv({
      cls: 'cr-snap-viewport',
      attr: { tabindex: '0', 'aria-label': '阅读快照' },
    }));
    const body = viewport.createEl('article', {
      cls: 'cr-snap-content selectable',
      attr: { 'aria-label': paper.title },
    });
    body.style.setProperty('--cr-article-size', this.scale + 'px');
    const header = body.createEl('header', { cls: 'cr-snap-head' });
    const title = header.createEl('h1', {
      text: paper.title,
      attr: { dir: 'auto', 'data-cr-paragraph': '1' },
    });
    const byline = header.createDiv({ cls: 'cr-snap-byline' });
    if (meta.author) byline.createEl('strong', { text: meta.author });
    if (meta.year) byline.createSpan({ text: meta.year });
    if (meta.url) icon(external(byline, meta.url, '查看原文'), 'arrow-up-right');
    if (byline.childElementCount === 0) byline.remove();
    const images: HTMLImageElement[] = [];
    const collected: HTMLElement[] = [];
    for (const b of blocks) {
      if (b.kind !== 'image') {
        const node = renderText(body, b, collected.length + 1);
        collected.push(node);
        if (b.kind === 'h2' || b.kind === 'h3')
          headings.push({ n: collected.length, title: b.text.slice(0, 110) });
        continue;
      }
      if (!/^data:image\/(?:jpeg|png|gif|webp);base64,/i.test(b.src)) continue;
      const fig = body.createEl('figure', { cls: 'cr-snap-figure' });
      const alt = b.video ? '视频封面' : b.alt && !/^(image|photo)$/i.test(b.alt) ? b.alt : '文中配图';
      const img = fig.createEl('img', {
        attr: { src: b.src, alt, tabindex: '0', role: 'button', title: '点击放大' },
      });
      const zoom = () => new Picture(this.app, img).open();
      img.onclick = zoom;
      img.onkeydown = (evt) => {
        if (evt.key === 'Enter' || evt.key === ' ') {
          evt.preventDefault();
          zoom();
        }
      };
      images.push(img);
      if (b.video) {
        const caption = fig.createEl('figcaption', { text: '快照仅保存了视频封面' });
        if (meta.url) external(caption, meta.url, '前往原文播放 ↗');
      }
    }
    this.blocks = collected;
    toc.hidden = !headings.length;
    if (meta.kind === 'post' && title.textContent === collected[0]?.textContent) title.remove();
    this.pinnedTop = undefined;
    const pending = (this.restore = { block: this.offset, ready: images.length === 0 });
    let frame = 0;
    const update = () => {
      frame = 0;
      if (viewport.clientHeight === 0) return;
      if (this.restore?.ready) {
        const { block } = this.restore;
        this.restore = undefined;
        if (block) this.jump(block);
      }
      const top = viewport.scrollTop;
      const span = viewport.scrollHeight - viewport.clientHeight;
      const percent = span > 1 ? Math.round(100 * Math.min(1, Math.max(0, top / span))) : 100;
      progress.style.width = percent + '%';
      status.setText(percent + '%');
      if (this.restore?.block) return;
      if (this.pinnedTop != null && Math.abs(top - this.pinnedTop) < 2) return;
      this.pinnedTop = undefined;
      let lo = 0,
        hi = collected.length;
      const y = top + Math.min(118, viewport.clientHeight * 0.2);
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (collected[mid].offsetTop <= y) lo = mid + 1;
        else hi = mid;
      }
      const next = Math.max(1, lo);
      paper.page = next;
      const offset = top < 2 ? 0 : next;
      if (offset !== this.offset) {
        this.offset = offset;
        this.app.workspace.requestSaveLayout();
      }
    };
    const schedule = () => {
      if (!frame) frame = win.requestAnimationFrame(update);
    };
    const userMove = () => {
      this.restore = undefined;
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(body);
    observer.observe(viewport);
    viewport.addEventListener('scroll', schedule, { passive: true });
    viewport.addEventListener('wheel', userMove, { passive: true });
    viewport.addEventListener('pointerdown', userMove);
    viewport.addEventListener('keydown', userMove);
    this.stop = () => {
      if (frame) win.cancelAnimationFrame(frame);
      observer.disconnect();
      viewport.removeEventListener('scroll', schedule);
      viewport.removeEventListener('wheel', userMove);
      viewport.removeEventListener('pointerdown', userMove);
      viewport.removeEventListener('keydown', userMove);
    };
    schedule();
    if (!pending.ready) {
      // A newer link replaces the target while figures decode. User scrolling
      // cancels it. Hidden workspace tabs restore only after becoming visible.
      void Promise.allSettled(images.map((i) => i.decode())).then(() => {
        if (this.restore === pending) {
          pending.ready = true;
          schedule();
        }
      });
    }
  }
}

export async function openSnapshot(app: App, key: string, block?: number) {
  if (!snapshotKey(key) || (block !== undefined && !validBlock(block))) throw new Error('无效的快照链接。');
  const w = app.workspace;
  const prior = w.getLeavesOfType(SNAPSHOT_VIEW).find((l) => l.getViewState().state?.key === key);
  const leaf = prior ?? w.getLeaf('tab');
  if (!prior) await leaf.setViewState({ type: SNAPSHOT_VIEW, state: { key, block }, active: true });
  await w.revealLeaf(leaf);
  if (!(leaf.view instanceof SnapshotView)) throw new Error('快照视图已关闭，请重新打开。');
  w.setActiveLeaf(leaf, { focus: true });
  if (prior && block) leaf.view.jump(block);
}
