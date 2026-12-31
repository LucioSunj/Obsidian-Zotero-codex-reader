import test from 'node:test';
import assert from 'node:assert/strict';
import type { MarkdownView, Workspace, WorkspaceLeaf } from 'obsidian';
import { PaneFolds, statusInset } from '../src/pane-folds';

function fixture() {
  const right = { collapsed: false };
  const doc = {
    activeElement: null as unknown,
    createElement() {
      const attrs = new Map<string, string>();
      return {
        attrs,
        ownerDocument: doc,
        textContent: '',
        parentElement: null as unknown,
        onclick: undefined as ((e: MouseEvent) => void) | undefined,
        click() {
          this.onclick?.({ preventDefault() {}, stopPropagation() {} } as MouseEvent);
        },
        focus() {
          doc.activeElement = this;
        },
        setAttribute(key: string, value: string) {
          attrs.set(key, value);
        },
        remove() {
          this.parentElement = null;
        },
      };
    },
  };
  type Button = ReturnType<typeof doc.createElement>;
  let groupCount = 2;
  const split = {
    ownerDocument: { querySelector: () => null },
    classList: { contains: (name: string) => name === 'mod-horizontal' },
    querySelectorAll: () => Array(groupCount),
  };
  function pane() {
    const controls: Button[] = [];
    const header = {
      ownerDocument: doc,
      querySelector: () => null,
      insertBefore(b: Button) {
        b.parentElement = header;
        controls.push(b);
      },
    };
    const classes = new Set<string>();
    const group = {
      parentElement: split,
      classList: {
        toggle: (n: string, on: boolean) => (on ? classes.add(n) : classes.delete(n)),
        remove: (n: string) => classes.delete(n),
      },
      querySelector: (s: string) => (s.endsWith('header-container') ? header : {}),
    };
    const node = { isConnected: true, style: { display: '' }, closest: () => group };
    const input = {};
    const containerEl = { closest: () => node, contains: (el: unknown) => el === input };
    let resizes = 0;
    const leaf = {
      getRoot: () => right,
      view: { containerEl },
      onResize: () => {
        resizes++;
      },
    } as unknown as WorkspaceLeaf;
    Object.assign(leaf.view, { leaf });
    return {
      node,
      leaf,
      input,
      folded: () => classes.has('cr-pane-folded'),
      resizes: () => resizes,
      buttons: () => controls.filter((b) => b.parentElement),
      button: () => controls.find((b) => b.parentElement)!,
    };
  }
  const chat = pane(),
    note = pane();
  const w = { rightSplit: right, getLeavesOfType: () => [chat.leaf] } as unknown as Workspace;
  const panes = new PaneFolds(w);
  const sync = () => panes.sync([note.leaf.view as MarkdownView]);
  sync();
  return {
    panes,
    chat,
    note,
    sync,
    doc,
    right,
    oneGroup: () => {
      groupCount = 1;
    },
  };
}

test('a folded bottom header clears the floating status bar, including fractional pixels', () => {
  const edge = { left: 300, right: 1030, bottom: 880 } as DOMRect;
  const bar = { left: 420, right: 1030, top: 842.5, bottom: 880, height: 37.5 } as DOMRect;
  assert.equal(statusInset(edge, bar), 38);
  assert.equal(statusInset({ ...edge, bottom: 840 } as DOMRect, bar), 0);
  assert.equal(statusInset({ ...edge, right: 400 } as DOMRect, bar), 0);
  assert.equal(statusInset(edge, { ...bar, height: 0 } as DOMRect), 0);
});
test('the two independent header buttons support all four states and native size refreshes', () => {
  const { chat, note, panes, sync } = fixture();
  assert.equal(chat.button().textContent, '收起对话');
  assert.equal(note.button().textContent, '收起笔记');
  chat.button().click();
  assert.equal(chat.button().textContent, '展开对话');
  assert.equal(chat.button().attrs.get('aria-expanded'), 'false');
  assert.ok(chat.folded() && !note.folded());
  assert.ok(note.resizes() > 0);
  note.button().click();
  sync();
  assert.ok(chat.folded() && note.folded());
  assert.equal(note.button().textContent, '展开笔记');
  panes.reveal('chat', chat.leaf);
  assert.ok(!chat.folded() && note.folded());
  assert.equal(chat.button().attrs.get('aria-expanded'), 'true');
  assert.ok(chat.resizes() > 0);
  panes.reveal('note', note.leaf);
  assert.ok(!chat.folded() && !note.folded());
  assert.equal(chat.buttons().length, 1);
  assert.equal(note.buttons().length, 1);
});
test('folding a focused editor moves keyboard focus out of the hidden buffer', () => {
  const { doc, chat, note, panes } = fixture();
  doc.activeElement = note.input;
  panes.toggle('chat');
  assert.equal(doc.activeElement, note.input);
  panes.toggle('note');
  assert.equal(doc.activeElement, note.button());
  panes.reveal('chat', note.leaf);
  assert.ok(chat.folded() && note.folded());
});
test('switching to another sidebar tab releases the folded group and preserves the other pane', () => {
  const { note, chat, sync, panes } = fixture();
  panes.toggle('note');
  panes.toggle('chat');
  note.node.style.display = 'none';
  sync();
  assert.equal(note.buttons().length, 0);
  assert.ok(!note.folded() && chat.folded());
  assert.ok(!panes.available('note'));
  note.node.style.display = '';
  sync();
  assert.equal(note.button().textContent, '收起笔记');
  assert.ok(!note.folded() && chat.folded());
  panes.destroy();
  assert.ok(!note.folded() && !chat.folded());
  assert.equal(note.buttons().length + chat.buttons().length, 0);
});
test('collapsing the entire sidebar preserves the individual states until the split is removed', () => {
  const { right, chat, note, oneGroup, sync, panes } = fixture();
  panes.toggle('chat');
  right.collapsed = true;
  sync();
  assert.ok(!panes.available('chat') && !panes.available('note'));
  right.collapsed = false;
  sync();
  assert.ok(chat.folded() && !note.folded());
  oneGroup();
  sync();
  assert.ok(!chat.folded() && !note.folded());
  assert.equal(chat.buttons().length + note.buttons().length, 0);
});
test('stale buttons cannot fold a tab moved or detached during a layout change', () => {
  const { chat, note, panes } = fixture();
  chat.node.isConnected = false;
  chat.button().click();
  assert.ok(!chat.folded() && !panes.available('chat'));
  assert.equal(note.buttons().length, 1);
  assert.ok(!note.folded());
});
