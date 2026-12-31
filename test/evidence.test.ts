import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import type { View } from 'obsidian';
import { paperEvidence } from '../src/evidence';
import { paperFromView, type Paper } from '../src/pdf';

type ApiFixture = { data?: unknown; offline?: boolean; pending?: boolean };

/** No sockets, Zotero process, user files, or model calls are used. */
function fakeLocalApi(t: TestContext, fixtures: ApiFixture[] = []) {
  const requests: RequestOptions[] = [];
  const handles: Array<EventEmitter & { destroyed: boolean; destroy(): unknown }> = [];
  const replies: Array<() => void> = [];
  t.mock.method(http, 'get', ((options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    requests.push(options);
    const fixture = fixtures.shift();
    assert.ok(fixture, 'unexpected HTTP request');
    const request = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy() {
        this.destroyed = true;
        return this;
      },
    });
    handles.push(request);
    const reply = () => {
      if (request.destroyed) return;
      if (fixture.offline) {
        request.emit('error', new Error('synthetic offline Zotero'));
        return;
      }
      const response = Object.assign(new PassThrough(), { statusCode: 200 });
      callback(response as unknown as IncomingMessage);
      response.end(JSON.stringify(fixture.data));
    };
    replies.push(reply);
    if (!fixture.pending) queueMicrotask(reply);
    return request as unknown as ClientRequest;
  }) as typeof http.get);
  return { requests, handles, reply: (index: number) => replies[index]!() };
}

function paper(overrides: Partial<Paper> = {}): Paper {
  return {
    id: 'vault:Synthetic/Smith - 2024 - Useful paper.pdf',
    title: 'Smith - 2024 - Useful paper',
    path: 'Synthetic/Smith - 2024 - Useful paper.pdf',
    page: 3,
    pages: 8,
    ...overrides,
  };
}

function pdfFixture(options: { pages?: number; path?: string; text?: (page: number) => string } = {}) {
  const calls: number[] = [];
  const document = {
    numPages: options.pages ?? 8,
    async getPage(page: number) {
      calls.push(page);
      return {
        async getTextContent() {
          return {
            items: [{ str: options.text?.(page) ?? `Synthetic content from page ${page}` }],
          };
        },
      };
    },
  };
  const shape = {
    file: { path: options.path ?? 'Synthetic/Smith - 2024 - Useful paper.pdf' },
    getViewType: () => 'pdf',
    getState: () => ({}),
    viewer: { child: { pdfViewer: { pdfDocument: document, currentPageNumber: 3 } } },
  };
  const view = shape as unknown as View;
  return { view, shape, document, calls, paper: paperFromView(view)! };
}

const signal = () => new AbortController().signal;
const metadata = (data: Record<string, unknown>, key = 'PARENT12') => ({
  key,
  data: { key, itemType: 'journalArticle', ...data },
});

test('reads only the known local parent and keeps useful metadata and alternate titles', async (t) => {
  const api = fakeLocalApi(t, [
    {
      data: metadata({
        title: 'A useful paper about trees',
        shortTitle: 'Useful trees',
        abstractNote: '<p>A study of &amp; trees.</p>',
        DOI: 'https://doi.org/10.1234/TREES',
        url: 'https://arxiv.org/abs/2401.12345v2',
        date: '2024-01-20',
        creators: [
          { creatorType: 'author', firstName: 'Ada', lastName: 'Smith' },
          { creatorType: 'author', name: 'Tree Consortium' },
          { creatorType: 'editor', name: 'Editor' },
        ],
      }),
    },
  ]);
  const result = await paperEvidence(paper({ itemKey: 'PARENT12' }), undefined, signal());
  assert.equal(result.title, 'A useful paper about trees');
  assert.deepEqual(result.alternateTitles, ['Useful trees', 'Useful paper']);
  assert.equal(result.abstract, 'A study of & trees.');
  assert.equal(result.doi, '10.1234/trees');
  assert.equal(result.arxiv, '2401.12345v2');
  assert.deepEqual(result.authors, ['Ada Smith', 'Tree Consortium']);
  assert.equal(result.year, '2024');
  assert.equal(result.itemKey, 'PARENT12');
  assert.equal(result.id, undefined);
  assert.deepEqual(
    api.requests.map((request) => request.path),
    ['/api/users/0/items/PARENT12'],
  );
  for (const request of api.requests) {
    assert.equal(request.hostname, '127.0.0.1');
    assert.equal(request.port, 23119);
    assert.equal(request.method, 'GET');
  }
});

