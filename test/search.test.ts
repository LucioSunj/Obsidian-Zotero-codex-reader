import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { App, CachedMetadata, TFile } from 'obsidian';
import { VaultSearch } from '../src/search';

type Note = { path: string; text: string; metadata?: CachedMetadata; size?: number };

function fixture(notes: Note[]) {
  const texts = new Map<string, string>();
  const metadata = new Map<string, CachedMetadata>();
  const files = notes.map((note) => {
    texts.set(note.path, note.text);
    if (note.metadata) metadata.set(note.path, note.metadata);
    const name = note.path.split('/').at(-1)!;
    return {
      path: note.path,
      name,
      basename: name.replace(/\.[^.]+$/, ''),
      extension: name.split('.').at(-1),
      stat: { mtime: 1, ctime: 1, size: note.size ?? Buffer.byteLength(note.text) },
    } as TFile;
  });
  let reads = 0;
  let readHook: ((file: TFile) => Promise<string>) | undefined;
  const app = {
    vault: {
      getMarkdownFiles: () => files,
      cachedRead: async (file: TFile) => {
        reads++;
        if (readHook) return readHook(file);
        const text = texts.get(file.path);
        if (text === undefined) throw new Error('Note is unavailable');
        return text;
      },
    },
    metadataCache: { getFileCache: (file: TFile) => metadata.get(file.path) ?? null },
  } as unknown as App;
  return {
    search: new VaultSearch(app),
    files,
    texts,
    get reads() {
      return reads;
    },
    setReadHook(hook: (file: TFile) => Promise<string>) {
      readHook = hook;
    },
  };
}

test('English title, body, tags, aliases, and links contribute to relevant results', async () => {
  const vault = fixture([
    { path: 'Gardening/Compost soil.md', text: '# Compost soil\nFood scraps improve soil.' },
    { path: 'Research.md', text: 'We measured compost soil temperature in winter.' },
    { path: 'Reading.md', text: 'A reading list.', metadata: { frontmatter: { aliases: ['compost soil'] } } },
    {
      path: 'Bookmarks.md',
      text: 'A useful reference.',
      metadata: { links: [{ link: 'Compost soil' }] } as CachedMetadata,
    },
    {
      path: 'Labels.md',
      text: 'Growing experiments.',
      metadata: { tags: [{ tag: '#compost' }, { tag: '#soil' }] } as CachedMetadata,
    },
    { path: 'Other.md', text: 'A train timetable and a boilerplate template.' },
    { path: 'Substring.md', text: 'composting soilless plants' },
  ]);
  assert.equal(vault.reads, 0, 'construction does not read notes');
  const hits = await vault.search.search('compost soil', { limit: 10 });
  assert.equal(hits[0].path, 'Gardening/Compost soil.md');
  assert.deepEqual(
    new Set(hits.map((hit) => hit.path)),
    new Set(['Gardening/Compost soil.md', 'Research.md', 'Reading.md', 'Bookmarks.md', 'Labels.md']),
  );
  assert.ok(hits.every((hit) => hit.line >= 1 && hit.score > 0));
  assert.deepEqual(await vault.search.search('unfindable narwhal'), []);
});

test('Chinese compounds and mixed English queries work without spaces', async () => {
  const vault = fixture([
    { path: '项目管理.md', text: '# 项目管理\n先明确目标，再安排负责人。' },
    { path: '团队工作.md', text: '项目的管理需要分工与反馈。' },
    { path: '知识库整理.md', text: '通过标签和双向链接整理知识库。' },
    { path: 'AI 项目.md', text: 'AI 项目管理使用每周复盘。' },
    { path: '工具.md', text: '使用Obsidian整理中文笔记。' },
    { path: '菜谱.md', text: '今天做番茄炒蛋。' },
  ]);
  const hits = await vault.search.search('如何管理项目');
  assert.equal(hits[0].path, '项目管理.md');
  assert.ok(hits.some((hit) => hit.path === '团队工作.md'));
  assert.ok(!hits.some((hit) => hit.path === '菜谱.md'));
  assert.equal((await vault.search.search('如何整理知识库'))[0].path, '知识库整理.md');
  assert.equal((await vault.search.search('AI 项目管理'))[0].path, 'AI 项目.md');
  assert.equal((await vault.search.search('Obsidian'))[0].path, '工具.md');
});

