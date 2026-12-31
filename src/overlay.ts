import { Notice, type MarkdownView } from 'obsidian';
import { button, copyText, icon, notifyError } from './controls';
import { captureText, contextFor, errorText, withSource, type Context } from './reading';
import { pdfSelection } from './pdf';
import { SNAPSHOT_VIEW, snapshotSelection } from './snapshot';
import type ReaderPlugin from './main';
import { FRESH_MS } from './plan';
import { labelRoute, type Route } from './speeds';

export interface SelectionInfo {
  text: string;
  rect: DOMRect;
  ctx: Context;
  root: HTMLElement;
  doc: Document;
}
type Floating = {
  el: HTMLElement;
  info: SelectionInfo;
  target?: ReturnType<ReaderPlugin['reading']['destination']>;
  timer?: ReturnType<typeof setTimeout>;
  frame?: number;
  controller?: AbortController;
  result?: string;
  settings: string;
  route?: Route;
  body: HTMLElement;
  actions: HTMLElement;
};

export function readSelection(plugin: ReaderPlugin, doc: Document): SelectionInfo | null {
  const snapshot = snapshotSelection(doc);
  const pdf = snapshot ?? pdfSelection(doc);
  const workspace = plugin.app.workspace;
  if (pdf) {
    const leaf = workspace
      .getLeavesOfType(snapshot ? SNAPSHOT_VIEW : 'pdf')
      .find(
        (l) =>
          l.view.containerEl === pdf.root ||
          l.view.containerEl.contains(pdf.root) ||
          pdf.root.contains(l.view.containerEl),
      );
    const ctx = contextFor(leaf?.view);
    if (!ctx?.paper || (snapshot && (!ctx.paper.snapshot || pdf.page > ctx.paper.pages))) return null;
    ctx.paper = { ...ctx.paper, page: pdf.page };
    return { ...pdf, doc, ctx };
  }
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const root = range.commonAncestorContainer.parentElement?.closest<HTMLElement>(
    '.workspace-leaf-content[data-type="markdown"]',
  );
  if (
    !root ||
    !range.startContainer.parentElement?.closest(
      '.markdown-preview-view,.markdown-reading-view,.cm-content,.cm-editor',
    )
  )
    return null;
  const leaf = workspace
    .getLeavesOfType('markdown')
    .find(
      (l) =>
        l.view.containerEl === root || root.contains(l.view.containerEl) || l.view.containerEl.contains(root),
    );
  const ctx = contextFor(leaf?.view);
  if (!ctx?.note) return null;
  const md = leaf!.view as MarkdownView;
  const text = ((md.getMode() === 'source' && md.editor.getSelection()) || selection.toString()).trim();
  const rect = range.getBoundingClientRect();
  if (!text || !rect.height) return null;
  return { doc, rect, text, root, ctx };
}

export class Overlay {
  private current?: Floating;
  private attached = new Map<Document, () => void>();
  constructor(private plugin: ReaderPlugin) {}

  attach(doc: Document) {
    if (this.attached.has(doc)) return;
    const inside = (e: Event) => this.current?.el.contains(e.target as Node);
    const down = (e: Event) => {
      if (inside(e)) return;
      // A drag often lasts longer than a network check. Wake a stale connection
      // when the user starts selecting text, without reading the selection.
      if ('button' in e && e.button === 0 && e.target) {
        const target = e.target as Element;
        const cfg = this.plugin.data.settings;
        const auto =
          (cfg.translation && target.closest?.('.textLayer, .cr-snap-content')) ||
          (cfg.translateNotes && target.closest?.('.cm-content, .markdown-preview-view'));
        const codex = this.plugin.reading.codex;
        if (auto && Date.now() - (codex.checkedAt ?? 0) >= FRESH_MS)
          codex.prepareTranslation(cfg.translateModel);
      }
      const f = this.current;
      // Wait for mouseup to tell a repeated selection from a new one.
      if (f?.controller && 'button' in e && e.button === 0 && f.info.root.contains(e.target as Node)) return;
      this.dismiss();
    };
    const up = (e: MouseEvent | KeyboardEvent) => {
      if (inside(e) || ('button' in e && e.button !== 0)) return;
      if ('key' in e && (!e.shiftKey || !/^(?:Arrow\w+|Home|End|PageUp|PageDown)$/.test(e.key))) return;
      const target = e.target as HTMLElement | null;
      if (
        !target?.closest?.(
          '.workspace-leaf-content[data-type="pdf"], .workspace-leaf-content[data-type="markdown"], .cr-snap-content',
        )
      )
        return;
      const info = readSelection(this.plugin, doc);
      if (!info) {
        if (this.current?.info.doc === doc) this.dismiss();
        return;
      }
      const cfg = this.plugin.data.settings;
      const auto = Boolean(info.ctx.paper ? cfg.translation : cfg.translateNotes);
      if (!auto && !cfg.selectionToolbar) {
        this.dismiss();
        return;
      }
      this.show(info, auto ? 'auto' : 'actions');
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.dismiss();
    };
    const scroll = (e: Event) => {
      const f = this.current;
      if (f && !inside(e) && f.info.doc === doc && e.target && f.info.root.contains(e.target as Node))
        this.dismiss();
    };
    doc.addEventListener('pointerdown', down, true);
    doc.addEventListener('mouseup', up, true);
    doc.addEventListener('keyup', up, true);
    doc.addEventListener('keydown', key, true);
    doc.addEventListener('scroll', scroll, true);
    this.attached.set(doc, () => {
      doc.removeEventListener('pointerdown', down, true);
      doc.removeEventListener('mouseup', up, true);
      doc.removeEventListener('keyup', up, true);
      doc.removeEventListener('keydown', key, true);
      doc.removeEventListener('scroll', scroll, true);
    });
  }

