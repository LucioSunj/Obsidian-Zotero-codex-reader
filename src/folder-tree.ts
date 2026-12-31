import { Modal, TFolder, setIcon } from 'obsidian';
import type { App, EventRef, TAbstractFile } from 'obsidian';
import { buildFolderTree, filterFolders, folderLineage, safeFolder } from './folder-path';
import type { FolderFilter, FolderIndex } from './folder-path';

export interface FolderTreeOptions {
  title: string;
  initial: string;
  submitText: string;
  filename?: string;
  onChoose: (folder: string) => Promise<void> | void;
  disabledPath?: string;
  allowed?: (path: string) => boolean;
}

interface FolderReference {
  readonly path: string;
  readonly folder: TFolder;
}

interface FolderChoice {
  readonly path: string;
  readonly lineage: readonly FolderReference[];
}

let nextId = 0;

/** An existing-folder chooser. The callback owns any actual note operation. */
export class FolderTree extends Modal {
  private readonly id = `cr-ft-${++nextId}`;
  private readonly expanded = new Set<string>(['']);
  private readonly searchCollapsed = new Set<string>();
  private readonly events: EventRef[] = [];
  private folders = new Map<string, TFolder>();
  private tree: FolderIndex = buildFolderTree([]);
  private allowedPaths = new Set<string>();
  private view: FolderFilter = filterFolders(this.tree, '');
  private rows = new Map<string, HTMLElement>();
  private visiblePaths: string[] = [];
  private selection?: FolderChoice;
  private focusedPath = '';
  private opened = false;
  private busy = false;
  private revision = 0;
  private search!: HTMLInputElement;
  private treeEl!: HTMLElement;
  private breadcrumb!: HTMLElement;
  private hint!: HTMLElement;
  private count!: HTMLElement;
  private error!: HTMLElement;
  private submitButton!: HTMLButtonElement;

  constructor(
    app: App,
    private readonly options: FolderTreeOptions,
  ) {
    super(app);
    this.modalEl.addClass('cr-ft-modal');
    this.contentEl.addClass('cr-ft-content');
  }

  onOpen(): void {
    this.opened = true;
    this.busy = false;
    const revision = ++this.revision;
    this.setTitle(this.options.title);
    this.contentEl.empty();

    if (this.options.filename) {
      const file = this.contentEl.createDiv({ cls: 'cr-ft-file' });
      this.icon(file, 'file-text');
      file.createSpan({ cls: 'cr-ft-filename', text: this.options.filename });
    }
    const destination = this.contentEl.createDiv({ cls: 'cr-ft-destination' });
    destination.createDiv({ cls: 'cr-ft-caption', text: '目标文件夹' });
    this.breadcrumb = destination.createEl('nav', {
      cls: 'cr-ft-breadcrumb',
      attr: { 'aria-label': '所选文件夹路径', 'aria-live': 'polite' },
    });

    const searchWrap = this.contentEl.createDiv({ cls: 'cr-ft-search-wrap' });
    this.icon(searchWrap, 'search');
    this.search = searchWrap.createEl('input', {
      cls: 'cr-ft-search',
      type: 'search',
      placeholder: '搜索文件夹名称或路径',
      attr: { 'aria-label': '搜索文件夹名称或路径', 'aria-controls': `${this.id}-tree` },
    });
    this.search.addEventListener('input', () => {
      this.searchCollapsed.clear();
      this.renderTree();
    });
    this.search.addEventListener('keydown', (event) => {
      if (event.isComposing || this.busy) return;
      if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      const matches = this.visiblePaths.filter((path) => this.view.matches.has(path));
      const choices = matches.length ? matches : this.visiblePaths;
      const path = event.key === 'ArrowUp' ? choices.at(-1) : choices[0];
      if (path !== undefined) this.focusPath(path, true);
    });
    const bar = this.contentEl.createDiv({ cls: 'cr-ft-list-bar' });
    bar.createSpan({ text: '文件夹' });
    this.count = bar.createSpan({ cls: 'cr-ft-count', attr: { 'aria-live': 'polite' } });
    this.treeEl = this.contentEl.createDiv({
      cls: 'cr-ft-tree',
      attr: { id: `${this.id}-tree`, role: 'tree', 'aria-label': '选择目标文件夹' },
    });
    this.hint = this.contentEl.createDiv({ cls: 'cr-ft-hint' });
    this.error = this.contentEl.createDiv({ cls: 'cr-ft-error', attr: { role: 'alert' } });

    const footer = this.contentEl.createDiv({ cls: 'cr-ft-footer' });
    footer.createSpan({ cls: 'cr-ft-keys', text: '↑↓ 选择 · ←→ 展开 · Enter 确认' });
    const actions = footer.createDiv({ cls: 'cr-ft-actions' });
    actions.createEl('button', { text: '取消', attr: { type: 'button' } }).onclick = () => this.close();
    this.submitButton = actions.createEl('button', {
      cls: 'cr-ft-submit mod-cta',
      text: this.options.submitText,
      attr: { type: 'button' },
    });
    this.submitButton.onclick = () => void this.submit();
    this.contentEl.onkeydown = (event) => {
      if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        this.search.focus();
        this.search.select();
      }
    };

