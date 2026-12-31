import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { App, OpenViewState, TFile, WorkspaceLeaf } from 'obsidian';
import {
  DebouncedPaperSearch,
  getPdfAttachments,
  getReadableAttachments,
  localPdfPath,
  openZoteroPdf,
  parsePapers,
  parsePdfAttachments,
  parseReadableAttachments,
  readSnapshot,
  readSnapshotFile,
  resolvePdfPath,
  searchZoteroPapers,
} from '../src/zotero';
import type { ZoteroPaper } from '../src/zotero';

const samplePaper: ZoteroPaper = { key: 'PAPER123', title: '测试文献', author: '王', year: '2024' };
const pdfPath = join(tmpdir(), '测试论文 1.PDF');
const pdfUrl = pathToFileURL(pdfPath).href;

interface ResponseFixture {
  body?: string;
  status?: number;
  error?: boolean;
  pending?: boolean;
  headers?: Record<string, string>;
}

/** Replaces node:http entirely: these tests never open a socket or inspect a library. */
function fakeLocalApi(t: TestContext, fixtures: ResponseFixture[]) {
  const requests: RequestOptions[] = [];
  const handles: Array<EventEmitter & { destroyed: boolean; destroy(): unknown }> = [];
  t.mock.method(http, 'get', ((options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    requests.push(options);
    const fixture = fixtures.shift();
    assert.ok(fixture, 'unexpected local API request');
    const request = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy() {
        this.destroyed = true;
        return this;
      },
    });
    handles.push(request);
    queueMicrotask(() => {
      if (request.destroyed || fixture.pending) return;
      if (fixture.error) {
        request.emit('error', new Error('synthetic connection failure'));
        return;
      }
      const response = Object.assign(new PassThrough(), {
        statusCode: fixture.status ?? 200,
        headers: fixture.headers ?? {},
      });
      callback(response as unknown as IncomingMessage);
      response.end(fixture.body ?? '[]');
    });
    return request as unknown as ClientRequest;
  }) as typeof http.get);
  return { requests, handles };
}

function apiPaper(key = 'PAPER123') {
  return {
    key,
    data: {
      key,
      itemType: 'journalArticle',
      title: '测试文献',
      date: '2024-10-04',
      creators: [{ creatorType: 'author', lastName: '王', firstName: '小明' }],
    },
  };
}

const post = {
  key: 'FORUM123',
  data: {
    ...apiPaper('FORUM123').data,
    itemType: 'forumPost',
    title: '一篇帖子',
    url: 'https://example.test/post/123',
  },
};
const snapshotKey = 'SNAPSHOT';
const snapshotFilename = '保存的页面 123.html';

function apiSnapshot(fields: Record<string, unknown> = {}) {
  return {
    key: snapshotKey,
    data: {
      key: snapshotKey,
      parentItem: post.key,
      itemType: 'attachment',
      title: 'Snapshot',
      contentType: 'text/html',
      filename: snapshotFilename,
      linkMode: 'imported_url',
      ...fields,
    },
  };
}

function snapshotResponses(fileUrl: string): ResponseFixture[] {
  return [{ body: JSON.stringify(apiSnapshot()) }, { body: JSON.stringify(post) }, { body: fileUrl }];
}

async function snapshotFolder(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-reader-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'storage', snapshotKey);
  await mkdir(folder, { recursive: true });
  return folder;
}

test('parses paper metadata, author/year fallbacks, and excludes non-paper records', () => {
  assert.deepEqual(
    parsePapers([
      apiPaper(),
      {
        key: 'PAPER456',
        meta: { parsedDate: '1999-01-02' },
        data: { itemType: 'book', creators: [{ creatorType: 'editor', name: '研究小组' }] },
      },
      {
        key: 'PAPER789',
        data: {
          itemType: 'journalArticle',
          title: '多位作者',
          creators: [{ lastName: '甲' }, { name: '乙' }, { firstName: '丙' }],
        },
      },
      { key: 'NOTES123', data: { itemType: 'note', title: '私人笔记' } },
      { key: 'ATTACH12', data: { itemType: 'attachment' } },
      { key: 'ANNOT123', data: { itemType: 'annotation' } },
      { key: 'BROKEN12', data: {} },
      { key: '../bad', data: { itemType: 'book' } },
      null,
    ]),
    [
      samplePaper,
      { key: 'PAPER456', title: '未命名文献', author: '研究小组', year: '1999' },
      { key: 'PAPER789', title: '多位作者', author: '甲、乙 等', year: '年份未知' },
    ],
  );
  assert.throws(() => parsePapers({ data: [] }), /文献列表格式无效/);
});

