import test from 'node:test';
import assert from 'node:assert/strict';
import type { App, TFile } from 'obsidian';
import { Notes, loadState, validNote, appendPart, changeBindings, readNote, suggestName } from '../src/notes';
import { createPaperNote } from '../src/paper-files';

function fixture() {
  let content = 'original';
  let file = { path: 'Research/Lab.md', extension: 'md' } as TFile;
  const app = {
    vault: {
      getFileByPath: (path: string) => (file.path === path ? file : null),
      getAbstractFileByPath: (path: string) => (file.path === path ? file : null),
      getFolderByPath: (path: string) => (path === 'Research' ? { path } : null),
      process: async (_: TFile, fn: (x: string) => string) => {
        content = fn(content);
        return content;
      },
      cachedRead: () => Promise.resolve(content),
    },
    workspace: { getLeavesOfType: () => [] },
  } as unknown as App;
  const data = loadState(null),
    paperId = 'zotero:ABCDE123';
  data.bindings[paperId] = { path: file.path, title: 'Example' };
  return {
    app,
    data,
    paperId,
    file,
    store: new Notes(app, data),
    current: () => content,
    replaceFile: () => {
      file = { ...file } as TFile;
    },
    alter: (t: string) => {
      content = t;
    },
  };
}

test('an ordinary write is append-only and reversible', async () => {
  const f = fixture(),
    dest = f.store.destination(f.paperId)!;
  const receipt = await f.store.append(dest, 'New paragraph.\n$\\theta$');
  assert.equal(f.current(), 'original\n\nNew paragraph.\n$\\theta$\n');
  await f.store.undo(receipt);
  assert.equal(f.current(), 'original');
  await assert.rejects(() => f.store.undo(receipt), /撤销/);
});
test('a later edit prevents undo from overwriting someone else’s work', async () => {
  const f = fixture();
  const receipt = await f.store.append({ file: f.file }, 'generated');
  f.alter(f.current() + 'another line');
  await assert.rejects(() => f.store.undo(receipt), /改动/);
  assert.equal(f.current(), 'original\n\ngenerated\nanother line');
});
test('pending responses cannot follow a replaced binding, deleted file or reused path', async () => {
  const f = fixture(),
    dest = f.store.destination(f.paperId)!;
  f.data.bindings[f.paperId] = { ...f.data.bindings[f.paperId] };
  await assert.rejects(() => f.store.append(dest, 'wrong'), /关联已更改/);
  delete f.data.bindings[f.paperId];
  await assert.rejects(() => f.store.append(dest, 'wrong'), /关联已更改/);
  f.replaceFile();
  await assert.rejects(() => f.store.append({ file: f.file }, 'wrong'), /替换/);
  assert.equal(f.current(), 'original');
});
test('a real user rename follows the same logical note and removes stale folder entries', async () => {
  const f = fixture(),
    dest = f.store.destination(f.paperId)!;
  f.data.bindings['vault:Research/Paper.pdf'] = { path: 'Research/Lab.md', title: 'Title' };
  f.file.path = 'New/Lab.md';
  assert.ok(changeBindings(f.data, 'Research', 'New'));
  assert.equal(f.data.bindings['vault:New/Paper.pdf'].path, 'New/Lab.md');
  await f.store.append(dest, 'after rename');
  assert.ok(f.current().endsWith('after rename\n'));
  changeBindings(f.data, 'New/Lab.md');
  assert.equal(Object.keys(f.data.bindings).length, 0);
});
test('open editors use current unsaved text and append at the end, preserving prior edits', async () => {
  const f = fixture();
  let live = 'original\n\nUser draft';
  const view = {
    file: f.file,
    getMode: () => 'source',
    editor: {
      getValue: () => live,
      offsetToPos: (offset: number) => offset,
      replaceRange: (value: string, start: number, end: number) => {
        live = live.slice(0, start) + value + live.slice(end);
      },
    },
    save: async () => f.alter(live),
  };
  f.app.workspace.getLeavesOfType = () => [{ view }] as never;
  assert.equal(await readNote(f.app, f.file), live);
  await f.store.append({ file: f.file }, 'Generated');
  assert.equal(f.current(), 'original\n\nUser draft\n\nGenerated\n');
  await f.store.undo();
  assert.equal(f.current(), 'original\n\nUser draft');
});
test('chat reads and appends to the visible editor when a background tab also has the file', async () => {
  const f = fixture();
  const make = (text: string, visible: boolean) => {
    const leaf = {};
    return {
      view: {
        file: f.file,
        leaf,
        getMode: () => 'source',
        containerEl: { getClientRects: () => (visible ? [{}] : []) },
        editor: {
          getValue: () => text,
          offsetToPos: (pos: number) => pos,
          replaceRange: (insert: string, from: number, to: number) => {
            text = text.slice(0, from) + insert + text.slice(to);
          },
        },
        save: async () => f.alter(text),
      },
    };
  };
  const hidden = make('old', false),
    live = make('my latest draft', true);
  f.app.workspace.getLeavesOfType = () => [hidden, live] as never;
  assert.equal(await readNote(f.app, f.file), 'my latest draft');
  await f.store.append({ file: f.file }, 'reply');
  assert.equal(live.view.editor.getValue(), 'my latest draft\n\nreply\n');
  assert.equal(hidden.view.editor.getValue(), 'old');
  await f.store.undo();
  assert.equal(live.view.editor.getValue(), 'my latest draft');
});
test('line endings, links and invalid paths', async () => {
  assert.equal(appendPart('a\r\n', 'b\nc'), '\r\nb\r\nc\r\n');
  assert.equal(appendPart('a\n\n', 'b'), 'b\n');
  assert.equal(appendPart('', 'b'), 'b\n');
  for (const bad of [
    'file:/tmp/n.md',
    '../root.md',
    'notes/../hidden.md',
    '/etc/f.md',
    'foo/.bar/test.md',
    'n.txt',
    'folder\\.x.md',
    'x.md/a.docx',
  ])
    assert.ok(!validNote(bad), bad);
  assert.ok(validNote('文献/短期记忆.md'));
  const f = fixture();
  assert.throws(() => createPaperNote(f.app, 'Research', 'Lab.md', 'foo'), /同名/);
  assert.throws(() => createPaperNote(f.app, '..', 'bad', 'foo'), /有效/);
  assert.equal(suggestName('a:b/c # title?'), 'a b c title');
  assert.ok(suggestName('title '.repeat(40)).endsWith('title'));
  assert.ok(Buffer.byteLength(suggestName('中文🦋'.repeat(50))) <= 220);
});
test('persisted data is validated and contains only configured settings and bindings', () => {
  const f = fixture();
  const copy = loadState(JSON.parse(JSON.stringify(f.data)));
  assert.equal(copy.bindings[f.paperId].path, f.file.path);
  const invalid = loadState({
    settings: { search: 'unknown', translation: 'yes' },
    bindings: { 'vault:test.pdf': { path: '../test.md', title: 'bad' } },
  } as never);
  assert.equal(invalid.settings.search, 'auto');
  assert.equal(invalid.settings.translation, true);
  assert.deepEqual(Object.keys(invalid.bindings), []);
});
