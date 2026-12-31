import type { App, MarkdownView, TFile, View } from 'obsidian';
import { paperFromView, paperSource, paperText, type Paper } from './pdf';
import { Notes, readNote, validNote, type Data, type Destination, type Receipt } from './notes';
import { abortError, Codex, type RunOptions } from './codex';
import type { ChatRoute } from './chat-options';
import {
  asksVault,
  chatRules,
  cleanQuery,
  clipContent,
  searchRequest,
  translationRules,
  wantsWhole,
  wantsWrite,
  needsTopic,
} from './intent';
import { VaultSearch, type SearchHit } from './search';
import { indexedKey } from './zotlit';
import { positionLabel, snapshotLabel, snapshotKey } from './snapshot';

export interface Context {
  id: string;
  title: string;
  view?: View;
  note?: TFile;
  paper?: Paper;
}
export interface Clip {
  text: string;
  label: string;
  page?: number;
  path?: string;
}
export interface Turn {
  prompt: string;
  chatRoute?: ChatRoute;
  clips: Clip[];
  context: Context;
  dest?: Destination;
  answer?: string;
  error?: string;
  status?: string;
  write?: boolean;
  failedSave?: boolean;
  source?: string;
  receipt?: Receipt;
  hits: SearchHit[];
  query?: string;
}
export interface Room {
  turns: Turn[];
  draft: string;
  clips: Clip[];
  scope: 'auto' | 'page' | 'whole';
  pending?: AbortController;
  suppressWrite?: boolean;
}
export function roomFor(): Room {
  return { turns: [], draft: '', clips: [], scope: 'auto' };
}
export const emptyContext = (): Context => ({ id: 'home', title: '未打开笔记' });
export function contextFor(view?: View): Context | null {
  if (!view) return null;
  if (view.getViewType() === 'markdown') {
    const file = (view as MarkdownView).file;
    if (file && validNote(file.path))
      return { id: 'note:' + file.path, title: file.basename, note: file, view };
  }
  const paper = paperFromView(view);
  return paper ? { id: paper.id, title: paper.title, view, paper } : null;
}
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请稍后重试。';
}
function pageUri(app: App, paper: Paper) {
  if (!indexedKey(paper.zoteroKey)) return;
  if (paper.snapshot) {
    if (!snapshotKey(paper.zoteroKey)) return;
    return (
      'obsidian://codex-reader?' +
      new URLSearchParams({
        vault: app.vault.getName(),
        snapshot: paper.zoteroKey,
        block: String(paper.page),
      }).toString()
    );
  }
  const params = new URLSearchParams({
    vault: app.vault.getName(),
    item: paper.zoteroKey,
    page: String(paper.page),
  });
  return 'obsidian://codex-reader?' + params.toString();
}
export function inlinePageLink(app: App, paper: Paper) {
  const url = pageUri(app, paper);
  if (url) return `[${positionLabel(paper)}](${url})`;
  if (paper.id.startsWith('vault:')) return paperSource(paper);
}
export function pageSource(app: App, paper: Paper) {
  const source = paperSource(paper);
  const url = pageUri(app, paper);
  return url ? `[在 Obsidian 打开${positionLabel(paper)}](${url}) · ${source}` : source;
}
export function withSource(app: App, text: string, paper?: Paper, clips: Clip[] = []) {
  if (!paper) return text.trim();
  const pages = new Set([paper.page]);
  for (const c of clips) if (c.page && c.page > 0 && c.page <= paper.pages) pages.add(c.page);
  const links = [...pages].map((page) => pageSource(app, { ...paper, page }));
  return text.trim() + '\n\n来源 · ' + links.join('  \n来源 · ');
}

export function anchorContext(ctx: Context, prompt: string, clips: Clip[]): Context {
  const page = clips[0]?.page;
  if (
    !ctx.paper ||
    !page ||
    page < 1 ||
    page > ctx.paper.pages ||
    /当前页|这一页|本页|current page|this page/i.test(prompt) ||
    (ctx.paper.snapshot && /当前段落|当前段|current paragraph/i.test(prompt))
  )
    return ctx;
  return { ...ctx, paper: { ...ctx.paper, page } };
}

export function makeQuote(text: string) {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => '> ' + line)
    .join('\n');
}

