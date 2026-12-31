import type { Workspace, WorkspaceLeaf } from 'obsidian';

export const VIEW = 'codex-reader-sidebar';

export function visible(leaf: WorkspaceLeaf) {
  const el = leaf.view.containerEl;
  return !leaf.isDeferred && el?.isConnected && el.getClientRects().length > 0;
}

function isChat(leaf: WorkspaceLeaf) {
  return leaf.isDeferred ? leaf.getViewState().type === VIEW : leaf.view.getViewType() === VIEW;
}

/** A right dock can have multiple tab groups, each with only one visible leaf.
 * Split the group once, then open other papers as tabs in the notes group. */
export class ReadingDock {
  private showing?: Promise<WorkspaceLeaf>;
  private noteGroups = new WeakSet<WorkspaceLeaf['parent']>();

  constructor(
    private w: Workspace,
    private alive: () => boolean,
  ) {}

  private chat() {
    const all = this.w.getLeavesOfType(VIEW);
    return all.find((l) => l.getRoot() === this.w.rightSplit) ?? all[0];
  }

  private split(anchor: WorkspaceLeaf, before: boolean) {
    const leaf = this.w.createLeafBySplit(anchor, 'horizontal', before);
    if (!leaf || leaf.parent === anchor.parent || leaf.getRoot() !== this.w.rightSplit) {
      if (leaf && leaf !== anchor && leaf.view.getViewType() === 'empty') leaf.detach();
      throw new Error('无法分开对话和笔记，请展开右侧栏后重试。');
    }
    return leaf;
  }

  rememberNote(leaf: WorkspaceLeaf) {
    this.noteGroups.add(leaf.parent);
  }

  newNote(sibling?: WorkspaceLeaf) {
    const w = this.w;
    const chat = this.chat();
    // The last note may have closed while the other tabs in its group remain.
    // Reuse that group, but never replace one of its existing leaves.
    const groups = new Map<WorkspaceLeaf['parent'], number>();
    w.iterateAllLeaves((leaf) => {
      if (leaf.getRoot() !== w.rightSplit || leaf.parent === chat?.parent) return;
      if (leaf.parent === sibling?.parent || this.noteGroups.has(leaf.parent))
        groups.set(leaf.parent, (groups.get(leaf.parent) ?? 0) + 1);
    });
    const group = sibling && groups.has(sibling.parent) ? sibling.parent : groups.keys().next().value;
    if (group) return w.createLeafInParent(group, groups.get(group)!);
    if (chat?.getRoot() === w.rightSplit) return this.split(chat, false);
    return w.getRightLeaf(false);
  }

  async show(note?: WorkspaceLeaf) {
    // The ribbon, selection menu and editor can all request the chat together.
    if (this.showing) {
      const current = await this.showing;
      if (!note || current.parent !== note.parent) return current;
    }
    const task = this.reveal(note);
    this.showing = task;
    try {
      return await task;
    } finally {
      if (this.showing === task) this.showing = undefined;
    }
  }

  private async reveal(note?: WorkspaceLeaf) {
    if (!this.alive()) throw new Error('已停止打开侧栏。');
    const w = this.w;
    const chat = this.chat();
    const anchor = note?.getRoot() === w.rightSplit ? note : undefined;
    // In older layouts the Markdown editor and Codex shared one group. Move
    // only our own view, leaving the real editor, undo history and caret intact.
    const previous = chat && anchor && chat.parent === anchor.parent ? chat : undefined;
    const current = previous ? undefined : chat;
    const leaf = current ?? (anchor ? this.split(anchor, true) : w.getRightLeaf(false));
    if (!leaf) throw new Error('无法打开右侧栏。');
    try {
      if (!current) await leaf.setViewState({ ...previous?.getViewState(), type: VIEW, active: false });
      if (w.rightSplit.collapsed || !visible(leaf)) await w.revealLeaf(leaf);
      if (!this.alive() || !isChat(leaf) || (anchor && leaf.parent === anchor.parent))
        throw new Error('侧栏已变化，请重新打开对话。');
      if (previous && isChat(previous)) previous.detach();
      if (anchor) this.rememberNote(anchor);
      return leaf;
    } catch (error) {
      if (!current && (isChat(leaf) || leaf.view.getViewType() === 'empty')) leaf.detach();
      throw error;
    }
  }
}
