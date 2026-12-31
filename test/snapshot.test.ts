import test from 'node:test';
import assert from 'node:assert/strict';
import type { App, TFile, View } from 'obsidian';
import { extractSnapshot } from '../src/snapshot-content';
import { SNAPSHOT_VIEW, externalLink, snapshotDocument, snapshotKey, snapshotText } from '../src/snapshot';
import { Reading, captureText, contextFor, inlinePageLink, withSource } from '../src/reading';
import { paperEvidence } from '../src/evidence';
import { paperNoteText } from '../src/paper-files';
import { loadState } from '../src/notes';
import { paperText } from '../src/pdf';

const original = 'https://x.com/demo/status/123';
const html = `<main><article data-testid="tweet">
<div data-testid="User-Name">private UI detail</div>
<article data-testid="twitterArticleReadView">
<div data-testid="twitter-article-title">Sample article</div>
<div data-testid="twitterArticleRichTextView">
<div data-block="true">First block. Citing arXiv:2401.12345</div>
<div data-block="true"><h2>Why this matters</h2></div>
<div data-block="true">Final <a href="https://example.org/secret">answer</a>.</div></div></article></article>
<aside>unrelated</aside></main>`;
const source = {
  paper: { key: 'PAPER123', author: 'J. Author', year: '2025', title: 'Saved article' },
  url: original,
};

function setup() {
  const doc = snapshotDocument('CLIP1234', source, extractSnapshot(html, { url: original }));
  doc.paper.page = 2;
  const view = { getViewType: () => SNAPSHOT_VIEW, snapshotDoc: doc } as unknown as View;
  const ctx = contextFor(view)!;
  const file = { path: 'Research/Notes.md', extension: 'md', basename: 'Notes' } as TFile;
  let note = 'A local note.';
  const app = {
    vault: {
      getName: () => 'Tmp 资料',
      getFileByPath: (path: string) => (path === file.path ? file : null),
      cachedRead: async () => note,
      process: async (_f: TFile, fn: (s: string) => string) => {
        note = fn(note);
      },
    },
    workspace: { getLeavesOfType: () => [] },
  } as unknown as App;
  const data = loadState(null);
  data.bindings[ctx.id] = { path: file.path, title: ctx.title };
  const reading = new Reading(app, data, () => {});
  const packets: Record<string, any>[] = [];
  reading.codex.ask = async (payload) => {
    packets.push(JSON.parse(payload));
    return 'Example answer.';
  };
  return { app, view, ctx, doc, reading, data, packets, body: () => note };
}