test('selects only PDF attachments and rejects remote linked URLs', () => {
  assert.deepEqual(
    parsePdfAttachments([
      {
        key: 'PDFKEY12',
        data: {
          itemType: 'attachment',
          title: '正文',
          filename: 'paper.pdf',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
        },
      },
      { key: 'PDFKEY34', data: { itemType: 'attachment', filename: '附录.PDF' } },
      {
        key: 'LINKED12',
        data: { itemType: 'attachment', contentType: 'application/pdf', linkMode: 'linked_url' },
      },
      { key: 'HTMLKEY1', data: { itemType: 'attachment', filename: 'fake.pdf', contentType: 'text/html' } },
      { key: 'NOTES123', data: { itemType: 'note', contentType: 'application/pdf' } },
      { key: 'invalid', data: { itemType: 'attachment', contentType: 'application/pdf' } },
    ]),
    [
      { key: 'PDFKEY12', title: '正文', filename: 'paper.pdf' },
      { key: 'PDFKEY34', title: '附录.PDF', filename: '附录.PDF' },
    ],
  );
  assert.throws(() => parsePdfAttachments(null), /附件列表格式无效/);
});

test('offers PDFs and saved HTML snapshots together, while the PDF parser stays PDF-only', async (t) => {
  const pdf = { key: 'PDFKEY12', data: { itemType: 'attachment', filename: 'paper.pdf' } };
  const items = [
    pdf,
    apiSnapshot(),
    apiSnapshot({ linkMode: 'linked_url' }),
    apiSnapshot({ linkMode: 'linked_file' }),
    apiSnapshot({ linkMode: 'imported_file' }),
    apiSnapshot({ contentType: 'text/plain' }),
    apiSnapshot({ contentType: '' }),
    apiSnapshot({ contentType: 'application/javascript' }),
    apiSnapshot({ filename: 'fake.pdf' }),
    apiSnapshot({ filename: 'page.html.js' }),
    apiSnapshot({ filename: '../page.html' }),
    apiSnapshot({ filename: 'https://example.test/page.html' }),
    apiSnapshot({ itemType: 'note' }),
    apiSnapshot({ key: 'DIFFER12' }),
    { ...apiSnapshot(), library: { type: 'group', id: 1 } },
  ];
  const pdfMetadata = { key: pdf.key, title: 'paper.pdf', filename: 'paper.pdf' };
  const expected = [
    { kind: 'pdf', ...pdfMetadata },
    { kind: 'snapshot', key: snapshotKey, title: 'Snapshot', filename: snapshotFilename },
  ];
  assert.deepEqual(parseReadableAttachments(items), expected);
  assert.deepEqual(parsePdfAttachments(items), [pdfMetadata]);
  const { requests } = fakeLocalApi(t, [
    { body: JSON.stringify([...items, apiSnapshot({ parentItem: 'WRONG123' })]) },
  ]);
  assert.deepEqual(await getReadableAttachments(post.key), expected);
  assert.deepEqual(
    requests.map((request) => request.path),
    ['/api/users/0/items/FORUM123/children'],
  );
});

test('reads only the selected local snapshot and returns its parent paper and web URL', async (t) => {
  const folder = await snapshotFolder(t);
  const file = join(folder, snapshotFilename);
  const html = '<!DOCTYPE html><html><body>一条推文</body></html>';
  await writeFile(file, html);
  const { requests } = fakeLocalApi(t, snapshotResponses(pathToFileURL(file).href));
  assert.equal(await readSnapshotFile(snapshotKey, pathToFileURL(file).href), html);
  assert.deepEqual(await readSnapshot(snapshotKey), {
    html,
    paper: { ...samplePaper, key: post.key, title: post.data.title, itemType: 'forumPost' },
    url: post.data.url,
  });
  assert.deepEqual(
    requests.map((request) => request.path),
    [
      '/api/users/0/items/SNAPSHOT',
      '/api/users/0/items/FORUM123',
      '/api/users/0/items/SNAPSHOT/file/view/url',
    ],
  );
  for (const request of requests) {
    assert.equal(request.hostname, '127.0.0.1');
    assert.equal(request.port, 23119);
    assert.equal(request.method, 'GET');
    assert.equal(request.auth, undefined);
  }
});

