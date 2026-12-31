import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { createInterface } from 'node:readline';

import type { ModelInfo, Purpose, Route } from './speeds';
import type { ChatRoute, ChatSpeed } from './chat-options';
export interface RunOptions {
  purpose: Purpose | 'placement';
  signal: AbortSignal;
  model?: string;
  chatSpeed?: ChatSpeed;
  chatEffort?: string;
  onChatRoute?: (route: ChatRoute) => void;
  onText?: (accumulated: string) => void;
  onRoute?: (route: Route) => void;
  onStep?: (text: string) => void;
}
export type Bucket = {
  limitId?: string | null;
  primary?: { usedPercent?: number; windowDurationMins?: number | null } | null;
  secondary?: { usedPercent?: number; windowDurationMins?: number | null } | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
  normalModelSlug?: string | null;
};
export type Allowance = {
  accountId?: string | null;
  ordinaryUsageAllowed?: boolean | null;
  rateLimits?: Bucket;
  rateLimitsByLimitId?: Record<string, Bucket> | null;
};
export type Account = { plan: string; models: ModelInfo[]; limits: Allowance };
export const NO_LOGIN =
  '未检测到 ChatGPT 登录。请在终端运行 codex login，选择使用 ChatGPT 登录。插件不接受 API Key。';
export const CHECK_FAILED = '无法确认 Codex 套餐额度，已停止发送。请检查网络和 Codex CLI 版本后重试。';
const EXHAUSTED = '当前套餐的可用额度不足，已停止发送。请等额度恢复后再试。';
export const TIMEOUT = 'Codex 等待超时，内容未写入。请稍后重试。';
export const abortError = () => new DOMException('已停止', 'AbortError');

export function assertIncluded(account: { type?: string } | null | undefined, usage: Allowance, model = '') {
  if (account?.type !== 'chatgpt') throw new Error(NO_LOGIN);
  if (usage.ordinaryUsageAllowed === false) throw new Error(EXHAUSTED);
  if (usage.ordinaryUsageAllowed !== true || !usage.rateLimits) throw new Error(CHECK_FAILED);
  const buckets = [
    usage.rateLimits,
    ...Object.entries(usage.rateLimitsByLimitId ?? {})
      .filter(([id, b]) => id === 'codex' || (model && (id === model || b.normalModelSlug === model)))
      .map(([, bucket]) => bucket),
  ];
  for (const b of buckets) {
    if (
      !b ||
      b.rateLimitReachedType ||
      b.spendControlReached ||
      [b.primary, b.secondary].some((w) => (w?.usedPercent ?? 0) >= 100)
    ) {
      throw new Error(EXHAUSTED);
    }
  }
}

// Do not inherit provider keys, endpoint overrides, remote-server settings or NODE_OPTIONS.
export function cleanEnv(binary: string): NodeJS.ProcessEnv {
  const path = [dirname(binary), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return {
    HOME: homedir(),
    TMPDIR: tmpdir(),
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    PATH: [...new Set(path)].join(delimiter),
    ...(process.platform === 'win32' ? { USERPROFILE: homedir(), SystemRoot: process.env.SystemRoot } : {}),
  };
}

export async function binaryPath(): Promise<string> {
  const sources = [
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    '/usr/bin/codex',
    join(homedir(), '.local/bin/codex'),
    '/Applications/Codex.app/Contents/Resources/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex',
    join(homedir(), '.npm-global/bin/codex'),
  ];
  for (const path of sources) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      /* next fixed path */
    }
  }
  throw new Error('没有找到本机 Codex CLI。请先安装 Codex，再用 ChatGPT 登录。');
}

export const common = [
  'model_provider="openai"',
  'approval_policy="never"',
  'web_search="disabled"',
  'features.shell_tool=false',
  'features.shell_snapshot=false',
  'features.skip_host_skill_discovery=true',
  'features.omit_skill_descriptions=true',
  'features.view_image=false',
  'features.apps=false',
  'features.plugins=false',
  'features.hooks=false',
  'features.image_generation=false',
  'features.multi_agent_v2=false',
  'features.memories=false',
  'project_doc_max_bytes=0',
  'history.persistence="none"',
  'mcp_servers={}',
  'analytics.enabled=false',
].flatMap((option) => ['-c', option]);

