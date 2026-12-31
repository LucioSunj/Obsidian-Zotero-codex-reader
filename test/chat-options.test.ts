import test from 'node:test';
import assert from 'node:assert/strict';
import { chatChoices, chatRoute, switchModel, chatLabel, type ChatSelection } from '../src/chat-options';
import { loadState } from '../src/notes';
import { placementModel, routes, type ModelInfo } from '../src/speeds';

const profile = (model: string, efforts: string[], tiers: string[], isDefault = false): ModelInfo => ({
  model,
  isDefault,
  serviceTiers: tiers.map((id) => ({ id })),
  defaultReasoningEffort: efforts[0],
  supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
});
const astra = profile(
  'gpt-6.3-astra',
  ['medium', 'low', 'high', 'xhigh', 'max', 'ultra'],
  ['priority'],
  true,
);
const sol = profile(
  'gpt-6.2-sol',
  ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  ['priority', 'ultrafast'],
);
const luna = profile('gpt-6-luna', ['medium', 'high', 'max'], ['priority']);
const list = [astra, sol, luna];
const prefs: ChatSelection = { model: sol.model, chatSpeed: 'ultrafast', chatEffort: 'ultra' };

test('old vaults start with their existing chat model and the prior Standard / Medium behavior', () => {
  const old = loadState({ settings: { model: sol.model, translateModel: luna.model } } as never);
  assert.deepEqual(chatRoute(list, old.settings), { model: sol.model, tier: null, effort: 'medium' });
  assert.equal(old.settings.translateModel, luna.model);
  assert.deepEqual(chatRoute(list, loadState(null).settings), {
    model: astra.model,
    tier: null,
    effort: 'medium',
  });
});
test('one persisted selection applies to the entire vault and survives JSON round trips', () => {
  const old = loadState(null);
  old.bindings['zotero:ABCD1234'] = { path: 'Paper.md', title: 'Example' };
  Object.assign(old.settings, prefs);
  const loaded = loadState(JSON.parse(JSON.stringify(old)));
  const chosen = chatRoute(list, loaded.settings);
  assert.deepEqual(chosen, { model: sol.model, tier: 'ultrafast', effort: 'ultra' });
  assert.equal(chatLabel(chosen), 'GPT-6.2 Sol · Ultrafast · Ultra');
  assert.equal(loaded.settings.translateModel, 'auto');
  assert.equal(loaded.bindings['zotero:ABCD1234'].path, 'Paper.md');
  assert.equal(placementModel(list), astra.model);
  assert.deepEqual(routes(list, 'translation')[0], { model: sol.model, tier: 'ultrafast' });
});
test('model speed and reasoning capabilities are independent, including auto and legacy catalogs', () => {
  assert.deepEqual(chatChoices(list, 'auto').available, ['standard', 'fast']);
  assert.deepEqual(chatChoices(list, sol.model).available, ['standard', 'fast', 'ultrafast']);
  assert.deepEqual(chatChoices(list, luna.model).efforts, ['medium', 'high', 'max']);
  assert.deepEqual(chatRoute(list, { ...prefs, chatEffort: 'auto', chatSpeed: 'fast' }), {
    model: sol.model,
    tier: 'priority',
    effort: 'low',
  });
  const legacy = [{ model: 'gpt-legacy', additionalSpeedTiers: ['fast'] }];
  assert.deepEqual(chatChoices(legacy, 'auto').available, ['standard', 'fast']);
  assert.deepEqual(chatChoices(legacy, 'auto').efforts, ['medium']);
  assert.deepEqual(
    chatChoices([{ ...sol, serviceTiers: [], additionalSpeedTiers: ['ultrafast'] }], 'auto').available,
    ['standard'],
  );
});
test('only incompatible fields reset when a user changes model', () => {
  assert.deepEqual(switchModel(list, astra.model, prefs), {
    model: astra.model,
    chatSpeed: 'standard',
    chatEffort: 'ultra',
  });
  assert.deepEqual(switchModel(list, luna.model, prefs), {
    model: luna.model,
    chatSpeed: 'standard',
    chatEffort: 'auto',
  });
  assert.deepEqual(switchModel(list, 'auto', { ...prefs, chatSpeed: 'fast', chatEffort: 'high' }), {
    model: 'auto',
    chatSpeed: 'fast',
    chatEffort: 'high',
  });
  assert.equal(prefs.chatSpeed, 'ultrafast');
});
test('every advertised effort can be chosen explicitly and unadvertised settings cannot be sent', () => {
  for (const effort of chatChoices(list, sol.model).efforts)
    assert.equal(chatRoute(list, { ...prefs, chatEffort: effort }).effort, effort);
  assert.throws(() => chatRoute(list, { ...prefs, model: astra.model }), /速度/);
  assert.throws(() => chatRoute(list, { ...prefs, model: luna.model, chatSpeed: 'fast' }), /推理强度/);
  assert.throws(() => chatRoute([{ ...sol, hidden: true }], prefs), /模型/);
  assert.throws(() => chatRoute(list, { ...prefs, chatEffort: 'none' }), /推理强度/);
  assert.throws(() => chatRoute(list, { ...prefs, chatSpeed: 'priority' } as never), /速度/);
  assert.throws(() => chatChoices([{ ...sol, supportedReasoningEfforts: [] }], sol.model), /推理强度/);
});
test('malformed settings cannot inject model options or unlock new capabilities', () => {
  const d = loadState({
    settings: { chatSpeed: '__proto__', chatEffort: 'high"\\nmodel_provider="other' },
  } as never);
  assert.equal(d.settings.chatSpeed, 'standard');
  assert.equal(d.settings.chatEffort, 'medium');
  const options = chatChoices(
    [profile('gpt-chat', ['low', 'low', 'invalid"', 'auto', 'xhigh'], ['admin'])],
    'auto',
  );
  assert.deepEqual(options.efforts, ['low', 'xhigh']);
  assert.deepEqual(options.available, ['standard']);
});