test('a standalone .htm snapshot needs no parent and never exposes unsafe source links', async (t) => {
  const folder = await snapshotFolder(t);
  const filename = 'standalone.HTM';
  const file = join(folder, filename);
  const html = '<html><body>独立网页</body></html>';
  await writeFile(file, html);
  const urls = ['file:///tmp/other.html', 'javascript:alert(1)', 'https://name:password@example.test'];
  fakeLocalApi(
    t,
    urls.flatMap((url) => [
      { body: JSON.stringify(apiSnapshot({ filename, parentItem: undefined, url })) },
      { body: pathToFileURL(file).href },
    ]),
  );
  for (const _ of urls) {
    const result = await readSnapshot(snapshotKey);
    assert.equal(result.html, html);
    assert.equal(result.paper.key, snapshotKey);
    assert.equal(result.url, undefined);
  }
});

test('rejects invalid keys, mismatched metadata, and false parent relationships before file lookup', async (t) => {
  const invalid = [
    { ...apiSnapshot(), key: 'WRONG123' },
    apiSnapshot({ key: 'WRONG123' }),
    apiSnapshot({ parentItem: '../items' }),
    apiSnapshot({ parentItem: snapshotKey }),
    apiSnapshot({ contentType: 'application/pdf' }),
    apiSnapshot({ linkMode: 'linked_file' }),
    apiSnapshot({ filename: 'x.js' }),
    apiSnapshot({ filename: 'x.pdf' }),
    { ...apiSnapshot(), library: { type: 'group' } },
  ];
  const parents = [
    apiPaper('WRONG123'),
    { ...post, data: { ...post.data, key: 'WRONG123' } },
    { ...post, data: { ...post.data, itemType: 'attachment' } },
    { ...post, data: { ...post.data, parentItem: 'ANOTHER1' } },
  ];
  const { requests } = fakeLocalApi(t, [
    ...invalid.map((item) => ({ body: JSON.stringify(item) })),
    ...parents.flatMap((item) => [{ body: JSON.stringify(apiSnapshot()) }, { body: JSON.stringify(item) }]),
  ]);
  for (const key of ['../items', '/tmp/example.html', '123gABCDEFGH', 'lowercas', '']) {
    await assert.rejects(readSnapshot(key), /编号无效/);
    await assert.rejects(getReadableAttachments(key), /编号无效/);
  }
  assert.equal(requests.length, 0);
  for (const _ of [...invalid, ...parents]) await assert.rejects(readSnapshot(snapshotKey), /快照|父条目/);
  assert.equal(requests.length, invalid.length + 2 * parents.length);
  assert.equal(
    requests.some((request) => request.path?.includes('/file/')),
    false,
  );
});

test('rejects non-local, decorated, mismatched, and traversing snapshot paths', async (t) => {
  const folder = await snapshotFolder(t);
  const file = join(folder, snapshotFilename);
  await writeFile(file, '<html><body>页面</body></html>');
  const wrongKey = join(folder, '..', 'WRONG123');
  const wrongRoot = join(folder, '..', '..', 'other', snapshotKey);
  for (const directory of [wrongKey, wrongRoot]) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, snapshotFilename), '<html>错误目录</html>');
  }
  await writeFile(file.replace('.html', '.js'), '<html>错误扩展名</html>');
  await writeFile(file.replace('.html', '2.html'), '<html>错误文件名</html>');
  const url = pathToFileURL(file).href;
  const invalid = [
    file,
    'file:page.html',
    url.replace('file://', 'https://example.test'),
    url.replace('file://', 'file://localhost'),
    url.replace('file://', 'file://other.test'),
    url.replace('file:///', 'file:////'),
    url.replace('/storage/', '/other/'),
    url.replace('/SNAPSHOT/', '/WRONG123/'),
    url.replace('/storage/', '/a/%2e%2e/storage/'),
    url.replace('.html', '.js'),
    url + '?x=1',
    url + '#fragment',
    url.replace('.html', '%00.html'),
  ];
  for (const value of invalid) await assert.rejects(readSnapshotFile(snapshotKey, value), /快照/, value);
  fakeLocalApi(t, snapshotResponses(url.replace('.html', '2.html')));
  await assert.rejects(readSnapshot(snapshotKey), /快照文件名/);
});