test('resolves an attachment parent within its group and extracts archive and extra identifiers', async (t) => {
  const api = fakeLocalApi(t, [
    { data: metadata({ itemType: 'attachment', parentItem: 'PARENT12' }, 'ATTACH12') },
    {
      data: {
        ...metadata({
          title: 'Group research',
          archiveID: 'hep-th/9901001',
          extra: 'DOI: 10.1234/GROUP\nUnrelated private note: ignore me',
        }),
        library: { type: 'group', id: 53 },
      },
    },
  ]);
  const result = await paperEvidence(paper({ zoteroKey: 'ATTACH12g53' }), undefined, signal());
  assert.equal(result.title, 'Group research');
  assert.equal(result.itemKey, 'PARENT12g53');
  assert.equal(result.zoteroKey, 'ATTACH12g53');
  assert.equal(result.id, 'zotero:ATTACH12g53');
  assert.equal(result.arxiv, 'hep-th/9901001');
  assert.equal(result.doi, '10.1234/group');
  assert.doesNotMatch(JSON.stringify(result), /private note/);
  assert.deepEqual(
    api.requests.map((request) => request.path),
    ['/api/groups/53/items/ATTACH12', '/api/groups/53/items/PARENT12'],
  );
});

test('inherits a group for a bare parent key and rejects conflicting group keys', async (t) => {
  const api = fakeLocalApi(t, [
    { data: metadata({ title: 'Scoped parent' }) },
    { data: metadata({ itemType: 'attachment', parentItem: 'PARENT12g99' }, 'ATTACH12') },
  ]);
  const inherited = await paperEvidence(
    paper({ zoteroKey: 'ATTACH12g53', itemKey: 'PARENT12' }),
    undefined,
    signal(),
  );
  assert.equal(inherited.itemKey, 'PARENT12g53');
  const conflict = await paperEvidence(
    paper({ zoteroKey: 'ATTACH12g53', itemKey: 'PARENT12g99' }),
    undefined,
    signal(),
  );
  assert.equal(conflict.title, 'Useful paper');
  assert.equal(conflict.itemKey, undefined);
  assert.deepEqual(
    api.requests.map((request) => request.path),
    ['/api/groups/53/items/PARENT12', '/api/groups/53/items/ATTACH12'],
  );
});

test('a standalone attachment with no parent falls back to the cleaned PDF filename', async (t) => {
  const api = fakeLocalApi(t, [
    { data: metadata({ itemType: 'attachment', title: 'Full Text PDF' }, 'ATTACH12') },
  ]);
  const result = await paperEvidence(paper({ zoteroKey: 'ATTACH12' }), undefined, signal());
  assert.equal(result.title, 'Useful paper');
  assert.equal(result.year, '2024');
  assert.equal(result.itemKey, undefined);
  assert.equal(result.abstract, undefined);
  assert.equal(result.text, undefined);
  assert.equal(api.requests.length, 1);
});

test('offline Zotero uses the PDF fallback without any external request', async (t) => {
  const api = fakeLocalApi(t, [{ offline: true }, { offline: true }]);
  const result = await paperEvidence(
    paper({ itemKey: 'PARENT12g53', zoteroKey: 'ATTACH12g53' }),
    undefined,
    signal(),
  );
  assert.equal(result.title, 'Useful paper');
  assert.equal(result.itemKey, 'PARENT12g53');
  assert.deepEqual(
    api.requests.map((request) => request.path),
    ['/api/groups/53/items/PARENT12', '/api/groups/53/items/ATTACH12'],
  );
});

