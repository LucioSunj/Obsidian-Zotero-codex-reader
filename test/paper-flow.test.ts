import test from 'node:test';
import assert from 'node:assert/strict';
import type { App, TFile } from 'obsidian';
import { PaperFlow } from '../src/paper-flow';
import { moveNote, paperNoteText, fileNameFor } from '../src/paper-files';
import { loadState } from '../src/notes';
import type { Paper } from '../src/pdf';
import type { PaperEvidence } from '../src/evidence';
import type { RunOptions } from '../src/cli';

const target = 'Computer Science/Robot/Manipulation/Tactile Control';
const other = 'Computer Science/Artificial Intelligence/Diffusion';
const title = 'Adaptive Tactile Feedback for Compliant Robot Hands in Dexterous Assembly';
const paper: Paper = {
  id: 'zotero:DEMO0001',
  title,
  path: '/demo/file.pdf',
  zoteroKey: 'DEMO0001',
  itemKey: 'DEMO0002',
  page: 3,
  pages: 12,
};
const evidence: PaperEvidence = {
  title,
  doi: '10.1000/dxt.12345',
  arxiv: '2412.12345',
  authors: ['Alice Brown'],
  year: '2024',
  itemKey: 'DEMO0002',
  zoteroKey: 'DEMO0001',
  text: 'We adapt tactile sensing for compliant dexterous robot assembly. Contact measurements on deformed objects allow a closed-loop controller to infer friction via calibrated pressure readings and adjust the gripper. We test our methodology on assembly tasks using deformable miniature sleeves.',
};
const exact = '# ' + title + '\n\n' + evidence.text;
const response = JSON.stringify({ folderId: 1, possibleNote: null, reason: '反馈控制与主题相符。' });

function setup() {
  const controller = new AbortController();
  const data = loadState(null);
  const dos = new Map<string, TFile>(),
    content = new Map<TFile, string>(),
    editors = new Map<TFile, string>();
  const folders = new Set([
    'Computer Science',
    'Computer Science/Robot',
    'Computer Science/Robot/Manipulation',
    'Computer Science/Artificial Intelligence',
    target,
    other,
    'NEW',
    'Papers',
    'Archive',
  ]);
  const hidden = new Set<string>();
  const reads: string[] = [],
    creates: string[] = [],
    moves: string[] = [],
    bindings: string[] = [],
    calls: string[] = [];
  const steps: string[] = [];
  const setPath = (f: TFile, path: string) => {
    const name = path.split('/').at(-1)!;
    Object.assign(f, {
      path,
      name,
      basename: name.slice(0, -3),
      extension: 'md',
      parent: { path: path.slice(0, Math.max(path.lastIndexOf('/'), 0)) },
    });
  };
  const add = (path: string, body: string) => {
    const f = { stat: { mtime: 10, size: Buffer.byteLength(body) } } as TFile;
    setPath(f, path);
    dos.set(path, f);
    content.set(f, body);
    return f;
  };
  const app = {
    vault: {
      getName: () => 'TestVault',
      getFileByPath: (path: string) => dos.get(path) ?? null,
      getMarkdownFiles: () => Array.from(dos.values()),
      getAbstractFileByPath: (path: string) => dos.get(path) ?? (folders.has(path) ? { path } : null),
      getFolderByPath: (path: string) => (folders.has(path) ? { path } : null),
      getAllFolders: () => [...folders].map((path) => ({ path })),
      cachedRead: async (f: TFile) => {
        reads.push(f.path);
        if (!content.has(f)) throw new Error('unavailable');
        return content.get(f)!;
      },
      create: async (path: string, body: string) => {
        if (dos.has(path) || hidden.has(path)) throw new Error('collision');
        creates.push(path);
        return add(path, body);
      },
      adapter: { exists: async (path: string) => hidden.has(path) || dos.has(path) },
    },
    fileManager: {
      renameFile: async (f: TFile, path: string) => {
        if (dos.has(path) || hidden.has(path)) throw new Error('collision');
        moves.push(path);
        dos.delete(f.path);
        setPath(f, path);
        dos.set(path, f);
      },
    },
    metadataCache: { getFileCache: () => null },
    workspace: {
      getLeavesOfType: (type: string) =>
        type !== 'markdown'
          ? []
          : [...editors.entries()].map(([file, text]) => ({
              view: { file, getMode: () => 'source', editor: { getValue: () => text } },
            })),
    },
  } as unknown as App;
  const host = {
    app,
    data,
    paper,
    codex: {
      ask: async (prompt: string, rules: string, options: RunOptions) => {
        calls.push(prompt);
        assert.equal(options.purpose, 'placement');
        assert.match(rules, /目录/);
        const folders = JSON.parse(prompt).folders as [number, string][];
        const folderId = folders.find((x) => x[1] === target.replace('Computer Science/', ''))![0];
        return JSON.stringify({ folderId, possibleNote: null, reason: '论文研究灵巧手触觉闭环控制。' });
      },
    },
    bind: async (p: Paper, f: TFile) => {
      bindings.push(f.path);
      data.bindings[p.id] = { path: f.path, title: p.title };
    },
    evidence: async (): Promise<PaperEvidence> => ({ ...evidence }),
    status: (s: string) => {
      steps.push(s);
    },
    alive: () => true,
  };
  const flow = () => new PaperFlow(host, controller.signal);
  return {
    controller,
    app,
    data,
    host,
    flow,
    add,
    dos,
    content,
    folders,
    hidden,
    editors,
    reads,
    creates,
    moves,
    bindings,
    calls,
    steps,
  };
}