test('rejects linked files and directories, non-HTML contents, and files over 32 MiB', async (t) => {
  const folder = await snapshotFolder(t);
  const file = join(folder, snapshotFilename);
  const other = join(folder, 'other.html');
  const linked = join(folder, 'linked');
  const url = pathToFileURL(file).href;
  const linkedUrl = pathToFileURL(join(linked, 'storage', snapshotKey, snapshotFilename)).href;
  await writeFile(other, '<html>外部文件</html>');
  await symlink(other, file);
  await symlink(join(folder, '..', '..'), linked);
  assert.equal(await realpath(new URL(linkedUrl)), other);
  fakeLocalApi(t, [url, url, url, linkedUrl].flatMap(snapshotResponses));
  await assert.rejects(readSnapshot(snapshotKey), /快照/);
  await rm(file);
  await writeFile(file, '%PDF-1.7');
  await assert.rejects(readSnapshot(snapshotKey), /快照/);
  await truncate(file, 32 * 1024 * 1024 + 1);
  await assert.rejects(readSnapshot(snapshotKey), /32/);
  await writeFile(file, '<html>正常页面</html>');
  await assert.rejects(readSnapshot(snapshotKey), /快照/);
});

test('cancels snapshot reads before or during API access', async (t) => {
  const { requests, handles } = fakeLocalApi(t, [{ pending: true }]);
  const before = new AbortController();
  before.abort();
  await assert.rejects(readSnapshot(snapshotKey, before.signal), { name: 'AbortError' });
  await assert.rejects(readSnapshotFile(snapshotKey, 'file:///tmp/ignored.html', before.signal), {
    name: 'AbortError',
  });
  assert.equal(requests.length, 0);
  const during = new AbortController();
  const pending = readSnapshot(snapshotKey, during.signal);
  during.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(handles[0].destroyed, true);
});

test('accepts encoded local PDF file URLs without reading the file', () => {
  assert.equal(localPdfPath(pdfUrl), pdfPath);
  assert.equal(localPdfPath(` \n${pdfUrl}\n `), pdfPath);
});

test('rejects network, UNC, relative, non-PDF, malformed, and decorated file URLs', () => {
  for (const value of [
    'https://example.test/paper.pdf',
    'http://127.0.0.1/paper.pdf',
    'zotero://open-pdf/library/items/PDFKEY12',
    'file://example.test/share/paper.pdf',
    'file://127.0.0.1/share/paper.pdf',
    'file://localhost/tmp/paper.pdf',
    'file:////server/share/paper.pdf',
    'file:///\\\\server/share/paper.pdf',
    '\\\\server\\share\\paper.pdf',
    'paper.pdf',
    'file:paper.pdf',
    'file:/tmp/paper.pdf',
    'file:///tmp/paper.html',
    'file:///tmp/paper.pdf?download=1',
    'file:///tmp/paper.pdf#page=1',
    'file:///tmp/paper%00.pdf',
    'file:///tmp/paper%0A.pdf',
    'file:///tmp/paper%2Fname.pdf',
    'file:///tmp/paper.pdf\nfile:///tmp/another.pdf',
  ])
    assert.throws(() => localPdfPath(value), /安全的本机 PDF/, value);
});

