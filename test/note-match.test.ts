import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { makeMatcher, type MatchNote, type MatchPaper } from '../src/note-match';

const title = 'Sparse Counterfactual Memory for Reliable Long-Context Language Models';
const abstract =
  'We introduce a sparse counterfactual memory mechanism that distinguishes causal evidence from distracting ' +
  'passages in long documents. Our retrieval procedure assigns calibrated intervention scores to individual ' +
  'memory slots before the decoder constructs an answer. Experiments on delayed question answering and ' +
  'multi-document attribution show consistent improvements under distribution shift. The method preserves ' +
  'evidence provenance while reducing the number of active memory slots during inference.';
const analysis =
  '\n\n## 我的理解\n该论文通过反事实干预判断哪些记忆真正支持回答。作者把检索和归因结合起来，' +
  '并在长文档实验中检查分布变化。我的理解是，这种机制减少了无关内容对推理的干扰，' +
  '但实际应用还需要观察检索成本与证据覆盖率的关系。';
const paper: MatchPaper = {
  title,
  abstract,
  doi: '10.1234/SCM.5678',
  arxiv: '2401.12345v2',
  zoteroKey: 'PDFKEY12g37',
  itemKey: 'ITEMKEY1g37',
  authors: ['Ada Lovelace', 'Alan Turing'],
  year: '2024',
  id: 'zotero:PDFKEY12g37',
};
const match = makeMatcher(paper);

test('a post discussing a paper cannot silently inherit its note or a conflicting saved post', () => {
  const post = {
    id: 'snapshot:POST1234',
    title: '推文',
    itemKey: 'PARENT11',
    text: title + '\nMy commentary on this work.',
  };
  const weak = makeMatcher(post);
  const existing = note(analysis, { title, doi: '10.1234/SCM.5678' });
  assert.notEqual(weak(existing).strength, 'strong');
  const matchPost = makeMatcher({ ...post, title });
  assert.equal(matchPost(existing).strength, 'possible');
  const link =
    '来源 · [在 Obsidian 打开第 2 段](obsidian://codex-reader?vault=Test&snapshot=POST1234&block=2)';
  assert.equal(weak(note(link)).strength, 'strong');
  const sibling =
    link.replace('POST1234', 'WRONG123') + ' · [Zotero 条目](zotero://select/library/items/PARENT11)';
  assert.equal(
    weak(
      note(sibling, { title: 'A different post', zotero_items: ['zotero://select/library/items/PARENT11'] }),
    ).strength,
    'possible',
  );
  assert.equal(
    weak(
      note(
        '---\ntitle: A different post\nzotero_items:\n  - "zotero://select/library/items/PARENT11"\n---\n' +
          sibling,
      ),
    ).strength,
    'possible',
  );
  assert.equal(matchPost(note(link, { title })).strength, 'strong');
  assert.notEqual(
    matchPost(note(link.replace('POST1234', 'WRONG123') + analysis, { title, itemKey: 'PARENT11' })).strength,
    'strong',
  );
  assert.notEqual(weak(note(link.replace('snapshot=', 'item=WRONG123&snapshot='))).strength, 'strong');
  assert.equal(weak(note(analysis, { zotero_attachment: 'POST1234' })).strength, 'strong');
});
function note(body = '', frontmatter?: Record<string, unknown>, basename = '8af0e4b1'): MatchNote {
  return { path: 'Research/' + basename + '.md', basename, body, frontmatter };
}

test('finds an explicit distinctive title in a cryptically named note with Chinese analysis', () => {
  const result = match(note('# ' + title + analysis));
  assert.equal(result.strength, 'strong');
  assert.ok(result.score >= 75);
  assert.ok(result.reasons.includes('正文含完整论文标题'));
  assert.match(result.excerpt, /Sparse Counterfactual Memory/);
});

test('supports punctuation, case, Unicode width, filename extension, and alternate Chinese titles', () => {
  const matcher = makeMatcher({
    ...paper,
    title: title.replace('Long-Context', 'Long Context') + '.PDF',
    alternateTitles: ['通过稀疏反事实记忆提升长上下文语言模型的可靠性'],
  });
  assert.equal(matcher(note('# ' + title.toUpperCase() + analysis)).strength, 'strong');
  assert.equal(
    matcher(note('# 通过稀疏反事实记忆提升长上下文语言模型的可靠性' + analysis)).strength,
    'strong',
  );
  assert.equal(matcher(note('# ' + title.replace('Sparse', 'Ｓｐａｒｓｅ') + analysis)).strength, 'strong');
});