test('excerpts ground matches far into a note with one-based line numbers', async () => {
  const text = `${'Ordinary unrelated text.\r\n'.repeat(3500)}The lunar greenhouse conserves water.\r\nA final line.`;
  const vault = fixture([{ path: 'Long.md', text }]);
  const [hit] = await vault.search.search('lunar greenhouse');
  assert.equal(hit.line, 3501);
  assert.match(hit.excerpt, /lunar greenhouse/);
  assert.ok(hit.excerpt.length <= 422);

  const paragraph = fixture([
    { path: 'Paragraph.md', text: `${'unrelated '.repeat(20_000)}orbital greenhouse at the end.` },
  ]);
  const [late] = await paragraph.search.search('orbital greenhouse');
  assert.equal(late.line, 1);
  assert.match(late.excerpt, /orbital greenhouse/);
  assert.ok(late.excerpt.length <= 422);
});

test('title-only excerpts skip YAML and include useful following content', async () => {
  const vault = fixture([
    {
      path: 'Orbital greenhouse.md',
      text: [
        '---',
        'internal_id: hidden-value',
        'owner: confidential',
        '---',
        '',
        '',
        '# Growing in space',
        '',
        'Plants need timed lighting and recycled water.',
        '',
        'Measure humidity daily and keep the habitat sealed.',
      ].join('\r\n'),
    },
  ]);
  const [hit] = await vault.search.search('orbital greenhouse');
  assert.equal(hit.line, 7);
  assert.ok(hit.excerpt.startsWith('# Growing in space'));
  assert.match(hit.excerpt, /timed lighting and recycled water/);
  assert.match(hit.excerpt, /Measure humidity daily/);
  assert.doesNotMatch(hit.excerpt, /internal_id|hidden-value|owner|confidential|---/);
  assert.ok(hit.excerpt.length <= 422);
});

test('heading and short-line matches retain their line while including paragraphs', async () => {
  const vault = fixture([
    {
      path: 'Habitat.md',
      text: '---\ninternal_id: hidden-value\n---\n\n# Lunar greenhouse\n\nRecycle water and measure humidity.\n\nKeep seed trays near the lights.',
    },
    {
      path: 'Daily.md',
      text: '# Daily notes\n\nLunar greenhouse\n\n\nUse sealed trays and inspect the roots each morning.',
    },
  ]);
  const hits = await vault.search.search('lunar greenhouse');
  const heading = hits.find((hit) => hit.path === 'Habitat.md')!;
  assert.equal(heading.line, 5);
  assert.ok(heading.excerpt.startsWith('# Lunar greenhouse'));
  assert.match(heading.excerpt, /Recycle water and measure humidity/);
  assert.match(heading.excerpt, /Keep seed trays near the lights/);
  assert.doesNotMatch(heading.excerpt, /internal_id|hidden-value/);
  const short = hits.find((hit) => hit.path === 'Daily.md')!;
  assert.equal(short.line, 3);
  assert.ok(short.excerpt.startsWith('Lunar greenhouse'));
  assert.match(short.excerpt, /inspect the roots each morning/);
  assert.ok(hits.every((hit) => hit.excerpt.length <= 422));
});

test('blank runs and long headings leave room for bounded grounded content', async () => {
  const vault = fixture([
    {
      path: 'Blank lines.md',
      text: `# Lunar greenhouse\r\n${' \r\n'.repeat(600)}Recycle water and keep the chamber sealed.`,
    },
    {
      path: 'Long heading.md',
      text: `# ${'ordinary '.repeat(2000)}lunar greenhouse planning\n\nReserve water for three days and check the pump. ${'More details. '.repeat(80)}`,
    },
    {
      path: 'Setext heading.md',
      text: `${'ordinary '.repeat(2000)}lunar greenhouse planning\n===\n\nMonitor temperature and inspect the enclosure.`,
    },
  ]);
  const hits = await vault.search.search('lunar greenhouse');
  const blank = hits.find((hit) => hit.path === 'Blank lines.md')!;
  assert.equal(blank.line, 1);
  assert.match(blank.excerpt, /Recycle water and keep the chamber sealed/);
  const long = hits.find((hit) => hit.path === 'Long heading.md')!;
  assert.equal(long.line, 1);
  assert.match(long.excerpt, /lunar greenhouse planning/);
  assert.match(long.excerpt, /Reserve water for three days and check the pump/);
  const setext = hits.find((hit) => hit.path === 'Setext heading.md')!;
  assert.equal(setext.line, 1);
  assert.match(setext.excerpt, /lunar greenhouse planning/);
  assert.match(setext.excerpt, /Monitor temperature and inspect the enclosure/);
  assert.ok(hits.every((hit) => hit.excerpt.length <= 422));
});