test('searches only the fixed loopback API with GET and an encoded query', async (t) => {
  const { requests } = fakeLocalApi(t, [{ body: JSON.stringify([apiPaper()]) }, { body: '[]' }]);
  const query = ' 标题 & 作者/测试? ';
  assert.deepEqual(await searchZoteroPapers(query), [samplePaper]);
  await searchZoteroPapers();
  for (const request of requests) {
    assert.equal(request.hostname, '127.0.0.1');
    assert.equal(request.port, 23119);
    assert.equal(request.method, 'GET');
    assert.equal(request.agent, false);
    assert.equal(request.auth, undefined);
    assert.deepEqual(request.headers, { Accept: 'application/json, text/plain' });
    const url = new URL(request.path!, 'http://127.0.0.1:23119');
    assert.equal(url.pathname, '/api/users/0/items/top');
    assert.equal(url.searchParams.get('limit'), '50');
    assert.equal(url.searchParams.get('sort'), 'dateModified');
    assert.equal(url.searchParams.get('direction'), 'desc');
    assert.equal(url.searchParams.get('itemType'), '-note');
  }
  assert.equal(new URL(requests[0].path!, 'http://127.0.0.1').searchParams.get('q'), query.trim());
  assert.equal(new URL(requests[1].path!, 'http://127.0.0.1').searchParams.has('q'), false);
});

test('attachment metadata and PDF URL use only their prescribed endpoints', async (t) => {
  const { requests } = fakeLocalApi(t, [{ body: '[]' }, { body: pdfUrl }]);
  assert.deepEqual(await getPdfAttachments('PAPER123'), []);
  assert.equal(await resolvePdfPath('PDFKEY12'), pdfPath);
  assert.deepEqual(
    requests.map((request) => request.path),
    ['/api/users/0/items/PAPER123/children', '/api/users/0/items/PDFKEY12/file/view/url'],
  );
});

test('invalid item keys or page numbers fail before any request', async (t) => {
  const { requests } = fakeLocalApi(t, []);
  const app = {} as App;
  for (const key of ['../items', 'PDFKEY12?x=1', 'lowercas', '', 'PDFKEY1/']) {
    await assert.rejects(getPdfAttachments(key), /编号无效/);
    await assert.rejects(resolvePdfPath(key), /编号无效/);
    await assert.rejects(openZoteroPdf(app, key), /编号无效/);
  }
  for (const page of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(openZoteroPdf(app, 'PDFKEY12', page), /页码必须是正整数/);
  }
  assert.equal(requests.length, 0);
});

test('reports malformed JSON, denied access and connection failures in Chinese', async (t) => {
  fakeLocalApi(t, [{ body: 'not json' }, { status: 403 }, { error: true }]);
  await assert.rejects(searchZoteroPapers(), /数据格式无效/);
  await assert.rejects(searchZoteroPapers(), /启用本地 API/);
  await assert.rejects(searchZoteroPapers(), /无法连接 Zotero/);
});

test('never follows a redirect even when a Location header is returned', async (t) => {
  const { requests } = fakeLocalApi(t, [
    { status: 302, headers: { location: 'https://example.test/secret.pdf' } },
  ]);
  await assert.rejects(resolvePdfPath('PDFKEY12'), /302/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].hostname, '127.0.0.1');
});

test('limits response size', async (t) => {
  const { handles } = fakeLocalApi(t, [{ body: 'x'.repeat(4 * 1024 * 1024 + 1) }]);
  await assert.rejects(searchZoteroPapers(), /数据过大/);
  assert.equal(handles[0].destroyed, true);
});

test('cancels requests before starting and while in flight', async (t) => {
  const { requests, handles } = fakeLocalApi(t, [{ pending: true }]);
  const before = new AbortController();
  before.abort();
  await assert.rejects(searchZoteroPapers('a', before.signal), { name: 'AbortError' });
  assert.equal(requests.length, 0);
  const during = new AbortController();
  const pending = searchZoteroPapers('a', during.signal);
  during.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(handles[0].destroyed, true);
});

test('debounces typing and immediately settles superseded searches', async () => {
  const queries: string[] = [];
  const search = new DebouncedPaperSearch(async (query = '') => {
    queries.push(query);
    return [samplePaper];
  }, 5);
  const first = search.run('t');
  const second = search.run('test');
  assert.deepEqual(await first, { papers: [], cancelled: true });
  assert.deepEqual(await second, { papers: [samplePaper] });
  assert.deepEqual(queries, ['test']);
});

