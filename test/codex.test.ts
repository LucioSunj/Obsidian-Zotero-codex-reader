import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIncluded, chooseModel, cleanEnv, Events, placementArgs, NO_LOGIN, Codex } from '../src/codex';

const account = { type: 'chatgpt' },
  allowed = { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 25 } } };
test('obsolete selections reject promptly without starting any subprocess', async () => {
  let connections = 0;
  const c = new Codex(async () => {
    connections++;
    throw new Error('Unexpected subprocess');
  });
  const a = new AbortController(),
    b = new AbortController();
  const first = c.ask('first', 'translation', { signal: a.signal, purpose: 'translation' });
  const second = c.ask('second', 'translation', { signal: b.signal, purpose: 'translation' });
  b.abort();
  a.abort();
  await Promise.all([
    assert.rejects(first, { name: 'AbortError' }),
    assert.rejects(second, { name: 'AbortError' }),
  ]);
  assert.equal(connections, 0);
  c.dispose();
  assert.equal(c.lastAccount, undefined);
});
test('only recognized ChatGPT auth is accepted; an API key cannot run a model', () => {
  for (const auth of [
    null,
    undefined,
    { type: 'apiKey' },
    { type: 'amazonBedrock' },
    { type: 'gcp' },
    { type: 'xchatgpt' },
  ]) {
    assert.throws(
      () => assertIncluded(auth, allowed),
      (e) => (e as Error).message === NO_LOGIN,
    );
  }
  assert.doesNotThrow(() => assertIncluded(account, allowed));
});
test('an absent, ambiguous or negative server allowance fails closed', () => {
  for (const usage of [
    {},
    { rateLimits: {} },
    { ...allowed, ordinaryUsageAllowed: null },
    { ...allowed, ordinaryUsageAllowed: false },
    { ordinaryUsageAllowed: true },
  ])
    assert.throws(() => assertIncluded(account, usage), /额度/);
  for (const b of [
    { primary: { usedPercent: 100 } },
    { secondary: { usedPercent: 101 } },
    { spendControlReached: true },
    { rateLimitReachedType: 'credits_only' },
  ]) {
    assert.throws(() => assertIncluded(account, { ...allowed, rateLimits: b }), /额度/);
    assert.throws(() => assertIncluded(account, { ...allowed, rateLimitsByLimitId: { codex: b } }), /额度/);
    assert.throws(
      () =>
        assertIncluded(
          account,
          { ...allowed, rateLimitsByLimitId: { other: { ...b, normalModelSlug: 'gpt-a' } } },
          'gpt-a',
        ),
      /额度/,
    );
    assert.doesNotThrow(() =>
      assertIncluded(account, { ...allowed, rateLimitsByLimitId: { other: b } }, 'gpt-a'),
    );
  }
});
test('a positive credit balance is never a substitute for ordinary included usage', () => {
  const creditsOnly = {
    ordinaryUsageAllowed: false,
    rateLimits: { primary: { usedPercent: 99 }, credits: { hasCredits: true, unlimited: true } },
  };
  assert.throws(() => assertIncluded(account, creditsOnly), /额度/);
});
test('spawn environment and exec arguments exclude third party routes, credentials and shell tools', () => {
  const env = cleanEnv('/opt/homebrew/bin/codex');
  assert.ok(env.PATH?.split(':').includes('/opt/homebrew/bin'));
  for (const key of [
    'API_KEY',
    'CODEX_API_KEY',
    'OPENAI_API_KEY',
    'CODEX_ACCESS_TOKEN',
    'OPENAI_BASE_URL',
    'CODEX_HOME',
    'CODEX_CONFIG',
    'NODE_OPTIONS',
    'HTTP_PROXY',
    'CODEX_REMOTE_AUTH_TOKEN',
  ])
    assert.equal(env[key], undefined);
  const args = placementArgs('gpt-5.6-luna', '/tmp/reader test/instructions.md');
  for (const value of [
    '--ignore-user-config',
    '--ephemeral',
    '--sandbox',
    'read-only',
    'forced_login_method="chatgpt"',
    'model_provider="openai"',
    'features.shell_tool=false',
    'features.apps=false',
    'features.plugins=false',
    'features.hooks=false',
    'web_search="disabled"',
    'mcp_servers={}',
    'history.persistence="none"',
  ])
    assert.ok(args.includes(value));
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.equal(args.at(-1), '-');
  assert.ok(!args.some((v) => /api_key|--remote|danger-full-access|--oss|shell_tool=true/.test(v)));
});
test('models are chosen only from the local Codex catalog', () => {
  const list = [
    { model: 'gpt-6.3-astra', isDefault: true },
    { model: 'gpt-5.6-luna' },
    { model: 'gpt-6-luna' },
    { model: 'gpt-hidden', hidden: true },
  ];
  assert.equal(chooseModel(list, 'translation'), 'gpt-5.6-luna');
  assert.equal(chooseModel(list, 'chat'), 'gpt-6.3-astra');
  assert.equal(chooseModel(list, 'chat', 'gpt-6-luna'), 'gpt-6-luna');
  assert.throws(() => chooseModel(list, 'chat', 'gpt-hidden'));
  assert.throws(() => chooseModel(list, 'translation', 'other-provider'));
  assert.throws(() => chooseModel([{ model: '--other' }, { model: 'gpt-one; rm' }], 'chat'));
  assert.throws(() => chooseModel([], 'chat'));
});
test('accept only a completed final Codex response, never partial text or diagnostic logs', () => {
  const events = new Events();
  events.parse({ type: 'item.completed', item: { type: 'error', message: 'local user warning' } });
  events.parse({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } });
  assert.throws(() => events.result(0, ''));
  events.parse({ type: 'item.completed', item: { type: 'agent_message', text: '  译文\n' } });
  events.parse({ type: 'turn.completed' });
  assert.equal(events.result(0, ''), '译文');
  assert.throws(() => events.result(1, 'Authentication failed at /private/path'), /ChatGPT/);
  const failed = new Events();
  failed.parse({ type: 'turn.failed', error: { message: 'rate limit exceeded secret123' } });
  assert.throws(
    () => failed.result(1, ''),
    (e) => /额度/.test((e as Error).message) && !(e as Error).message.includes('secret123'),
  );
});