  detach(doc: Document) {
    if (this.current?.info.doc === doc) this.dismiss();
    this.attached.get(doc)?.();
    this.attached.delete(doc);
  }
  destroy() {
    this.dismiss();
    for (const doc of this.attached.keys()) this.detach(doc);
  }
  dismiss() {
    const f = this.current;
    if (!f) return;
    this.current = undefined;
    clearTimeout(f.timer);
    if (f.frame !== undefined) f.info.doc.defaultView?.cancelAnimationFrame(f.frame);
    f.controller?.abort();
    f.el.remove();
  }
  fromCommand(action: 'translate' | 'add') {
    const info = readSelection(this.plugin, activeDocument) ?? this.current?.info;
    if (info) {
      if (action === 'translate') this.show(info, 'manual');
      else {
        this.dismiss();
        void this.plugin.addClip(info.ctx, info.text).catch(notifyError);
      }
    } else {
      const ctx = this.plugin.context;
      const md = ctx.note && (ctx.view as MarkdownView);
      const text = md?.editor?.getSelection().trim();
      if (!text || !md) {
        new Notice('请先在笔记、PDF 或快照中选中文字。');
        return;
      }
      if (action === 'add') void this.plugin.addClip(ctx, text).catch(notifyError);
      else {
        const root = md.containerEl;
        const rect = root.getBoundingClientRect();
        this.show(
          {
            ctx,
            text,
            root,
            doc: root.ownerDocument,
            rect: new DOMRect(rect.x + rect.width / 2, rect.y + 90, 1, 20),
          },
          'manual',
        );
      }
    }
  }

  show(info: SelectionInfo, mode: 'manual' | 'auto' | 'actions') {
    const settings = JSON.stringify([
      this.plugin.data.settings.language,
      this.plugin.data.settings.translateModel,
    ]);
    const old = this.current;
    if (
      old &&
      old.info.doc === info.doc &&
      old.info.root === info.root &&
      old.info.ctx.id === info.ctx.id &&
      old.info.ctx.paper?.page === info.ctx.paper?.page &&
      old.info.text === info.text &&
      old.settings === settings &&
      (old.controller || old.timer || old.result || mode === 'manual')
    ) {
      old.info = info;
      if (mode === 'manual' && !old.result) void this.run(old);
      this.positionSoon(old);
      return;
    }
    this.dismiss();
    const { ctx, doc } = info;
    const el = doc.body.createDiv({ cls: 'cr-popover', attr: { role: 'dialog', 'aria-label': '选段工具' } });
    const bar = el.createDiv({ cls: 'cr-pop-bar' });
    const body = el.createDiv({ cls: 'cr-pop-body', attr: { 'aria-live': 'polite' } });
    const actions = el.createDiv({ cls: 'cr-pop-actions' });
    const f: Floating = { info, el, body, actions, settings, target: this.plugin.reading.destination(ctx) };
    this.current = f;
    el.addEventListener('mousedown', (evt) => {
      if ((evt.target as Element).closest('button')) evt.preventDefault();
    });
    button(
      bar,
      'message-square-plus',
      '把原文加入 Codex 对话',
      async () => {
        this.dismiss();
        await this.plugin.addClip(ctx, info.text);
      },
      'cr-pop-add',
      'Add to Codex',
    );
    const translate = button(bar, 'languages', '翻译选段', () => this.run(f), '', '翻译');
    if (ctx.paper)
      button(
        bar,
        'bookmark-plus',
        f.target ? '摘录原文到 ' + f.target.file.basename : '关联笔记后摘录原文',
        () => this.capture(f, false),
        'cr-pop-quote',
      );
    button(bar, 'x', '关闭（Esc）', () => this.dismiss(), 'cr-pop-close');
    const enable =
      mode === 'manual' || (mode === 'auto' && info.text.length <= 6000 && /[\p{L}]/u.test(info.text));
    if (enable) {
      translate.addClass('is-active');
      const cached = this.plugin.reading.cachedTranslation(info.text);
      if (cached !== undefined) this.complete(f, cached);
      else if (mode === 'manual') void this.run(f);
      else {
        this.plugin.reading.codex.prepareTranslation(this.plugin.data.settings.translateModel);
        f.timer = setTimeout(() => void this.run(f), 120);
      }
    }
    this.position(f);
    this.positionSoon(f);
  }