// Literal web text can itself contain embeds, HTML or active Markdown.
// Keep the plugin's source links separate from the quoted text and translation.
export function captureText(paper: Paper, selection: string, translation?: string) {
  const literal = (s: string) =>
    paper.snapshot
      ? s
          .replace(/\r\n?|\u2028|\u2029/g, '\n')
          .replace(/[&<>\[\]`\\]/g, (c) => '&#' + c.charCodeAt(0) + ';')
          .replace(/([*_#$%|{}^~=])/g, '\\$1')
          .replace(/^([ \t]*)([-+])(?=[ \t-]|$)/gm, '$1\\$2')
          .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/gm, '$1\\$2')
      : s;
  return makeQuote(literal(selection)) + (translation ? '\n\n' + literal(translation) : '');
}

// Do not render embedded files, active templates, tracking images or HTML from generated text.
export function safeAnswer(text: string) {
  return text
    .replace(/!\[/g, '[')
    .replace(/<(?=[!/?%]|[a-zA-Z][\w:-]*(?:\s[^>\n]*)?\/?>)/g, '&lt;')
    .replace(/(]\(\s*)(?:javascript|data|command|obsidian|file|vscode):/gi, '$1#')
    .replace(/(^|\n)\s*```(?:dataviewjs|dataview|js-engine|tasks|templater|query)\b/gi, '$1```text');
}

// Fold extraction whitespace only in the cache key; never rewrite the submitted selection.
// Keep paragraph boundaries, mathematical notation and code spacing distinct.
function translationTextKey(text: string) {
  return text
    .trim()
    .replace(/\r\n?/g, '\n')
    .split(
      /(```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$(?:\\.|[^$])*?\$)/g,
    )
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\u00ad[^\S\n]*\n(?![^\S\n]*\n)[^\S\n]*/g, '')
            .replace(/\u00ad/g, '')
            .replace(/[^\S\n]+/g, ' ')
            .replace(/ *\n */g, '\n')
            .replace(/\n{2,}/g, '\n\n')
            .replace(/([^\n])\n(?=[^\n])/g, '$1 '),
    )
    .join('');
}

export class Reading {
  readonly notes: Notes;
  readonly search: VaultSearch;
  readonly codex = new Codex();
  readonly rooms = new Map<string, Room>();
  private translations = new Map<string, string>();
  private translationJobs = new Set<AbortController>();
  private disposed = false;

  constructor(
    readonly app: App,
    readonly data: Data,
    readonly change: () => void,
  ) {
    this.notes = new Notes(app, data);
    this.search = new VaultSearch(app);
  }

  getRoom(id: string): Room {
    const old = this.rooms.get(id);
    if (old) return old;
    const room = roomFor();
    this.rooms.set(id, room);
    // Bound idle conversation memory without evicting drafts or active jobs.
    if (this.rooms.size > 24) {
      for (const [key, other] of this.rooms) {
        if (other !== room && !other.pending && !other.draft && !other.clips.length) {
          this.rooms.delete(key);
          break;
        }
      }
    }
    return room;
  }

  destination(ctx: Context): Destination | undefined {
    if (ctx.paper) return this.notes.destination(ctx.id);
    if (ctx.note) return { file: ctx.note };
  }

  private translationKey(text: string) {
    const { language, translateModel } = this.data.settings;
    return JSON.stringify([language, translateModel, translationTextKey(text)]);
  }

  cachedTranslation(text: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.disposed) throw abortError();
    if (!text.trim() || text.trim().length > 6000) return;
    const key = this.translationKey(text);
    const cached = this.translations.get(key);
    if (cached !== undefined) {
      this.translations.delete(key);
      this.translations.set(key, cached);
    }
    return cached;
  }

  async translate(
    text: string,
    signal: AbortSignal,
    step: (s: string) => void,
    onText?: (text: string) => void,
    onRoute?: RunOptions['onRoute'],
  ) {
    signal.throwIfAborted();
    if (this.disposed) throw abortError();
    const source = text.trim();
    if (!source || source.length > 6000) throw new Error('请选择一段不超过 6,000 字的原文。');
    const cached = this.cachedTranslation(text, signal);
    if (cached !== undefined) return cached;
    const { language, translateModel } = this.data.settings;
    const key = this.translationKey(text);
    const ctrl = new AbortController();
    const abort = () => ctrl.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    this.translationJobs.add(ctrl);
    let active = true;
    const live = () => active && !ctrl.signal.aborted && !this.disposed;
    try {
      const options: RunOptions = {
        purpose: 'translation',
        signal: ctrl.signal,
        onStep: (status: string) => {
          if (live()) step(status);
        },
        onText: (partial: string) => {
          if (live()) onText?.(partial);
        },
        onRoute: (route) => {
          if (live()) onRoute?.(route);
        },
        model: translateModel,
      };
      const answer = await this.codex.ask(
        JSON.stringify({ text: source, target: language }),
        translationRules,
        options,
      );
      ctrl.signal.throwIfAborted();
      if (!answer.trim()) throw new Error('没有收到完整译文，请重试。');
      this.translations.set(key, answer);
      if (this.translations.size > 240) this.translations.delete(this.translations.keys().next().value!);
      return answer;
    } finally {
      active = false;
      signal.removeEventListener('abort', abort);
      this.translationJobs.delete(ctrl);
    }
  }

  async save(turn: Turn, dest?: Destination) {
    if (this.disposed || !turn.answer || (turn.receipt && !turn.receipt.undone)) return;
    if (!dest) throw new Error('请先将当前内容关联到笔记。');
    turn.receipt = await this.notes.append(
      dest,
      withSource(this.app, turn.answer, turn.context.paper, turn.clips),
    );
    turn.dest = dest;
    turn.failedSave = false;
    turn.error = undefined;
  }

  async submit(ctx: Context, message: string): Promise<Turn | undefined> {
    const room = this.getRoom(ctx.id);
    const prompt = message.trim();
    if (!prompt || room.pending) return;
    const write = !room.suppressWrite && wantsWrite(prompt);
    const dest = this.destination(ctx);
    if (write && !dest)
      throw new Error(ctx.paper ? '请先关联或新建一篇笔记，再执行写入。' : '请先打开一篇笔记。');
    const ctrl = new AbortController();
    const signal = ctrl.signal;
    const turn: Turn = {
      prompt,
      context: ctx,
      clips: room.clips.slice(),
      dest,
      write,
      hits: [],
    };
    turn.context = room.scope === 'page' ? ctx : anchorContext(ctx, prompt, turn.clips);
    room.clips = [];
    room.turns.push(turn);
    if (room.turns.length > 60) room.turns.shift();
    room.pending = ctrl;
    room.draft = '';
    room.suppressWrite = false;
    const step = (status: string) => {
      if (signal.aborted || this.disposed) return;
      turn.status = status;
      this.change();
    };
    step('整理当前阅读内容…');
    try {
      if (
        write &&
        !turn.clips.length &&
        /^(?:请|帮我|直接)?(?:把|将)?(?:上[一条个次]+(?:的)?(?:回答|回复|内容)|刚才的(?:回答|回复)|这段(?:回答|回复)?)?(?:直接)?(?:写入|保存[到至]?|追加到?|记入|存入)(?:当前|关联|这篇|的)*(?:笔记)?[。！!]*$/.test(
          prompt,
        ) &&
        room.turns.at(-2)?.answer
      ) {
        turn.answer = room.turns.at(-2)!.answer;
        turn.context = { ...ctx, paper: room.turns.at(-2)!.context.paper };
        turn.clips = room.turns.at(-2)!.clips.slice();
      } else {
        const response = await this.answer(room, turn, signal, step);
        signal.throwIfAborted();
        turn.answer = safeAnswer(response);
      }
      signal.throwIfAborted();
      if (write) {
        step('写入笔记…');
        await this.save(turn, dest);
      }
    } catch (error) {
      turn.error = signal.aborted ? '已停止' : errorText(error);
      turn.failedSave = Boolean(turn.answer && write && !turn.receipt);
    } finally {
      if (room.pending === ctrl) room.pending = undefined;
      // A retained transcript must not keep a closed PDF viewer alive.
      turn.context = { ...turn.context, view: undefined };
      turn.status = undefined;
      if (!this.disposed) this.change();
    }
    return turn;
  }

  private async answer(room: Room, turn: Turn, signal: AbortSignal, step: (s: string) => void) {
    const ctx = turn.context;
    const config = { ...this.data.settings };
    const file = turn.dest?.file;
    const request =
      turn.prompt.replace(/^\/(?:写入|write|note)[\s：:]*/i, '').trim() ||
      '整理当前阅读内容，写成简明的笔记。';
    const whole =
      Boolean(ctx.paper) &&
      (room.scope === 'whole' || (room.scope === 'auto' && (!!ctx.paper?.snapshot || wantsWhole(request))));
    const history = room.turns
      .slice(0, -1)
      .filter((t) => t.answer)
      .slice(-6)
      .map((t) => ({ user: t.prompt.slice(0, 1600), assistant: clipContent(t.answer!, 2600) }));
    const selections = turn.clips.map(({ page, ...c }) => ({
      ...c,
      text: c.text.slice(0, 8000),
      ...(ctx.paper?.snapshot ? { paragraph: page } : { page }),
    }));
    const note = file ? await readNote(this.app, file) : '';
    if (ctx.note && note.length > 28000) turn.source = '笔记节选';
    let cursor: number | undefined;
    if (ctx.note && ctx.view && (ctx.view as MarkdownView).file === file) {
      const editor = (ctx.view as MarkdownView).editor;
      if (editor && (ctx.view as MarkdownView).getMode() === 'source')
        cursor = editor.posToOffset(editor.getCursor());
    }
    let paper: { title: string; page: number; pages: number; text: string } | undefined;
    let snapshot:
      | {
          title: string;
          type: string;
          author: string;
          year: string;
          paragraph: number;
          paragraphs: number;
          text: string;
        }
      | undefined;
    if (ctx.paper && ctx.view) {
      const meta = ctx.paper.snapshot;
      if (paperFromView(ctx.view)?.id !== ctx.id)
        throw new Error(meta ? '原快照已关闭或切换，请重新发送。' : '原 PDF 已关闭或切换，请重新发送。');
      if (whole) step(meta ? '整理快照正文…' : '提取论文各页文字…');
      const text = await paperText(ctx.view, ctx.paper, {
        query: request,
        maxChars: whole ? 48000 : 12000,
        signal,
        whole,
      });
      if (meta) {
        if (!text.trim()) throw new Error('没有读到快照正文，请重新打开后再试。');
        snapshot = {
          title: ctx.title,
          type: snapshotLabel(meta),
          author: meta.author,
          year: meta.year,
          paragraph: ctx.paper.page,
          paragraphs: ctx.paper.pages,
          text,
        };
        turn.source = whole
          ? text.startsWith('[正文节选')
            ? '正文节选'
            : '快照正文'
          : positionLabel(ctx.paper);
      } else {
        if (!text.trim() && !note && !selections.length)
          throw new Error('这一页没有可读文字。请换一页，或先为扫描版 PDF 识别文字。');
        paper = { title: ctx.title, page: ctx.paper.page, pages: ctx.paper.pages, text };
        turn.source = whole
          ? text.startsWith('[全文抽样')
            ? '多页抽样'
            : '论文多页'
          : `第 ${paper.page} 页`;
      }
    }
    signal.throwIfAborted();
    const explicit = asksVault(request);
    const noSearch =
      /(?:不要|别|不必|不用|禁止|无需|勿)(?:再|去)?(?:查|搜|找|检索|参考|读取)|(?:只|仅)(?:用|看|参考|根据|依据|基于)(?:这|本|当前|所选)|(?:do not|don't) search/i.test(
        request,
      );
    const canSearch = !noSearch && (config.search === 'auto' || (config.search === 'ask' && explicit));
    const exclude = config.exclusions
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (file) exclude.push(file.path);
    const lookup = async (q: string) => {
      turn.query = q.slice(0, 240);
      step('在仓库中查找相关笔记…');
      turn.hits = await this.search.search(turn.query, { signal, exclude, limit: 5, hint: ctx.title });
      signal.throwIfAborted();
    };
    if (canSearch && explicit) {
      const q = cleanQuery(request);
      if (!needsTopic(request, q)) await lookup(q);
    }
    const run = async (allowSearch: boolean) => {
      const input = {
        request,
        write: turn.write,
        history,
        selections,
        paper,
        snapshot,
        note: file
          ? { path: file.path, text: clipContent(note, ctx.paper ? 12000 : 28000, cursor) }
          : undefined,
        allowSearch,
        mustSearch: allowSearch && explicit,
        vault: turn.query
          ? { query: turn.query, count: turn.hits.length }
          : !canSearch
            ? '本轮不查库'
            : '尚未查库',
        related: turn.hits.map(({ path, line, excerpt }) => ({
          path,
          line,
          excerpt: excerpt.slice(0, 1300),
        })),
      };
      return this.codex.ask(JSON.stringify(input), chatRules, {
        purpose: 'chat',
        signal,
        onStep: step,
        model: turn.chatRoute?.model ?? config.model,
        chatSpeed: config.chatSpeed,
        chatEffort: turn.chatRoute?.effort ?? config.chatEffort,
        onChatRoute: (route) => {
          if (!signal.aborted && !this.disposed) turn.chatRoute = route;
        },
      });
    };
    const mayAsk = canSearch && !turn.query;
    let answer = await run(mayAsk);
    const q = searchRequest(answer);
    if (mayAsk && (q || explicit)) {
      await lookup(q || turn.clips[0]?.text.slice(0, 110) || ctx.title);
      answer = await run(false);
    }
    if (searchRequest(answer)) throw new Error('没有生成完整回答，请缩小检索范围后重试。');
    return answer;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const room of this.rooms.values()) room.pending?.abort();
    for (const job of this.translationJobs) job.abort();
    this.translationJobs.clear();
    this.codex.dispose();
    this.rooms.clear();
    this.search.clear();
    this.translations.clear();
  }
}