test('a YAML match keeps its line but does not include unrelated YAML fields', async () => {
  const vault = fixture([
    {
      path: 'Tagged.md',
      text: '---\ntags: [orbital-greenhouse]\nreviewer: hidden-name\nprivate_context: hidden-value\n---\n\n# Plant enclosure\n\nUse recycled water and timed lighting.',
    },
  ]);
  const [hit] = await vault.search.search('orbital greenhouse');
  assert.equal(hit.line, 2);
  assert.ok(hit.excerpt.startsWith('tags: [orbital-greenhouse]'));
  assert.match(hit.excerpt, /Use recycled water and timed lighting/);
  assert.doesNotMatch(hit.excerpt, /reviewer|hidden-name|private_context|hidden-value|---/);
  assert.ok(hit.excerpt.length <= 422);
});

test('title-only notes with no body do not expose YAML', async () => {
  const vault = fixture([
    { path: 'Orbital greenhouse.md', text: '---\ninternal_id: hidden-value\n---\n\n' },
    { path: 'Lunar greenhouse.md', text: '---\ninternal_id: hidden-value\n' },
  ]);
  for (const query of ['orbital greenhouse', 'lunar greenhouse']) {
    const [hit] = await vault.search.search(query);
    assert.equal(hit.excerpt, '');
    assert.ok(hit.line >= 1);
  }
});

test('hidden paths, binaries, excluded files, folders, and globs are never read', async () => {
  const vault = fixture([
    { path: '.obsidian/plugin.md', text: 'starlight private configuration' },
    { path: 'Notes/.private/Token.md', text: 'starlight credentials' },
    { path: 'node_modules/package/Readme.md', text: 'starlight dependency' },
    { path: 'Picture.png', text: 'starlight binary' },
    { path: 'Private/Diary.md', text: 'starlight excluded folder' },
    { path: 'Personal.md', text: 'starlight excluded exact file' },
    { path: 'Drafts/Temp.md', text: 'starlight excluded wildcard' },
    { path: 'temp-root.md', text: 'starlight root wildcard' },
    { path: 'Allowed.md', text: 'starlight public material' },
  ]);
  const hits = await vault.search.search('starlight', {
    exclude: ['private/', 'Personal.md', 'Drafts/*', '**/temp-*.md'],
  });
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['Allowed.md'],
  );
  assert.equal(vault.reads, 1);
  assert.deepEqual(await vault.search.search('starlight', { exclude: ['/'] }), []);
});

test('pre-cancellation avoids work and cancellation releases a pending read', async () => {
  const vault = fixture([{ path: 'Slow.md', text: 'starlight' }]);
  const already = new AbortController();
  already.abort();
  assert.deepEqual(await vault.search.search('starlight', { signal: already.signal }), []);
  assert.equal(vault.reads, 0);

  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  vault.setReadHook(async () => {
    started();
    return new Promise<string>(() => {});
  });
  const controller = new AbortController();
  const pending = vault.search.search('starlight', { signal: controller.signal });
  await reading;
  controller.abort();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Cancellation did not release the read')), 250);
      }),
    ]);
    assert.deepEqual(result, []);
  } finally {
    clearTimeout(timeout);
  }
});