export function placementArgs(model: string, instructions: string) {
  return [
    'exec',
    '--ignore-user-config',
    '--ephemeral',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--color',
    'never',
    '--json',
    '--model',
    model,
    ...common,
    '-c',
    'forced_login_method="chatgpt"',
    '-c',
    'model_reasoning_effort="high"',
    '-c',
    'model_instructions_file=' + JSON.stringify(instructions),
    '-',
  ];
}

export function startChild(binary: string, args: string[], cwd: string): ChildProcessWithoutNullStreams {
  return spawn(binary, args, {
    cwd,
    env: cleanEnv(binary),
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: 'pipe',
  });
}

export function stopChild(child: ChildProcessWithoutNullStreams) {
  child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      /* already terminated */
    }
  };
  kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) kill('SIGKILL');
  }, 1200);
  child.once('close', () => clearTimeout(timer));
}

export type JsonRecord = Record<string, any>;
// Keep subprocess error messages and the user's text out of Obsidian's console.
export function friendlyError(message: string, fallback = 'Codex 没能完成请求，请检查网络后重试。'): Error {
  if (/quota|usage.limit|rate.limit|credit.balance|exceeded.*limit|429|usage cap/i.test(message))
    return new Error(EXHAUSTED);
  if (/unauth|authenticat|sign.in|not logged|api.key|token expired|401/i.test(message))
    return new Error(NO_LOGIN);
  if (/not supported|unsupported model|model.*unavailable|model_not_found/i.test(message))
    return new Error('当前套餐暂时无法使用这个模型。请在插件设置中更换模型。');
  if (/unexpected argument|unknown option/i.test(message))
    return new Error('当前 Codex CLI 缺少所需的参数，请更新 Codex 后重试。');
  return new Error(fallback);
}

function processTask<T>(
  binary: string,
  cwd: string,
  args: string[],
  signal: AbortSignal,
  timeout: number,
  run: (
    child: ChildProcessWithoutNullStreams,
    succeed: (x: T) => void,
    fail: (e: Error) => void,
  ) => { line: (data: JsonRecord) => void; close: (code: number | null, err: string) => void },
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = startChild(binary, args, cwd);
    let done = false,
      stderr = '';
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const finish = (end: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      lines.close();
      stopChild(child);
      end();
    };
    const fail = (error: Error) => finish(() => reject(error));
    const abort = () => fail(abortError());
    const timer = setTimeout(() => fail(new Error(TIMEOUT)), timeout);
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => fail(new Error('无法启动 Codex CLI，请检查安装。')));
    child.stdin.on('error', () => {}); // EPIPE after an early exit is handled by close.
    child.stderr.on('data', (data) => {
      stderr = (stderr + data.toString()).slice(-3500);
    });
    const handler = run(child, (x) => finish(() => resolve(x)), fail);
    lines.on('line', (line) => {
      if (done || !line.startsWith('{')) return;
      try {
        handler.line(JSON.parse(line));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(CHECK_FAILED));
      }
    });
    child.once('close', (code) => {
      if (!done) handler.close(code, stderr);
    });
  });
}

export class Events {
  text = '';
  completed = false;
  failure = '';
  parse(msg: JsonRecord) {
    if (
      msg.type === 'item.completed' &&
      msg.item?.type === 'agent_message' &&
      typeof msg.item.text === 'string'
    ) {
      this.text = msg.item.text.trim();
    }
    if (msg.type === 'turn.completed') this.completed = true;
    if (msg.type === 'turn.failed' || msg.type === 'error') {
      this.failure = msg.error?.message || msg.message || 'error';
      if (msg.type === 'turn.failed') this.completed = false;
    }
  }
  result(code: number | null, stderr: string) {
    if (code !== 0 || !this.completed || !this.text) throw friendlyError(this.failure || stderr);
    return this.text;
  }
}

// The paper placement classifier stays separate from the interactive chat.
export async function runPlacement(
  binary: string,
  model: string,
  prompt: string,
  rules: string,
  signal: AbortSignal,
) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-reader-chat-'));
  try {
    const instructions = join(dir, 'instructions.md');
    // Only fixed plugin rules go on disk. Text, notes and selections use stdin.
    await writeFile(instructions, rules, { mode: 0o600, flag: 'wx' });
    return await processTask<string>(
      binary,
      dir,
      placementArgs(model, instructions),
      signal,
      180000,
      (child, ok, fail) => {
        const events = new Events();
        child.stdin.end(prompt, 'utf8');
        return {
          line: (msg) => events.parse(msg),
          close: (code, err) => {
            try {
              ok(events.result(code, err));
            } catch (error) {
              fail(error as Error);
            }
          },
        };
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
