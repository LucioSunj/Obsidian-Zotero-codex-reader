import test from 'node:test';
import assert from 'node:assert/strict';
import type { App, View } from 'obsidian';
import { zotlitAttachment, zotlitNotes, zotlitPdfPath, indexedKey } from '../src/zotlit';
import { paperFromView, paperSource } from '../src/pdf';
import { openZoteroPdf } from '../src/zotero';

function mockZotlit() {
  const file = { extension: 'md', path: 'Literature/Shared note.md' };
  const absolutePath = '/Users/Researcher/External Files/Sample.pdf';
  const itemKey = 'ABCDEXY1g37';
  const key = '8ABCDEXYg37';
  const response = { kind: 'resolved', attachmentKey: key, itemKey, openable: true, absolutePath };
  const opened: unknown[] = [];
  const plugin = {
    bridge: { runSync: (x: unknown) => x },
    attachmentResolver: {
      resolve: (path: string) => (path === absolutePath ? response : { kind: 'pending' }),
      lookup: (q: string) => (q === key ? response : { kind: 'unresolved' }),
    },
    noteIndex: {
      getNotesByItemKey: (k: string) =>
        k === itemKey ? [file, { path: 'invalid.md', extension: 'md' }] : [],
    },
  };
  const app = {
    plugins: { plugins: { zotlit: { services: plugin } } },
    vault: {
      getFileByPath: (p: string) =>
        p === file.path ? file : p === 'file:' + absolutePath ? { path: p, extension: 'pdf' } : null,
    },
    workspace: {
      iterateAllLeaves: () => {},
      getLeaf: () => ({
        openFile: async (...args: unknown[]) => {
          opened.push(args);
        },
      }),
    },
  } as unknown as App;
  return { app, file, itemKey, key, absolutePath, plugin, opened };
}
test('shared and linked PDFs use the scoped attachment identity and native group page link', () => {
  const { app, key, itemKey, absolutePath } = mockZotlit();
  const view = {
    app,
    getViewType: () => 'pdf',
    getState: () => ({ file: 'file:' + absolutePath, page: 4 }),
  } as unknown as View;
  assert.deepEqual(zotlitAttachment(app, absolutePath), { key, itemKey });
  const paper = paperFromView(view)!;
  assert.equal(paper.id, 'zotero:' + key);
  assert.equal(paper.itemKey, itemKey);
  assert.equal(paperSource(paper), '[Sample · 第 4 页](zotero://open-pdf/groups/37/items/8ABCDEXY?page=4)');
  assert.equal(zotlitPdfPath(app, key), absolutePath);
  assert.ok(!paperSource(paper).includes('/Users/'));
});
test('choose only notes still present in this vault, degrade safely when the service is absent', () => {
  const { app, file, itemKey, key, absolutePath, plugin } = mockZotlit();
  assert.deepEqual(zotlitNotes(app, itemKey), [file]);
  assert.equal(zotlitAttachment(app, '/unused'), undefined);
  assert.deepEqual(zotlitNotes({} as App, itemKey), []);
  plugin.bridge.runSync = () => {
    throw new Error('version changed');
  };
  assert.equal(zotlitAttachment(app, absolutePath), undefined);
  assert.deepEqual(zotlitNotes(app, itemKey), []);
  assert.equal(zotlitPdfPath(app, key), undefined);
  for (const bad of ['ABCD1234g0', 'BAD', '../x', '12345678@', '12345678g12/../../foo', 'zotero://select'])
    assert.equal(indexedKey(bad), false);
});
test('an indexed ZotLit PDF opens locally with an anchored page and needs no Zotero HTTP server', async () => {
  const { app, key, absolutePath, opened } = mockZotlit();
  await openZoteroPdf(app, key, 7);
  assert.deepEqual(opened, [
    [
      { path: 'file:' + absolutePath, extension: 'pdf' },
      { active: true, eState: { subpath: '#page=7&zt-attachment=' + key } },
    ],
  ]);
});