test('invalid keys, group ids, response keys, and attachment parent keys cannot enter endpoints', async (t) => {
  const api = fakeLocalApi(t, [
    { data: metadata({ itemType: 'attachment', parentItem: '../BAD12' }, 'ATTACH12') },
    { data: metadata({ title: 'Wrong item' }, 'WRONG123') },
    { data: { ...metadata({ title: 'Wrong library' }), library: { type: 'group', id: 99 } } },
  ]);
  for (const invalid of [
    '../BAD12',
    'ATTACH12g0',
    'ATTACH12g01',
    'ATTACH12g9999999999999999',
    'attach12',
    'ATTACH12/extra',
  ]) {
    const result = await paperEvidence(paper({ itemKey: invalid, zoteroKey: invalid }), undefined, signal());
    assert.equal(result.itemKey, undefined);
    assert.equal(result.zoteroKey, undefined);
  }
  assert.equal(api.requests.length, 0);
  const badParent = await paperEvidence(paper({ zoteroKey: 'ATTACH12' }), undefined, signal());
  assert.equal(badParent.itemKey, undefined);
  assert.equal(
    (await paperEvidence(paper({ itemKey: 'PARENT12' }), undefined, signal())).title,
    'Useful paper',
  );
  assert.equal(
    (await paperEvidence(paper({ itemKey: 'PARENT12g53' }), undefined, signal())).title,
    'Useful paper',
  );
  assert.equal(api.requests.length, 3);
});

test('deduplicates equivalent metadata and filename title alternatives', async (t) => {
  fakeLocalApi(t, [{ data: metadata({ title: 'Useful paper', shortTitle: 'USEFUL PAPER' }) }]);
  const result = await paperEvidence(paper({ itemKey: 'PARENT12' }), undefined, signal());
  assert.equal(result.alternateTitles, undefined);
});

