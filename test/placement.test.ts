import test from 'node:test';
import assert from 'node:assert/strict';
import type { TFile } from 'obsidian';
import {
  folderPolicy,
  contentNote,
  placementInput,
  parsePlacement,
  pickExisting,
  type Topic,
  type Candidate,
} from '../src/placement';
import { placementArgs } from '../src/cli';
import { placementModel, type ModelInfo } from '../src/speeds';
import { fileNameFor, notePath } from '../src/paper-files';

const root = 'Computer Science/Robot';
const topic: Topic = { path: root + '/Tactile Sensing', count: 12, score: 25, examples: ['Tactile mapping'] };
const alternative: Topic = {
  path: 'Computer Science/Artificial Intelligence/Embeddings',
  count: 10,
  score: 12,
  examples: [],
};
const paper = {
  title: 'Reading Tactile Sensors',
  text: 'We present a tactile simulation and reward learning procedure.'.repeat(5),
};
function candidate(strength: Candidate['strength'], score: number): Candidate {
  return {
    strength,
    score,
    file: {} as TFile,
    path: 'Internal/Do not send.md',
    mtime: 2,
    size: 50,
    title: 'test',
    reasons: [],
    excerpt: 'X'.repeat(800),
    topic: 25,
  };
}
test('academic vault restricts automatic and manual creation to non-excluded subject folders', () => {
  const policy = folderPolicy([root, topic.path, alternative.path], root + '/Private\n**/Logs/**');
  assert.ok(policy.scoped);
  assert.equal(policy.allowed(topic.path), true);
  assert.equal(policy.allowed(alternative.path), true);
  for (const path of [
    '',
    root,
    'Computer Science/Artificial Intelligence',
    'Other',
    'Papers/A',
    'NEW',
    'Trash',
    root + '/Private',
    root + '/Logs/foo',
    root + '/Assets',
    root + '/.hidden',
    root + '/../foo',
    root + '/test\u200b',
    root + '/a\\b',
  ]) {
    assert.equal(policy.allowed(path), false, path);
  }
  const general = folderPolicy(['Zoology', 'Notes'], '');
  assert.equal(general.scoped, false);
  assert.ok(general.allowed('Zoology') && general.allowed(''));
});
test('old paper archives are searchable even where new filing is restricted', () => {
  for (const path of ['Papers/Research/Archive/paper.md', 'NEW/tmp.md', '旧笔记.md'])
    assert.ok(contentNote(path), path);
  for (const path of [
    '.obsidian/prefs.md',
    '/bad.md',
    'notes/AGENTS.md',
    'foo/attachments/secret.md',
    'Spaces/home.md',
    'Tags/a.md',
    'notes/diagram.excalidraw.md',
    'Templates/base.md',
    'images/index.md',
  ])
    assert.equal(contentNote(path), false, path);
});
test('one strong match is automatic only with no close competitor and a complete scan', () => {
  const hit = candidate('strong', 90);
  assert.equal(pickExisting([hit, candidate('possible', 69)], false), hit);
  for (const hits of [
    [hit, candidate('strong', 88)],
    [hit, candidate('possible', 78)],
    [candidate('possible', 80)],
    [],
  ])
    assert.equal(pickExisting(hits, false), undefined);
  assert.equal(pickExisting([hit], true), undefined);
});
test('placement requires actual content, bounds text and never sends candidate locations or Zotero keys', () => {
  const near = Array.from({ length: 12 }, () => candidate('none', 15));
  const items = Array.from({ length: 600 }, (_, i) => ({ ...topic, path: topic.path + '/' + i }));
  const payload = placementInput(
    {
      ...paper,
      text: paper.text.repeat(500),
      abstract: 'X'.repeat(7000),
      id: 'vault:private.pdf',
      itemKey: 'ITEM0001',
    },
    items,
    near,
  );
  const input = JSON.parse(payload.prompt);
  assert.equal(input.nearby.length, 5);
  assert.ok(input.nearby.every((v: string[]) => v[2].length === 240));
  assert.ok(input.folders.length <= 420 && input.folders.length > 1);
  assert.equal(input.paper.body.length, 8500);
  assert.equal(input.paper.abstract.length, 2400);
  assert.doesNotMatch(payload.prompt, /Internal|private\.pdf|ITEM0001/);
  assert.throws(
    () => placementInput({ title: paper.title, text: '[第 1 页]'.repeat(100) }, items, []),
    /摘要/,
  );
  assert.throws(() => placementInput(paper, [], near), /没有可用的主题目录/);
});
test('model output is an index into its exact input, never a path or user-supplied instructions', () => {
  const hit = candidate('none', 30);
  const input = placementInput(paper, [alternative, topic], [hit]);
  const reply = { folderId: 1, possibleNote: null, reason: '属于触觉感知' };
  const choice = parsePlacement(JSON.stringify(reply), input);
  assert.equal(choice.topic, topic);
  assert.equal(choice.match, undefined);
  assert.equal(
    parsePlacement(
      '```json\n' + JSON.stringify({ ...reply, folderId: null, possibleNote: 1 }) + '\n```',
      input,
    ).match,
    hit,
  );
  for (const invalid of [
    null,
    [],
    {},
    '../../Bad.md',
    { ...reply, folderId: 0 },
    { ...reply, folderId: '1' },
    { ...reply, folderId: 1.4 },
    { ...reply, possibleNote: 2 },
    { ...reply, path: 'override' },
    { ...reply, reason: '' },
    { ...reply, folderId: 3 },
  ]) {
    assert.throws(() => parsePlacement(JSON.stringify(invalid), input), /目录编号/);
  }
});
test('selects supported High reasoning independently of translation and refuses an unsuitable catalog', () => {
  const model = (name: string, level = 'high'): ModelInfo => ({
    model: name,
    supportedReasoningEfforts: [{ reasoningEffort: level }],
  });
  const main = model('gpt-6.3-astra'),
    other = { ...model('gpt-6.2-sol'), isDefault: true };
  assert.equal(placementModel([other, main]), main.model);
  assert.equal(placementModel([other, { ...main, hidden: true }]), other.model);
  assert.throws(
    () => placementModel([model('gpt-6.3-astra', 'low'), { model: 'gpt-2' }, model('gpt-6.3-research')]),
    /High/,
  );
  const args = placementArgs(main.model, 'rules.txt');
  for (const arg of [
    '--ignore-user-config',
    '--ephemeral',
    'read-only',
    'forced_login_method="chatgpt"',
    'model_reasoning_effort="high"',
  ])
    assert.ok(args.includes(arg));
  assert.ok(placementArgs(other.model, 'rules.txt').includes('model_reasoning_effort="high"'));
});
test('file names cannot select a folder or escape the vault', () => {
  assert.equal(notePath('A', ' Simple.md '), 'A/Simple.md');
  assert.equal(notePath('', 'Simple'), 'Simple.md');
  for (const bad of ['..', '.hidden', 'x.md/other', 'x\\y', 'A\nB', 'a#heading', '[link]', 'a'.repeat(250)])
    assert.throws(() => notePath('A', bad));
  assert.throws(() => notePath('../Other', 'Note'));
  assert.doesNotThrow(() =>
    notePath('A', fileNameFor({ title: '../../X: Long \\ Path # ^Or [Tag] 🦋.pdf' })),
  );
});
