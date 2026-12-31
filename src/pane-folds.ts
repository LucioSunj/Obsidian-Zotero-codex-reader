import type { MarkdownView, Workspace, WorkspaceLeaf } from 'obsidian';
import { VIEW } from './reading-dock';

export type Pane = 'chat' | 'note';
const names = { chat: '对话', note: '笔记' };
const foldedClass = 'cr-pane-folded';

// The desktop status bar floats above the bottom-right corner. It can change
// height with the theme, window width, active file and other plugins.
export function statusInset(edge: DOMRect, bar: DOMRect) {
  if (!bar.height || bar.left >= edge.right || bar.right <= edge.left || bar.bottom < edge.bottom - 1)
    return 0;
  return Math.ceil(Math.max(0, Math.min(bar.height, edge.bottom - bar.top)));
}

export function watchStatusBar(edge: HTMLElement, target: HTMLElement, property: string) {
  const bar = edge.ownerDocument.querySelector<HTMLElement>('.status-bar');
  if (!bar) return () => {};
  const update = () => {
    const inset = statusInset(edge.getBoundingClientRect(), bar.getBoundingClientRect());
    target.style.setProperty(property, inset + 'px');
  };
  const observer = new ResizeObserver(update);
  observer.observe(edge);
  observer.observe(bar);
  update();
  return () => {
    observer.disconnect();
    target.style.removeProperty(property);
  };
}

interface Target {
  leaf: WorkspaceLeaf;
  group: HTMLElement;
  header: HTMLElement;
}

interface Control extends Target {
  button: HTMLButtonElement;
  folded: boolean;
  releaseInset?: () => void;
}

/** The native header stays outside the folded content. Never detach a view,
 * alter Obsidian's stored divider sizes, or hide someone else's selected tab. */
export class PaneFolds {
  private controls = new Map<Pane, Control>();

  constructor(private w: Workspace) {}

  private target(leaf: WorkspaceLeaf): Target | undefined {
    if (leaf.isDeferred || leaf.getRoot() !== this.w.rightSplit) return;
    const node = leaf.view.containerEl.closest<HTMLElement>('.workspace-leaf');
    if (!node?.isConnected || node.style.display === 'none') return;
    const group = node.closest<HTMLElement>('.workspace-tabs');
    const split = group?.parentElement;
    if (!group || !split?.classList.contains('mod-horizontal')) return;
    if (split.querySelectorAll(':scope > .workspace-tabs').length < 2) return;
    const header = group.querySelector<HTMLElement>(':scope > .workspace-tab-header-container');
    if (!header || !group.querySelector(':scope > .workspace-tab-container')) return;
    return { leaf, group, header };
  }

  sync(notes: Iterable<MarkdownView>) {
    if (this.w.rightSplit.collapsed) return;
    const chat = this.w
      .getLeavesOfType(VIEW)
      .map((l) => this.target(l))
      .find(Boolean);
    const note = Array.from(notes, (v) => (v.leaf.view === v ? this.target(v.leaf) : undefined)).find(
      (t) => t && t.group !== chat?.group,
    );
    this.bind('chat', chat);
    this.bind('note', note);
  }

  private bind(kind: Pane, target?: Target) {
    const old = this.controls.get(kind);
    if (
      old &&
      old.leaf === target?.leaf &&
      old.group === target.group &&
      old.button.parentElement === target.header
    )
      return;
    this.release(kind);
    if (!target) return;
    const { header } = target;
    const button = header.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'cr-fold-toggle cr-fold-' + kind;
    button.onmousedown = (event) => event.stopPropagation();
    button.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggle(kind);
    };
    header.insertBefore(button, header.querySelector(':scope > .sidebar-toggle-button'));
    const control = { ...target, button, folded: false };
    this.controls.set(kind, control);
    this.paint(kind, control);
  }

  private paint(kind: Pane, control: Control) {
    const { button, folded, group } = control;
    const label = (folded ? '展开' : '收起') + names[kind];
    button.textContent = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-expanded', String(!folded));
    group.classList.toggle(foldedClass, folded);
    control.releaseInset?.();
    control.releaseInset =
      folded && group.parentElement
        ? watchStatusBar(group.parentElement, group, '--cr-fold-inset')
        : undefined;
  }

  available(kind: Pane) {
    return !this.w.rightSplit.collapsed && this.controls.has(kind);
  }

  toggle(kind: Pane) {
    const control = this.controls.get(kind);
    if (!control || !this.available(kind)) return;
    const { leaf, button, group } = control;
    if (this.target(leaf)?.group !== group) {
      this.release(kind);
      return;
    }
    if (!control.folded && leaf.view.containerEl.contains(button.ownerDocument.activeElement))
      button.focus({ preventScroll: true });
    control.folded = !control.folded;
    this.paint(kind, control);
    for (const pane of this.controls.values()) {
      if (!pane.folded) pane.leaf.onResize();
    }
  }

  reveal(kind: Pane, leaf: WorkspaceLeaf) {
    const control = this.controls.get(kind);
    if (control?.folded && control.leaf === leaf) this.toggle(kind);
  }

  private release(kind: Pane) {
    const control = this.controls.get(kind);
    if (!control) return;
    control.releaseInset?.();
    control.group.classList.remove(foldedClass);
    control.button.remove();
    this.controls.delete(kind);
  }

  destroy() {
    this.release('chat');
    this.release('note');
  }
}
