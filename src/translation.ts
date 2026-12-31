import { type RunOptions, CHECK_FAILED } from './cli';
import { translationRules } from './intent';
import { TierUnavailable } from './server';
import { Plan } from './plan';
import { labelRoute, routes, type Route } from './speeds';
import { openThread, release, runTurn, skillOverrides, type Thread } from './threads';

type EmptyThread = { key: string; created: number; promise: Promise<Thread> };
const keyOf = (route: Route) => route.model + '|' + (route.tier ?? '');

// Each pre-opened thread is empty, ephemeral, and single-use. Only turn/start
// ever receives selected text, after an explicit positive allowance check.
export class Translation {
  private prepared?: EmptyThread;
  private disabled = new Set<string>();
  lastRoute?: Route;
  constructor(readonly plan: Plan) {}
  private get server() {
    return this.plan.server;
  }
  private async open(requested: string, rules: string) {
    await this.plan.ready();
    const [models, skills] = await Promise.all([this.plan.models(), skillOverrides(this.server)]);
    const candidates = routes(models, 'translation', requested);
    for (const route of candidates) {
      if (this.disabled.has(keyOf(route))) continue;
      try {
        return await openThread(this.server, route, rules, skills);
      } catch (e) {
        if (!(e instanceof TierUnavailable) || !route.tier) throw e;
        this.disabled.add(keyOf(route));
      }
    }
    throw new Error(CHECK_FAILED);
  }
  reset() {
    this.disabled.clear();
    this.discard();
  }
  private discard() {
    const old = this.prepared;
    this.prepared = undefined;
    if (old)
      void old.promise.then(
        (t) => release(this.server, t.id),
        () => {},
      );
  }
  prime(requested = 'auto') {
    if (this.prepared?.key === requested && Date.now() - this.prepared.created < 120_000)
      return this.prepared.promise;
    this.discard();
    const slot = { key: requested, created: Date.now(), promise: this.open(requested, translationRules) };
    this.prepared = slot;
    void slot.promise.catch(() => {
      if (this.prepared === slot) this.prepared = undefined;
    });
    return slot.promise;
  }
  async run(prompt: string, rules: string, options: RunOptions) {
    const { signal, onStep, model = 'auto' } = options;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      const thread = rules === translationRules ? this.prime(model) : this.open(model, rules);
      if (this.prepared?.promise === thread) this.prepared = undefined;
      const { id, route } = await thread;
      try {
        signal.throwIfAborted();
        await this.plan.authorize(route.model, signal);
        signal.throwIfAborted();
        this.server.signal.throwIfAborted();
        onStep?.(labelRoute(route) + ' · 正在翻译…');
        const answer = await runTurn(this.server, { id, route }, prompt, options);
        signal.throwIfAborted();
        this.lastRoute = route;
        options.onRoute?.(route);
        return answer;
      } catch (e) {
        if (!(e instanceof TierUnavailable) || !route.tier) throw e;
        this.disabled.add(keyOf(route));
        this.discard();
        onStep?.('正在切换可用的加速档位…');
      } finally {
        release(this.server, id);
      }
    }
    throw new Error('加速档位暂不可用，请在设置中刷新连接。');
  }
}