    this.refreshFolders(true);
    const changed = (file: TAbstractFile) => {
      if (file instanceof TFolder && this.opened) this.refreshFolders();
    };
    this.events.push(
      this.app.vault.on('create', changed),
      this.app.vault.on('delete', changed),
      this.app.vault.on('rename', changed),
    );
    this.search.focus();
    this.contentEl.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (this.opened && revision === this.revision) this.scrollToRow(this.focusedPath);
    });
  }

  onClose(): void {
    this.opened = false;
    ++this.revision;
    for (const event of this.events.splice(0)) this.app.vault.offref(event);
    this.contentEl.onkeydown = null;
    this.contentEl.empty();
    this.rows.clear();
    this.folders.clear();
    this.modalEl.removeAttribute('aria-busy');
  }

  private icon(parent: HTMLElement, name: string): HTMLElement {
    const el = parent.createSpan({ cls: 'cr-ft-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(el, name);
    return el;
  }

  private isAllowed(path: string): boolean {
    try {
      return !this.options.allowed || Boolean(this.options.allowed(path));
    } catch {
      return false;
    }
  }

  private current(reference: FolderReference): boolean {
    const { path, folder } = reference;
    if (!safeFolder(path)) return false;
    if (!path) return folder === this.app.vault.getRoot() && folder.isRoot();
    return this.app.vault.getAbstractFileByPath(path) === folder && folder.path === path && !folder.isRoot();
  }

  private exists(choice: FolderChoice): boolean {
    return choice.lineage.every(
      (reference, index) =>
        this.current(reference) && (!index || reference.folder.parent === choice.lineage[index - 1].folder),
    );
  }

  private capture(path: string): FolderChoice | undefined {
    if (!safeFolder(path) || !this.tree.has(path)) return;
    const lineage: FolderReference[] = [];
    for (const ancestor of folderLineage(path)) {
      const folder = this.folders.get(ancestor);
      if (!folder) return;
      lineage.push(Object.freeze({ path: ancestor, folder }));
    }
    const choice = Object.freeze({ path, lineage: Object.freeze(lineage) });
    return this.exists(choice) ? choice : undefined;
  }

  private refreshFolders(initial = false): void {
    const folders = new Map<string, TFolder>([['', this.app.vault.getRoot()]]);
    const configDir = this.app.vault.configDir;
    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (
        file instanceof TFolder &&
        !file.isRoot() &&
        safeFolder(file.path) &&
        (!configDir || (file.path !== configDir && !file.path.startsWith(configDir + '/')))
      )
        folders.set(file.path, file);
    }
    this.tree = buildFolderTree(folders.keys());
    this.folders = new Map([...folders].filter(([path]) => this.tree.has(path)));
    this.allowedPaths = new Set([...this.tree.keys()].filter((path) => this.isAllowed(path)));
    if (initial) {
      this.selection = this.capture(this.options.initial);
      this.focusedPath = this.selection?.path ?? '';
      for (const path of folderLineage(this.focusedPath)) this.expanded.add(path);
      if (!this.selection) this.error.setText('原文件夹已不存在或路径不可用，请重新选择。');
    } else if (this.selection && !this.exists(this.selection)) {
      this.selection = undefined;
      this.error.setText('所选文件夹已被删除、移动或替换，请重新选择。');
    }
    this.renderTree();
    this.renderBreadcrumb();
  }

  private renderTree(): void {
    const restoreFocus = this.treeEl.contains(this.contentEl.ownerDocument.activeElement);
    this.view = filterFolders(this.tree, this.search.value, {
      allowed: this.options.allowed ? (path) => this.allowedPaths.has(path) : undefined,
    });
    this.treeEl.empty();
    this.rows.clear();
    this.visiblePaths = [];
    const render = (path: string, parent: HTMLElement, depth: number, position: number, size: number) => {
      const node = this.tree.get(path)!;
      const children = node.children.filter((child) => this.view.visible.has(child));
      const expanded = this.isExpanded(path);
      const item = parent.createDiv({
        cls: 'cr-ft-item',
        attr: {
          role: 'treeitem',
          'aria-level': String(depth + 1),
          'aria-posinset': String(position),
          'aria-setsize': String(size),
          'aria-label': path || '库根目录',
          tabindex: '-1',
        },
      });
      item.dataset.path = path;
      if (children.length) item.setAttribute('aria-expanded', String(expanded));
      const row = item.createDiv({ cls: 'cr-ft-row', attr: { title: path || '库根目录' } });
      row.style.setProperty('--cr-ft-depth', String(depth));
      if (children.length) {
        const toggle = row.createEl('button', {
          cls: 'cr-ft-toggle',
          attr: {
            type: 'button',
            tabindex: '-1',
            'aria-label': `${expanded ? '收起' : '展开'} ${node.name}`,
          },
        });
        toggle.disabled = this.busy;
        this.icon(toggle, 'chevron-right');
        toggle.onclick = (event) => {
          event.stopPropagation();
          this.toggle(path);
        };
      } else {
        row.createSpan({ cls: 'cr-ft-spacer', attr: { 'aria-hidden': 'true' } });
      }
      this.icon(row, !path ? 'vault' : expanded && children.length ? 'folder-open' : 'folder');
      row.createSpan({ cls: 'cr-ft-label', text: node.name });
      const badge = row.createSpan({ cls: 'cr-ft-badge' });
      if (path === this.options.disabledPath) badge.setText('当前位置');
      else if (!this.allowedPaths.has(path)) badge.setText(children.length ? '展开查看' : '不可选择');
      this.icon(row, 'check').addClass('cr-ft-check');
      this.rows.set(path, item);
      this.visiblePaths.push(path);
      row.onclick = () => {
        if (!this.busy) this.focusPath(path, true);
      };
      row.ondblclick = () => {
        if (!this.busy && children.length) this.toggle(path);
      };
      item.addEventListener('focus', () => {
        this.focusedPath = path;
        this.updateTabStop();
      });
      item.addEventListener('keydown', (event) => this.treeKey(event, path, children));
      if (children.length && expanded) {
        const group = item.createDiv({ cls: 'cr-ft-group', attr: { role: 'group' } });
        children.forEach((child, index) => render(child, group, depth + 1, index + 1, children.length));
      }
    };
    if (this.view.visible.has('')) render('', this.treeEl, 0, 1, 1);
    if (!this.visiblePaths.length) {
      const empty = this.treeEl.createDiv({ cls: 'cr-ft-empty' });
      this.icon(empty, 'folder-search');
      empty.createDiv({ text: '没有匹配的文件夹' });
      empty.createDiv({ cls: 'cr-ft-empty-help', text: '试试更短的名称，或搜索上级目录。' });
    }
    if (!this.rows.has(this.focusedPath)) {
      this.focusedPath =
        this.visiblePaths.find((path) => this.view.matches.has(path)) ?? this.visiblePaths[0] ?? '';
    }
    this.count.setText(
      this.view.searching
        ? `${this.view.matches.size} 个匹配项`
        : this.options.allowed
          ? `${this.allowedPaths.size} 个可选位置`
          : `${Math.max(0, this.tree.size - 1)} 个文件夹`,
    );
    this.updateSelection();
    this.updateTabStop();
    if (restoreFocus) this.focusPath(this.focusedPath, false);
  }

  private isExpanded(path: string): boolean {
    return this.view.searching
      ? this.view.expanded.has(path) && !this.searchCollapsed.has(path)
      : this.expanded.has(path);
  }

  private toggle(path: string): void {
    if (this.busy) return;
    const expanded = this.isExpanded(path);
    const set = this.view.searching ? this.searchCollapsed : this.expanded;
    if (this.view.searching ? expanded : !expanded) set.add(path);
    else set.delete(path);
    this.focusedPath = path;
    this.renderTree();
    this.focusPath(path, false);
  }

  private focusPath(path: string, select: boolean): void {
    const item = this.rows.get(path);
    if (!item) return;
    this.focusedPath = path;
    if (select && !this.busy) {
      this.selection = this.capture(path);
      this.error.empty();
      this.renderBreadcrumb();
      this.updateSelection();
    }
    this.updateTabStop();
    item.focus({ preventScroll: true });
    this.scrollToRow(path);
  }

  private scrollToRow(path: string): void {
    this.rows.get(path)?.firstElementChild?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  private updateTabStop(): void {
    for (const [path, item] of this.rows) item.tabIndex = path === this.focusedPath ? 0 : -1;
  }

  private treeKey(event: KeyboardEvent, path: string, children: readonly string[]): void {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' ', '/'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.busy) return;
    const index = this.visiblePaths.indexOf(path);
    if (event.key === '/') this.search.focus();
    else if (event.key === 'ArrowDown') this.focusPath(this.visiblePaths[index + 1] ?? path, true);
    else if (event.key === 'ArrowUp') this.focusPath(this.visiblePaths[index - 1] ?? path, true);
    else if (event.key === 'Home') this.focusPath(this.visiblePaths[0], true);
    else if (event.key === 'End') this.focusPath(this.visiblePaths.at(-1)!, true);
    else if (event.key === 'ArrowRight' && children.length) {
      if (this.isExpanded(path)) this.focusPath(children[0], true);
      else this.toggle(path);
    } else if (event.key === 'ArrowLeft') {
      if (children.length && this.isExpanded(path)) this.toggle(path);
      else {
        const parent = this.tree.get(path)?.parent;
        if (parent !== null && parent !== undefined) this.focusPath(parent, true);
      }
    } else if (event.key === ' ' || event.key === 'Enter') {
      this.focusPath(path, true);
      if (event.key === 'Enter') void this.submit();
    }
  }

  private renderBreadcrumb(): void {
    this.breadcrumb.empty();
    if (!this.selection) {
      this.breadcrumb.createSpan({ cls: 'cr-ft-unselected', text: '请选择文件夹' });
      return;
    }
    for (const [index, path] of folderLineage(this.selection.path).entries()) {
      if (index) this.icon(this.breadcrumb, 'chevron-right');
      const button = this.breadcrumb.createEl('button', {
        cls: 'cr-ft-crumb',
        text: path ? path.slice(path.lastIndexOf('/') + 1) : '库根目录',
        attr: { type: 'button', title: path || '库根目录' },
      });
      button.disabled = this.busy;
      if (path === this.selection.path) button.setAttribute('aria-current', 'location');
      button.onclick = () => {
        if (this.busy) return;
        this.search.value = '';
        this.searchCollapsed.clear();
        for (const ancestor of folderLineage(path)) this.expanded.add(ancestor);
        this.focusedPath = path;
        this.renderTree();
        this.focusPath(path, true);
      };
    }
  }

  private updateSelection(): void {
    const choice = this.selection;
    const exists = Boolean(choice && this.exists(choice));
    for (const [path, item] of this.rows) {
      item.setAttribute('aria-selected', String(exists && choice?.path === path));
      item.setAttribute(
        'aria-disabled',
        String(this.busy || !this.allowedPaths.has(path) || path === this.options.disabledPath),
      );
    }
    const same = Boolean(choice && choice.path === this.options.disabledPath);
    const allowed = choice ? this.isAllowed(choice.path) : false;
    this.submitButton.disabled = this.busy || !exists || same || !allowed;
    this.submitButton.setText(this.busy ? '正在处理…' : this.options.submitText);
    this.search.disabled = this.busy;
    this.modalEl.setAttribute('aria-busy', String(this.busy));
    this.hint.setText(
      this.busy
        ? '正在处理所选位置…'
        : same
          ? '这是笔记当前所在的文件夹，请选择其他位置。'
          : exists && !allowed
            ? '此目录仅用于导航，请展开并选择可用的子文件夹。'
            : this.options.allowed && !this.allowedPaths.size
              ? '目前没有可用的目标文件夹。'
              : this.options.allowed
                ? '请选择可用文件夹；上级目录可展开查看。'
                : '可选择库根目录；搜索会保留匹配文件夹的上级目录。',
    );
  }

  private async submit(): Promise<void> {
    if (this.busy || !this.opened) return;
    const choice = this.selection;
    if (!choice || !this.exists(choice)) {
      this.error.setText('所选文件夹已不存在或已改变，请重新选择。');
      this.refreshFolders();
      return;
    }
    if (choice.path === this.options.disabledPath) {
      this.error.setText('笔记已经在这个文件夹中，请选择其他位置。');
      return;
    }
    if (!this.isAllowed(choice.path)) {
      this.error.setText('此文件夹目前不能作为目标，请选择其他文件夹。');
      this.refreshFolders();
      return;
    }
    const revision = this.revision;
    this.busy = true;
    this.error.empty();
    this.renderBreadcrumb();
    this.updateSelection();
    try {
      await this.options.onChoose(choice.path);
      if (this.opened && revision === this.revision) this.close();
    } catch (error) {
      if (this.opened && revision === this.revision) {
        const message =
          typeof error === 'string'
            ? error
            : error && typeof error === 'object' && 'message' in error
              ? error.message
              : '';
        const detail = typeof message === 'string' ? message.trim().slice(0, 300) : '';
        this.error.setText(detail ? `操作未完成：${detail}` : '操作未完成，请重试或选择其他文件夹。');
      }
    } finally {
      if (this.opened && revision === this.revision) {
        this.busy = false;
        this.refreshFolders();
        if (this.submitButton.disabled) this.search.focus();
        else this.submitButton.focus();
      }
    }
  }
}
