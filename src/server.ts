import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import {
  binaryPath,
  startChild,
  stopChild,
  cleanEnv,
  common,
  CHECK_FAILED,
  NO_LOGIN,
  friendlyError,
  abortError,
  type JsonRecord,
} from './cli';

export interface Server {
  readonly binary: string;
  readonly cwd: string;
  readonly signal: AbortSignal;
  request(method: string, params: JsonRecord): Promise<JsonRecord>;
  listen(handler: (event: JsonRecord) => void): () => void;
  close(reason?: Error): void;
}

const BAD_CONFIG = '无法在禁用外部工具的情况下启动本机 Codex，请检查 Codex CLI 配置。';
const DISCONNECTED = '本机 Codex 连接已断开，请重试。';

// Only explicit refusals of a speed option can trigger negotiation. Never infer
// eligibility from API errors, purchased credits, quotas, or network failures.
export class TierUnavailable extends Error {
  constructor() {
    super('当前模型不支持所选的加速档位。');
  }
}
export function serverError(message: unknown, fallback?: string) {
  const text = typeof message === 'string' ? message : '';
  if (
    !/quota|usage.limit|rate.limit|credit|balance|billing|spent|spend|auth|429|timeout|network|connection/i.test(
      text,
    ) &&
    /ultrafast|service[ _-]?tier|speed[ _-]?(?:tier|mode)|fast mode|priority tier/i.test(text) &&
    /unsupported|unavailable|not (?:available|supported|enabled|allowed|permitted|included|eligible)|does not support|unknown variant|invalid (?:value|type)/i.test(
      text,
    )
  )
    return new TierUnavailable();
  return friendlyError(text, fallback);
}

const locks = [
  'sandbox_mode="read-only"',
  'features.multi_agent=false',
  'features.sleep_tool=false',
  'features.tool_suggest=false',
  'features.js_repl=false',
  'features.fast_mode=true',
  'features.ultrafast_mode=true',
  'chatgpt_base_url="https://chatgpt.com/backend-api"',
  'service_tier="default"',
  'model_verbosity="low"',
  'notify=[]',
  'instructions=""',
  'developer_instructions=""',
  'include_environment_context=false',
  'include_permissions_instructions=false',
  'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
];
export function serverArgs(blocked: string[]) {
  if (blocked.some((k) => !/^[A-Za-z0-9_-]+$/.test(k))) throw new Error(BAD_CONFIG);
  return [
    'app-server',
    '--stdio',
    ...common,
    ...[...locks, ...blocked.map((k) => `mcp_servers.${k}.enabled=false`)].flatMap((x) => ['-c', x]),
  ];
}

export function checkConfig(c: JsonRecord) {
  if (
    !c ||
    c.model_provider !== 'openai' ||
    c.model_providers?.openai ||
    c.openai_base_url ||
    c.chatgpt_base_url !== 'https://chatgpt.com/backend-api' ||
    c.notify?.length ||
    c.instructions ||
    c.developer_instructions ||
    c.web_search !== 'disabled' ||
    c.history?.persistence !== 'none' ||
    c.approval_policy !== 'never' ||
    c.sandbox_mode !== 'read-only' ||
    ['apps', 'shell_tool', 'hooks', 'plugins', 'image_generation', 'memories', 'multi_agent_v2'].some(
      (k) => c.features?.[k] !== false,
    )
  )
    throw new Error(BAD_CONFIG);
  return Object.keys(c.mcp_servers ?? {}).filter((key) => c.mcp_servers[key]?.enabled !== false);
}

type Pending = {
  resolve: (d: JsonRecord) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

// A single private stdio pipe per plugin, with no listening TCP port.
// Never log packets, command output, or credential and configuration details.
class StdioServer implements Server {
  private child: ChildProcessWithoutNullStreams;
  private done = new AbortController();
  readonly signal = this.done.signal;
  private handlers = new Set<(event: JsonRecord) => void>();
  private pending = new Map<number, Pending>();
  private sequence = 0;
  constructor(
    readonly binary: string,
    readonly cwd: string,
    blocked: string[],
  ) {
    const p = (this.child = startChild(binary, serverArgs(blocked), cwd));
    const failed = () => this.close(new Error(DISCONNECTED));
    p.on('error', failed);
    p.on('close', failed);
    p.stdin.on('error', failed);
    p.stdout.on('error', failed);
    p.stderr.resume();
    const reader = createInterface({ input: p.stdout, crlfDelay: Infinity });
    this.signal.addEventListener('abort', () => reader.close(), { once: true });
    reader.on('line', (line) => {
      if (this.signal.aborted || !line.startsWith('{')) return;
      try {
        const msg = JSON.parse(line);
        if (msg.method) {
          if (msg.id != null) {
            // There is no approval, tool-call, or auth-refresh authority in this client.
            this.send({ id: msg.id, error: { code: -32601, message: 'Unavailable' } });
            return;
          }
          for (const cb of this.handlers) cb(msg);
          return;
        }
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        clearTimeout(slot.timer);
        if (msg.error) slot.reject(serverError(msg.error.message));
        else slot.resolve(msg.result ?? {});
      } catch {
        failed();
      }
    });
  }
  private send(data: JsonRecord) {
    if (!this.signal.aborted) this.child.stdin.write(JSON.stringify(data) + '\n');
  }
  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'codex_reader', title: 'Codex Reader', version: '1.8.0' },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: 'initialized' });
    return checkConfig((await this.request('config/read', { includeLayers: false })).config);
  }
  request(method: string, params: JsonRecord): Promise<JsonRecord> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => this.close(new Error(CHECK_FAILED)), 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  listen(cb: (event: JsonRecord) => void) {
    this.handlers.add(cb);
    return () => this.handlers.delete(cb);
  }
  close(reason: Error = abortError()) {
    if (this.signal.aborted) return;
    this.done.abort(reason);
    for (const slot of this.pending.values()) {
      clearTimeout(slot.timer);
      slot.reject(reason);
    }
    this.pending.clear();
    this.handlers.clear();
    stopChild(this.child);
    void rm(this.cwd, { recursive: true, force: true }).catch(() => {});
  }
}

// Run before opening a pipe, without forcing a login change or touching auth files.
export function verifyLogin(binary: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    execFile(
      binary,
      ['login', 'status'],
      { env: cleanEnv(binary), cwd: tmpdir(), timeout: 5000, signal, windowsHide: true },
      (err, stdout, stderr) => {
        if (signal.aborted) return reject(abortError());
        if (err || ![stdout, stderr].some((s) => /^Logged in using ChatGPT\s*$/m.test(s)))
          return reject(new Error(NO_LOGIN));
        resolve();
      },
    );
  });
}

export async function openServer(signal: AbortSignal): Promise<Server> {
  const binary = await binaryPath();
  await verifyLogin(binary, signal);
  let disabled: string[] = [];
  // -c mcp_servers={} may merge with the user's table. Discover enabled entries
  // before opening any thread, then restart with every entry explicitly off.
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const cwd = await mkdtemp(join(tmpdir(), 'codex-reader-'));
    let server: StdioServer | undefined;
    try {
      signal.throwIfAborted();
      const live = (server = new StdioServer(binary, cwd, disabled));
      const stop = () => live.close();
      signal.addEventListener('abort', stop, { once: true });
      live.signal.addEventListener('abort', () => signal.removeEventListener('abort', stop), { once: true });
      disabled = await live.initialize();
      if (!disabled.length) return live;
      live.close();
    } catch (e) {
      if (server) server.close();
      else await rm(cwd, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }
  throw new Error(BAD_CONFIG);
}
