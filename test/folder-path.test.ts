import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFolderTree, filterFolders, folderLineage, safeFolder } from '../src/folder-path';

test('root and ordinary Unicode folder paths are accepted exactly', () => {
  for (const path of ['', 'Research', '论文/长期记忆', 'AI & Robot/Agent 2', 'A-B/2026_12']) {
    assert.equal(safeFolder(path), true, path);
  }
  assert.deepEqual(folderLineage('论文/长期记忆'), ['', '论文', '论文/长期记忆']);
  assert.deepEqual(folderLineage(''), ['']);
});

test('absolute, hidden, ambiguous and injected paths are rejected without normalization', () => {
  for (const path of [
    '/',
    '/Research',
    'Research/',
    'Research//Paper',
    '.',
    '..',
    '../Research',
    'Research/../Paper',
    'Research/./Paper',
    '.obsidian',
    'Research/.private',
    'Research/.git/objects',
    'node_modules',
    'Research/Node_Modules/pkg',
    '__MACOSX/x',
    '$RECYCLE.BIN/x',
    'System Volume Information/x',
    'C:/Research',
    'C:Research',
    'file:/Research',
    'Research\\Paper',
    '\\\\server\\folder',
    'Research\u0000/Paper',
    'Research\n/Paper',
    'Research/\u007fPaper',
    'Research/\u009fPaper',
    'Research/\u202ePaper',
    ' Research',
    'Research ',
    'Research/   ',
    'Research/Paper.',
    'Research/<script>',
  ]) {
    assert.equal(safeFolder(path), false, JSON.stringify(path));
    assert.deepEqual(folderLineage(path), [], path);
  }
  assert.equal(safeFolder(null as never), false);
});

test('tree uses only existing safe folders, deduplicates and sorts siblings naturally', () => {
  const supplied = ['A10', 'A2', 'A2/Child', 'A2', '.obsidian', '.obsidian/config', 'Missing/Child'];
  const tree = buildFolderTree(supplied);
  assert.deepEqual(tree.get('')?.children, ['A2', 'A10']);
  assert.deepEqual(tree.get('A2')?.children, ['A2/Child']);
  assert.equal(tree.get('A2/Child')?.parent, 'A2');
  assert.equal(tree.get('')?.parent, null);
  assert.equal(tree.has('Missing/Child'), false);
  assert.equal(tree.has('.obsidian'), false);
  assert.equal(Object.isFrozen(tree.get('A2')), true);
  assert.equal(Object.isFrozen(tree.get('A2')?.children), true);
  assert.deepEqual(supplied, [
    'A10',
    'A2',
    'A2/Child',
    'A2',
    '.obsidian',
    '.obsidian/config',
    'Missing/Child',
  ]);
});

test('nested search retains and expands ancestors and matches tokens across a path', () => {
  const tree = buildFolderTree(['AI', 'AI/Robot', 'AI/Robot/Memory', 'Books', 'Books/Reading']);
  const search = filterFolders(tree, '  ai  MEMORY  ');
  assert.equal(search.searching, true);
  assert.deepEqual([...search.matches], ['AI/Robot/Memory']);
  assert.deepEqual([...search.visible], ['', 'AI', 'AI/Robot', 'AI/Robot/Memory']);
  assert.deepEqual([...search.expanded], ['', 'AI', 'AI/Robot']);
  assert.equal(search.visible.has('Books'), false);
  assert.equal(filterFolders(tree, 'no such folder').visible.size, 0);
  assert.deepEqual([...filterFolders(tree, '库根目录').matches], ['']);
  assert.equal(filterFolders(tree, ' \t ').visible.size, tree.size);
});

test('destination rules retain navigation-only ancestors and hide unrelated branches', () => {
  const tree = buildFolderTree(['AI', 'AI/Memory', 'AI/Vision', 'Robot', 'Robot/Control', 'Books']);
  const allowed = (path: string) => path === 'AI/Memory' || path === 'Robot/Control';
  const view = filterFolders(tree, '', { allowed });
  assert.deepEqual([...view.visible], ['', 'AI', 'AI/Memory', 'Robot', 'Robot/Control']);
  const search = filterFolders(tree, 'memory', { allowed });
  assert.deepEqual([...search.visible], ['', 'AI', 'AI/Memory']);
  assert.equal(search.visible.has('AI/Vision'), false);
  assert.deepEqual([...filterFolders(tree, '', { allowed: () => false }).visible], ['']);
});

test('synthetic 630-folder tree supports eight levels and reveals a deeply nested match', () => {
  const paths: string[] = [];
  for (let index = 0; index < 622; index++) paths.push(`Topic ${index}`);
  let deep = '';
  for (let depth = 0; depth < 8; depth++) {
    deep = deep ? `${deep}/Level ${depth}` : `Level ${depth}`;
    paths.push(deep);
  }
  const tree = buildFolderTree(paths);
  assert.equal(tree.size, 631);
  const view = filterFolders(tree, 'level 7');
  assert.deepEqual([...view.matches], [deep]);
  assert.equal(view.visible.size, 9);
  assert.equal(view.expanded.size, 8);
  assert.deepEqual([...view.visible], folderLineage(deep));
});