test('accepts parsed YAML title and alias lists while retaining full body evidence', () => {
  for (const fm of [{ title }, { aliases: ['我的中文笔记', title] }, { aliases: title }]) {
    assert.equal(match(note('读后记录。' + analysis, fm)).strength, 'strong');
  }
  assert.equal(match(note('---\ntitle: "' + title + '"\n---\n' + analysis)).strength, 'strong');
  assert.equal(
    match(note("---\naliases:\n  - 其他标题\n  - '" + title + "'\n---\n" + analysis)).strength,
    'strong',
  );
  assert.equal(
    match(note('---\r\naliases: ["其他标题", "' + title + '"]\r\n---\r\n' + analysis)).strength,
    'strong',
  );
});

test('a distinctive exact title and concordant author/year metadata provide combined evidence', () => {
  assert.equal(match(note('', { title, authors: ['Ada Lovelace'], year: '2024' })).strength, 'strong');
  assert.equal(match(note('', { title, authors: ['Ada Lovelace'], year: 2024 })).strength, 'strong');
  assert.equal(match(note('', { title, authors: ['Unrelated Person'], year: '2024' })).strength, 'possible');
});

test('parsed frontmatter wins over stale raw YAML', () => {
  const result = match(note('---\ndoi: 10.9999/wrong\n---\n', { doi: '10.1234/scm.5678' }));
  assert.equal(result.strength, 'strong');
  assert.ok(!result.reasons.some((reason) => reason.includes('不同')));
});

test('normalizes DOI URLs, case, punctuation, escaping, and balanced suffix parentheses', () => {
  for (const value of [
    'DOI:10.1234/SCM.5678',
    'https://doi.org/10.1234/scm.5678',
    '10.1234/scm.5678).',
    'https://doi.org/10.1234%2FSCM.5678',
  ]) {
    assert.equal(match(note('', { doi: value })).strength, 'strong', value);
  }
  assert.equal(
    makeMatcher({ title, doi: '10.1234/(TEST)' })(note('', { DOI: '10.1234/(test)' })).strength,
    'strong',
  );
  assert.equal(match(note('DOI: https://doi.org/10.1234/scm.5678\n')).strength, 'strong');
});

test('normalizes modern and legacy arXiv versions, URLs, and paper_id', () => {
  for (const value of ['2401.12345', 'arXiv:2401.12345v12', 'https://arxiv.org/pdf/2401.12345v3.pdf']) {
    assert.equal(match(note('', { paper_id: value })).strength, 'strong', value);
  }
  assert.equal(
    makeMatcher({ title, arxiv: 'hep-th/9901001v2' })(
      note('', { arxiv: 'https://arxiv.org/abs/hep-th/9901001v5' }),
    ).strength,
    'strong',
  );
  assert.equal(
    makeMatcher({ title, id: 'arxiv:2401.12345v1' })(note('', { arxiv: '2401.12345v8' })).strength,
    'strong',
  );
});

test('paper_id title slugs combine with substantive analysis', () => {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  assert.equal(match(note(analysis, { paper_id: slug })).strength, 'strong');
  assert.equal(match(note('', { paper_id: slug })).strength, 'possible');
  assert.equal(
    makeMatcher({ title, id: 'custom-research-identity' })(
      note('# ' + title + analysis, { paper_id: 'different-research-identity' }),
    ).strength,
    'possible',
  );
  assert.equal(
    makeMatcher({ title, id: 'custom-research-identity' })(note('', { paper_id: 'custom-research-identity' }))
      .strength,
    'strong',
  );
});

test('matches Zotero item metadata and attachment source links with their exact group scopes', () => {
  for (const value of ['ITEMKEY1g37', 'PDFKEY12g37']) {
    assert.equal(match(note('', { 'zotero-key': value })).strength, 'strong');
  }
  assert.equal(
    match(note('', { zotero_items: ['zotero://select/groups/37/items/ITEMKEY1'] })).strength,
    'strong',
  );
  for (const uri of [
    'zotero://open-pdf/groups/37/items/PDFKEY12?page=9',
    'obsidian://codex-reader?vault=My%20Vault&item=PDFKEY12g37&page=9',
    'obsidian://codex-reader?item=PDFKEY12g37&amp;page=9',
  ])
    assert.equal(match(note('[打开原文](' + uri + ')')).strength, 'strong', uri);
  assert.equal(
    makeMatcher({ title, zoteroKey: 'PDFKEY12' })(note('zotero://open-pdf/library/items/PDFKEY12')).strength,
    'strong',
  );
});

