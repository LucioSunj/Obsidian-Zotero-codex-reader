import { abortError, runPlacement, type RunOptions } from './cli';
import { openServer, type Server } from './server';
import { Plan } from './plan';
import { Translation } from './translation';
import { placementModel, type ModelInfo } from './speeds';
import { chatRoute } from './chat-options';
import { openThread, release, runTurn, skillOverrides } from './threads';

export {
  assertIncluded,
  cleanEnv,
  Events,
  placementArgs,
  NO_LOGIN,
  abortError,
  type RunOptions,
  type Account,
} from './cli';
export { chooseModel, type Purpose } from './speeds';

type Connection = { server: Server; plan: Plan; translation: Translation };
type Connector = (lifetime: AbortSignal) => Promise<Server>;

function cancellable<T>(signal: AbortSignal, job: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(abortError());
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    const cleanup = () => signal.removeEventListener('abort', cancel);
    job.then(
      (v) => {
        cleanup();
        resolve(v);
      },
      (e) => {
        cleanup();
        reject(e);
      },
    );
  });
}

export class Codex {
  private lifetime = new AbortController();
  private opening?: Promise<Connection>;
  private current?: Connection;
  private idle?: ReturnType<typeof setTimeout>;
  private active = 0;
  private turns = 0;
  private listeners = new Set<(list?: ModelInfo[]) => void>();
  constructor(
    private connect: Connector = openServer,
    private idleMs = 5 * 60 * 1000,
  ) {}
  get lastAccount() {
    return this.current?.plan.lastAccount;
  }
  get lastModels() {
    return this.current?.plan.lastModels;
  }
  get modelsCheckedAt() {
    return this.current?.plan.modelsCheckedAt ?? 0;
  }
  modelsFresh(maxAge: number) {
    return this.current?.plan.modelsFresh(maxAge) ?? false;
  }
  watchModels(listener: (list?: ModelInfo[]) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  get checkedAt() {
    return this.current?.plan.checkedAt;
  }
  get lastRoute() {
    return this.current?.translation.lastRoute;
  }

  private async connection() {
    this.lifetime.signal.throwIfAborted();
    if (this.current && !this.current.server.signal.aborted) return this.current;
    if (!this.opening) {
      this.opening = this.connect(this.lifetime.signal)
        .then((server) => {
          if (this.lifetime.signal.aborted) {
            server.close();
            throw abortError();
          }
          let loaded = false;
          const plan = new Plan(server, Date.now, (list) => {
            if (this.current?.server !== server) return;
            if (loaded) this.current.translation.reset();
            loaded = !!list;
            for (const notify of this.listeners) notify(list);
          });
          const session = { server, plan, translation: new Translation(plan) };
          server.signal.addEventListener(
            'abort',
            () => {
              if (this.current === session) this.current = undefined;
            },
            { once: true },
          );
          this.turns = 0;
          this.current = session;
          return session;
        })
        .finally(() => {
          this.opening = undefined;
        });
    }
    return this.opening;
  }
  private async use<T>(signal: AbortSignal, work: (c: Connection) => Promise<T>) {
    // Let a superseded selection go away before even looking up the CLI.
    await Promise.resolve();
    signal.throwIfAborted();
    clearTimeout(this.idle);
    this.active++;
    try {
      const live = await this.connection();
      signal.throwIfAborted();
      live.server.signal.throwIfAborted();
      return await work(live);
    } finally {
      this.active--;
      if (!this.active && this.current && !this.lifetime.signal.aborted) {
        const session = this.current;
        // Also bound the number of recently unsubscribed threads retained by the CLI.
        if (this.turns >= 32) session.server.close();
        else this.idle = setTimeout(() => session.server.close(), this.idleMs);
      }
    }
  }
  check(signal: AbortSignal) {
    return cancellable(
      signal,
      this.use(signal, async ({ plan, translation }) => {
        const result = await plan.check();
        translation.reset();
        return result;
      }),
    );
  }
  // Listing capabilities never obtains or consumes a usage ticket, starts
  // a model turn, or touches the translation warm-up.
  models(signal: AbortSignal, maxAge?: number) {
    return cancellable(
      signal,
      this.use(signal, ({ plan }) => plan.models(maxAge)),
    );
  }

  prepareTranslation(requested = 'auto') {
    if (this.lifetime.signal.aborted) return;
    void this.use(this.lifetime.signal, async ({ plan, translation }) => {
      await Promise.all([plan.prefetch(), translation.prime(requested)]);
    }).catch(() => {}); // Only surface errors for a user request.
  }
  ask(prompt: string, rules: string, opts: RunOptions): Promise<string> {
    const { signal, purpose, model, onStep } = opts;
    if (signal.aborted || this.lifetime.signal.aborted) return Promise.reject(abortError());
    const job = this.use(signal, async ({ server, plan, translation }) => {
      this.turns++;
      const status = setTimeout(() => {
        if (!signal.aborted) onStep?.('正在确认套餐额度…');
      }, 180);
      const show = (message: string) => {
        clearTimeout(status);
        onStep?.(message);
      };
      try {
        // Overlap account and usage reads with catalog / empty-thread startup.
        void plan.prefetch().catch(() => {});
        if (purpose === 'translation') {
          const result = await translation.run(prompt, rules, { ...opts, onStep: show });
          signal.throwIfAborted();
          plan.invalidate();
          if (this.turns < 32) this.prepareTranslation(model);
          return result;
        }
        const models = await plan.models();
        signal.throwIfAborted();
        let answer: string;
        if (purpose === 'placement') {
          const chosen = placementModel(models);
          await plan.authorize(chosen, signal);
          signal.throwIfAborted();
          show(`${chosen} · High 正在对照论文内容和主题目录…`);
          answer = await runPlacement(server.binary, chosen, prompt, rules, signal);
        } else {
          const route = chatRoute(models, {
            model: model ?? 'auto',
            chatSpeed: opts.chatSpeed ?? 'standard',
            chatEffort: opts.chatEffort ?? 'medium',
          });
          const skills = await skillOverrides(server);
          signal.throwIfAborted();
          const thread = await openThread(server, route, rules, skills);
          try {
            await plan.authorize(route.model, signal);
            signal.throwIfAborted();
            server.signal.throwIfAborted();
            // A concurrent manual refresh may have revoked a tier or an
            // effort while this empty thread waited for the usage check.
            if (models !== plan.lastModels) {
              const confirmed = chatRoute(plan.lastModels ?? [], {
                model: route.model,
                chatSpeed: opts.chatSpeed ?? 'standard',
                chatEffort: route.effort,
              });
              if (confirmed.tier !== route.tier) throw new Error('可用速度已经变化，请重新选择后发送。');
            }
            opts.onChatRoute?.(route);
            show('Codex 正在思考…');
            answer = await runTurn(server, thread, prompt, opts);
            signal.throwIfAborted();
          } finally {
            release(server, thread.id);
          }
        }
        plan.invalidate();
        if (this.turns < 32)
          void this.use(this.lifetime.signal, async (live) => live.plan.prefetch()).catch(() => {});
        return answer;
      } catch (e) {
        plan.invalidate();
        throw e;
      } finally {
        clearTimeout(status);
      }
    });
    return cancellable(signal, job);
  }
  dispose() {
    this.listeners.clear();
    clearTimeout(this.idle);
    this.lifetime.abort();
    this.current?.server.close();
    this.current = undefined;
  }
}
