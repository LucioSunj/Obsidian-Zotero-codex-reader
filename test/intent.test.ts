import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wantsWrite,
  asksVault,
  cleanQuery,
  needsTopic,
  searchRequest,
  wantsWhole,
  clipContent,
} from '../src/intent';

test('write commands require an explicit directive, in either language', () => {
  for (const prompt of [
    '写入笔记',
    '写入笔记：整理三点',
    '请把结论直接写入到这篇笔记',
    '对比下面内容并且写入原笔记',
    '把这段保存到我的笔记中。',
    '帮我把这段写进已关联笔记',
    '请帮我把方法写到绑定的笔记里',
    '请写入这个笔记',
    '写入',
    '把这页的公式解释一下，追加到关联笔记',
    '记笔记：接下来读第三节',
    '请把刚才的回答保存到当前笔记',
    '在当前笔记里追加这条结论',
    '/write Report',
    '/写入 这段是在回答什么问题？',
    '/note my takeaway',
    'please append the summary to my linked note',
    'Add this to the current note.',
  ])
    assert.equal(wantsWrite(prompt), true, prompt);
});
test('questions, negations, quoted examples and searches never arm the write button', () => {
  for (const prompt of [
    '',
    '普通提问',
    '请不要写入笔记！',
    '不需要写入笔记',
    '只回复，不用写进笔记',
    '怎么写入笔记',
    '请解释“写入笔记”',
    '“写入笔记”',
    '/查找 写入笔记',
    '`写入笔记`',
    '如果我说 写入笔记 会如何？',
    '我不希望你写入笔记',
    '你能写入笔记吗',
    '写入笔记吗',
    '能否把这段保存到笔记',
    '请只解释写入笔记功能',
    '可以写入笔记？',
    '会不会把结果写入笔记',
    'Do not append this to my note.',
    'How can I add this to the note?',
    'Could you write this to the current note?',
    '帮我生成一份阅读笔记',
    '帮我理解这段',
  ])
    assert.equal(wantsWrite(prompt), false, prompt);
});
test('explicit search and clean keyword extraction for multilingual prompts', () => {
  for (const prompt of [
    '/查找 工作记忆',
    '检索我的笔记库',
    '请帮我查仓库中的相关资料',
    '其他笔记里写过什么',
    '我以前的笔记讲过吗',
    'search in my notes',
  ])
    assert.ok(asksVault(prompt), prompt);
  assert.equal(asksVault('解释这段论文'), false);
  assert.equal(cleanQuery('帮我查找仓库中讲解 CRxyA203P 的内容'), 'CRxyA203P');
  assert.equal(cleanQuery('搜索我的笔记里关于 Alpha-Beta 的信息'), 'Alpha-Beta');
  assert.equal(cleanQuery('/查找 用具柜里的笔记'), '用具柜里的笔记');
  assert.equal(cleanQuery('在仓库查找“写入笔记”'), '写入笔记');
  const q = '在仓库中查找与当前内容相关的笔记，说明它们之间的联系。';
  assert.ok(needsTopic(q, cleanQuery(q)));
  assert.ok(!needsTopic('/查找 论文', '论文'));
});
test('search tool marker must be standalone, bounded and one line', () => {
  assert.equal(searchRequest(' <vault-search>视觉运动</vault-search> '), '视觉运动');
  for (const bad of [
    'a<vault-search>one</vault-search>',
    '<vault-search>1\n2</vault-search>',
    '<vault-search></vault-search>',
    '<vault-search>' + 'x'.repeat(181) + '</vault-search>',
  ])
    assert.equal(searchRequest(bad), undefined);
});
test('paper scope and note clipping account for recent cursor context', () => {
  assert.ok(wantsWhole('请梳理整篇论文'));
  assert.ok(wantsWhole('这篇论文的主要贡献'));
  assert.ok(!wantsWhole('这一页在说什么'));
  assert.ok(wantsWhole('summarize the paper'));
  const text = 'begin' + 'x'.repeat(5000) + 'here' + 'z'.repeat(5000);
  const result = clipContent(text, 1700, 5004);
  assert.ok(result.startsWith('begin') && result.includes('here') && result.length <= 1700);
  assert.equal(clipContent('123', 4), '123');
});
