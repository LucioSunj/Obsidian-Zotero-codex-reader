import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel, labelRoute, routes, type ModelInfo, type Route } from '../src/speeds';

const withTiers = (model: string, ...tiers: string[]): ModelInfo => ({
  model,
  serviceTiers: tiers.map((id) => ({ id })),
});

test('translation exhausts advertised Ultrafast routes before Fast and standard routes', () => {
  const models: ModelInfo[] = [
    { ...withTiers('gpt-default', 'priority', 'ultrafast'), isDefault: true },
    withTiers('gpt-5.6-luna', 'priority'),
    withTiers('gpt-6-sane', 'ultrafast'),
    withTiers('gpt-6-luna', 'priority'),
    withTiers('gpt-6.1-sol', 'ultrafast'),
    withTiers('gpt-6.2-sol', 'ultrafast', 'priority'),
  ];
  assert.deepEqual(routes(models, 'translation'), [
    { model: 'gpt-6.2-sol', tier: 'ultrafast' },
    { model: 'gpt-6-sane', tier: 'ultrafast' },
    { model: 'gpt-6.1-sol', tier: 'ultrafast' },
    { model: 'gpt-default', tier: 'ultrafast' },
    { model: 'gpt-6-luna', tier: 'priority' },
    { model: 'gpt-5.6-luna', tier: 'priority' },
    { model: 'gpt-6.2-sol', tier: 'priority' },
    { model: 'gpt-default', tier: 'priority' },
    { model: 'gpt-5.6-luna', tier: null },
    { model: 'gpt-6-luna', tier: null },
    { model: 'gpt-default', tier: null },
    { model: 'gpt-6.2-sol', tier: null },
    { model: 'gpt-6-sane', tier: null },
    { model: 'gpt-6.1-sol', tier: null },
  ]);
  assert.equal(chooseModel(models, 'translation'), 'gpt-6.2-sol');
});

test('tier metadata is authoritative and legacy fast maps only to priority', () => {
  const cases: { name: string; model: ModelInfo; expected: Route['tier'][] }[] = [
    { name: 'no metadata', model: { model: 'gpt-6.2-sol' }, expected: [null] },
    {
      name: 'modern fast and ultrafast',
      model: withTiers('gpt-a', 'priority', 'ultrafast'),
      expected: ['ultrafast', 'priority', null],
    },
    {
      name: 'legacy fast and ultrafast',
      model: { model: 'gpt-a', additionalSpeedTiers: ['fast', 'ultrafast', 'fast'] },
      expected: ['ultrafast', 'priority', null],
    },
    {
      name: 'null modern metadata allows legacy',
      model: { model: 'gpt-a', serviceTiers: null, additionalSpeedTiers: ['fast'] },
      expected: ['priority', null],
    },
    {
      name: 'empty modern metadata blocks legacy',
      model: { model: 'gpt-a', serviceTiers: [], additionalSpeedTiers: ['ultrafast', 'fast'] },
      expected: [null],
    },
    {
      name: 'modern metadata does not merge legacy',
      model: { ...withTiers('gpt-a', 'priority'), additionalSpeedTiers: ['ultrafast'] },
      expected: ['priority', null],
    },
    {
      name: 'Ultrafast does not imply Fast',
      model: withTiers('gpt-a', 'ultrafast'),
      expected: ['ultrafast', null],
    },
    {
      name: 'unknown tier names never unlock speeds',
      model: {
        model: 'gpt-a',
        serviceTiers: [{ id: 'fast' }, { id: 'standard', name: 'Ultrafast' }],
        additionalSpeedTiers: ['ultrafast'],
      },
      expected: [null],
    },
    {
      name: 'unknown legacy values never unlock speeds',
      model: { model: 'gpt-ultrafast', additionalSpeedTiers: ['priority', 'turbo', 'ULTRAFAST'] },
      expected: [null],
    },
  ];
  for (const { name, model, expected } of cases)
    assert.deepEqual(
      routes([model], 'translation').map((route) => route.tier),
      expected,
      name,
    );
});

test('explicit translation selection stays pinned through supported speed fallbacks', () => {
  const models = [withTiers('gpt-6.2-sol', 'ultrafast'), withTiers('gpt-6-luna', 'priority', 'ultrafast')];
  assert.deepEqual(routes(models, 'translation', 'gpt-6-luna'), [
    { model: 'gpt-6-luna', tier: 'ultrafast' },
    { model: 'gpt-6-luna', tier: 'priority' },
    { model: 'gpt-6-luna', tier: null },
  ]);
  assert.deepEqual(routes(models, 'translation', 'auto'), routes(models, 'translation'));
});

test('chat has one standard route and follows the requested or safe default model', () => {
  const models = [
    { ...withTiers('gpt-hidden', 'ultrafast'), hidden: true, isDefault: true },
    { ...withTiers('gpt-law', 'ultrafast'), isDefault: true },
    withTiers('gpt-6.2-sol', 'ultrafast', 'priority'),
    { ...withTiers('gpt-6.3-astra', 'ultrafast', 'priority'), isDefault: true },
  ];
  const cases = [
    { requested: undefined, expected: 'gpt-6.3-astra' },
    { requested: 'auto', expected: 'gpt-6.3-astra' },
    { requested: 'gpt-6.2-sol', expected: 'gpt-6.2-sol' },
    { requested: 'gpt-law', expected: 'gpt-law' },
  ];
  for (const { requested, expected } of cases)
    assert.deepEqual(routes(models, 'chat', requested), [{ model: expected, tier: null }]);
  assert.deepEqual(routes([withTiers('gpt-a', 'ultrafast')], 'chat'), [{ model: 'gpt-a', tier: null }]);
  assert.equal(chooseModel(models, 'chat'), 'gpt-6.3-astra');
});

