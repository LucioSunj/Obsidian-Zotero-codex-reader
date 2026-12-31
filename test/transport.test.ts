import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import type { JsonRecord } from '../src/cli';
import { Codex } from '../src/codex';
import { Plan, FRESH_MS, PICKER_TTL_MS, MODEL_TTL_MS } from '../src/plan';
import { serverArgs, checkConfig, type Server, serverError, TierUnavailable } from '../src/server';
import { Translation } from '../src/translation';
import { validateThread } from '../src/threads';
import { translationRules } from '../src/intent';

const model = 'gpt-6.2-sol';
const usage = (percent = 30) => ({
  accountId: 'workspace',
  ordinaryUsageAllowed: true,
  rateLimits: { primary: { usedPercent: percent } },
});
const auth = () => ({
  account: { type: 'chatgpt', planType: 'pro' },
  requiresOpenaiAuth: true,
  userId: 'user',
  workspaceRouting: { chatgptAccountId: 'workspace' },
});
const makeThread = (p: JsonRecord, id = 'ephemeral') => ({
  model: p.model,
  modelProvider: 'openai',
  approvalPolicy: 'never',
  sandbox: { type: 'readOnly', networkAccess: false },
  serviceTier: p.serviceTier,
  reasoningEffort: p.config?.model_reasoning_effort,
  thread: { id, ephemeral: true, path: null, environments: [] },
});