test('never confuses library/group collisions, item/attachment roles, or URL impostors', () => {
  for (const uri of [
    'zotero://open-pdf/library/items/PDFKEY12',
    'zotero://open-pdf/groups/38/items/PDFKEY12',
    'zotero://open-pdf/groups/37/items/ITEMKEY1',
    'obsidian://codex-reader?item=ITEMKEY1g37',
    'obsidian://codex-reader.evil?item=PDFKEY12g37',
    'zotero://open-pdf/groups/37/items/PDFKEY123',
    'https://example.test/?next=PDFKEY12g37',
  ])
    assert.notEqual(match(note(uri)).strength, 'strong', uri);
  assert.equal(
    match(note('', { zotero_items: ['zotero://select/library/items/ITEMKEY1'] })).strength,
    'none',
  );
});

test('accepts a caller-validated ZotLit match and remains pure across calls', () => {
  const input = Object.freeze({ ...note('existing note'), zotlit: true });
  const first = match(input);
  assert.equal(first.strength, 'strong');
  assert.deepEqual(match(input), first);
  assert.equal(match(note('existing note')).strength, 'none');
});

test('conflicting primary IDs override a title, abstract, or ZotLit match', () => {
  const body = '# ' + title + '\n\n' + abstract + analysis;
  for (const fm of [
    { doi: '10.1234/scm.56780' },
    { arxiv: '2401.12346' },
    { paper_id: 'arxiv:2401.12346v2' },
    { 'zotero-key': 'PDFKEY12g38' },
    { attachment_key: 'PDFKEY12' },
    { zotero_items: ['zotero://select/groups/38/items/ITEMKEY1'] },
    { doi: '10.1234/scm.5678', arxiv: '2401.12346' },
  ]) {
    const result = match({ ...note(body, fm), zotlit: true });
    assert.equal(result.strength, 'possible', JSON.stringify(fm));
    assert.ok(result.reasons.some((reason) => reason.includes('不同')));
  }
  assert.equal(
    match(note(body + '\n来源 · [PDF](zotero://open-pdf/groups/38/items/PDFKEY12)')).strength,
    'possible',
  );
});

test('generic exact topic headings and broad keyword overlap are never strong', () => {
  for (const generic of [
    'Long Context Language Models',
    'A Survey of Graph Neural Networks for Machine Learning',
    '大语言模型的研究进展与应用综述',
  ])
    assert.notEqual(
      makeMatcher({ title: generic })(note('# ' + generic + analysis)).strength,
      'strong',
      generic,
    );
  assert.notEqual(
    match(note('# 长上下文模型\nSparse reliable memory and counterfactual language experiments.' + analysis))
      .strength,
    'strong',
  );
});

test('scattered shared title terms remain topic evidence in long topic-rich notes', () => {
  const topics = ['adaptive', 'semantic', 'memory', 'routing', 'multi step', 'autonomous', 'reasoning'];
  const body =
    '# Literature research\n' +
    topics
      .map(
        (term) =>
          'We examine ' +
          term +
          ' in this section. ' +
          'The experiments require carefully controlled settings. '.repeat(30),
      )
      .join('\n\n');
  for (const queryTitle of [
    'Adaptive Semantic Memory Routing for Multi-Step Autonomous Reasoning',
    'Autonomous Reasoning with Adaptive Memory and Semantic Routing',
    'Semantic Routing for Adaptive Multi-Step Memory Systems',
  ]) {
    const result = makeMatcher({ title: queryTitle })(note(body));
    assert.equal(result.strength, 'none', queryTitle);
    assert.ok(result.topic > 0);
  }
});

test('tiny and generic headings do not block creation without paper-specific evidence', () => {
  for (const queryTitle of [
    'Memory',
    'Graph Neural Networks',
    'Long Context Language Models',
    'Introduction to Machine Learning',
    '大语言模型',
    '大语言模型的研究进展与应用综述',
  ]) {
    const result = makeMatcher({ title: queryTitle })(note('# ' + queryTitle + analysis));
    assert.equal(result.strength, 'none', queryTitle);
  }
});

test('a locally contiguous distinctive partial title remains a possible match', () => {
  const partial = match(note('# Sparse Counterfactual Memory' + analysis));
  assert.equal(partial.strength, 'possible');
  assert.match(partial.excerpt, /Sparse Counterfactual Memory/);
  assert.equal(match(note('# Long Context Language Models' + analysis)).strength, 'none');
  assert.equal(match(note('Counterfactual sparse language memory reliable.' + analysis)).strength, 'none');
});

