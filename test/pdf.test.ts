import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { View } from 'obsidian';
import { paperFromView, paperSource, paperText, pdfSelection } from '../src/pdf.js';

type Item = { str?: string; hasEOL?: boolean; transform?: number[]; width?: number; height?: number };
type Page = { getTextContent(): Promise<{ items: Item[] }> };
type Pdf = { numPages: number; getPage(page: number): Promise<Page> };

function fixture(
  options: {
    path?: string;
    page?: number;
    pages?: number;
    items?: (page: number) => Item[];
  } = {},
) {
  const path = options.path ?? 'Papers/实验报告.pdf';
  const calls: number[] = [];
  const textCalls: number[] = [];
  const document: Pdf = {
    numPages: options.pages ?? 12,
    async getPage(page) {
      calls.push(page);
      return {
        async getTextContent() {
          textCalls.push(page);
          return { items: options.items?.(page) ?? [{ str: `Synthetic page ${page}` }] };
        },
      };
    },
  };
  const viewer = {
    pdfDocument: document,
    pdfViewer: { currentPageNumber: options.page ?? 2, pagesCount: options.pages ?? 12 },
  };
  const shape = {
    file: { path } as { path: string } | null,
    getViewType: () => 'pdf',
    getState: (): Record<string, unknown> => ({ file: path }),
    viewer: { child: { pdfViewer: viewer } },
  };
  const view = shape as unknown as View;
  return { view, shape, viewer, document, calls, textCalls, paper: () => paperFromView(view)! };
}

test('external Zotero identity uses the attachment key across path/URL and filename changes', () => {
  const a = fixture({
    path: 'file:/Users/Synthetic/Zotero/storage/demoab23/Example et al. - 2026 - 实验.pdf',
    page: 3,
  });
  const b = fixture({
    path: 'file:///Users/Other/Zotero/storage/DEMOAB23/Renamed%20%E5%AE%9E%E9%AA%8C.pdf',
    page: 3,
  });
  b.shape.file = null;
  assert.equal(a.paper().id, 'zotero:DEMOAB23');
  assert.equal(a.paper().id, b.paper().id);
  assert.equal(b.paper().title, 'Renamed 实验');
  assert.equal(b.paper().zoteroKey, 'DEMOAB23');
  const source = paperSource(a.paper());
  assert.match(source, /zotero:\/\/open-pdf\/library\/items\/DEMOAB23\?page=3/);
  assert.doesNotMatch(source, /Users|Synthetic|storage|file:/);
  assert.deepEqual(a.calls, []);
});

test('Unicode normalization, Windows file URLs, and title whitespace are stable', () => {
  const a = fixture({
    path: 'file:///C:/Users/Synthetic/Zotero/storage/AB12CD34/Cafe%CC%81%E3%80%80%20study.pdf',
  });
  const b = fixture({ path: 'C:\\Users\\Synthetic\\Zotero\\storage\\AB12CD34\\Café　 study.pdf' });
  assert.equal(a.paper().id, b.paper().id);
  assert.equal(a.paper().title, 'Café study');
  assert.equal(a.paper().path, 'C:/Users/Synthetic/Zotero/storage/AB12CD34/Café　 study.pdf');
  assert.equal(
    fixture({ path: './Papers/Café.pdf' }).paper().id,
    fixture({ path: 'Papers/Café.pdf' }).paper().id,
  );
});

test('vault PDFs retain their vault identity and physical-page wikilinks', () => {
  const f = fixture({ path: 'Papers/中文 文献.pdf', page: 7, pages: 20 });
  assert.deepEqual(f.paper(), {
    id: 'vault:Papers/中文 文献.pdf',
    title: '中文 文献',
    path: 'Papers/中文 文献.pdf',
    page: 7,
    pages: 20,
  });
  assert.equal(paperSource(f.paper()), '[[Papers/中文 文献.pdf#page=7|中文 文献 · 第 7 页]]');
  const storage = fixture({ path: 'References/storage/AB12CD34/Paper.pdf' }).paper();
  assert.equal(storage.zoteroKey, undefined);
  assert.match(storage.id, /^vault:/);
  const literal = fixture({ path: 'Papers/100%20results.pdf' }).paper();
  assert.equal(literal.path, 'Papers/100%20results.pdf');
  assert.match(paperSource(literal), /100%2520results/);
});

