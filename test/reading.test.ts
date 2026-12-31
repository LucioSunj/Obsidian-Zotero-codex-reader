import test from 'node:test';
import assert from 'node:assert/strict';
import type { App, TFile, View } from 'obsidian';
import { Reading, anchorContext, safeAnswer, withSource, type Context, type Clip } from '../src/reading';
import { loadState } from '../src/notes';
import { paperFromView } from '../src/pdf';

type TranslationOptions = Parameters<Reading['codex']['ask']>[2] & {
  onText?: (text: string) => void;
};

function fixture() {
  let note = 'Saved text from the note';
  const file = { basename: 'Test', name: 'Test.md', path: 'Case/Test.md', extension: 'md' } as TFile;
  const packets: Record<string, any>[] = [];
  const app = {
    vault: {
      getFileByPath: (path: string) => (file.path === path ? file : null),
      cachedRead: async () => note,
      getName: () => 'Test Library',
      process: async (_: TFile, process: (x: string) => string) => {
        note = process(note);
        return note;
      },
    },
    workspace: { getLeavesOfType: () => [] },
  } as unknown as App;
  const view = {
    getViewType: () => 'pdf',
    getState: () => ({ file: 'file:/my/personal/storage/ABCDE123/sample.pdf', page: 4 }),
    viewer: {
      child: {
        pdfViewer: {
          pdfDocument: {
            numPages: 8,
            getPage: async (n: number) => ({
              getTextContent: async () => ({ items: [{ str: 'Text of page ' + n }] }),
            }),
          },
        },
      },
    },
  } as unknown as View;
  const paper = paperFromView(view)!;
  const ctx = { id: paper.id, title: paper.title, paper, view };
  const data = loadState(null);
  data.bindings[ctx.id] = { path: file.path, title: 'Article' };
  const reading = new Reading(app, data, () => {});
  const room = reading.getRoom(ctx.id);
  const responses = ['Default response'];
  reading.codex.ask = async (input) => {
    packets.push(JSON.parse(input));
    return responses.shift() || 'Next answer';
  };
  const lookups: string[] = [];
  reading.search.search = async (query) => {
    lookups.push(query);
    return [{ path: 'Match.md', line: 3, score: 1, excerpt: 'example extract' }];
  };
  const md: Context = { id: 'note:' + file.path, note: file, title: file.basename };
  return { app, file, data, reading, ctx, room, md, packets, lookups, responses, content: () => note };
}
test('switching between a paper and its Markdown note keeps their question drafts separate', async () => {
  const f = fixture();
  f.room.draft = 'question';
  const noteRoom = f.reading.getRoom(f.md.id);
  assert.equal(noteRoom.draft, '');
  noteRoom.draft = 'local scratch';
  assert.equal(f.room.draft, 'question');
  await f.reading.submit(f.ctx, f.room.draft);
  assert.ok(!JSON.stringify(f.packets).includes('local scratch'));
  assert.equal(noteRoom.draft, 'local scratch');
});
test('a follow-up typed while waiting survives the previous answer', async () => {
  const f = fixture();
  f.reading.codex.ask = async () => {
    f.room.draft = 'next question';
    return 'answer';
  };
  await f.reading.submit(f.ctx, 'previous question');
  assert.equal(f.room.draft, 'next question');
  assert.equal(safeAnswer('$i<j$'), '$i<j$');
});
test('changing settings between search and answer affects only the next message in any document', async () => {
  const f = fixture();
  const sent: unknown[] = [];
  Object.assign(f.data.settings, { model: 'auto', chatSpeed: 'fast', chatEffort: 'auto' });
  f.reading.codex.ask = async (_prompt, _rules, opts) => {
    sent.push([opts.model, opts.chatSpeed, opts.chatEffort]);
    if (sent.length === 1) {
      opts.onChatRoute?.({ model: 'gpt-test-a', tier: 'priority', effort: 'high' });
      Object.assign(f.data.settings, { model: 'gpt-test-b', chatSpeed: 'standard', chatEffort: 'low' });
      return '<vault-search>paper</vault-search>';
    }
    return 'ok';
  };
  const first = await f.reading.submit(f.ctx, '解释一下这个概念');
  assert.equal(first?.chatRoute?.effort, 'high');
  assert.equal(first?.chatRoute?.tier, 'priority');
  await f.reading.submit(f.md, '下一条消息');
  assert.deepEqual(sent, [
    ['auto', 'fast', 'auto'],
    ['gpt-test-a', 'fast', 'high'],
    ['gpt-test-b', 'standard', 'low'],
  ]);
});
test('normal chat supplies current note and page, never exposes paper path, and keeps followups scoped', async () => {
  const f = fixture();
  const t = await f.reading.submit(f.ctx, '概括当前页');
  assert.equal(t?.answer, 'Default response');
  assert.equal(f.content(), 'Saved text from the note');
  const request = f.packets[0];
  assert.ok(request.note.text.startsWith('Saved text'));
  assert.ok(request.paper.text.includes('Text of page 4'));
  assert.ok(!JSON.stringify(request).includes('/my/personal'));
  await f.reading.submit(f.ctx, '再讲一遍');
  assert.equal(f.packets[1].history.at(-1).assistant, t!.answer);
  await f.reading.submit(f.md, '另一篇');
  assert.deepEqual(f.packets[2].history, []);
  assert.ok(!f.packets[2].paper);
  assert.ok(!t?.context.view);
});
test('deliberate click saves an ordinary answer once and permits undo', async () => {
  const f = fixture(),
    t = (await f.reading.submit(f.ctx, '总结'))!;
  await f.reading.save(t, t.dest);
  await f.reading.save(t, t.dest);
  assert.equal(f.content().split('Default response').length, 2);
  assert.ok(f.content().includes('item=ABCDE123&page=4'));
  await f.reading.notes.undo(t.receipt);
  assert.equal(f.content(), 'Saved text from the note');
});
test('direct write and one-turn opt-out remain independent of the Markdown editor', async () => {
  const f = fixture();
  f.room.suppressWrite = true;
  const a = await f.reading.submit(f.ctx, '写入笔记：整理');
  assert.equal(a!.write, false);
  assert.equal(f.content(), 'Saved text from the note');
  const b = await f.reading.submit(f.ctx, '写入笔记：概括整篇论文');
  assert.ok(b!.receipt && f.content().includes('Next answer'));
  assert.ok(f.packets[1].paper.text.includes('Text of page 8'));
  assert.equal(f.packets.length, 2);
});
test('unlinked PDFs stop explicit writes before an inference can start', async () => {
  const f = fixture();
  delete f.data.bindings[f.ctx.id];
  await assert.rejects(f.reading.submit(f.ctx, '帮我写入笔记'), /关联/);
  assert.equal(f.packets.length, 0);
  const t = await f.reading.submit(f.ctx, '普通问题');
  assert.ok(t?.answer);
  assert.ok(!f.packets[0].note);
});
test('selected page is pinned across navigation, citation pages deduplicate and local paths stay private', async () => {
  const f = fixture();
  const clips: Clip[] = [
    { text: 'fragment', label: 'sample', page: 2 },
    { text: 'another', label: 'sample', page: 3 },
    { text: 'same', label: 'sample', page: 2 },
  ];
  f.room.clips = clips;
  assert.equal(anchorContext(f.ctx, '当前页', clips).paper?.page, 4);
  const t = await f.reading.submit(f.ctx, '根据这几个选段写入笔记');
  assert.equal(t?.context.paper?.page, 2);
  assert.ok(f.packets[0].paper.text.includes('Text of page 2'));
  assert.equal(f.packets[0].selections.length, 3);
  assert.equal(f.room.clips.length, 0);
  assert.ok(!f.content().includes('/my/personal'));
  assert.equal((f.content().match(/item=ABCDE123&page=2/g) || []).length, 1);
  assert.equal((f.content().match(/item=ABCDE123&page=3/g) || []).length, 1);
  assert.ok(!f.content().includes('page=4'));
  assert.ok(withSource(f.app, 'Body', f.ctx.paper).includes('vault=Test+Library'));
});
test('autonomous search is a bounded request to local code, followed by grounded excerpts', async () => {
  const f = fixture();
  f.responses.splice(0, 1, '<vault-search>retrieval model</vault-search>', 'Result [[Match]]');
  const t = await f.reading.submit(f.ctx, 'Compare it with what I wrote earlier');
  assert.equal(t?.answer, 'Result [[Match]]');
  assert.deepEqual(f.lookups, ['retrieval model']);
  assert.equal(f.packets[0].allowSearch, true);
  assert.equal(f.packets[1].allowSearch, false);
  assert.deepEqual(f.packets[1].related, [{ path: 'Match.md', line: 3, excerpt: 'example extract' }]);
});
test('explicit search uses the requested term, generic requests delegate topic selection', async () => {
  const f = fixture();
  f.data.settings.search = 'ask';
  await f.reading.submit(f.ctx, '解释');
  assert.equal(f.packets[0].allowSearch, false);
  await f.reading.submit(f.ctx, '/查找 论文关键词');
  assert.deepEqual(f.lookups, ['论文关键词']);
  f.responses.push('<vault-search>specific</vault-search>', 'Answer');
  await f.reading.submit(f.ctx, '在仓库中查找与当前内容相关的笔记，说明它们之间的联系。');
  assert.equal(f.packets[2].mustSearch, true);
  assert.deepEqual(f.lookups, ['论文关键词', 'specific']);
});
test('a disabled search, an opt-out or repeated tool marker cannot run more searches or write a command into a note', async () => {
  const f = fixture();
  f.data.settings.search = 'off';
  f.responses.splice(0, 1, '<vault-search>secret</vault-search>');
  const t = await f.reading.submit(f.ctx, '在仓库中查找笔记，写入笔记');
  assert.ok(t?.error && !t.receipt);
  f.data.settings.search = 'auto';
  await f.reading.submit(f.ctx, '只根据当前页回答，不要查库');
  assert.equal(f.packets[1].allowSearch, false);
  assert.equal(f.lookups.length, 0);
  f.responses.push('<vault-search>first</vault-search>', '<vault-search>second</vault-search>');
  const r = await f.reading.submit(f.ctx, '写入笔记：结合以往想法');
  assert.ok(r?.error);
  assert.deepEqual(f.lookups, ['first']);
  assert.ok(!f.content().includes('vault-search'));
});
test('relink while a request is in flight never redirects the automatic save', async () => {
  const f = fixture();
  f.reading.codex.ask = async () => {
    f.data.bindings[f.ctx.id] = { path: 'Elsewhere.md', title: 'different' };
    return 'Keep in chat';
  };
  const t = await f.reading.submit(f.ctx, '写入笔记：这一页有什么见解');
  assert.ok(t?.error && t.answer === 'Keep in chat' && !t.receipt);
  assert.equal(f.content(), 'Saved text from the note');
});
test('cancelled turn cannot write a late answer', async () => {
  const f = fixture();
  f.reading.codex.ask = async () => {
    f.room.pending!.abort();
    return 'Never write this';
  };
  const t = await f.reading.submit(f.ctx, '写入笔记：保存');
  assert.equal(t?.error, '已停止');
  assert.equal(f.content(), 'Saved text from the note');
});
test('translation is isolated, cached and excludes page, history, other notes and model-directed actions', async () => {
  const f = fixture();
  const ctrl = new AbortController();
  const once = await f.reading.translate('mechanism', ctrl.signal, () => {});
  const twice = await f.reading.translate('mechanism', ctrl.signal, () => {});
  assert.equal(once, twice);
  assert.deepEqual(f.packets, [{ text: 'mechanism', target: '简体中文' }]);
  assert.equal(f.room.turns.length, 0);
  assert.equal(f.lookups.length, 0);
  await assert.rejects(f.reading.translate('A'.repeat(6001), ctrl.signal, () => {}));
});
test('translation cache tolerates PDF extraction whitespace without changing submitted text', async () => {
  const f = fixture();
  const source = '  A mecha\u00ad\nnism\u00a0  works.\nAcross\tlines.\r\n \r\nNext paragraph: $x  + y$  ';
  const answer = await f.reading.translate(source, new AbortController().signal, () => {});
  const equivalent = 'A mechanism works. Across lines.\n\nNext paragraph: $x  + y$';
  assert.equal(f.reading.cachedTranslation(equivalent), answer);
  assert.equal(await f.reading.translate(equivalent, new AbortController().signal, () => {}), answer);
  assert.deepEqual(f.packets, [{ text: source.trim(), target: '简体中文' }]);
  assert.equal(f.reading.cachedTranslation(equivalent.replace('\n\n', ' ')), undefined);
  assert.equal(f.reading.cachedTranslation(equivalent.replace('$x  + y$', '$x + y$')), undefined);
});
test('translation cache preserves real hyphens, notation and math line breaks', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  for (const [source, different] of [
    ['well-\nbeing', 'wellbeing'],
    ['a − b', 'a - b'],
    ['$a^2$', '$a²$'],
    ['$$x\\\\\ny$$', '$$x\\\\ y$$'],
    ['\\[x\ny\\]', '\\[x y\\]'],
    ['```\na  b\n```', '```\na b\n```'],
    ['first\u00ad\n\nsecond', 'first second'],
  ]) {
    await f.reading.translate(source, signal, () => {});
    assert.equal(f.reading.cachedTranslation(different), undefined, source);
  }
});
test('translation cache keeps the 240 most recently used selections only in memory', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  for (let i = 0; i < 240; i++) await f.reading.translate('entry ' + i, signal, () => {});
  assert.ok(f.reading.cachedTranslation('entry 0'));
  await f.reading.translate('entry 240', signal, () => {});
  assert.ok(f.reading.cachedTranslation('entry 0'));
  assert.equal(f.reading.cachedTranslation('entry 1'), undefined);
  assert.ok(f.reading.cachedTranslation('entry 239'));
  assert.equal(f.packets.length, 241);
  assert.ok(!JSON.stringify(f.data).includes('entry'));
  assert.equal(fixture().reading.cachedTranslation('entry 0'), undefined);
});
test('translation cache isolates language and translation model while ignoring the chat model', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const original = await f.reading.translate('selection', signal, () => {});
  f.data.settings.model = 'different-chat-model';
  assert.equal(f.reading.cachedTranslation('selection'), original);
  f.data.settings.language = 'English';
  assert.equal(f.reading.cachedTranslation('selection'), undefined);
  await f.reading.translate('selection', signal, () => {});
  f.data.settings.translateModel = 'another-translation-model';
  assert.equal(f.reading.cachedTranslation('selection'), undefined);
  await f.reading.translate('selection', signal, () => {});
  f.data.settings.language = '简体中文';
  assert.equal(f.reading.cachedTranslation('selection'), undefined);
  f.data.settings.translateModel = 'auto';
  assert.equal(f.reading.cachedTranslation('selection'), original);
  assert.deepEqual(
    f.packets.map((p) => p.target),
    ['简体中文', 'English', 'English'],
  );
});
test('an aborted signal cannot read a cached translation or start a new request', async () => {
  const f = fixture();
  await f.reading.translate('cached', new AbortController().signal, () => {});
  const ctrl = new AbortController();
  ctrl.abort();
  assert.throws(() => f.reading.cachedTranslation('cached', ctrl.signal), { name: 'AbortError' });
  await assert.rejects(
    f.reading.translate('cached', ctrl.signal, () => {}),
    { name: 'AbortError' },
  );
  await assert.rejects(
    f.reading.translate('uncached', ctrl.signal, () => {}),
    { name: 'AbortError' },
  );
  assert.equal(f.packets.length, 1);
});
test('translation reports accumulated provisional text and caches only the final successful answer', async () => {
  const f = fixture();
  let options: TranslationOptions | undefined;
  let finish!: (answer: string) => void;
  f.reading.codex.ask = async (_input, _rules, opts) => {
    options = opts;
    return new Promise<string>((resolve) => (finish = resolve));
  };
  const chunks: string[] = [];
  const steps: string[] = [];
  const answer = f.reading.translate(
    'source',
    new AbortController().signal,
    (s) => steps.push(s),
    (s) => chunks.push(s),
  );
  options!.onStep?.('working');
  options!.onText?.('<img src="inert">');
  options!.onText?.('<img src="inert"> first sentence');
  assert.deepEqual(chunks, ['<img src="inert">', '<img src="inert"> first sentence']);
  assert.equal(f.reading.cachedTranslation('source'), undefined);
  finish('Complete translation');
  assert.equal(await answer, 'Complete translation');
  assert.equal(f.reading.cachedTranslation('source'), 'Complete translation');
  options!.onText?.('late text');
  options!.onStep?.('late step');
  assert.equal(chunks.length, 2);
  assert.deepEqual(steps, ['working']);
});
test('a cancelled translation drops late progress and final text without warming the cache', async () => {
  const f = fixture();
  let options: TranslationOptions | undefined;
  let finish!: (answer: string) => void;
  f.reading.codex.ask = async (_input, _rules, opts) => {
    options = opts;
    return new Promise<string>((resolve) => (finish = resolve));
  };
  const ctrl = new AbortController();
  const chunks: string[] = [];
  const steps: string[] = [];
  const answer = f.reading.translate(
    'source',
    ctrl.signal,
    (s) => steps.push(s),
    (s) => chunks.push(s),
  );
  options!.onText?.('before cancel');
  ctrl.abort();
  assert.equal(options!.signal.aborted, true);
  options!.onText?.('after cancel');
  options!.onStep?.('after cancel');
  finish('Late final answer');
  await assert.rejects(answer, { name: 'AbortError' });
  assert.deepEqual(chunks, ['before cancel']);
  assert.deepEqual(steps, []);
  assert.equal(f.reading.cachedTranslation('source'), undefined);
});
test('failed and empty translations never cache partial text and can be retried', async () => {
  const f = fixture();
  const chunks: string[] = [];
  const signal = new AbortController().signal;
  f.reading.codex.ask = async (_input, _rules, opts) => {
    const options: TranslationOptions = opts;
    options.onText?.('unfinished');
    throw new Error('request failed');
  };
  await assert.rejects(
    f.reading.translate(
      'source',
      signal,
      () => {},
      (s) => chunks.push(s),
    ),
    /request failed/,
  );
  assert.deepEqual(chunks, ['unfinished']);
  assert.equal(f.reading.cachedTranslation('source'), undefined);
  f.reading.codex.ask = async () => '   ';
  await assert.rejects(
    f.reading.translate('source', signal, () => {}),
    /完整译文/,
  );
  assert.equal(f.reading.cachedTranslation('source'), undefined);
  f.reading.codex.ask = async () => 'Complete';
  assert.equal(await f.reading.translate('source', signal, () => {}), 'Complete');
});
test('settings changed during translation cannot put the answer under the new settings', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  let finish!: (answer: string) => void;
  f.reading.codex.ask = async () => new Promise<string>((resolve) => (finish = resolve));
  const answer = f.reading.translate('source', signal, () => {});
  f.data.settings.language = 'English';
  f.data.settings.translateModel = 'new-model';
  finish('Original settings answer');
  await answer;
  assert.equal(f.reading.cachedTranslation('source'), undefined);
  f.data.settings.language = '简体中文';
  f.data.settings.translateModel = 'auto';
  assert.equal(f.reading.cachedTranslation('source'), 'Original settings answer');
});
test('disposing reading aborts translations, drops progress and clears memory', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  await f.reading.translate('cached', signal, () => {});
  let options: TranslationOptions | undefined;
  let finish!: (answer: string) => void;
  let disposed = 0;
  const codex: Reading['codex'] & { dispose?: () => void } = f.reading.codex;
  codex.dispose = () => disposed++;
  codex.ask = async (_input, _rules, opts) => {
    options = opts;
    return new Promise<string>((resolve) => (finish = resolve));
  };
  const chunks: string[] = [];
  const answer = f.reading.translate(
    'pending',
    signal,
    () => {},
    (s) => chunks.push(s),
  );
  f.reading.dispose();
  assert.equal(disposed, 1);
  assert.equal(options!.signal.aborted, true);
  options!.onText?.('late text');
  finish('late answer');
  await assert.rejects(answer, { name: 'AbortError' });
  assert.deepEqual(chunks, []);
  assert.throws(() => f.reading.cachedTranslation('cached'), { name: 'AbortError' });
  await assert.rejects(
    f.reading.translate('source', signal, () => {}),
    { name: 'AbortError' },
  );
});
test('generated answers neutralize active HTML, file embeds and executable data queries', () => {
  const safe = safeAnswer(
    '![[demo.pdf]] ![x](https://a.test/img.png) <img src="fake"> [run](obsidian://x)\n```dataviewjs\n1\n```',
  );
  assert.ok(
    !safe.includes('![') &&
      !safe.includes('<img') &&
      !safe.includes('(obsidian:') &&
      !safe.includes('```dataviewjs'),
  );
});
