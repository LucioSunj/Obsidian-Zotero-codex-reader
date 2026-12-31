import { assertIncluded, NO_LOGIN, CHECK_FAILED, type Account, type Allowance } from './cli';
import type { Server } from './server';
import { catalog, type ModelInfo } from './speeds';

export const FRESH_MS = 25_000;
// Capability discovery is independent of a single-use allowance check.
export const MODEL_TTL_MS = 10 * 60_000;
export const PICKER_TTL_MS = 60_000;
type Ticket = { result: Account; time: number; epoch: number; sequence: number };
const LIST_FAILED = '无法获得完整的 Codex 模型列表，请稍后重试。';

export function headroom(limits: Allowance) {
  const buckets = [limits.rateLimits, ...Object.values(limits.rateLimitsByLimitId ?? {})];
  const used = buckets
    .flatMap((b) => [b?.primary?.usedPercent, b?.secondary?.usedPercent])
    .filter((u): u is number => typeof u === 'number');
  return used.length > 0 && used.every((x) => Number.isFinite(x) && x >= 0 && x < 95);
}

/** Positive usage checks are single-use. Server notices only invalidate them;
 * they never establish permission to use included allowance. */
export class Plan {
  private identity?: string;
  private workspace?: string;
  private plan = '';
  private listing?: Promise<ModelInfo[]>;
  private modelSnapshot?: ModelInfo[];
  private listedAt = 0;
  private ticket?: Ticket;
  private refreshTask?: Promise<Ticket>;
  private epoch = 0;
  private sequence = 0;
  private latestTime = 0;
  private snapshot?: Account;
  private initialized?: Promise<void>;
  private lock = Promise.resolve();
  constructor(
    readonly server: Server,
    private now: () => number = Date.now,
    private onCatalog?: (list?: ModelInfo[]) => void,
  ) {
    server.listen(({ method, params }) => {
      if (method === 'account/updated') {
        if (params?.authMode && params.authMode !== 'chatgpt') return server.close(new Error(NO_LOGIN));
        // The initial account/read itself announces that routing is ready. Its
        // workspace must still match the response to the concurrent usage read.
        if (!this.identity && params?.reason === 'workspaceRoutingReady') return;
        this.invalidate();
        this.initialized = undefined;
        this.listing = undefined;
        this.modelSnapshot = undefined;
        this.listedAt = 0;
        this.onCatalog?.();
      } else if (method === 'account/rateLimits/updated') {
        this.invalidate();
      }
    });
  }
  get lastAccount() {
    return this.server.signal.aborted ? undefined : this.snapshot;
  }
  get lastModels() {
    return this.server.signal.aborted ? undefined : this.modelSnapshot;
  }
  get modelsCheckedAt() {
    return this.lastModels ? this.listedAt : 0;
  }
  modelsFresh(maxAge = MODEL_TTL_MS) {
    const age = this.now() - this.listedAt;
    return !!this.lastModels && age >= 0 && age < maxAge;
  }
  get checkedAt() {
    return this.latestTime;
  }
  invalidate() {
    this.epoch++;
    this.ticket = undefined;
    this.snapshot = undefined;
    this.latestTime = 0;
  }
  private async identityCheck() {
    const response = await this.server.request('account/read', { refreshToken: false });
    const auth = response.account;
    if (auth?.type !== 'chatgpt' || response.requiresOpenaiAuth === false) {
      this.server.close(new Error(NO_LOGIN));
      throw new Error(NO_LOGIN);
    }
    const workspace = response.workspaceRouting?.chatgptAccountId;
    const key = JSON.stringify([response.userId ?? auth.email, workspace, auth.planType, auth.workspaceName]);
    if (this.identity && key !== this.identity) {
      this.server.close(new Error(CHECK_FAILED));
      throw new Error(CHECK_FAILED);
    }
    this.identity = key;
    this.workspace = workspace;
    this.plan = auth.planType || 'ChatGPT';
  }
  ready() {
    if (!this.initialized)
      this.initialized = this.identityCheck().catch((e) => {
        this.initialized = undefined;
        throw e;
      });
    return this.initialized;
  }
  private async pages() {
    const result: ModelInfo[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    // A partial response would make still-available user choices disappear.
    // Publish a new list only once the final page has been read.
    for (;;) {
      const { data, nextCursor } = await this.server.request('model/list', {
        limit: 100,
        includeHidden: false,
        modelProvider: 'openai',
        ...(cursor ? { cursor } : {}),
      });
      this.server.signal.throwIfAborted();
      if (!Array.isArray(data)) throw new Error(LIST_FAILED);
      result.push(...data);
      if (nextCursor == null || nextCursor === '') break;
      if (typeof nextCursor !== 'string' || seen.has(nextCursor) || seen.size >= 99)
        throw new Error(LIST_FAILED);
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    const list = catalog(result);
    if (!list.length) throw new Error(LIST_FAILED);
    return list;
  }
  async models(maxAge = MODEL_TTL_MS) {
    await this.ready();
    this.server.signal.throwIfAborted();
    if (this.listing) return this.listing;
    if (this.modelsFresh(maxAge)) return this.modelSnapshot!;
    const request: Promise<ModelInfo[]> = this.pages().then((list) => {
      this.server.signal.throwIfAborted();
      if (this.listing !== request) throw new Error(LIST_FAILED);
      this.listedAt = this.now();
      const old = this.modelSnapshot;
      // Preserve native dropdowns and pre-warmed translation threads on a no-op refresh.
      if (old && JSON.stringify(old) === JSON.stringify(list)) return old;
      this.modelSnapshot = list;
      if (this.snapshot) this.snapshot.models = list;
      this.onCatalog?.(list);
      return list;
    });
    this.listing = request;
    try {
      return await request;
    } finally {
      if (this.listing === request) this.listing = undefined;
    }
  }
  private fresh(t: Ticket) {
    const age = this.now() - t.time;
    return t.epoch === this.epoch && age >= 0 && age < FRESH_MS;
  }
  private async read(force: boolean, background: boolean): Promise<Ticket> {
    this.server.signal.throwIfAborted();
    if (this.refreshTask) return this.refreshTask;
    if (
      !force &&
      this.ticket &&
      this.fresh(this.ticket) &&
      (background || headroom(this.ticket.result.limits))
    )
      return this.ticket;
    this.ticket = undefined;
    const load = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const epoch = this.epoch;
        const cold = !this.identity;
        // openServer already verified the CLI's ChatGPT login. The independent
        // account and usage requests can now overlap, and models() waits for
        // a confirmed identity. No prompt can be sent until both match.
        const [models, limits] = await Promise.all([
          this.models(),
          this.server.request('account/rateLimits/read', {
            excludeResetCreditDetails: true,
          }) as Promise<Allowance>,
        ]);
        this.server.signal.throwIfAborted();
        if (epoch !== this.epoch) continue;
        if (cold && (!this.workspace || !limits.accountId)) continue;
        if (this.workspace && limits.accountId && limits.accountId !== this.workspace)
          throw new Error(CHECK_FAILED);
        assertIncluded({ type: 'chatgpt' }, limits);
        const result = { plan: this.plan, models: this.modelSnapshot ?? models, limits };
        this.snapshot = result;
        this.latestTime = this.now();
        return (this.ticket = { result, epoch, time: this.latestTime, sequence: ++this.sequence });
      }
      throw new Error(CHECK_FAILED);
    };
    const promise = load().catch((e) => {
      this.invalidate();
      throw e;
    });
    this.refreshTask = promise;
    try {
      return await promise;
    } finally {
      if (this.refreshTask === promise) this.refreshTask = undefined;
    }
  }
  async prefetch() {
    await this.read(false, true);
  }
  async check() {
    const confirm = this.identity ? this.identityCheck() : this.ready();
    const [ticket, list] = await Promise.all([this.read(true, false), this.models(0), confirm]);
    this.server.signal.throwIfAborted();
    if (!this.fresh(ticket)) throw new Error(CHECK_FAILED);
    ticket.result.models = list;
    return ticket.result;
  }
  // Serialize only the final authorization, never the model's work. A concurrent
  // chat and selection cannot reuse a single affirmative server answer.
  authorize(model: string, signal: AbortSignal) {
    const task = this.lock.then(async () => {
      signal.throwIfAborted();
      await this.ready();
      const seen = this.sequence;
      for (let attempt = 0; attempt < 3; attempt++) {
        const [ticket] = await Promise.all([this.read(false, false), this.identityCheck()]);
        signal.throwIfAborted();
        this.server.signal.throwIfAborted();
        if (ticket !== this.ticket || !this.fresh(ticket)) continue;
        if (
          (!this.workspace || !ticket.result.limits.accountId || !headroom(ticket.result.limits)) &&
          ticket.sequence <= seen
        ) {
          this.ticket = undefined;
          continue;
        }
        this.ticket = undefined;
        assertIncluded({ type: 'chatgpt' }, ticket.result.limits, model);
        if (!this.lastModels?.some((m) => m.model === model)) throw new Error(CHECK_FAILED);
        return;
      }
      throw new Error(CHECK_FAILED);
    });
    this.lock = task.catch(() => {});
    return task;
  }
}