test('metadata tolerates loading/missing state and refuses non-PDF views', () => {
  const f = fixture();
  f.shape.getViewType = () => 'markdown';
  assert.equal(f.paper(), null);
  f.shape.getViewType = () => 'pdf';
  f.shape.file = null;
  f.shape.getState = () => {
    throw new Error('synthetic unavailable state');
  };
  assert.equal(f.paper(), null);
  f.shape.file = { path: 'Papers/Fallback.pdf' };
  assert.equal(f.paper().title, 'Fallback');
  f.shape.getViewType = () => {
    throw new Error('synthetic unloaded view');
  };
  assert.equal(f.paper(), null);
  const loading = {
    getViewType: () => 'pdf',
    getState: () => ({ file: 'Papers/Loading.pdf', page: 8 }),
  } as unknown as View;
  assert.equal(paperFromView(loading)?.page, 8);
  assert.equal(paperFromView(loading)?.pages, 8);
});

test('page metadata is finite, positive, and clamped to physical page count', () => {
  const f = fixture({ page: 200, pages: 9 });
  assert.equal(f.paper().page, 9);
  f.viewer.pdfViewer.currentPageNumber = Number.NaN;
  assert.equal(f.paper().page, 1);
  f.document.numPages = Number.NaN;
  assert.equal(f.paper().pages, 9);
});