class Fake implements Server {
  readonly binary = '/no/real/codex';
  readonly cwd = '/private/temp';
  private end = new AbortController();
  readonly signal = this.end.signal;
  listeners = new Set<(event: JsonRecord) => void>();
  calls: { method: string; params: JsonRecord }[] = [];
  identity: JsonRecord = auth();
  allowance: JsonRecord = usage();
  handlers: Record<string, (p: JsonRecord) => JsonRecord | Promise<JsonRecord>> = {};
  listen(cb: (event: JsonRecord) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit(method: string, params: JsonRecord) {
    for (const h of this.listeners) h({ method, params });
  }
  count(method: string) {
    return this.calls.filter((x) => x.method === method).length;
  }
  at(method: string, n = 0) {
    return this.calls.filter((x) => x.method === method)[n]?.params;
  }
  close(reason?: Error) {
    this.end.abort(reason);
  }
  async request(method: string, p: JsonRecord): Promise<JsonRecord> {
    this.signal.throwIfAborted();
    this.calls.push({ method, params: p });
    if (this.handlers[method]) return this.handlers[method](p);
    switch (method) {
      case 'account/read':
        return this.identity;
      case 'account/rateLimits/read':
        return this.allowance;
      case 'model/list':
        return {
          data: [
            { model, serviceTiers: [{ id: 'ultrafast' }, { id: 'priority' }] },
            { model: 'gpt-6-luna', additionalSpeedTiers: ['fast'] },
            { model: 'gpt-6.3-astra', isDefault: true },
          ],
        };
      case 'skills/list':
        return { data: [{ skills: [{ name: 'local' }] }] };
      case 'thread/start':
        return makeThread(p, 'thread-' + this.count(method));
      case 'turn/start':
        return { turn: { id: 'turn-' + p.threadId, status: 'inProgress' } };
      case 'thread/unsubscribe':
      case 'turn/interrupt':
        return {};
      default:
        throw new Error('unexpected ' + method);
    }
  }
  finish(threadId: string, text = '完整译文', status = 'completed') {
    const turnId = 'turn-' + threadId;
    if (text) this.emit('item/completed', { threadId, turnId, item: { type: 'agentMessage', text } });
    this.emit('turn/completed', { threadId, turn: { id: turnId, status } });
  }
}
const signal = () => new AbortController().signal;
const options = () => ({ purpose: 'translation' as const, signal: signal() });

const chat = () => ({
  purpose: 'chat' as const,
  signal: signal(),
  model,
  chatSpeed: 'ultrafast' as const,
  chatEffort: 'xhigh',
});
function chatServer() {
  const f = new Fake();
  f.handlers['model/list'] = () => ({
    data: [
      {
        model,
        isDefault: true,
        serviceTiers: [{ id: 'priority' }, { id: 'ultrafast' }],
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(
          (reasoningEffort) => ({ reasoningEffort }),
        ),
        defaultReasoningEffort: 'low',
      },
    ],
  });
  return f;
}
test('opening the model menu only reads the account and cached catalog and never starts inference', async () => {
  const f = chatServer(),
    c = new Codex(async () => f);
  try {
    const [a, b] = await Promise.all([c.models(signal()), c.models(signal())]);
    assert.equal(a, b);
    assert.equal(a, c.lastModels);
    assert.equal(f.count('model/list'), 1);
    assert.equal(f.count('account/rateLimits/read'), 0);
    assert.equal(f.count('thread/start'), 0);
    assert.equal(f.count('turn/start'), 0);
    f.emit('account/updated', { authMode: 'chatgpt' });
    assert.equal(c.lastModels, undefined);
    await c.models(signal());
    assert.equal(f.count('model/list'), 2);
  } finally {
    c.dispose();
  }
});
test('the catalog refreshes by age, shares in-flight reads and keeps identical options mounted', async () => {
  let now = 9000,
    changes = 0;
  const f = new Fake(),
    plan = new Plan(
      f,
      () => now,
      () => {
        changes++;
      },
    );
  const first = await plan.models();
  assert.equal(plan.modelsCheckedAt, now);
  now += PICKER_TTL_MS - 1;
  assert.equal(await plan.models(PICKER_TTL_MS), first);
  assert.equal(f.count('model/list'), 1);
  now++;
  assert.equal(plan.modelsFresh(PICKER_TTL_MS), false);
  const results = await Promise.all([plan.models(PICKER_TTL_MS), plan.models(0), plan.models()]);
  assert.ok(results.every((r) => r === first));
  assert.equal(f.count('model/list'), 2);
  assert.equal(changes, 1);
  assert.equal(plan.modelsCheckedAt, now);
  now += MODEL_TTL_MS;
  f.handlers['model/list'] = () => ({ data: [...first, { model: 'gpt-new' }] });
  assert.equal((await plan.models()).at(-1)?.model, 'gpt-new');
  assert.equal(f.count('model/list'), 3);
  assert.equal(changes, 2);
  now--;
  assert.equal(plan.modelsFresh(), false);
  await plan.models();
  assert.equal(f.count('model/list'), 4);
  assert.equal(f.count('account/rateLimits/read') + f.count('thread/start') + f.count('turn/start'), 0);
});
test('catalog pagination is scoped to OpenAI, skips hidden and duplicate rows and publishes only complete lists', async () => {
  const f = new Fake(),
    codex = new Codex(async () => f);
  const notifications: string[][] = [];
  const stop = codex.watchModels((list) => notifications.push(list?.map((m) => m.model) ?? []));
  try {
    f.handlers['model/list'] = (p) =>
      p.cursor
        ? { data: [{ model: 'gpt-one' }, { model: 'gpt-two' }], nextCursor: null }
        : { data: [{ model: 'gpt-hidden', hidden: true }, { model: 'gpt-one' }], nextCursor: 'opaque:next' };
    const all = await codex.models(signal());
    assert.deepEqual(notifications, [['gpt-one', 'gpt-two']]);
    assert.equal(f.at('model/list').cursor, undefined);
    assert.deepEqual(f.at('model/list', 1), {
      cursor: 'opaque:next',
      limit: 100,
      includeHidden: false,
      modelProvider: 'openai',
    });
    f.handlers['model/list'] = () => ({ data: [{ model: 'gpt-partial' }], nextCursor: 'repeat' });
    await assert.rejects(codex.models(signal(), 0), /模型列表/);
    assert.equal(codex.lastModels, all);
    assert.equal(f.count('model/list'), 4);
    f.handlers['model/list'] = () => ({ data: [] });
    await assert.rejects(codex.models(signal(), 0), /模型列表/);
    assert.equal(codex.lastModels, all);
    assert.equal(notifications.length, 1);
    f.handlers['model/list'] = () => ({ data: [{ model: 'gpt-next' }] });
    await codex.models(signal(), 0);
    assert.equal(notifications.length, 2);
    f.emit('account/updated', { authMode: 'chatgpt' });
    assert.equal(codex.lastModels, undefined);
    assert.deepEqual(notifications.at(-1), []);
    stop();
    await codex.models(signal(), 0);
    assert.equal(notifications.length, 3);
    assert.equal(f.count('account/rateLimits/read') + f.count('thread/start') + f.count('turn/start'), 0);
  } finally {
    codex.dispose();
  }
});
test('an old in-flight catalog cannot overwrite a new account event or restore a retired model', async () => {
  const f = new Fake(),
    plan = new Plan(f);
  let finish!: (data: JsonRecord) => void;
  f.handlers['model/list'] = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const old = plan.models();
  await tick();
  f.emit('account/updated', { authMode: 'chatgpt' });
  f.handlers['model/list'] = () => ({ data: [{ model: 'gpt-fresh' }] });
  const fresh = await plan.models();
  finish({ data: [{ model: 'gpt-gone' }] });
  await assert.rejects(old, /模型列表/);
  assert.equal(plan.lastModels, fresh);
  assert.equal(fresh[0].model, 'gpt-fresh');
  assert.equal(f.count('account/read'), 2);
});
test('a new model can use the allowance already checked, while a removed model loses authorization', async () => {
  const f = new Fake(),
    p = new Plan(f);
  await p.prefetch();
  f.handlers['model/list'] = () => ({ data: [{ model: 'gpt-fresh' }] });
  await p.models(0);
  assert.equal(f.count('account/rateLimits/read'), 1);
  await p.authorize('gpt-fresh', signal());
  assert.equal(f.count('account/rateLimits/read'), 1);
  await assert.rejects(p.authorize(model, signal()));
});
test('future tiers and efforts are sent exactly as advertised and verified before any prompt', async () => {
  for (const mismatch of [true, false]) {
    const f = chatServer(),
      c = new Codex(async () => f);
    f.handlers['model/list'] = () => ({
      data: [
        {
          model: 'gpt-future',
          supportedReasoningEfforts: [{ reasoningEffort: 'deep-preview' }],
          serviceTiers: [{ id: 'quick-v2', name: 'Quick V2' }],
        },
      ],
    });
    if (mismatch) f.handlers['thread/start'] = (p) => ({ ...makeThread(p), serviceTier: 'priority' });
    try {
      const job = c.ask('synthetic', 'rules', {
        ...chat(),
        model: 'gpt-future',
        chatSpeed: 'tier:quick-v2',
        chatEffort: 'deep-preview',
      });
      if (mismatch) {
        await assert.rejects(job, /档位/);
        assert.equal(f.count('turn/start'), 0);
      } else {
        await tick();
        assert.equal(f.at('thread/start').serviceTier, 'quick-v2');
        const turn = f.at('turn/start');
        assert.equal(turn.serviceTier, 'quick-v2');
        assert.equal(turn.effort, 'deep-preview');
        f.finish(turn.threadId, 'done');
        assert.equal(await job, 'done');
      }
    } finally {
      c.dispose();
    }
  }
});
test('a revoked capability during the empty-thread check cannot receive a prompt', async () => {
  for (const change of ['tier', 'effort']) {
    const f = chatServer(),
      c = new Codex(async () => f);
    let opened!: (d: JsonRecord) => void;
    f.handlers['thread/start'] = () =>
      new Promise((r) => {
        opened = r;
      });
    try {
      const job = c.ask('stay private', 'rules', chat());
      await tick();
      assert.equal(f.count('thread/start'), 1);
      f.handlers['model/list'] = () => ({
        data: [
          {
            model,
            serviceTiers: change === 'tier' ? [] : [{ id: 'ultrafast' }],
            supportedReasoningEfforts: [{ reasoningEffort: change === 'effort' ? 'low' : 'xhigh' }],
          },
        ],
      });
      await c.models(signal(), 0);
      opened(makeThread(f.at('thread/start')));
      await assert.rejects(job, /速度|推理强度/);
      assert.equal(f.count('turn/start'), 0);
      assert.equal(f.count('thread/unsubscribe'), 1);
    } finally {
      c.dispose();
    }
  }
});
test('unchanged discovery preserves prewarmed translation, changed speeds replace only the empty thread', async () => {
  const f = chatServer(),
    c = new Codex(async () => f);
  try {
    c.prepareTranslation();
    await tick();
    const first = f.at('thread/start');
    assert.equal(first.serviceTier, 'ultrafast');
    await c.models(signal(), 0);
    assert.equal(f.count('thread/unsubscribe'), 0);
    f.handlers['model/list'] = () => ({ data: [{ model, serviceTiers: [{ id: 'priority' }] }] });
    await c.models(signal(), 0);
    await tick();
    assert.equal(f.count('thread/unsubscribe'), 1);
    assert.equal(f.count('turn/start'), 0);
    c.prepareTranslation();
    await tick();
    assert.equal(f.at('thread/start', 1).serviceTier, 'priority');
    assert.equal(f.count('turn/start'), 0);
  } finally {
    c.dispose();
  }
});
test('chat confirms the user’s model, service tier and reasoning before sending a single message', async () => {
  for (const [speed, tier, level] of [
    ['standard', null, 'high'],
    ['fast', 'priority', 'max'],
    ['ultrafast', 'ultrafast', 'ultra'],
  ] as const) {
    const f = chatServer(),
      c = new Codex(async () => f);
    try {
      const actual: unknown[] = [];
      const completion = c.ask('synthetic message', 'fixed chat rules', {
        ...chat(),
        chatSpeed: speed,
        chatEffort: level,
        onChatRoute: (r) => actual.push(r),
      });
      await tick();
      const thread = f.at('thread/start'),
        turn = f.at('turn/start');
      assert.equal(thread.model, model);
      assert.equal(thread.config.model_reasoning_effort, level);
      assert.equal(thread.config.forced_login_method, 'chatgpt');
      assert.equal(thread.serviceTier, tier);
      assert.equal(thread.allowProviderModelFallback, false);
      assert.equal(thread.ephemeral, true);
      assert.equal(thread.modelProvider, 'openai');
      assert.equal(thread.sandbox, 'read-only');
      assert.equal(thread.approvalPolicy, 'never');
      assert.deepEqual(thread.config.skills.config, [{ name: 'local', enabled: false }]);
      assert.ok(!JSON.stringify(thread).includes('synthetic message'));
      assert.equal(turn.effort, level);
      assert.equal(turn.serviceTier, tier);
      assert.equal(turn.input[0].text, 'synthetic message');
      assert.equal(f.count('account/rateLimits/read'), 1);
      assert.deepEqual(actual, [{ model, tier, effort: level }]);
      f.finish(turn.threadId, 'complete');
      assert.equal(await completion, 'complete');
      assert.equal(f.count('thread/unsubscribe'), 1);
    } finally {
      c.dispose();
    }
  }
});
test('chat never silently downgrades a requested model, speed, effort, sandbox or subscription', async () => {
  for (const change of [
    { serviceTier: 'priority' },
    { reasoningEffort: 'high' },
    { reasoningEffort: null },
    { model: 'gpt-other' },
    { modelProvider: 'external' },
    { sandbox: { type: 'workspaceWrite' } },
  ]) {
    const f = chatServer(),
      c = new Codex(async () => f);
    f.handlers['thread/start'] = (p) => ({ ...makeThread(p), ...change });
    try {
      await assert.rejects(c.ask('private', 'rules', chat()));
      assert.equal(f.count('thread/start'), 1);
      assert.equal(f.count('turn/start'), 0);
      assert.equal(f.count('thread/unsubscribe'), 1);
    } finally {
      c.dispose();
    }
  }
  for (const reason of ['balance', 'key', 'unknown', 'unsupported']) {
    const f = chatServer(),
      c = new Codex(async () => f);
    if (reason === 'balance') f.allowance.ordinaryUsageAllowed = false;
    if (reason === 'key') f.identity.account.type = 'apiKey';
    if (reason === 'unknown') delete f.allowance.ordinaryUsageAllowed;
    try {
      await assert.rejects(
        c.ask('private', 'rules', {
          ...chat(),
          chatEffort: reason === 'unsupported' ? 'unavailable' : 'high',
        }),
      );
      assert.equal(f.count('turn/start'), 0);
      assert.ok(!JSON.stringify(f.calls).includes('"private"'));
    } finally {
      c.dispose();
    }
  }
});
test('a chat and translation can run together with separate reasoning, tiers and cancellation', async () => {
  const f = chatServer(),
    c = new Codex(async () => f),
    controller = new AbortController();
  try {
    const pending = c.ask('chat', 'rules', {
      ...chat(),
      signal: controller.signal,
      chatSpeed: 'standard',
      chatEffort: 'max',
    });
    await tick();
    const translation = c.ask('translate', translationRules, {
      ...options(),
      chatSpeed: 'standard',
      chatEffort: 'max',
    });
    await tick();
    const a = f.at('turn/start'),
      b = f.at('turn/start', 1);
    assert.notEqual(a.threadId, b.threadId);
    assert.equal(a.effort, 'max');
    assert.equal(a.serviceTier, null);
    assert.equal(b.effort, 'low');
    assert.equal(b.serviceTier, 'ultrafast');
    assert.equal(f.at('thread/start', 1).config.model_reasoning_effort, 'low');
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(f.at('turn/interrupt').threadId, a.threadId);
    f.finish(b.threadId, '译文');
    assert.equal(await translation, '译文');
  } finally {
    c.dispose();
  }
});

test('an idle warm-up sends no user input, uses a single isolated thread and consumes no inference', async () => {
  const f = new Fake();
  let opens = 0;
  const c = new Codex(async () => {
    opens++;
    return f;
  });
  try {
    c.prepareTranslation();
    c.prepareTranslation();
    await tick();
    assert.equal(opens, 1);
    assert.equal(f.count('account/rateLimits/read'), 1);
    assert.equal(f.count('model/list'), 1);
    assert.deepEqual(f.at('account/rateLimits/read'), { excludeResetCreditDetails: true });
    assert.equal(f.count('turn/start'), 0);
    assert.equal(f.count('thread/start'), 1);
    const p = f.at('thread/start');
    assert.equal(p.ephemeral, true);
    assert.equal(p.modelProvider, 'openai');
    assert.equal(p.allowProviderModelFallback, false);
    assert.equal(p.serviceTier, 'ultrafast');
    assert.deepEqual(p.environments, []);
    assert.equal(p.sandbox, 'read-only');
    assert.equal(p.approvalPolicy, 'never');
    assert.equal(p.config.forced_login_method, 'chatgpt');
    assert.deepEqual(p.config.skills.config, [{ name: 'local', enabled: false }]);
    assert.equal(p.baseInstructions, translationRules);
    assert.equal('input' in p, false);
  } finally {
    c.dispose();
  }
  assert.equal(f.signal.aborted, true);
});

test('initial workspace-routing readiness shares the concurrent read only for matching accounts', async () => {
  const f = new Fake(),
    p = new Plan(f);
  f.handlers['account/read'] = async () => {
    await tick();
    f.emit('account/updated', { authMode: 'chatgpt', reason: 'workspaceRoutingReady' });
    return auth();
  };
  const check = p.check();
  await tick();
  assert.equal(f.count('account/rateLimits/read'), 1);
  await check;
  assert.equal(f.count('account/rateLimits/read'), 1);
  const mismatch = new Fake();
  mismatch.allowance = { ...usage(), accountId: 'someone-else' };
  await assert.rejects(new Plan(mismatch).check(), /额度/);
});

test('prefetched allowance is single-use and authentication is checked for every send', async () => {
  const f = new Fake(),
    p = new Plan(f);
  await p.prefetch();
  const checks = f.count('account/read');
  await p.authorize(model, signal());
  assert.equal(f.count('account/read'), checks + 1);
  assert.equal(f.count('account/rateLimits/read'), 1);
  await Promise.all([p.authorize(model, signal()), p.authorize(model, signal())]);
  assert.equal(f.count('account/rateLimits/read'), 3);
  assert.equal(f.count('model/list'), 1);
  await p.check();
  assert.equal(f.count('account/rateLimits/read'), 4);
  assert.equal(f.count('model/list'), 2);
});

test('expiry, time reversal and near-exhaustion force new checks; insufficient ordinary usage blocks them', async () => {
  for (const [age, percent] of [
    [FRESH_MS, 70],
    [-1, 70],
    [1, 95],
    [0, 99],
  ]) {
    const f = new Fake();
    let now = 123456;
    const p = new Plan(f, () => now);
    f.allowance = usage(percent);
    await p.prefetch();
    now += age;
    f.allowance = { ...usage(), ordinaryUsageAllowed: false };
    await assert.rejects(p.authorize(model, signal()), /额度/);
    assert.equal(f.count('account/rateLimits/read'), 2);
    assert.equal(p.lastAccount, undefined);
  }
});

test('usage events discard both pending and completed approvals; percentages cannot authorize a request', async () => {
  const f = new Fake(),
    p = new Plan(f);
  f.handlers['account/rateLimits/read'] = async () => {
    if (f.count('account/rateLimits/read') === 1) {
      await tick();
      f.emit('account/rateLimits/updated', { rateLimits: usage(2).rateLimits });
      return usage();
    }
    return { ...usage(), ordinaryUsageAllowed: null };
  };
  await assert.rejects(p.prefetch(), /额度/);
  assert.equal(f.count('account/rateLimits/read'), 2);
  delete f.handlers['account/rateLimits/read'];
  await p.prefetch();
  f.emit('account/rateLimits/updated', { rateLimits: usage(1).rateLimits });
  f.allowance = usage(100);
  await assert.rejects(p.authorize(model, signal()), /额度/);
});
test('API-key login, identity changes, and ambiguous or credit-only limits block translation before prompt submission', async () => {
  for (const change of [
    (f: Fake) => {
      f.identity = { account: { type: 'apiKey' } };
    },
    (f: Fake) => {
      f.identity = { ...auth(), userId: 'changed' };
    },
    (f: Fake) => {
      f.identity = { ...auth(), workspaceRouting: { chatgptAccountId: 'other' } };
    },
    (f: Fake) => {
      f.emit('account/updated', { authMode: 'apikey' });
    },
    (f: Fake) => {
      f.emit('account/rateLimits/updated', {});
      f.allowance = { ...usage(), ordinaryUsageAllowed: null };
    },
    (f: Fake) => {
      f.emit('account/rateLimits/updated', {});
      f.allowance = { ...usage(), ordinaryUsageAllowed: false, credits: { hasCredits: true } };
    },
    (f: Fake) => {
      f.emit('account/rateLimits/updated', {});
      f.allowance = { ...usage(), rateLimitsByLimitId: { [model]: { spendControlReached: true } } };
    },
    (f: Fake) => {
      f.emit('account/rateLimits/updated', {});
      f.handlers['account/rateLimits/read'] = () => {
        throw serverError('request failed');
      };
    },
  ]) {
    const f = new Fake(),
      plan = new Plan(f),
      tr = new Translation(plan);
    await Promise.all([plan.prefetch(), tr.prime()]);
    change(f);
    await assert.rejects(tr.run('must stay local', translationRules, options()));
    assert.equal(f.count('turn/start'), 0);
    assert.equal(JSON.stringify(f.calls).includes('must stay local'), false);
  }
});

test('two translations stream independently and never share context, approval or provisional text', async () => {
  const f = new Fake(),
    tr = new Translation(new Plan(f));
  const updates: string[] = [];
  const first = tr.run('one', translationRules, { ...options(), onText: (t) => updates.push(t) });
  await tick();
  const second = tr.run('two', translationRules, options());
  await tick();
  assert.equal(f.count('thread/start'), 2);
  assert.equal(f.count('turn/start'), 2);
  assert.equal(f.count('account/rateLimits/read'), 2);
  const start = f.at('turn/start');
  assert.equal(start.serviceTier, 'ultrafast');
  assert.equal(start.effort, 'low');
  assert.equal(start.input[0].text, 'one');
  assert.equal(f.at('turn/start', 1).input[0].text, 'two');
  const threadId = start.threadId,
    turnId = 'turn-' + threadId;
  for (const delta of ['术', '语'])
    f.emit('item/agentMessage/delta', { threadId, turnId, itemId: 'm', delta });
  f.emit('item/agentMessage/delta', { threadId, turnId: 'old', itemId: 'other', delta: 'wrong turn' });
  f.emit('item/agentMessage/delta', { threadId: 'other', turnId, itemId: 'm', delta: 'wrong thread' });
  assert.deepEqual(updates, ['术', '术语']);
  f.finish(f.at('turn/start', 1).threadId, '结果二');
  assert.equal(await second, '结果二');
  f.finish(threadId, '最终结果一');
  assert.equal(await first, '最终结果一');
  assert.equal(f.count('thread/unsubscribe'), 2);
});

test('cancel before turn/start acknowledgment interrupts once with the returned ID and never emits late text', async () => {
  const f = new Fake(),
    tr = new Translation(new Plan(f)),
    ctrl = new AbortController();
  const history: string[] = [];
  let acknowledge!: (data: JsonRecord) => void;
  f.handlers['turn/start'] = () =>
    new Promise<JsonRecord>((resolve) => {
      acknowledge = resolve;
    });
  const job = tr.run('old', translationRules, {
    ...options(),
    signal: ctrl.signal,
    onText: (t) => history.push(t),
  });
  await tick();
  const threadId = f.at('turn/start').threadId;
  ctrl.abort();
  f.emit('item/agentMessage/delta', { threadId, turnId: 'xyz', itemId: 'm', delta: 'stale' });
  acknowledge({ turn: { id: 'xyz' } });
  await assert.rejects(job, { name: 'AbortError' });
  assert.equal(f.count('turn/interrupt'), 1);
  assert.deepEqual(f.at('turn/interrupt'), { threadId, turnId: 'xyz' });
  assert.equal(f.count('thread/unsubscribe'), 1);
  assert.deepEqual(history, []);
});

test('speed selection falls back on confirmed unavailability only, without replaying successful input', async () => {
  const f = new Fake(),
    tr = new Translation(new Plan(f));
  f.handlers['thread/start'] = (p) =>
    makeThread(
      { ...p, serviceTier: p.serviceTier === 'ultrafast' ? null : p.serviceTier },
      't' + f.count('thread/start'),
    );
  const job = tr.run('once', translationRules, options());
  await tick();
  assert.equal(f.count('thread/start'), 2);
  assert.equal(f.at('thread/start').serviceTier, 'ultrafast');
  assert.equal(f.at('thread/start', 1).serviceTier, 'priority');
  assert.equal(f.at('thread/start', 1).model, 'gpt-6-luna');
  assert.equal(f.count('turn/start'), 1);
  assert.equal(f.at('turn/start').serviceTier, 'priority');
  f.finish(f.at('turn/start').threadId, '译文');
  assert.equal(await job, '译文');
  assert.equal(f.count('thread/unsubscribe'), 2);
  assert.deepEqual(tr.lastRoute, { model: 'gpt-6-luna', tier: 'priority' });
});
test('when a server declines the accelerated option before accepting a turn, the next speed must recheck allowance', async () => {
  const f = new Fake(),
    tr = new Translation(new Plan(f));
  f.handlers['turn/start'] = (p) => {
    if (p.serviceTier === 'ultrafast') throw serverError('Ultrafast mode not supported for this plan');
    return { turn: { id: 'turn-' + p.threadId } };
  };
  const reply = tr.run('phrase', translationRules, options());
  await tick();
  assert.equal(f.count('account/rateLimits/read'), 2);
  assert.equal(f.at('turn/start', 1).serviceTier, 'priority');
  f.finish(f.at('turn/start', 1).threadId);
  assert.equal(await reply, '完整译文');
});
test('never reroute on quota, auth or network errors, or finalize an unfinished translation', async () => {
  for (const text of [
    '429: Ultrafast service tier unavailable',
    'unauthorized service tier not available',
    'usage limit exceeded',
    'credit balance unavailable',
    'network timeout',
    'invalid API key',
  ]) {
    const f = new Fake(),
      tr = new Translation(new Plan(f));
    f.handlers['turn/start'] = () => {
      throw serverError(text);
    };
    await assert.rejects(tr.run('phrase', translationRules, options()));
    assert.equal(f.count('turn/start'), 1);
  }
  for (const status of ['completed', 'failed', 'interrupted']) {
    const f = new Fake(),
      tr = new Translation(new Plan(f));
    const job = tr.run('phrase', translationRules, options());
    await tick();
    const threadId = f.at('turn/start').threadId;
    f.emit('item/agentMessage/delta', { threadId, itemId: 'x', delta: 'fragment' });
    f.finish(threadId, status === 'completed' ? '' : 'fragment', status);
    await assert.rejects(job);
    assert.equal(f.count('turn/start'), 1);
  }
  assert.ok(serverError('unsupported service tier') instanceof TierUnavailable);
});
test('private transport will not accept an external provider or an unsafe thread', () => {
  const features = Object.fromEntries(
    ['apps', 'plugins', 'hooks', 'shell_tool', 'multi_agent_v2', 'image_generation', 'memories'].map((k) => [
      k,
      false,
    ]),
  );
  const base = {
    features,
    model_provider: 'openai',
    chatgpt_base_url: 'https://chatgpt.com/backend-api',
    approval_policy: 'never',
    sandbox_mode: 'read-only',
    web_search: 'disabled',
    history: { persistence: 'none' },
  };
  assert.deepEqual(
    checkConfig({ ...base, mcp_servers: { off: { enabled: false }, external: { enabled: true } } }),
    ['external'],
  );
  for (const change of [
    { model_provider: 'custom' },
    { model_providers: { openai: {} } },
    { openai_base_url: 'custom' },
    { chatgpt_base_url: 'custom' },
    { notify: ['hook'] },
    { features: { ...features, shell_tool: true } },
    { approval_policy: 'on-request' },
    { sandbox_mode: 'workspace-write' },
  ])
    assert.throws(() => checkConfig({ ...base, ...change }));
  const args = serverArgs(['example-enterprise']);
  assert.ok(args.includes('mcp_servers.example-enterprise.enabled=false'));
  assert.ok(args.includes('--stdio'));
  assert.ok(args.includes('features.fast_mode=true') && args.includes('features.ultrafast_mode=true'));
  assert.throws(() => serverArgs(['x.y=true']));
  const t = makeThread({ model, serviceTier: 'ultrafast' });
  for (const change of [
    { model: 'gpt-else' },
    { modelProvider: 'other' },
    { thread: { id: '1', ephemeral: false } },
    { thread: { id: '2', ephemeral: true, path: '/file' } },
    { thread: { id: '3', ephemeral: true, environments: ['local'] } },
    { sandbox: { type: 'readOnly', networkAccess: true } },
    { sandbox: { type: 'workspaceWrite' } },
    { approvalPolicy: 'on-request' },
  ])
    assert.throws(() => validateThread({ ...t, ...change }, { model, tier: 'ultrafast' }));
});
test('a successful warm selection starts immediately, returns its accepted tier, then prepares only one empty successor', async () => {
  const f = new Fake(),
    c = new Codex(async () => f);
  try {
    c.prepareTranslation();
    await tick();
    const accepted: unknown[] = [];
    const job = c.ask('raw selection', translationRules, {
      ...options(),
      onRoute: (route) => accepted.push(route),
    });
    await tick();
    assert.equal(f.count('thread/start'), 1);
    assert.equal(f.count('turn/start'), 1);
    assert.equal(f.count('account/rateLimits/read'), 1);
    assert.deepEqual(accepted, []);
    f.finish(f.at('turn/start').threadId);
    assert.equal(await job, '完整译文');
    await tick();
    assert.deepEqual(accepted, [{ model, tier: 'ultrafast' }]);
    assert.equal(f.count('account/rateLimits/read'), 2);
    assert.equal(f.count('thread/start'), 2);
    assert.equal(f.count('turn/start'), 1);
    assert.equal(JSON.stringify(f.at('thread/start', 1)).includes('raw selection'), false);
  } finally {
    c.dispose();
  }
});
test('losing an active connection rejects unfinished output and requires fresh authentication before the next use', async () => {
  const f = new Fake(),
    next = new Fake();
  let opens = 0;
  const c = new Codex(async () => (opens++ ? next : f));
  try {
    const job = c.ask('example', translationRules, options());
    await tick();
    f.emit('item/agentMessage/delta', {
      threadId: f.at('turn/start').threadId,
      itemId: 'a',
      delta: 'incomplete',
    });
    f.close(new Error('lost'));
    await assert.rejects(job, /lost/);
    assert.equal(f.count('turn/start'), 1);
    assert.equal(c.lastAccount, undefined);
    await c.check(signal());
    assert.equal(opens, 2);
    assert.equal(next.count('account/read'), 1);
    assert.equal(next.count('account/rateLimits/read'), 1);
    assert.equal(next.count('turn/start'), 0);
  } finally {
    c.dispose();
  }
});
test('a cancelled selection does not wait for preflight or send its payload after a late preflight response', async () => {
  const f = new Fake(),
    c = new Codex(async () => f),
    ctrl = new AbortController();
  let resume!: (data: JsonRecord) => void;
  f.handlers['account/rateLimits/read'] = () =>
    new Promise<JsonRecord>((r) => {
      resume = r;
    });
  try {
    const job = c.ask('stay local', translationRules, { ...options(), signal: ctrl.signal });
    await tick();
    ctrl.abort();
    await assert.rejects(job, { name: 'AbortError' });
    resume(usage());
    await tick();
    assert.equal(f.count('turn/start'), 0);
    assert.equal(f.count('thread/unsubscribe'), 1);
  } finally {
    c.dispose();
  }
});
test(
  'idle time closes a private pipe, and an active selection prevents early closure',
  { timeout: 2500 },
  async () => {
    const f = new Fake(),
      c = new Codex(async () => f, 8);
    const closed = new Promise<void>((r) => f.signal.addEventListener('abort', () => r(), { once: true }));
    try {
      const job = c.ask('short example', translationRules, options());
      await tick();
      await new Promise<void>((r) => setTimeout(r, 16));
      assert.equal(f.signal.aborted, false);
      f.finish(f.at('turn/start').threadId);
      assert.equal(await job, '完整译文');
      await closed;
      assert.equal(c.lastAccount, undefined);
    } finally {
      c.dispose();
    }
  },
);
