import test from 'node:test';
import assert from 'node:assert/strict';
import type { App, MarkdownView, TFile, View, WorkspaceLeaf } from 'obsidian';
import { NoteEditor } from '../src/note-editor';
import { VIEW, visible } from '../src/reading-dock';
import { contextFor, inlinePageLink } from '../src/reading';
import { loadState } from '../src/notes';
import { SNAPSHOT_VIEW, snapshotDocument } from '../src/snapshot';

function fixture() {
  const file = { path: 'Research/Motion.md', basename: 'Motion', extension: 'md' } as TFile;
  const other = { path: 'Others/Other.md', basename: 'Other', extension: 'md' } as TFile;
  let loaded = file,
    alive = true,
    visible = true;
  const source = { file: 'file:/private/demo/storage/FAKE1234/Motion.pdf', page: 4 };
  const pdf = {
    getState: () => source,
    getViewType: () => 'pdf',
    containerEl: { isConnected: true, getClientRects: () => (visible ? [{}] : []) },
  } as unknown as View;
  const main = {},
    right = {};
  const pdfLeaf = { view: pdf, getRoot: () => main } as WorkspaceLeaf;
  Object.assign(pdf, { leaf: pdfLeaf });
  const ctx = contextFor(pdf)!;
  const data = loadState(null);
  const binding = (data.bindings[ctx.id] = { path: file.path, title: 'Motion' });
  const dest = { file, paperId: ctx.id, binding };
  const calls = {
    newSide: 0,
    open: 0,
    modes: 0,
    focus: 0,
    mutations: 0,
    detached: 0,
    splits: [] as boolean[],
    tabs: 0,
  };
  const leaves: WorkspaceLeaf[] = [];
  const showing = new Map<object, WorkspaceLeaf>();
  const rightGroup = {};
  const state = {
    focused: undefined as WorkspaceLeaf | undefined,
    revealed: undefined as WorkspaceLeaf | undefined,
  };
  function make(
    side: boolean,
    target: TFile | null,
    mode = 'source',
    deferred = false,
    group: object = side ? rightGroup : main,
  ) {
    let custom = '';
    let text = '# Title\n\nwriting here',
      cursor = { line: 0, ch: 3 };
    const ed = {
      lastLine: () => text.split('\n').length - 1,
      getLine: (line: number) => text.split('\n')[line],
      getValue: () => text,
      getCursor: () => cursor,
      posToOffset: (pos: { line: number; ch: number }) =>
        text
          .split('\n')
          .slice(0, pos.line)
          .reduce((i, l) => i + l.length + 1, 0) + pos.ch,
      offsetToPos: (n: number) => {
        const lines = text.slice(0, n).split('\n');
        return { line: lines.length - 1, ch: lines.at(-1)!.length };
      },
      setCursor: (pos: { line: number; ch: number }) => (cursor = pos),
      scrollIntoView: () => {},
      focus: () => calls.focus++,
      replaceRange: (s: string, pos: { line: number; ch: number }, end?: unknown) => {
        assert.equal(end, undefined);
        calls.mutations++;
        const i = ed.posToOffset(pos);
        text = text.slice(0, i) + s + text.slice(i);
      },
    };
    const view = {
      getViewType: () => custom || (target ? 'markdown' : 'empty'),
      containerEl: { isConnected: true, getClientRects: () => (showing.get(group) === leaf ? [{}] : []) },
      getMode: () => mode,
      get file() {
        return target;
      },
      editor: ed,
    } as unknown as MarkdownView;
    const leaf = {
      view,
      parent: group,
      isDeferred: deferred,
      getRoot: () => (side ? right : main),
      getViewState: () => ({
        type: view.getViewType(),
        state: { mode, file: target?.path, source: false },
        pinned: true,
      }),
      openFile: async (f: TFile, args: { state: { mode: string } }) => {
        calls.open++;
        assert.equal(target, null);
        target = f;
        mode = args.state.mode;
      },
      setViewState: async (st: {
        type: string;
        state: { file: string; mode: string; source: boolean };
        pinned: boolean;
      }) => {
        if (st.type === VIEW) {
          custom = st.type;
          return;
        }
        calls.modes++;
        assert.ok(st.pinned);
        assert.equal(st.state.file, file.path);
        assert.equal(st.state.source, false);
        mode = st.state.mode;
      },
      detach: () => {
        if (showing.get(group) === leaf) showing.delete(group);
        leaves.splice(leaves.indexOf(leaf), 1);
        calls.detached++;
      },
    } as unknown as WorkspaceLeaf;
    Object.assign(view, { leaf });
    leaves.push(leaf);
    return leaf;
  }
  const workspace = {
    rightSplit: right,
    rootSplit: main,
    getLeavesOfType: (type: string) =>
      type === 'pdf' ? [pdfLeaf] : leaves.filter((l) => l.view.getViewType() === type),
    iterateAllLeaves: (fn: (l: WorkspaceLeaf) => void) => leaves.forEach(fn),
    createLeafBySplit: (anchor: WorkspaceLeaf, direction: string, before: boolean) => {
      assert.equal(anchor.getRoot(), right);
      assert.equal(direction, 'horizontal');
      calls.splits.push(before);
      return make(true, null, 'source', false, {});
    },
    createLeafInParent: (group: object, index: number) => {
      assert.equal(index, leaves.filter((l) => l.parent === group).length);
      calls.tabs++;
      return make(true, null, 'source', false, group);
    },
    getRightLeaf: (split: boolean): WorkspaceLeaf | null => {
      assert.equal(split, false);
      calls.newSide++;
      return make(true, null);
    },
    setActiveLeaf: (l: WorkspaceLeaf) => {
      state.focused = l;
    },
    revealLeaf: async (l: WorkspaceLeaf) => {
      Object.assign(l, { isDeferred: false });
      showing.set(l.parent, l);
      state.revealed = l;
    },
  };
  const app = {
    workspace,
    vault: {
      getFileByPath: (path: string) => (path === loaded.path ? loaded : path === other.path ? other : null),
      getName: () => 'Test Vault',
    },
  } as unknown as App;
  return {
    file,
    other,
    ctx,
    data,
    dest,
    calls,
    make,
    workspace,
    source,
    state,
    pdfLeaf,
    app,
    editor: new NoteEditor(app, data, () => alive),
    hide: () => (visible = false),
    stop: () => (alive = false),
    replace: () => (loaded = { ...file } as TFile),
  };
}
const md = (leaf: WorkspaceLeaf) => leaf.view as MarkdownView;
test('a snapshot and its linked side editor stay paired after restoring the layout and inserting a paragraph link', async () => {
  const x = fixture();
  const snap = snapshotDocument(
    'CLIP1234',
    { paper: { key: 'ITEM1234', title: 'Demo', author: 'A', year: '2026' } },
    {
      kind: 'article',
      title: 'Demo',
      blocks: [
        { kind: 'p', text: 'First' },
        { kind: 'p', text: 'Second' },
      ],
    },
  );
  Object.assign(x.pdfLeaf.view, { getViewType: () => SNAPSHOT_VIEW, snapshotDoc: snap });
  const original = x.workspace.getLeavesOfType;
  x.workspace.getLeavesOfType = (type) =>
    type === SNAPSHOT_VIEW ? [x.pdfLeaf] : type === 'pdf' ? [] : original(type);
  const ctx = contextFor(x.pdfLeaf.view)!;
  const binding = (x.data.bindings[ctx.id] = { path: x.file.path, title: ctx.title });
  const view = md(await x.editor.open(ctx, { file: x.file, paperId: ctx.id, binding }));
  const editor = new NoteEditor(x.app, x.data, () => true);
  assert.deepEqual(editor.restore(), [view]);
  assert.equal(editor.context(view)?.id, ctx.id);
  const old = editor.page(view)!;
  snap.paper.page = 2;
  assert.throws(() => editor.insertPage(view, x.file, old.link), /变化/);
  const second = editor.page(view)!;
  assert.equal(second.link, '[第 2 段](obsidian://codex-reader?vault=Test+Vault&snapshot=CLIP1234&block=2)');
  editor.insertPage(view, x.file, second.link);
  assert.ok(view.editor.getValue().endsWith(second.link));
  assert.equal(x.calls.mutations, 1);
});
test('a paper, chat and editable note stay visible together in two native sidebar groups', async () => {
  const x = fixture();
  const chat = await x.editor.showChat();
  const note = await x.editor.open(x.ctx, x.dest);
  assert.notEqual(chat.parent, note.parent);
  assert.deepEqual(x.calls.splits, [false]);
  assert.ok(visible(chat) && visible(note) && visible(x.pdfLeaf));
  const cursor = { line: 2, ch: 4 };
  md(note).editor.setCursor(cursor);
  assert.equal(await x.editor.showChat(), chat);
  assert.equal(await x.editor.open(x.ctx, x.dest), note);
  assert.deepEqual(md(note).editor.getCursor(), cursor);
  assert.ok(visible(chat) && visible(note) && visible(x.pdfLeaf));
  assert.deepEqual(x.calls.splits, [false]);
  assert.equal(x.calls.mutations, 0);
});
test('legacy shared tabs move only Codex above the existing live editor', async () => {
  const x = fixture();
  const old = await x.editor.showChat();
  const note = x.make(true, x.file);
  const other = x.make(true, x.other);
  await x.workspace.revealLeaf(note);
  const live = md(note).editor;
  live.setCursor({ line: 0, ch: 6 });
  assert.equal(old.parent, note.parent);
  assert.equal(await x.editor.open(x.ctx, x.dest), note);
  const chats = x.workspace.getLeavesOfType(VIEW);
  assert.equal(chats.length, 1);
  assert.notEqual(chats[0], old);
  assert.ok(visible(chats[0]) && visible(note));
  assert.equal(md(note).editor, live);
  assert.deepEqual(live.getCursor(), { line: 0, ch: 6 });
  assert.deepEqual(x.workspace.getLeavesOfType('markdown'), [note, other]);
  assert.deepEqual(x.calls.splits, [true]);
  assert.equal(x.calls.detached, 1);
  assert.equal(x.calls.open, 0);
  assert.equal(x.calls.mutations, 0);
});
test('opening a second paper creates a tab in the note group and preserves both editors', async () => {
  const x = fixture();
  const chat = await x.editor.showChat();
  const a = await x.editor.open(x.ctx, x.dest);
  const first = x.source.file;
  const pos = { line: 1, ch: 0 };
  md(a).editor.setCursor(pos);
  x.source.file = 'file:/private/demo/storage/ABCD5678/Other.pdf';
  const ctx = contextFor(x.pdfLeaf.view)!;
  const binding = (x.data.bindings[ctx.id] = { path: x.other.path, title: 'Other' });
  const b = await x.editor.open(ctx, { file: x.other, binding, paperId: ctx.id });
  assert.notEqual(a, b);
  assert.equal(a.parent, b.parent);
  assert.equal(md(a).file, x.file);
  assert.equal(md(b).file, x.other);
  assert.ok(visible(chat) && visible(b) && !visible(a));
  x.source.file = first;
  assert.equal(await x.editor.open(x.ctx, x.dest), a);
  assert.ok(visible(chat) && visible(a) && !visible(b));
  assert.deepEqual(md(a).editor.getCursor(), pos);
  assert.deepEqual(x.calls.splits, [false]);
  assert.equal(x.calls.tabs, 1);
  assert.equal(x.calls.open, 2);
  assert.equal(x.calls.detached, 0);
});
test('reopening chat while writing or restoring a layout never hides the note', async () => {
  const x = fixture();
  const note = await x.editor.open(x.ctx, x.dest);
  x.workspace.getLeavesOfType(VIEW)[0].detach();
  const restored = new NoteEditor(x.app, x.data, () => true);
  assert.deepEqual(restored.restore(), [note.view]);
  assert.equal(restored.context(note.view)?.id, x.ctx.id);
  assert.equal(restored.page(md(note))?.number, 4);
  const [chat, same] = await Promise.all([restored.showChat(), restored.showChat()]);
  assert.equal(chat, same);
  assert.equal(x.workspace.getLeavesOfType(VIEW).length, 1);
  assert.ok(visible(chat) && visible(note) && visible(x.pdfLeaf));
  assert.equal(x.calls.open, 1);
  assert.equal(x.calls.mutations, 0);
  x.hide();
  assert.deepEqual(restored.restore(), []);
  assert.equal(restored.context(note.view)?.note, x.file);
});
test('failure to split does not close the original conversation or edit the note', async () => {
  const x = fixture();
  const old = await x.editor.showChat();
  const note = x.make(true, x.file);
  x.workspace.createLeafBySplit = () => x.make(true, null);
  await assert.rejects(x.editor.open(x.ctx, x.dest), /无法分开/);
  assert.deepEqual(x.workspace.getLeavesOfType(VIEW), [old]);
  assert.deepEqual(x.workspace.getLeavesOfType('markdown'), [note]);
  assert.equal(x.workspace.getLeavesOfType('empty').length, 0);
  assert.ok(visible(old));
  assert.equal(x.calls.mutations, 0);
});
test('closing and reopening a note reuses its dock group without replacing unrelated tabs', async () => {
  const x = fixture();
  const other = x.make(true, x.other);
  const first = await x.editor.open(x.ctx, x.dest);
  const chat = await x.editor.showChat();
  assert.equal(first.parent, other.parent);
  first.detach();
  await x.workspace.revealLeaf(other);
  const reopened = await x.editor.open(x.ctx, x.dest);
  assert.equal(reopened.parent, other.parent);
  assert.notEqual(reopened, first);
  assert.ok(visible(chat) && visible(reopened));
  assert.equal(md(other).file, x.other);
  assert.deepEqual(x.calls.splits, [true]);
  assert.equal(x.calls.tabs, 1);
});
test('a failed replacement chat leaves the old chat and the native editor available', async () => {
  const x = fixture();
  const old = await x.editor.showChat();
  const note = x.make(true, x.file);
  const create = x.workspace.createLeafBySplit;
  x.workspace.createLeafBySplit = (...args) => {
    const leaf = create(...args);
    leaf.setViewState = async () => {
      throw new Error('open failed');
    };
    return leaf;
  };
  await assert.rejects(x.editor.open(x.ctx, x.dest), /open failed/);
  assert.deepEqual(x.workspace.getLeavesOfType(VIEW), [old]);
  assert.deepEqual(x.workspace.getLeavesOfType('markdown'), [note]);
  assert.equal(x.workspace.getLeavesOfType('empty').length, 0);
  assert.equal(x.calls.mutations, 0);
});
test('after a restart the previous note group is still used if its last note closes', async () => {
  const x = fixture();
  const other = x.make(true, x.other);
  const first = await x.editor.open(x.ctx, x.dest);
  const chat = x.workspace.getLeavesOfType(VIEW)[0];
  const restored = new NoteEditor(x.app, x.data, () => true);
  restored.restore();
  first.detach();
  await x.workspace.revealLeaf(other);
  const next = await restored.open(x.ctx, x.dest);
  assert.equal(next.parent, other.parent);
  assert.ok(visible(next) && visible(chat));
  assert.equal(x.calls.splits.length, 1);
});
test('a collapsed sidebar with a deferred paper note opens the chat in another group', async () => {
  const x = fixture();
  const note = x.make(true, x.file, 'source', true);
  Object.assign(x.workspace.rightSplit, { collapsed: true });
  const chat = await x.editor.showChat();
  assert.notEqual(chat.parent, note.parent);
  assert.equal(note.isDeferred, true);
  assert.equal(x.calls.open, 0);
  assert.equal(x.calls.mutations, 0);
  assert.deepEqual(x.calls.splits, [true]);
});
test('a tab repurposed while the chat loads is never overwritten', async () => {
  const x = fixture();
  const changed = x.make(true, x.other);
  x.workspace.getRightLeaf = () => changed;
  await assert.rejects(x.editor.open(x.ctx, x.dest), /笔记标签已更换/);
  assert.equal(x.calls.open, 0);
  assert.equal(x.calls.detached, 0);
  assert.equal(md(changed).file, x.other);
});
test('note action opens the matching native Markdown editor alongside the PDF and never mutates it', async () => {
  const x = fixture(),
    hiddenMain = x.make(false, x.file),
    unrelated = x.make(true, x.other);
  const l = await x.editor.open(x.ctx, x.dest);
  assert.notEqual(l, hiddenMain);
  assert.notEqual(l, unrelated);
  assert.equal(x.state.focused, l);
  assert.equal(x.state.revealed, l);
  assert.equal(md(l).file, x.file);
  assert.equal(md(l).getMode(), 'source');
  assert.equal(md(unrelated).file, x.other);
  assert.deepEqual(md(l).editor.getCursor(), { line: 2, ch: 12 });
  assert.equal(x.editor.context(l.view)?.id, x.ctx.id);
  assert.equal(x.calls.open, 1);
  assert.equal(x.calls.mutations, 0);
  assert.equal(x.calls.newSide, 1);
  assert.equal(x.calls.focus, 1);
});
test('repeat click preserves the cursor and rapid double click opens one pane only', async () => {
  const x = fixture();
  const [one, two] = await Promise.all([x.editor.open(x.ctx, x.dest), x.editor.open(x.ctx, x.dest)]);
  assert.equal(one, two);
  md(one).editor.setCursor({ line: 2, ch: 5 });
  const again = await x.editor.open(x.ctx, x.dest);
  assert.equal(again, one);
  assert.equal(x.calls.newSide, 1);
  assert.equal(x.calls.open, 1);
  assert.deepEqual(md(again).editor.getCursor(), { line: 2, ch: 5 });
  assert.equal(x.calls.mutations, 0);
});
test('a deferred or reading-mode sidebar tab is revealed and switched to edit without reopening its file', async () => {
  const x = fixture(),
    prior = x.make(true, x.file, 'preview', true);
  assert.equal(await x.editor.open(x.ctx, x.dest), prior);
  assert.equal(x.calls.newSide, 0);
  assert.equal(x.calls.modes, 1);
  assert.equal(x.calls.open, 0);
  assert.equal(md(prior).getMode(), 'source');
  assert.equal(x.calls.mutations, 0);
});
test('current Markdown note is edited in place without creating a second view', async () => {
  const x = fixture(),
    main = x.make(false, x.file, 'preview');
  const l = await x.editor.open(contextFor(main.view)!, { file: x.file });
  assert.equal(l, main);
  assert.equal(x.calls.newSide, 0);
  assert.equal(x.calls.open, 0);
  assert.equal(x.calls.focus, 1);
  assert.equal(md(main).getMode(), 'source');
  assert.equal(x.editor.page(md(l)), undefined);
});
test('a note loses the paper context when that PDF closes, is replaced or unlinked', async () => {
  for (const condition of ['hidden', 'changed', 'detached', 'unbound']) {
    const x = fixture(),
      l = await x.editor.open(x.ctx, x.dest);
    if (condition === 'hidden') x.hide();
    if (condition === 'changed') x.source.file = 'new.pdf';
    if (condition === 'detached') Object.assign(x.pdfLeaf.view.containerEl, { isConnected: false });
    if (condition === 'unbound') delete x.data.bindings[x.ctx.id];
    assert.equal(x.editor.context(l.view)?.note, x.file);
    assert.equal(x.editor.page(md(l)), undefined);
  }
});
test('a replacement, wrong binding or closed plugin cannot focus an unrelated editor', async () => {
  for (const condition of ['changed', 'deleted', 'unloaded', 'rebound']) {
    const x = fixture(),
      leaf = x.make(true, x.file);
    x.workspace.revealLeaf = async () => {
      if (condition === 'changed') x.source.file = 'Other.pdf';
      if (condition === 'deleted') x.replace();
      if (condition === 'unloaded') x.stop();
      if (condition === 'rebound') x.data.bindings[x.ctx.id] = { ...x.dest.binding };
    };
    await assert.rejects(x.editor.open(x.ctx, x.dest));
    assert.equal(x.calls.focus, 0);
    assert.equal(x.calls.mutations, 0);
    assert.equal(x.editor.context(leaf.view)?.note, x.file);
  }
});
test('failed creation of an editor never falls back to replacing the PDF or another tab', async () => {
  const x = fixture();
  x.workspace.getRightLeaf = () => null;
  await assert.rejects(x.editor.open(x.ctx, x.dest), /右侧栏/);
  assert.equal(x.calls.open, 0);
  assert.equal(x.calls.mutations, 0);
  const bad = x.make(true, null);
  x.workspace.getRightLeaf = () => bad;
  bad.openFile = async () => {
    throw new Error('native error');
  };
  await assert.rejects(x.editor.open(x.ctx, x.dest), /native error/);
  assert.equal(x.calls.detached, 1);
});
test('page link is a separate explicit insertion at the cursor, without replacing surrounding Markdown', async () => {
  const x = fixture(),
    view = md(await x.editor.open(x.ctx, x.dest));
  const page = x.editor.page(view)!;
  assert.equal(page.number, 4);
  assert.equal(page.link, '[第 4 页](obsidian://codex-reader?vault=Test+Vault&item=FAKE1234&page=4)');
  view.editor.setCursor({ line: 2, ch: 7 });
  x.editor.insertPage(view, x.file, page.link);
  assert.equal(view.editor.getValue(), '# Title\n\nwriting' + page.link + ' here');
  assert.equal(view.editor.getCursor().ch, 7 + page.link.length);
  assert.equal(x.calls.mutations, 1);
});
test('page number, binding and file identity are rechecked at the moment of insertion', async () => {
  for (const what of ['page', 'binding', 'file', 'source', 'closed']) {
    const x = fixture(),
      view = md(await x.editor.open(x.ctx, x.dest)),
      page = x.editor.page(view)!;
    if (what === 'page') x.source.page++;
    if (what === 'binding') delete x.data.bindings[x.ctx.id];
    if (what === 'file') x.replace();
    if (what === 'source') x.source.file = 'New.pdf';
    if (what === 'closed') x.stop();
    assert.throws(() => x.editor.insertPage(view, x.file, page.link), /已变化/);
    assert.equal(x.calls.mutations, 0);
  }
});
test('vault files can use a wikilink, and bare external paths cannot leak into a page link', () => {
  const x = fixture();
  const paper = { id: 'vault:Lab/Paper.pdf', path: 'Lab/Paper.pdf', title: 'Paper', page: 3, pages: 20 };
  assert.equal(inlinePageLink(x.app, paper), '[[Lab/Paper.pdf#page=3|Paper · 第 3 页]]');
  assert.equal(
    inlinePageLink(x.app, { ...paper, id: 'external:demo', path: '/private/Paper.pdf' }),
    undefined,
  );
});