test('zotero_attachment is an attachment identity with exact group and role scoping', () => {
  const matcher = makeMatcher({ title, zoteroKey: 'DEMO0001g37', itemKey: 'ITEMKEY1g37' });
  assert.equal(matcher(note('', { zotero_attachment: 'DEMO0001g37' })).strength, 'strong');
  assert.equal(matcher(note('---\nzotero_attachment: "DEMO0001g37"\n---')).strength, 'strong');
  for (const value of [
    'DEMO0001',
    'DEMO0001g38',
    'ITEMKEY1g37',
    'zotero://select/groups/37/items/DEMO0001',
  ]) {
    assert.notEqual(
      matcher(note('# ' + title + analysis, { zotero_attachment: value })).strength,
      'strong',
      value,
    );
  }
});

test('full titles quoted under related work or comparison do not claim ownership of another note', () => {
  const other = 'Compositional Planning through Hierarchical Latent State Abstractions';
  for (const heading of ['Related Work', 'Related-work', 'Comparison', '相关工作', '对比分析']) {
    const result = match(
      note(
        '# ' + other + '\n\n## ' + heading + '\nWe discuss "' + title + '" as a baseline.' + analysis,
        { title: other },
        other,
      ),
    );
    assert.equal(result.strength, 'possible', heading);
    assert.equal(
      match(
        note(
          '# ' +
            other +
            '\n\n## ' +
            heading +
            '\n来源 · [PDF](zotero://open-pdf/groups/37/items/PDFKEY12)' +
            analysis,
        ),
      ).strength,
      'possible',
    );
  }
  assert.equal(match(note('# Notes\n\n## Comparison\n' + title + analysis)).strength, 'possible');
  assert.equal(match(note('# Notes\n\nWe compare against "' + title + '".' + analysis)).strength, 'possible');
  assert.equal(match(note('# Notes\n\n' + title + analysis, { title: other })).strength, 'possible');
  assert.equal(
    match(note('# ' + title + analysis + '\n\n## Related Work\nOther publications.')).strength,
    'strong',
  );
});

test('daily recommendation and to-be-read collections stay possible without a multi-paper threshold', () => {
  for (const path of ['Papers/10_Daily/2026-06-01论文推荐.md', 'Papers/ToBeRead.md']) {
    assert.equal(match({ ...note('# ' + title + analysis), path }).strength, 'possible', path);
    assert.equal(match({ ...note('', { doi: paper.doi }), path }).strength, 'possible', path);
  }
  for (const heading of ['论文推荐', '待阅读清单']) {
    assert.equal(match(note('# ' + heading + '\n\n' + title + analysis)).strength, 'possible', heading);
  }
});

test('a lone bibliography mention or citation does not become a duplicate', () => {
  for (const body of [
    '- Ada Lovelace et al. (2024). ' + title + '. https://doi.org/10.1234/scm.5678',
    '# Other research\n\nReferences\n' + title + '\nhttps://arxiv.org/abs/2401.12345v2',
    '# Other research\n\n## References\n1. [' + title + '](zotero://open-pdf/groups/37/items/PDFKEY12)',
    'Lovelace (2024). ' + title + '.\n\n' + analysis,
    '- [Related paper](zotero://open-pdf/groups/37/items/PDFKEY12)',
    '[^reference]: ' + title + '\n\n' + analysis,
    '```bibtex\n@article{memory,\n title={' + title + '},\n doi={10.1234/scm.5678}\n}\n```\n' + analysis,
    title,
    'See [this paper](https://doi.org/10.1234/scm.5678) for related work.',
  ])
    assert.equal(match(note(body)).strength, 'possible', body);
});

test('body-only identifier mentions are useful possible matches without asserting ownership', () => {
  assert.equal(match(note('Related reading: https://arxiv.org/abs/2401.12345v19')).strength, 'possible');
  assert.equal(match(note('Unrelated: https://arxiv.org/abs/2401.123450')).strength, 'none');
  assert.equal(match(note('Unrelated: https://doi.org/10.1234/scm.56780')).strength, 'none');
});

test('a daily digest with several publications stays possible despite target title and analysis', () => {
  const body =
    '# Daily paper digest\n\n## ' +
    title +
    analysis +
    '\n\nhttps://arxiv.org/abs/2401.12345\n\n## A different publication\nhttps://arxiv.org/abs/2401.22222\n' +
    '\n## Yet another publication\nhttps://doi.org/10.9999/another';
  const result = match({ ...note(body, undefined, '2024-01-24 Daily digest'), zotlit: true });
  assert.equal(result.strength, 'possible');
  assert.ok(result.reasons.some((reason) => reason.includes('汇总')));
  const daily = { ...note(body.replace('Daily paper digest', '2024-01-24')), path: 'Daily/2024-01-24.md' };
  assert.equal(match(daily).strength, 'possible');
  assert.equal(match({ ...daily, path: 'Research/2024-01-24.md' }).strength, 'possible');
});