test('sources escape Markdown labels and never expose unknown external paths', () => {
  const f = fixture({ path: 'Papers/a[b]|c#d.pdf' });
  const source = paperSource(f.paper());
  assert.match(source, /Papers\/a%5Bb%5D%7Cc%23d.pdf#page=2/);
  assert.match(source, /a\\\[b\\\]\\\|c#d/);
  const external = fixture({ path: 'file:/Users/Synthetic/Private/Unknown.pdf' }).paper();
  assert.match(external.id, /^external:[0-9a-f]{16}$/);
  assert.equal(paperSource(external), 'Unknown · 第 2 页');
  assert.doesNotMatch(external.id + paperSource(external), /Users|Private|file:/);
});

test('current-page extraction reads only that page even in a huge document', async () => {
  const f = fixture({
    page: 75,
    pages: 100_000,
    items: () => [{ str: '摘' }, { str: '要', hasEOL: true }, { str: 'A\u00a0naïve' }, { str: 'reader.' }],
  });
  assert.equal(await paperText(f.view, f.paper()), '[第 75 页]\n摘要\nA naïve reader.');
  assert.deepEqual(f.calls, [75]);
  assert.deepEqual(f.textCalls, [75]);
});

test('PDF text geometry preserves touching glyphs and separate physical lines', async () => {
  const f = fixture({
    items: () => [
      { str: 'micro', transform: [10, 0, 0, 10, 0, 100], width: 25 },
      { str: 'scope', transform: [10, 0, 0, 10, 25, 100], width: 25 },
      { str: '第二行', transform: [10, 0, 0, 10, 0, 80], hasEOL: true },
      { str: '\tCafé\r\n  文本\u0000' },
      {},
    ],
  });
  assert.equal(await paperText(f.view, f.paper()), '[第 2 页]\nmicroscope\n第二行\nCafé\n文本');
});

test('character limits are enforced without breaking Unicode surrogate pairs', async () => {
  const f = fixture({ items: () => [{ str: '😀汉字 '.repeat(100) }] });
  for (const maxChars of [1, 8, 10, 11, 12, 20, 57]) {
    const text = await paperText(f.view, f.paper(), { maxChars });
    assert.ok(text.length <= maxChars);
    assert.ok([...text].every((character) => character.length === 2 || !/[\uD800-\uDFFF]/u.test(character)));
  }
  assert.equal(await paperText(f.view, f.paper(), { maxChars: 0 }), '');
  assert.equal(await paperText(f.view, f.paper(), { maxChars: -1 }), '');
});

test('an exceptionally large page is bounded and visibly marked as truncated', async () => {
  const f = fixture({ items: () => [{ str: 'Large synthetic page. '.repeat(10_000) }] });
  const text = await paperText(f.view, f.paper(), { maxChars: 60_000 });
  assert.ok(text.length < 25_000);
  assert.ok(text.endsWith('…'));
  assert.deepEqual(f.calls, [2]);
});

test('full-paper sampling is bounded, page-aware, and honest about coverage', async () => {
  const f = fixture({
    pages: 100_000,
    page: 54_321,
    items: (page) => [{ str: `Synthetic page ${page}. ` + 'Content. '.repeat(100) }],
  });
  const text = await paperText(f.view, f.paper(), { whole: true, maxChars: 8_000 });
  assert.ok(text.length <= 8_000);
  assert.equal(f.calls.length, 24);
  assert.equal(new Set(f.calls).size, 24);
  assert.ok(f.calls.includes(1) && f.calls.includes(100_000) && f.calls.includes(54_321));
  assert.deepEqual(
    f.calls,
    [...f.calls].sort((a, b) => a - b),
  );
  assert.match(text, /全文抽样：共 100000 页，覆盖 24 页/);
  for (const page of f.calls) assert.ok(text.includes(`[第 ${page} 页]`));
});

test('whole mode covers small papers and finds query text beyond page introductions', async () => {
  const f = fixture({
    pages: 6,
    items: (page) => [
      {
        str:
          'Introductory material. '.repeat(100) +
          (page === 4 ? 'The quantum evidence is here. ' : 'General discussion. ') +
          'More material. '.repeat(100),
      },
    ],
  });
  const text = await paperText(f.view, f.paper(), {
    whole: true,
    query: 'quantum evidence',
    maxChars: 1_800,
  });
  assert.deepEqual(f.calls, [1, 2, 3, 4, 5, 6]);
  assert.match(text, /全文节选：共 6 页/);
  assert.match(text, /quantum evidence/);
  assert.ok(text.length <= 1_800);
  for (let page = 1; page <= 6; page++) assert.ok(text.includes(`[第 ${page} 页]`));
});

test('Chinese queries can select relevant page excerpts', async () => {
  const f = fixture({
    pages: 2,
    items: (page) => [
      {
        str: '前言。'.repeat(500) + (page === 2 ? '图像分类效果提升。' : '其他结论。') + '讨论。'.repeat(500),
      },
    ],
  });
  const text = await paperText(f.view, f.paper(), { whole: true, query: '图像分类效果如何', maxChars: 900 });
  assert.match(text, /图像分类效果提升/);
});

test('missing, scanned, or failed pages return empty context without error details', async () => {
  const f = fixture({ items: () => [] });
  assert.equal(await paperText(f.view, f.paper()), '');
  f.document.getPage = async () => {
    throw new Error('/Users/Synthetic/Private/forbidden.pdf');
  };
  assert.equal(await paperText(f.view, f.paper()), '');
  const loading = {
    getViewType: () => 'pdf',
    getState: () => ({ file: 'Papers/Loading.pdf' }),
  } as unknown as View;
  assert.equal(await paperText(loading, paperFromView(loading)!), '');
});

test('whole extraction skips unreadable pages and continues with labeled readable pages', async () => {
  const f = fixture({ pages: 3 });
  const original = f.document.getPage;
  f.document.getPage = async (page) => {
    if (page === 2) throw new Error('Synthetic read failure');
    return original(page);
  };
  const text = await paperText(f.view, f.paper(), { whole: true });
  assert.match(text, /全文抽样：共 3 页，覆盖 2 页/);
  assert.match(text, /\[第 1 页\]/);
  assert.match(text, /\[第 3 页\]/);
  assert.doesNotMatch(text, /failure|第 2 页/);
});

test('a pre-aborted extraction performs no page reads', async () => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(paperText(f.view, f.paper(), { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.calls, []);
});

test('abort promptly rejects a pending PDF page request without destroying the viewer', async () => {
  const f = fixture();
  f.document.getPage = () => new Promise<Page>(() => {});
  const controller = new AbortController();
  const result = paperText(f.view, f.paper(), { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(f.viewer.pdfDocument, f.document);
  assert.deepEqual(f.textCalls, []);
});

test('abort interrupts text extraction and does not start the next sampled page', async () => {
  const f = fixture();
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.document.getPage = async (page) => {
    f.calls.push(page);
    return {
      getTextContent: () => {
        started();
        return new Promise(() => {});
      },
    };
  };
  const controller = new AbortController();
  const result = paperText(f.view, f.paper(), { whole: true, signal: controller.signal });
  await began;
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(f.calls.length, 1);
});

test('a changed document cannot return stale paper content', async () => {
  const f = fixture();
  let release!: (value: Page) => void;
  f.document.getPage = () =>
    new Promise<Page>((resolve) => {
      release = resolve;
    });
  const original = f.paper();
  const result = paperText(f.view, original);
  f.viewer.pdfDocument = fixture().document;
  release({ getTextContent: async () => ({ items: [{ str: 'Old synthetic content' }] }) });
  assert.equal(await result, '');
  f.shape.file = { path: 'Papers/Different.pdf' };
  assert.equal(await paperText(f.view, original), '');
});

type FakeElement = {
  nodeType: number;
  parentElement: FakeElement | null;
  kind: string;
  page?: string;
  closest(selector: string): FakeElement | null;
  getAttribute(name: string): string | null;
};

function element(kind: string, parentElement: FakeElement | null = null, page?: string): FakeElement {
  return {
    nodeType: 1,
    parentElement,
    kind,
    page,
    closest(selector) {
      let current: FakeElement | null = this;
      while (current) {
        if (
          (selector === '.workspace-leaf-content[data-type="pdf"]' && current.kind === 'root') ||
          (selector === '.textLayer' && current.kind === 'layer') ||
          (selector === '.page[data-page-number]' && current.kind === 'page')
        )
          return current;
        current = current.parentElement;
      }
      return null;
    },
    getAttribute(name) {
      return name === 'data-page-number' ? (this.page ?? null) : null;
    },
  };
}

function selectionFixture(backwards = false, endPage = 7) {
  const root = element('root');
  const firstPage = element('page', root, '7');
  const secondPage = endPage === 7 ? firstPage : element('page', root, String(endPage));
  const first = { nodeType: 3, parentElement: element('span', element('layer', firstPage)) };
  const last = { nodeType: 3, parentElement: element('span', element('layer', secondPage)) };
  const rect = { x: 10, y: 20, top: 20, left: 10, right: 120, bottom: 60, width: 110, height: 40 } as DOMRect;
  const range = {
    startContainer: first,
    endContainer: last,
    getBoundingClientRect: () => rect,
    getClientRects: (): DOMRect[] => [rect],
  };
  const selection = {
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: backwards ? last : first,
    focusNode: backwards ? first : last,
    getRangeAt: () => range,
    toString: () => '  第一行\u00a0文本\n  second   line 😀  ',
  };
  const doc = { getSelection: () => selection } as unknown as Document;
  return { doc, root, first, last, range, selection, rect };
}

test('multiline PDF.js selections work in either direction and use physical page numbers', () => {
  for (const backwards of [false, true]) {
    const f = selectionFixture(backwards);
    const result = pdfSelection(f.doc);
    assert.equal(result?.text, '第一行 文本\nsecond line 😀');
    assert.equal(result?.page, 7);
    assert.equal(result?.root, f.root);
    assert.equal(result?.rect, f.rect);
  }
});

test('a backward selection across pages cites the first physical page in DOM order', () => {
  const f = selectionFixture(true, 8);
  assert.equal(pdfSelection(f.doc)?.page, 7);
});

test('selections outside text layers or crossing PDF leaves are rejected', () => {
  const f = selectionFixture();
  f.last.parentElement = element('span', element('layer', element('page', element('root'), '8')));
  assert.equal(pdfSelection(f.doc), null);
  const ui = selectionFixture();
  ui.first.parentElement = element('input', ui.root);
  assert.equal(pdfSelection(ui.doc), null);
  const detached = selectionFixture();
  detached.first.parentElement = element('layer');
  assert.equal(pdfSelection(detached.doc), null);
});

test('collapsed, empty, invalid-page, and unsupported selections return null', () => {
  const collapsed = selectionFixture();
  collapsed.selection.isCollapsed = true;
  assert.equal(pdfSelection(collapsed.doc), null);
  const empty = selectionFixture();
  empty.selection.toString = () => '\n\u00a0 ';
  assert.equal(pdfSelection(empty.doc), null);
  const invalid = selectionFixture();
  invalid.first.parentElement.closest('.page[data-page-number]')!.page = 'iv';
  assert.equal(pdfSelection(invalid.doc), null);
  const multi = selectionFixture();
  multi.selection.rangeCount = 2;
  assert.equal(pdfSelection(multi.doc), null);
  assert.equal(pdfSelection({ getSelection: () => null } as unknown as Document), null);
  assert.equal(
    pdfSelection({
      getSelection: () => {
        throw new Error('Synthetic detached document');
      },
    } as unknown as Document),
    null,
  );
});

test('selection rectangles fall back to a rendered line when the union is empty', () => {
  const f = selectionFixture();
  f.range.getBoundingClientRect = () => ({ width: 0, height: 0 }) as DOMRect;
  assert.equal(pdfSelection(f.doc)?.rect, f.rect);
  f.range.getClientRects = () => [];
  assert.equal(pdfSelection(f.doc), null);
});
