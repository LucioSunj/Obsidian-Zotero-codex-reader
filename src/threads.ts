import { type JsonRecord, type RunOptions, abortError, TIMEOUT, CHECK_FAILED, friendlyError } from './cli';
import { type Server, serverError, TierUnavailable } from './server';
import type { Route } from './speeds';
import type { ChatRoute } from './chat-options';

export type Thread<T extends Route | ChatRoute = Route> = { id: string; route: T };
const BAD_THREAD = '无法确认临时会话的模型或只读权限，已停止发送。';
export const release = (server: Server, threadId: string) => {
  void server.request('thread/unsubscribe', { threadId }).catch(() => {});
};

export function validateThread(data: JsonRecord, route: Route | ChatRoute) {
  const t = data.thread;
  if (
    !t?.id ||
    t.ephemeral !== true ||
    t.path ||
    t.environments?.length ||
    data.model !== route.model ||
    data.modelProvider !== 'openai' ||
    data.approvalPolicy !== 'never' ||
    data.sandbox?.type !== 'readOnly' ||
    data.sandbox.networkAccess !== false
  )
    throw new Error(BAD_THREAD);
  if ('effort' in route && data.reasoningEffort !== route.effort)
    throw new Error('Codex 未确认所选推理强度，已停止发送。请在对话框中重新选择。');
  const actual =
    data.serviceTier === 'fast'
      ? 'priority'
      : data.serviceTier === 'default'
        ? null
        : (data.serviceTier ?? null);
  if (actual !== (route.tier === 'fast' ? 'priority' : route.tier)) {
    if (route.tier) throw new TierUnavailable();
    throw new Error(BAD_THREAD);
  }
}

type Overrides = { name: string; enabled: boolean }[];
const disabledSkills = new WeakMap<Server, Promise<Overrides>>();
export function skillOverrides(server: Server) {
  let cached = disabledSkills.get(server);
  if (!cached) {
    cached = server.request('skills/list', { cwds: [server.cwd], forceReload: false }).then(({ data }) => {
      const names = new Set<string>();
      for (const s of data?.[0]?.skills ?? []) if (typeof s?.name === 'string') names.add(s.name);
      return [...names].map((name) => ({ name, enabled: false }));
    });
    disabledSkills.set(server, cached);
    void cached.catch(() => disabledSkills.delete(server));
  }
  return cached;
}

// Only fixed instructions are supplied here. The user message goes on the
// wire after the thread settings and a single-use allowance are both verified.
export async function openThread<T extends Route | ChatRoute>(
  server: Server,
  route: T,
  rules: string,
  skills: Overrides,
): Promise<Thread<T>> {
  const data = await server.request('thread/start', {
    model: route.model,
    modelProvider: 'openai',
    allowProviderModelFallback: false,
    serviceTier: route.tier,
    ephemeral: true,
    cwd: server.cwd,
    baseInstructions: rules,
    developerInstructions: '',
    environments: [],
    runtimeWorkspaceRoots: [],
    selectedCapabilityRoots: [],
    dynamicTools: [],
    sandbox: 'read-only',
    approvalPolicy: 'never',
    config: {
      skills: { config: skills },
      forced_login_method: 'chatgpt',
      model_reasoning_effort: 'effort' in route ? route.effort : 'low',
      model_verbosity: 'effort' in route ? 'medium' : 'low',
    },
  });

  try {
    validateThread(data, route);
    return { id: data.thread.id, route };
  } catch (e) {
    if (data.thread?.id) release(server, data.thread.id);
    throw e;
  }
}

export function runTurn(
  server: Server,
  thread: Thread<Route | ChatRoute>,
  prompt: string,
  opts: RunOptions,
): Promise<string> {
  const { id: threadId, route } = thread;
  const { onText, signal } = opts;
  signal.throwIfAborted();
  server.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let turnId = '',
      messageId = '',
      partial = '',
      final = '',
      done = false,
      pendingCancel: Error | undefined;
    let phase = '';
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      signal.removeEventListener('abort', abort);
      server.signal.removeEventListener('abort', disconnect);
      if (error) reject(error);
      else resolve(final);
    };
    const cancel = (reason: Error) => {
      if (done) return;
      pendingCancel = reason;
      // Keep the listener until turn/start identifies the turn. An immediate
      // dismissal must not leave an uncancellable request running in the CLI.
      if (!turnId) return;
      void server.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      finish(reason);
    };
    const abort = () => cancel(abortError());
    const disconnect = () => finish(server.signal.reason);
    const timeout = 'effort' in route ? 30 * 60_000 : 60_000;
    const timer = setTimeout(() => cancel(new Error(TIMEOUT)), timeout);
    const started = (turn: JsonRecord) => {
      if (done) return;
      if (!turn?.id) return finish(new Error(CHECK_FAILED));
      turnId = turn.id;
      if (pendingCancel) cancel(pendingCancel);
    };
    const failed = (error: JsonRecord | undefined) => {
      const msg = error?.message;
      // A partial answer is never retried or committed.
      finish(pendingCancel ?? (partial || final ? friendlyError(msg ?? '') : serverError(msg)));
    };
    const off = server.listen(({ method, params: p }) => {
      if (done || p?.threadId !== threadId || (p.turnId && turnId && p.turnId !== turnId)) return;
      if (method === 'turn/started') {
        started(p.turn);
        return;
      }
      if (method === 'turn/completed') {
        if (turnId && p.turn?.id !== turnId) return;
        if (!pendingCancel && p.turn?.status === 'completed' && final) return finish();
        return failed(p.turn?.error);
      }
      if (pendingCancel) return;
      if (method === 'error' && !p.willRetry) return failed(p.error);
      if (method === 'item/started' && p.item?.type === 'agentMessage') {
        messageId = p.item.id;
        phase = p.item.phase ?? '';
        partial = '';
      }
      if (method === 'item/agentMessage/delta' && typeof p.delta === 'string' && phase !== 'commentary') {
        if (messageId && messageId !== p.itemId) partial = '';
        messageId = p.itemId;
        partial += p.delta;
        onText?.(partial);
      }
      if (
        method === 'item/completed' &&
        p.item?.type === 'agentMessage' &&
        p.item.phase !== 'commentary' &&
        typeof p.item.text === 'string'
      ) {
        final = p.item.text.trim();
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    server.signal.addEventListener('abort', disconnect, { once: true });
    void server
      .request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        effort: 'effort' in route ? route.effort : 'low',
        environments: [],
        serviceTier: route.tier,
      })
      .then(
        ({ turn }) => {
          started(turn);
          if (turn?.status === 'failed') failed(turn.error);
        },
        (e) => finish(pendingCancel ?? e),
      );
  });
}