test('references to other papers do not conflict with a correct note identity', () => {
  assert.equal(
    match(note('# ' + title + analysis + '\n\n## References\nDOI: 10.9999/other', { doi: paper.doi }))
      .strength,
    'strong',
  );
});

test('abstract overlap supports meaningful body titles and works with different filenames', () => {
  assert.equal(match(note('# ' + title + '\n\n## Abstract\n' + abstract)).strength, 'strong');
  assert.equal(match(note('# Unrelated file name\n\n## 摘要\n' + abstract)).strength, 'possible');
  assert.ok(match(note(abstract)).score > match(note('A discussion about memory retrieval.')).score);
});

test('uses full PDF text and extracted abstracts when paper filename is opaque', () => {
  const matcher = makeMatcher({
    title: 'ba940cd49f3a',
    text: title + '\nAda Lovelace\n\nAbstract\n' + abstract + '\n\n1 Introduction\n' + analysis,
  });
  const result = matcher(note('# ' + title + analysis));
  assert.equal(result.strength, 'strong');
  assert.ok(matcher(note(abstract)).reasons.some((reason) => reason.includes('摘要')));
});

test('topic scores include bilingual paper content and folder names even for no match', () => {
  const matcher = makeMatcher({
    title: 'Opaque document',
    text: '因果归因 evidence provenance intervention calibration ' + abstract,
  });
  const ordinary = matcher(note('A personal diary.'));
  const neighboring = matcher({
    ...note('A personal diary.'),
    path: '因果归因/intervention calibration/diary.md',
  });
  assert.equal(neighboring.strength, 'none');
  assert.ok(neighboring.topic > ordinary.topic);
  assert.ok(matcher(note('证据的因果归因过程保留 provenance')).topic > ordinary.topic);
});

test('excerpt stays compact, readable, and near a deep hit without HTML', () => {
  const body = 'unrelated filler '.repeat(400) + '\n## References\n<div><b>' + title + '</b></div>\n';
  const result = match(note(body));
  assert.equal(result.strength, 'possible');
  assert.match(result.excerpt, /Sparse Counterfactual Memory/);
  assert.ok(!/[<>]/.test(result.excerpt));
  assert.ok(result.excerpt.length <= 242);
  const abstractOnly = match(note('long context\n' + 'irrelevant filler '.repeat(350) + '\n' + abstract));
  assert.match(abstractOnly.excerpt, /counterfactual memory mechanism/);
});

test('metadata matches excerpt the note body without YAML or local source URLs', () => {
  const body =
    '---\nzotero_items: ["zotero://select/groups/37/items/ITEMKEY1"]\n' +
    'file: file:///private/test/cache.pdf\n---\n这篇笔记讨论反事实记忆的实际作用。\n' +
    '来源 · zotero://open-pdf/groups/37/items/PDFKEY12\n' +
    '[PDF](file:///private/test/cache.pdf) obsidian://codex-reader?item=PDFKEY12g37\n';
  const result = match(note(body, { doi: paper.doi }));
  assert.equal(result.strength, 'strong');
  assert.match(result.excerpt, /^这篇笔记讨论/);
  assert.doesNotMatch(result.excerpt, /---|zotero_items|zotero:|obsidian:|file:|private|PDFKEY/);
});

test('bounded linear scans handle long adversarial notes and repeated calls without state leaks', () => {
  const body = '( a : [ < > / '.repeat(20_000) + '\n' + '# ' + title + analysis;
  const start = performance.now();
  const result = match(note(body));
  assert.notEqual(result.strength, 'strong');
  assert.deepEqual(match(note(body)), result);
  assert.ok(performance.now() - start < 2500);
});

test('prepared matching scans a synthetic 2,900-note ~25 MB corpus in a bounded time', (t) => {
  const start = performance.now();
  const filler =
    'These laboratory records describe measured outcomes and experimental settings without naming a publication. '.repeat(
      80,
    );
  let possible = 0;
  for (let i = 0; i < 2900; i++) {
    const input = note(filler + (i === 2107 ? '\n# ' + title + analysis : ''), undefined, 'note-' + i);
    if (match(input).strength !== 'none') possible++;
  }
  const elapsed = performance.now() - start;
  t.diagnostic(
    `2,900 notes, ${((filler.length * 2900) / 1_000_000).toFixed(1)} MB, ${elapsed.toFixed(0)} ms`,
  );
  assert.equal(possible, 1);
  // Leave headroom for shared CI hosts; the diagnostic reports the desktop target.
  assert.ok(elapsed < 9000, `scan took ${elapsed.toFixed(0)} ms`);
});