test('a new model family, reasoning effort and named speed appear without a hard-coded version', () => {
  const next = {
    ...profile('sample-new-model', ['low', 'medium', 'creative-deep'], [], true),
    id: 'new-picker-id',
    displayName: 'New model',
    inputModalities: ['text'],
    serviceTiers: [
      { id: 'priority', name: 'Fast' },
      { id: 'quick-preview', name: 'Quick preview' },
    ],
  };
  const choices = chatChoices([next, ...list], 'auto');
  assert.equal(choices.id, next.model);
  assert.deepEqual(choices.available, ['standard', 'fast', 'tier:quick-preview']);
  assert.equal(choices.names.get('tier:quick-preview'), 'Quick preview');
  assert.ok(choices.efforts.includes('creative-deep'));
  const data = loadState(null);
  Object.assign(data.settings, {
    model: next.model,
    chatSpeed: 'tier:quick-preview',
    chatEffort: 'creative-deep',
  });
  const restored = loadState(JSON.parse(JSON.stringify(data))).settings;
  const result = chatRoute([next], restored);
  assert.deepEqual(result, {
    model: next.model,
    tier: 'quick-preview',
    speedName: 'Quick preview',
    effort: 'creative-deep',
  });
  assert.match(chatLabel(result), /Quick preview/);
  assert.throws(() => chatRoute([{ ...next, serviceTiers: [] }], restored), /速度/);
  assert.throws(() => chatRoute([{ ...next, inputModalities: ['image'] }], restored), /模型/);
  assert.deepEqual(routes([next], 'translation')[0], { model: next.model, tier: 'priority' });
  assert.deepEqual(switchModel([next, sol], sol.model, restored), {
    model: sol.model,
    chatSpeed: 'standard',
    chatEffort: 'auto',
  });
});
test('only named, safe service tiers are offered, with no guessed or duplicate options', () => {
  const one = {
    ...sol,
    serviceTiers: [
      { id: 'fast', name: 'Fast' },
      { id: 'default', name: 'Standard' },
      { id: 'standard', name: 'Other' },
      { id: 'rush', name: 'First' },
      { id: 'rush', name: 'Duplicate' },
      { id: 'hidden' },
      { id: 'bad id', name: 'Injected' },
      { id: 'bad', name: 'Unknown\nTier' },
      { id: '__proto__', name: 'Broken' },
    ],
  };
  const options = chatChoices([one], 'auto');
  assert.deepEqual(options.available, ['standard', 'fast', 'tier:rush']);
  assert.equal(options.names.get('tier:rush'), 'First');
  assert.equal(chatRoute([one], { ...prefs, chatSpeed: 'fast' }).tier, 'fast');
  assert.throws(() => chatRoute([one], { ...prefs, chatSpeed: 'tier:hidden' }), /速度/);
  assert.throws(() => chatRoute([one], { ...prefs, chatSpeed: 'tier:priority' }), /速度/);
  assert.throws(() => chatRoute([one], { ...prefs, chatSpeed: 'tier:unknown' }), /速度/);
});
test('auto follows a newly published default while a pinned model keeps its saved selection', () => {
  const saved = structuredClone(prefs);
  const future = profile('gpt-next', ['medium', 'high', 'ultra'], ['ultrafast'], true);
  const original = [{ ...sol, isDefault: true }];
  const newer = [sol, future];
  const automatic = { ...saved, model: 'auto' };
  assert.equal(chatRoute(original, automatic).model, sol.model);
  assert.equal(chatRoute(newer, automatic).model, future.model);
  assert.equal(chatRoute(newer, saved).model, sol.model);
  assert.throws(() => chatRoute([future], saved), /自动选择/);
  assert.deepEqual(saved, prefs);
});