test('change, same-stamp invalidation, rename, and clear do not return stale text', async () => {
  const vault = fixture([{ path: 'Folder/Entry.md', text: 'cobalt reference' }]);
  assert.equal((await vault.search.search('cobalt'))[0].path, 'Folder/Entry.md');
  await vault.search.search('cobalt');
  assert.equal(vault.reads, 1, 'unchanged text is reused');

  vault.texts.set('Folder/Entry.md', 'copper reference');
  vault.files[0].stat.mtime++;
  assert.deepEqual(await vault.search.search('cobalt'), []);
  assert.match((await vault.search.search('copper'))[0].excerpt, /copper/);

  vault.texts.set('Folder/Entry.md', 'silver reference');
  vault.search.invalidate('Folder/Entry.md');
  assert.deepEqual(await vault.search.search('copper'), []);
  assert.match((await vault.search.search('silver'))[0].excerpt, /silver/);

  vault.files[0].path = 'Renamed/Entry.md';
  vault.texts.set('Renamed/Entry.md', 'silver reference');
  vault.texts.delete('Folder/Entry.md');
  vault.search.invalidate('Folder');
  vault.search.invalidate('Renamed/Entry.md');
  assert.equal((await vault.search.search('silver'))[0].path, 'Renamed/Entry.md');
  const before = vault.reads;
  vault.search.clear();
  await vault.search.search('silver');
  assert.equal(vault.reads, before + 1);
});

test('invalidation during a read discards the in-flight result', async () => {
  const vault = fixture([{ path: 'Changing.md', text: 'mercury reference' }]);
  let release!: (text: string) => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  vault.setReadHook(() => {
    started();
    return new Promise<string>((resolve) => {
      release = resolve;
    });
  });
  const pending = vault.search.search('mercury');
  await reading;
  vault.search.invalidate('Changing.md');
  release('mercury obsolete reference');
  assert.deepEqual(await pending, []);
});

test('a cold 2,862-note, 25 MiB vault includes a match in its last note', async () => {
  const ordinary = 'Routine material about daily planning.\n'.repeat(240);
  const notes = Array.from({ length: 2862 }, (_, index) => ({
    path: `Archive/${String(index).padStart(4, '0')}.md`,
    text: index === 2861 ? `${ordinary}A quasar greenhouse experiment.` : ordinary,
  }));
  const vault = fixture(notes);
  const progress: [number, number][] = [];
  const hits = await vault.search.search('quasar greenhouse', {
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.equal(vault.reads, 2862);
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['Archive/2861.md'],
  );
  assert.equal(hits[0].line, 241);
  assert.deepEqual(progress[0], [0, 2862]);
  assert.deepEqual(progress.at(-1), [2862, 2862]);
  assert.ok(progress.every((entry, i) => !i || entry[0] >= progress[i - 1][0]));
  const before = vault.reads;
  assert.equal((await vault.search.search('quasar greenhouse'))[0].path, 'Archive/2861.md');
  assert.ok(vault.reads - before < notes.length, 'the bounded cache remains useful across whole-vault scans');
});

test('oversized or unavailable notes are skipped and result counts are bounded', async () => {
  const vault = fixture([
    { path: 'Huge.md', text: 'indigo', size: 2 * 1024 * 1024 },
    ...Array.from({ length: 40 }, (_, index) => ({ path: `Note ${index}.md`, text: 'indigo reference' })),
    { path: 'Unavailable.md', text: 'indigo' },
  ]);
  vault.texts.delete('Unavailable.md');
  const hits = await vault.search.search('indigo', { limit: 1000 });
  assert.equal(hits.length, 30);
  assert.ok(hits.every((hit) => hit.path !== 'Huge.md' && hit.path !== 'Unavailable.md'));
  assert.equal(vault.reads, 41);
  assert.deepEqual(await vault.search.search('indigo', { limit: 0 }), []);
  assert.deepEqual(await vault.search.search('the and 的了'), []);
});

test('a hint cannot introduce a result without a query match', async () => {
  const vault = fixture([
    { path: 'Space/Current.md', text: 'orbital station' },
    { path: 'Space/Related.md', text: 'orbital station' },
    { path: 'Finance/Other.md', text: 'bank budget' },
  ]);
  const hits = await vault.search.search('orbital station', {
    hint: 'Space/Current.md',
    exclude: ['Space/Current.md'],
  });
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['Space/Related.md'],
  );
});