test('samples first, introduction, middle and late pages without moving the current PDF page', async (t) => {
  fakeLocalApi(t);
  const fixture = pdfFixture({
    text: (page) =>
      page === 1
        ? 'Useful paper\nAda Smith\narXiv:2401.12345v2\nDOI: 10.1234/CURRENT\nAbstract\nA useful abstract.\n1 Introduction\nAn introduction.'
        : `Sample page ${page}: x < y > z\nReferences\nOther study DOI:10.9999/cited arXiv:2301.12345`,
  });
  const result = await paperEvidence(fixture.paper, fixture.view, signal());
  assert.deepEqual(fixture.calls, [1, 2, 4, 6]);
  assert.equal(fixture.paper.page, 3);
  assert.equal(fixture.shape.viewer.child.pdfViewer.currentPageNumber, 3);
  assert.equal(result.abstract, 'A useful abstract.');
  assert.equal(result.doi, '10.1234/current');
  assert.equal(result.arxiv, '2401.12345v2');
  assert.match(result.text!, /Sample page 4/);
  assert.match(result.text!, /x < y > z/);
  assert.doesNotMatch(result.text!, /10\.9999|cited|Synthetic\//);
  assert.equal(result.id, undefined);
});

test('identifiers in body text and references never become identifiers for the current paper', async (t) => {
  fakeLocalApi(t);
  for (const first of [
    'Current paper\nAbstract\nWe compare a study DOI:10.9999/cited arXiv:2301.12345.\nIntroduction',
    'Current paper\nReferences\nDOI:10.9999/cited\narXiv:2301.12345',
  ]) {
    const fixture = pdfFixture({ text: () => first });
    const result = await paperEvidence(fixture.paper, fixture.view, signal());
    assert.equal(result.doi, undefined);
    assert.equal(result.arxiv, undefined);
  }
});

test('clips the combined abstract and text budget and removes local paths from all strings', async (t) => {
  const privatePath = '/Users/Synthetic/Private/Smith - 2024 - Useful paper.pdf';
  fakeLocalApi(t, [
    {
      data: metadata({
        title: 'Useful paper',
        abstractNote: `Synthetic abstract ${privatePath} ${'a'.repeat(5_000)}`,
        creators: [{ creatorType: 'author', name: '/home/synthetic/private.txt' }],
      }),
    },
  ]);
  const fixture = pdfFixture({
    path: privatePath,
    text: (page) =>
      `${page}: ${privatePath} file:///home/synthetic/private.pdf C:\\Users\\Synthetic\\Secret.pdf ${'x'.repeat(15_000)}`,
  });
  fixture.paper.itemKey = 'PARENT12';
  const result = await paperEvidence(fixture.paper, fixture.view, signal());
  assert.ok(result.abstract && result.text);
  assert.ok(result.abstract.length + result.text.length <= 11_000);
  assert.ok(result.text.length > 7_000);
  assert.doesNotMatch(JSON.stringify(result), /Users|Private|home\/|Secret|file:|vault:/);
  assert.match(result.abstract, /\[local path\]/);
});

test('empty or unavailable PDF text still returns the cleaned filename', async (t) => {
  fakeLocalApi(t);
  const fixture = pdfFixture({ text: () => '' });
  const result = await paperEvidence(fixture.paper, fixture.view, signal());
  assert.equal(result.title, 'Useful paper');
  assert.equal(result.text, undefined);
  assert.equal(result.abstract, undefined);
  assert.deepEqual(await paperEvidence(paper({ title: '' }), undefined, signal()), {
    title: 'Useful paper',
  });
});

test('an already cancelled request reads neither the PDF nor Zotero', async (t) => {
  const api = fakeLocalApi(t);
  const fixture = pdfFixture();
  fixture.paper.itemKey = 'PARENT12';
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(paperEvidence(fixture.paper, fixture.view, controller.signal), { name: 'AbortError' });
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(api.requests, []);
});

test('cancellation promptly aborts pending local metadata and PDF reads', async (t) => {
  const api = fakeLocalApi(t, [{ pending: true }]);
  const fixture = pdfFixture();
  fixture.paper.itemKey = 'PARENT12';
  fixture.document.getPage = () => new Promise(() => {});
  const controller = new AbortController();
  const result = paperEvidence(fixture.paper, fixture.view, controller.signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(api.handles[0]!.destroyed, true);
});

test('a bounded local timeout returns useful fallback instead of hanging or surfacing an abort', async (t) => {
  const api = fakeLocalApi(t, [{ pending: true }]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = pdfFixture();
  fixture.paper.itemKey = 'PARENT12';
  fixture.document.getPage = () => new Promise(() => {});
  const result = paperEvidence(fixture.paper, fixture.view, signal());
  t.mock.timers.tick(6_001);
  assert.equal((await result).title, 'Useful paper');
  assert.equal(api.handles[0]!.destroyed, true);
});

test('discards PDF evidence if the tab switches while local metadata is pending', async (t) => {
  const api = fakeLocalApi(t, [{ pending: true, data: metadata({ title: 'Original item metadata' }) }]);
  const fixture = pdfFixture({ text: () => 'Old PDF\nDOI:10.1234/old\nAbstract\nOld PDF abstract' });
  fixture.paper.itemKey = 'PARENT12';
  const pending = paperEvidence(fixture.paper, fixture.view, signal());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(fixture.calls.length > 0);
  fixture.shape.file.path = 'Synthetic/Other paper.pdf';
  api.reply(0);
  const result = await pending;
  assert.equal(result.title, 'Original item metadata');
  assert.equal(result.text, undefined);
  assert.equal(result.abstract, undefined);
  assert.equal(result.doi, undefined);
});