test('confident renamed note is linked locally with no mutation or classification', async () => {
  const x = setup();
  const f = x.add('NEW/中文简记.md', exact);
  x.add('Papers/Other.md', '无关内容');
  const r = await x.flow().start();
  assert.equal(r.kind, 'linked');
  assert.equal(r.file, f);
  assert.deepEqual(x.bindings, [f.path]);
  assert.deepEqual(x.calls, []);
  assert.deepEqual(x.creates, []);
  assert.equal(x.content.get(f), exact);
  assert.equal((await x.flow().start()).kind, 'linked');
  assert.equal(x.bindings.length, 1);
});
test('unsaved editor contents participate and exclusions are never read or sent', async () => {
  const x = setup();
  x.data.settings.exclusions = 'Private/\n**/draft.md';
  x.add('Private/secret.md', exact);
  x.add(target + '/draft.md', exact);
  x.add('attachments/scans.md', exact);
  const f = x.add('Archive/paper.md', 'Outdated text');
  x.editors.set(f, exact);
  const r = await x.flow().start();
  assert.equal(r.kind, 'linked');
  assert.equal(r.file, f);
  assert.deepEqual(x.reads, []);
  assert.equal(x.content.get(f), 'Outdated text');
});
test('a match in an excluded folder cannot influence the routing prompt or silently link', async () => {
  const x = setup();
  x.data.settings.exclusions = 'Private/\n' + other + '/Hidden';
  x.folders.add(other + '/Hidden');
  x.add('Private/name.md', exact + 'Secret');
  x.add(other + '/Hidden/test.md', exact + 'Secret');
  const r = await x.flow().start();
  assert.equal(r.kind, 'created');
  assert.doesNotMatch(x.calls[0], /Hidden|Secret|Private/);
  assert.equal(x.reads.length, 0);
});
test('two matches require a human choice, even with incomplete reads', async () => {
  for (const incomplete of [true, false]) {
    const x = setup();
    x.add('NEW/A.md', exact);
    const b = x.add('Papers/B.md', exact);
    if (incomplete) x.content.delete(x.add('Archive/cannot-read.md', 'Unreadable'));
    const f = x.flow();
    const r = await f.start();
    assert.equal(r.kind, 'matches');
    assert.equal(r.hits.length, 2);
    assert.equal(x.bindings.length, 0);
    assert.equal(x.calls.length, 0);
    const linked = await f.link(r.hits.find((c) => c.file === b)!);
    assert.equal(linked.kind, 'linked');
    assert.equal(linked.file, b);
  }
});
test('explicitly dismissing matches enables a separate new paper note', async () => {
  const x = setup();
  x.add('NEW/A.md', exact);
  x.add('Papers/B.md', exact);
  const f = x.flow();
  assert.equal((await f.start()).kind, 'matches');
  const r = await f.propose(true);
  assert.equal(r.kind, 'created');
  assert.equal(x.dos.size, 3);
  assert.equal(JSON.parse(x.calls[0]).nearby.length, 0);
});
test('absent paper is placed by High, created and bound once with source metadata', async () => {
  const x = setup();
  const r = await x.flow().start();
  assert.equal(r.kind, 'created');
  assert.equal(r.file.path, target + '/' + fileNameFor(evidence) + '.md');
  assert.equal(x.calls.length, 1);
  assert.match(x.calls[0], /Contact measurements/);
  assert.equal(x.creates.length, 1);
  assert.deepEqual(x.creates, x.bindings);
  const note = x.content.get(r.file)!;
  for (const element of [
    '---\ntitle:',
    title,
    'Alice Brown',
    '2024',
    '10.1000/dxt.12345',
    'arXiv:2412.12345',
    'zotero://select/library/items/DEMO0002',
    'zotero_attachment: "DEMO0001"',
    'obsidian://codex-reader?',
    'page=3',
    '## 核心信息',
  ])
    assert.ok(note.includes(element), element);
  assert.doesNotMatch(note, /\/demo\/file\.pdf/);
  delete x.data.bindings[paper.id];
  const again = await x.flow().start();
  assert.equal(again.kind, 'linked');
  assert.equal(again.file, r.file);
  assert.equal(x.calls.length, 1);
  assert.equal(x.creates.length, 1);
});
test('group Zotero URI, local date and YAML cannot be escaped by multiline titles', () => {
  const x = setup();
  const note = paperNoteText(
    x.app,
    paper,
    { ...evidence, itemKey: 'DEMO0002g123', title: 'test"\n---\n![[fake]]<br>' },
    new Date(2026, 0, 1),
  );
  assert.equal(note.split('\n').filter((l) => l === '---').length, 2);
  assert.ok(note.includes('zotero://select/groups/123/items/DEMO0002'));
  assert.ok(note.includes('created: "2026-01-01"'));
  assert.doesNotMatch(note.split('\n# ')[1], /!\[\[|<br>/);
});
test('late duplicate during High call interrupts creation and reuses unchanged cache', async () => {
  const x = setup();
  const old = x.add('Archive/other.md', 'An unrelated reading note.');
  const choose = x.host.codex.ask;
  x.host.codex.ask = async (...args) => {
    x.add('Archive/just-created.md', exact);
    return choose(...args);
  };
  const f = x.flow();
  const r = await f.start();
  assert.equal(r.kind, 'matches');
  assert.equal(r.hits.length, 1);
  assert.equal(x.reads.filter((p) => p === old.path).length, 1);
  assert.equal(x.creates.length, 0);
  assert.equal(x.bindings.length, 0);
  assert.equal((await f.link(r.hits[0])).kind, 'linked');
});
test('replacing a candidate during review never binds a different file by path', async () => {
  const x = setup();
  x.data.settings.noteFlow = 'confirm';
  const old = x.add('Archive/old.md', exact);
  const f = x.flow();
  const r = await f.start();
  assert.equal(r.kind, 'matches');
  x.add(old.path, 'unrelated replacement');
  await assert.rejects(f.link(r.hits[0]), /已变化/);
  assert.equal(x.bindings.length, 0);
});
test('an inference failure, invalid decision, or lack of readable text requires a folder choice', async () => {
  for (const issue of ['no-content', 'no-plan', 'no-choice', 'unsafe', 'missing', 'partial']) {
    const x = setup();
    if (issue === 'no-content') x.host.evidence = async () => ({ title });
    if (issue === 'no-plan')
      x.host.codex.ask = async () => {
        throw new Error('套餐额度不足');
      };
    if (issue === 'no-choice')
      x.host.codex.ask = async () =>
        JSON.stringify({ folderId: null, possibleNote: null, reason: '分类不明' });
    if (issue === 'unsafe') x.host.codex.ask = async () => '{"folderId":"../secret","reason":"yes"}';
    if (issue === 'missing') {
      const choose = x.host.codex.ask;
      x.host.codex.ask = async (...args) => {
        x.folders.delete(target);
        return choose(...args);
      };
    }
    if (issue === 'partial') x.content.delete(x.add('Archive/locked.md', 'locked'));
    const f = x.flow();
    const r = await f.start();
    assert.equal(r.kind, 'editor', issue);
    assert.ok(r.error, issue);
    assert.equal(x.creates.length, 0);
    assert.equal(x.bindings.length, 0);
    if (issue === 'no-content') assert.equal(x.calls.length, 0);
    if (issue === 'missing') assert.equal(r.folder, undefined);
    await assert.rejects(f.create('NEW', 'unapproved', r.reason), /主题文件夹/);
    assert.equal((await f.create(other, 'Manual', r.reason)).kind, 'created');
    assert.deepEqual(x.creates, [other + '/Manual.md']);
  }
});
test('review mode allows a user-selected location, safely rejects existing numbered paths', async () => {
  const x = setup();
  x.data.settings.noteFlow = 'confirm';
  const old = x.add(other + '/Review.md', 'old');
  const f = x.flow();
  const r = await f.start();
  assert.equal(r.kind, 'editor');
  assert.equal(r.folder, target);
  assert.equal(x.creates.length, 0);
  await assert.rejects(f.create(other, 'Review', r.reason), /同名/);
  await assert.rejects(f.create(other, '../New', r.reason), /笔记名称/);
  const result = await f.create(other, 'Reviewed', r.reason);
  assert.equal(result.kind, 'created');
  assert.equal(x.content.get(old), 'old');
  assert.deepEqual(x.creates, [other + '/Reviewed.md']);
});
test('cancel / manual location / concurrent binding / changed exclusions block unattended writes', async () => {
  for (const action of ['cancel', 'manual', 'bind', 'exclude', 'closed']) {
    const x = setup(),
      f = x.flow();
    x.host.codex.ask = async (_prompt, _rules, options) => {
      if (action === 'cancel') x.controller.abort();
      if (action === 'manual') {
        f.chooseManually();
        assert.ok(options.signal.aborted);
      }
      if (action === 'bind') x.data.bindings[paper.id] = { path: 'other.md', title };
      if (action === 'exclude') x.data.settings.exclusions = 'Private';
      if (action === 'closed') x.host.alive = () => false;
      return response;
    };
    if (action === 'manual') assert.equal((await f.start()).kind, 'editor');
    else await assert.rejects(f.start());
    assert.equal(x.creates.length, 0);
    assert.equal(x.bindings.length, 0);
  }
});
test('bind failure keeps saved note and identifies the exact path for recovery', async () => {
  const x = setup();
  x.host.bind = async () => {
    throw new Error('no space');
  };
  await assert.rejects(
    x.flow().start(),
    (e) => e instanceof Error && e.message.includes(x.creates[0]) && e.message.includes('没有完成关联'),
  );
  assert.equal(x.dos.size, 1);
  assert.equal(x.creates.length, 1);
});
test('moving by FileManager preserves the TFile and every PDF association', async () => {
  const x = setup();
  const file = x.add(target + '/Paper.md', 'Original');
  const binding = { path: file.path, title };
  x.data.bindings[paper.id] = binding;
  x.data.bindings['zotero:DEMO0003'] = { ...binding };
  x.data.bindings['vault:Another.pdf'] = { title: 'Another', path: 'Archive/Elsewhere.md' };
  let saves = 0;
  const newPath = await moveNote(
    x.app,
    x.data,
    { file, paperId: paper.id, binding },
    file.path,
    other,
    async () => {
      saves++;
    },
  );
  assert.equal(newPath, other + '/Paper.md');
  assert.equal(x.dos.get(newPath), file);
  assert.equal(x.content.get(file), 'Original');
  assert.equal(x.data.bindings[paper.id].path, newPath);
  assert.equal(x.data.bindings['zotero:DEMO0003'].path, newPath);
  assert.equal(x.data.bindings['vault:Another.pdf'].path, 'Archive/Elsewhere.md');
  assert.deepEqual(x.moves, [newPath]);
  assert.equal(saves, 1);
});
test('folder picker cannot overwrite indexed, unindexed, stale, or invalid destinations', async () => {
  for (const what of ['here', 'unsafe', 'deleted', 'exists', 'unindexed', 'moved', 'rebound', 'cancel']) {
    const x = setup(),
      file = x.add(target + '/Paper.md', 'Original');
    const path = file.path,
      binding = { path, title };
    x.data.bindings[paper.id] = binding;
    const folder = what === 'here' ? target : what === 'unsafe' ? '../secret' : other;
    if (what === 'deleted') x.folders.delete(other);
    if (what === 'exists') x.add(other + '/Paper.md', 'Unrelated');
    if (what === 'unindexed') x.hidden.add(other + '/Paper.md');
    if (what === 'moved') file.path = 'New.md';
    if (what === 'rebound') x.data.bindings[paper.id] = { path, title };
    await assert.rejects(
      moveNote(
        x.app,
        x.data,
        { file, paperId: paper.id, binding },
        path,
        folder,
        async () => {},
        () => what !== 'cancel',
      ),
      Error,
      what,
    );
    assert.equal(x.moves.length, 0, what);
  }
});
test('when High spots a possible old note, a rejection can reuse its proposed directory', async () => {
  const x = setup();
  x.add(
    other + '/Loose.md',
    'An unrelated tactile experiment using a different type of optical pressure sensor.',
  );
  const choose = x.host.codex.ask;
  x.host.codex.ask = async (...args) => {
    const resp = JSON.parse(await choose(...args));
    assert.equal(JSON.parse(args[0]).nearby.length, 1);
    return JSON.stringify({ ...resp, possibleNote: 1 });
  };
  const f = x.flow();
  const r = await f.start();
  assert.equal(r.kind, 'matches');
  assert.equal(x.creates.length, 0);
  const confirmed = await f.propose(true);
  assert.equal(confirmed.kind, 'created');
  assert.equal(x.calls.length, 1);
  assert.ok(x.creates[0].startsWith(target + '/'));
});
test('automatic creation pauses for an on-disk collision not seen in the vault index', async () => {
  const x = setup();
  x.hidden.add(target + '/' + fileNameFor(evidence) + '.md');
  const r = await x.flow().start();
  assert.equal(r.kind, 'editor');
  assert.match(r.error ?? '', /同名/);
  assert.equal(x.creates.length, 0);
});
test('cancelling while checking the destination prevents creation', async () => {
  const x = setup();
  x.app.vault.adapter.exists = async () => {
    x.controller.abort();
    return false;
  };
  await assert.rejects(x.flow().start());
  assert.equal(x.creates.length, 0);
});
test('a replaced frontmatter identifier still quoted in an editor cannot silently bind', async () => {
  const x = setup();
  const f = x.add('NEW/Editing.md', '---\ndoi: 10.1000/dxt.12345\n---\n');
  x.app.metadataCache.getFileCache = () => ({ frontmatter: { doi: '10.1000/dxt.12345' } });
  x.editors.set(
    f,
    '---\ndoi: 10.1000/dxt.99999\n---\n\n# Other work\n\nCompare https://doi.org/10.1000/dxt.12345',
  );
  const r = await x.flow().start();
  assert.equal(r.kind, 'matches');
  assert.equal(x.bindings.length, 0);
});
test('frequent research phrases are retained for placement without creating a long duplicate list', async () => {
  const x = setup();
  for (let i = 0; i < 6; i++)
    x.add(
      target + '/Survey-' + i + '.md',
      'A section about long-horizon robotic manipulation in a different context with unrelated results.',
    );
  x.host.evidence = async () => ({
    ...evidence,
    title: 'MotionAtlas: Learning World Models for Long-Horizon Robotic Manipulation',
  });
  const r = await x.flow().start();
  assert.equal(r.kind, 'created');
  assert.ok(JSON.parse(x.calls[0]).nearby.length > 0);
});
test('a note named after a short Zotero title comes before a digest and is offered for review', async () => {
  const x = setup(),
    short = 'HandNet 2.0';
  x.host.evidence = async () => ({ ...evidence, title: short + ': ' + title, alternateTitles: [short] });
  const named = x.add(target + '/' + short + '.md', 'A brief note');
  x.add('Papers/10_Daily/论文推荐.md', '---\ndoi: 10.1000/dxt.12345\n---\n' + exact);
  const r = await x.flow().start();
  assert.equal(r.kind, 'matches');
  assert.equal(r.hits[0].file, named);
  assert.equal(r.hits[0].strength, 'possible');
  assert.equal(r.hits.length, 2);
  assert.equal(x.calls.length, 0);
});