test('legacy catalogs keep lightweight standard translation and normal default chat', () => {
  const models = [
    { model: 'gpt-6.3-astra', isDefault: true },
    { model: 'gpt-6-luna' },
    { model: 'gpt-5.6-luna' },
  ];
  assert.deepEqual(routes(models, 'translation'), [
    { model: 'gpt-5.6-luna', tier: null },
    { model: 'gpt-6-luna', tier: null },
    { model: 'gpt-6.3-astra', tier: null },
  ]);
  assert.deepEqual(routes(models, 'chat'), [{ model: 'gpt-6.3-astra', tier: null }]);
});

test('automatic selection skips special models and known non-low translation models', () => {
  const excluded: ModelInfo[] = [
    withTiers('gpt-6-law', 'ultrafast'),
    withTiers('gpt-deep-research', 'ultrafast'),
    withTiers('gpt-6-cyber', 'ultrafast'),
    withTiers('gpt-cybersecurity-preview', 'ultrafast'),
    { ...withTiers('gpt-high', 'ultrafast'), supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    { ...withTiers('gpt-no-reasoning', 'ultrafast'), supportedReasoningEfforts: [] },
  ];
  const low = {
    ...withTiers('gpt-low', 'priority'),
    supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }],
  };
  assert.deepEqual(routes([...excluded, low], 'translation'), [
    { model: 'gpt-low', tier: 'priority' },
    { model: 'gpt-low', tier: null },
  ]);
  assert.deepEqual(routes(excluded, 'translation', 'gpt-6-law'), [
    { model: 'gpt-6-law', tier: 'ultrafast' },
    { model: 'gpt-6-law', tier: null },
  ]);
  assert.throws(() => routes(excluded, 'translation', 'gpt-high'), /低推理强度/);
  assert.deepEqual(routes(excluded, 'chat', 'gpt-high'), [{ model: 'gpt-high', tier: null }]);
});

test('only visible safe catalog entries are eligible and duplicates do not repeat routes', () => {
  const badEntries = [
    null,
    {},
    { model: 123 },
    { model: '--model=other' },
    { model: 'other-provider' },
    { model: 'gpt-one; rm' },
    { model: 'gpt-a\n' },
    { model: 'gpt-' },
    { model: 'gpt-hidden', hidden: true, serviceTiers: [{ id: 'ultrafast' }] },
  ] as unknown as ModelInfo[];
  const entry = withTiers('gpt-6.2-sol', 'ultrafast', 'ultrafast', 'priority');
  assert.deepEqual(routes([...badEntries, entry, entry], 'translation'), [
    { model: 'gpt-6.2-sol', tier: 'ultrafast' },
    { model: 'gpt-6.2-sol', tier: 'priority' },
    { model: 'gpt-6.2-sol', tier: null },
  ]);
  for (const requested of ['gpt-hidden', 'gpt-missing', '--other', 'other-provider']) {
    assert.throws(() => routes([...badEntries, entry], 'chat', requested), /模型列表.*自动选择/);
    assert.throws(() => routes([...badEntries, entry], 'translation', requested), /模型列表.*自动选择/);
  }
  for (const purpose of ['chat', 'translation'] as const) {
    assert.throws(() => routes([], purpose), /没有可用.*Codex 套餐/);
    assert.throws(() => routes(badEntries, purpose), /没有可用.*Codex 套餐/);
  }
});

test('malformed optional metadata cannot unlock speed routes or throw unexpected errors', () => {
  const models = [
    { model: 'gpt-a', serviceTiers: { id: 'ultrafast' }, additionalSpeedTiers: ['ultrafast'] },
    { model: 'gpt-b', serviceTiers: [null, { name: 'Ultrafast' }] },
    { model: 'gpt-c', additionalSpeedTiers: 'ultrafast' },
    { model: 'gpt-d', supportedReasoningEfforts: [null, { reasoningEffort: 'high' }] },
  ] as unknown as ModelInfo[];
  assert.deepEqual(routes(models, 'translation'), [
    { model: 'gpt-a', tier: null },
    { model: 'gpt-b', tier: null },
    { model: 'gpt-c', tier: null },
  ]);
});

test('routing leaves catalog arrays and tier metadata unchanged', () => {
  const models: ModelInfo[] = [withTiers('gpt-6-luna', 'priority'), withTiers('gpt-6.2-sol', 'ultrafast')];
  const before = structuredClone(models);
  for (const model of models) {
    Object.freeze(model.serviceTiers);
    Object.freeze(model);
  }
  Object.freeze(models);
  routes(models, 'translation');
  routes(models, 'chat');
  assert.deepEqual(models, before);
});

test('route labels distinguish Ultrafast, Fast and standard speed', () => {
  for (const [tier, label] of [
    ['ultrafast', 'Ultrafast'],
    ['priority', 'Fast'],
    [null, '标准'],
  ] as const)
    assert.equal(labelRoute({ model: 'gpt-6.2-sol', tier }), `gpt-6.2-sol · ${label}`);
});