test('snapshot quotations and translations stay literal in Markdown without changing the backlink', () => {
  const { ctx, app } = setup();
  const hostile =
    '![图](https://example.invalid/a.png) ![[secret]] <img src=x>\\[link](file:///tmp/a)\r```dataviewjs\nalert(1)\n```';
  const safe = captureText(ctx.paper!, 'Hello\n' + hostile, '译文\n' + hostile);
  assert.ok(safe.startsWith('> Hello\n> '));
  assert.ok(safe.includes('\n\n译文\n'));
  assert.doesNotMatch(safe, /[\[\]<`]/);
  const list = '- item\n---\n+ add\n1. one\n  2) two';
  const escaped = '\\- item\n\\---\n\\+ add\n1\\. one\n  2\\) two';
  assert.equal(captureText(ctx.paper!, list, list), '> ' + escaped.replace(/\n/g, '\n> ') + '\n\n' + escaped);
  assert.match(withSource(app, safe, ctx.paper), /snapshot=CLIP1234&block=2/);
  assert.equal(
    captureText({ ...ctx.paper!, snapshot: undefined }, 'PDF _text_', '**译文**'),
    '> PDF _text_\n\n**译文**',
  );
});

test('a saved post has its own stable identity and immutable paragraph context across scrolling', async () => {
  const { doc, ctx, view, app, data } = setup();
  assert.equal(ctx.id, 'snapshot:CLIP1234');
  assert.equal(ctx.title, 'Sample article');
  assert.equal(ctx.paper?.pages, 3);
  doc.paper.page = 3;
  assert.equal(ctx.paper?.page, 2);
  assert.equal(contextFor(view)?.paper?.page, 3);
  assert.equal(await paperText(view, ctx.paper!), '[第 2 段]\nWhy this matters');
  assert.equal(loadState(JSON.parse(JSON.stringify(data))).bindings[ctx.id]?.path, 'Research/Notes.md');
  assert.equal(
    inlinePageLink(app, ctx.paper!),
    '[第 2 段](obsidian://codex-reader?vault=Tmp+%E8%B5%84%E6%96%99&snapshot=CLIP1234&block=2)',
  );
  const cited = withSource(app, 'quote', ctx.paper!, [{ text: 'Q', label: 'quote', page: 3 }]);
  assert.match(cited, /block=2/);
  assert.match(cited, /block=3/);
  assert.doesNotMatch(cited, /open-pdf|页|file:|\.html/);
  assert.equal(snapshotText(view, { ...ctx.paper!, id: 'snapshot:OTHER123' }, 1000, true), '');
});

test('a question on a saved post gets the text and current ordinal but no unrelated UI, media bytes, URLs or fabricated PDF pages', async () => {
  const { ctx, reading, body, packets, doc } = setup();
  const room = reading.getRoom(ctx.id);
  room.clips.push({ text: 'Final answer.', page: 3, label: ctx.title });
  const reply = await reading.submit(ctx, '请概括本文');
  const packet = packets[0];
  assert.equal(packet.paper, undefined);
  assert.equal(packet.snapshot.type, 'X 长文');
  assert.equal(packet.snapshot.author, 'J. Author');
  assert.equal(packet.snapshot.paragraph, 3);
  assert.equal(packet.selections[0].paragraph, 3);
  assert.equal(packet.selections[0].page, undefined);
  assert.equal(packet.note.text, 'A local note.');
  assert.match(packet.snapshot.text, /First block[\s\S]+Final answer/);
  assert.doesNotMatch(
    JSON.stringify(packet),
    /https?:|file:|private UI|unrelated|CLIP1234|PAPER123|data:image|<article/,
  );
  assert.equal(body(), 'A local note.');
  doc.paper.page = 1;
  await reading.save(reply!, reading.destination(ctx));
  assert.match(body(), /第 3 段.*snapshot=CLIP1234&block=3/);
  assert.doesNotMatch(body(), /open-pdf|第 1 段/);
  await reading.notes.undo(reply!.receipt);
  assert.equal(body(), 'A local note.');
  room.scope = 'page';
  const next = await reading.submit(ctx, '请解释当前段落并写入笔记');
  assert.equal(packets[1].snapshot.text, '[第 2 段]\nWhy this matters');
  assert.equal(next?.source, '第 2 段');
  assert.match(body(), /第 2 段.*block=2/);
  reading.dispose();
});

test('note matching uses the article body and Zotero record, not a paper cited inside the post', async () => {
  const { ctx, view, app } = setup();
  const evidence = await paperEvidence(ctx.paper!, view, new AbortController().signal);
  assert.equal(evidence.title, 'Sample article');
  assert.equal(evidence.arxiv, undefined);
  assert.deepEqual(evidence.authors, ['J. Author']);
  assert.equal(evidence.itemKey, 'PAPER123');
  assert.match(evidence.text!, /Final answer/);
  assert.doesNotMatch(evidence.text!, /private UI|https?:/);
  const note = paperNoteText(app, ctx.paper!, evidence);
  assert.match(note, /阅读笔记/);
  assert.match(note, /zotero_attachment: "CLIP1234"/);
  assert.match(note, /https:\/\/x.com\/demo\/status\/123/);
  assert.match(note, /snapshot=CLIP1234&block=2/);
  assert.doesNotMatch(note, /open-pdf|论文笔记|file:/);
});

test('wrong, replaced or closed source cannot send to chat or a different note', async () => {
  const { doc, ctx, reading, packets, view, body } = setup();
  doc.paper.id = 'snapshot:OTHER123';
  assert.equal(await paperText(view, ctx.paper!, { whole: true }), '');
  await assert.rejects(paperEvidence(ctx.paper!, view, new AbortController().signal), /关闭或切换/);
  const turn = await reading.submit(ctx, '概括并写入笔记');
  assert.match(turn?.error ?? '', /关闭或切换/);
  assert.equal(body(), 'A local note.');
  assert.equal(packets.length, 0);
  reading.dispose();
});

test('long snapshots retain the current point and disclose truncation, without untrusted deep-link paths', () => {
  const { doc, view, ctx } = setup();
  doc.paragraphs = Array.from({ length: 100 }, (_, i) => 'Block ' + (i + 1) + ' ' + '.'.repeat(800));
  const excerpt = snapshotText(view, { ...ctx.paper!, page: 72, pages: 100 }, 48000, true);
  assert.ok(excerpt.length <= 48000);
  assert.match(excerpt, /^\[正文节选\]/);
  assert.match(excerpt, /Block 72 /);
  for (const bad of [
    'file:///secret.html',
    'javascript:bad',
    'obsidian://test',
    'https://user@host/path',
    'data:text/html,hi',
  ])
    assert.equal(externalLink(bad), undefined);
  for (const bad of ['../FILE1', 'ABCD1234g123', '1234567', 'A1BC-CDE', '/file.html', null])
    assert.equal(snapshotKey(bad), false);
});