  private positionSoon(f: Floating) {
    if (this.current !== f || f.frame !== undefined) return;
    f.frame = f.info.doc.defaultView?.requestAnimationFrame(() => {
      f.frame = undefined;
      if (this.current === f) this.position(f);
    });
  }

  private position(f: Floating) {
    if (!f.el.isConnected) return;
    const { rect, root, doc } = f.info;
    const v = doc.defaultView!;
    const box = root.getBoundingClientRect();
    const left = Math.max(8, box.left + 8),
      right = Math.min(v.innerWidth - 8, box.right - 8);
    const top = Math.max(12, box.top + 12),
      bottom = Math.min(v.innerHeight - 12, box.bottom - 12);
    const maxWidth = Math.max(180, right - left);
    f.el.style.maxWidth = maxWidth + 'px';
    const width = f.el.offsetWidth,
      height = f.el.offsetHeight;
    const x = Math.max(left, Math.min(right - width, rect.left + Math.max(0, (rect.width - width) / 2)));
    const below = bottom - rect.bottom,
      above = rect.top - top;
    const pad = f.info.ctx.paper ? 18 : 9;
    let y =
      below >= height + pad || (below > above && above < height + pad)
        ? rect.bottom + pad
        : rect.top - height - pad;
    y = Math.max(top, Math.min(bottom - height, y));
    f.el.style.left = Math.round(x) + 'px';
    f.el.style.top = Math.round(y) + 'px';
  }

  private async run(f: Floating) {
    if (f !== this.current || f.controller || !f.info.root.isConnected) return;
    clearTimeout(f.timer);
    f.timer = undefined;
    const ctrl = (f.controller = new AbortController());
    f.el.addClass('cr-translating');
    f.body.setAttribute('aria-busy', 'true');
    f.result = undefined;
    f.body.empty();
    f.actions.empty();
    const status = f.body.createDiv({ cls: 'cr-translate-state' });
    icon(status, 'loader-circle');
    const label = status.createSpan({ text: '等待 Codex…' });
    let partial: HTMLElement | undefined;
    const live = () =>
      this.current === f && f.controller === ctrl && !ctrl.signal.aborted && f.info.root.isConnected;
    this.position(f);
    try {
      const result = await this.plugin.reading.translate(
        f.info.text,
        ctrl.signal,
        (s) => {
          if (live() && !partial) label.setText(s);
        },
        (text) => {
          if (!live() || !text) return;
          if (!partial) {
            label.setText('翻译中…');
            partial = f.body.createDiv({ cls: 'cr-translation' });
          }
          partial.setText(text);
          this.positionSoon(f);
        },
        (route) => {
          if (live()) f.route = route;
        },
      );
      if (!live()) return;
      this.complete(f, result);
    } catch (e) {
      if (!live()) return;
      f.body.empty();
      f.body.createDiv({ cls: 'cr-danger', text: errorText(e) });
      button(f.actions, 'rotate-ccw', '重试', () => this.run(f), '', '重试');
    } finally {
      if (this.current === f) {
        f.controller = undefined;
        f.el.removeClass('cr-translating');
        f.body.removeAttribute('aria-busy');
        this.position(f);
      }
    }
  }

  private complete(f: Floating, result: string) {
    if (this.current !== f) return;
    f.result = result;
    f.body.empty();
    f.actions.empty();
    f.body.createDiv({ cls: 'cr-translation selectable', text: result });
    button(f.actions, 'copy', '复制译文', () => copyText(result), '', '复制');
    const badge = f.actions.createSpan({
      cls: 'cr-translation-speed',
      text: f.route
        ? f.route.tier === 'ultrafast'
          ? 'Ultrafast'
          : f.route.tier === 'priority'
            ? 'Fast'
            : '标准'
        : '本地缓存',
    });
    badge.title = f.route ? labelRoute(f.route) : '复用已完成的译文，本次没有调用模型';
    if (f.info.ctx.paper) {
      const file = f.target?.file;
      button(
        f.actions,
        'notebook-pen',
        file ? '将原文和译文写入 ' + file.path : '关联笔记并保存原文和译文',
        () => this.capture(f, true),
        'cr-save-translation',
        file ? '原文和译文写入笔记' : '关联并保存',
      );
    }
  }

  private async capture(f: Floating, bilingual: boolean) {
    if (bilingual && (!f.result || f.controller)) return;
    const ctx = f.info.ctx;
    if (!ctx.paper) return;
    const body = captureText(ctx.paper, f.info.text, bilingual ? f.result : undefined);
    const save = async (target = this.plugin.reading.destination(ctx)) => {
      if (!target) throw new Error('请先关联笔记。');
      const receipt = await this.plugin.reading.notes.append(
        target,
        withSource(this.plugin.app, body, ctx.paper),
      );
      this.plugin.saved(receipt);
      this.plugin.redraw();
      if (this.current === f) this.dismiss();
    };
    if (f.target) await save(f.target);
    else {
      this.dismiss();
      this.plugin.link(ctx.paper, () => void save().catch(notifyError));
    }
  }
}