test('aborts old in-flight searches and ignores a late response', async () => {
  let resolveOld!: (papers: ZoteroPaper[]) => void;
  let started!: () => void;
  let oldSignal: AbortSignal | undefined;
  const oldStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const search = new DebouncedPaperSearch(async (query = '', signal) => {
    if (query === 'old') {
      oldSignal = signal;
      started();
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    }
    return [samplePaper];
  }, 0);
  const old = search.run('old');
  await oldStarted;
  const latest = search.run('new');
  assert.equal(oldSignal?.aborted, true);
  assert.deepEqual(await old, { papers: [], cancelled: true });
  const latestResult = await latest;
  resolveOld([{ ...samplePaper, title: '过时结果' }]);
  await Promise.resolve();
  assert.deepEqual(latestResult, { papers: [samplePaper] });
});

test('returns a clear search error and cancels pending work on modal close', async () => {
  const failure = new Error('模拟错误');
  const search = new DebouncedPaperSearch(async () => {
    throw failure;
  }, 0);
  assert.deepEqual(await search.run('test'), { papers: [], error: failure });
  const cancelled = search.run('new');
  search.cancel();
  assert.deepEqual(await cancelled, { papers: [], cancelled: true });
});

function fakeApp(existingPath?: string, foundFile = true) {
  const file = { path: `file:${pdfPath}` } as TFile;
  const opened: Array<{ file: TFile; state: OpenViewState | undefined }> = [];
  const requestedPaths: string[] = [];
  const leafRequests: unknown[] = [];
  const revealed: WorkspaceLeaf[] = [];
  const leaf = {
    getViewState: () => ({ type: 'pdf', state: { file: existingPath } }),
    openFile: async (selectedFile: TFile, state?: OpenViewState) => {
      opened.push({ file: selectedFile, state });
    },
  } as unknown as WorkspaceLeaf;
  const app = {
    vault: {
      getFileByPath: (path: string) => {
        requestedPaths.push(path);
        return foundFile ? file : null;
      },
    },
    workspace: {
      iterateAllLeaves: (callback: (leaf: WorkspaceLeaf) => void) => {
        if (existingPath) callback(leaf);
      },
      getLeaf: (type: unknown) => {
        leafRequests.push(type);
        return leaf;
      },
      revealLeaf: async (selected: WorkspaceLeaf) => {
        revealed.push(selected);
      },
    },
  } as unknown as App;
  return { app, file, leaf, opened, requestedPaths, leafRequests, revealed };
}

test('reuses the existing PDF tab and navigates to the requested page and attachment', async (t) => {
  fakeLocalApi(t, [{ body: pdfUrl }]);
  const setup = fakeApp(`file:${pdfPath}`);
  await openZoteroPdf(setup.app, 'PDFKEY12', 17);
  assert.deepEqual(setup.requestedPaths, [`file:${pdfPath}`]);
  assert.deepEqual(setup.leafRequests, []);
  assert.deepEqual(setup.opened, [
    { file: setup.file, state: { active: true, eState: { subpath: '#page=17&zt-attachment=PDFKEY12' } } },
  ]);
  assert.deepEqual(setup.revealed, [setup.leaf]);
});

test('opens one tab for a new PDF and defaults to page one', async (t) => {
  fakeLocalApi(t, [{ body: pdfUrl }]);
  const setup = fakeApp();
  await openZoteroPdf(setup.app, 'PDFKEY12');
  assert.deepEqual(setup.leafRequests, ['tab']);
  assert.equal(setup.opened[0].state?.eState?.subpath, '#page=1&zt-attachment=PDFKEY12');
  assert.deepEqual(setup.revealed, []);
});

test('reports a missing ZotLit file bridge without opening a tab', async (t) => {
  fakeLocalApi(t, [{ body: pdfUrl }]);
  const setup = fakeApp(undefined, false);
  await assert.rejects(openZoteroPdf(setup.app, 'PDFKEY12'), /ZotLit 已启用/);
  assert.deepEqual(setup.leafRequests, []);
  assert.deepEqual(setup.opened, []);
});
