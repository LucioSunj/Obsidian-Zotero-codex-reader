import type { App, TFile, View } from 'obsidian';
import type { Codex } from './codex';
import { paperEvidence, type PaperEvidence } from './evidence';
import { paperFromView, type Paper } from './pdf';
import { type Data, type Binding } from './notes';
import { type Candidate, placementInput, placementRules, parsePlacement, pickExisting } from './placement';
import { createPaperNote, ensureDestination, notePath, paperNoteText, fileNameFor } from './paper-files';
import { PaperLibrary, sameCandidate, type Scan } from './paper-library';
import { errorText } from './reading';

export type Result =
  | { kind: 'linked' | 'created'; file: TFile; reason: string }
  | { kind: 'matches'; hits: Candidate[]; message: string }
  | { kind: 'editor'; folder?: string; name: string; reason: string; error?: string };
type Status = (text: string, done?: number, total?: number) => void;
type Services = {
  app: App;
  data: Data;
  codex: Pick<Codex, 'ask'>;
  paper: Paper;
  view?: View;
  bind: (paper: Paper, file: TFile) => Promise<void>;
  evidence?: typeof paperEvidence;
  status: Status;
  alive: () => boolean;
};

export class PaperFlow {
  private previous?: Binding;
  private exclusions: string;
  private library!: PaperLibrary;
  private reviewed: Candidate[] = [];
  private suggested?: { path: string; reason: string };
  private scan!: Scan;
  private committing = false;
  private classifying?: AbortController;
  private finished = false;
  evidence!: PaperEvidence;
  constructor(
    private host: Services,
    private signal: AbortSignal,
  ) {
    this.previous = host.data.bindings[host.paper.id];
    this.exclusions = host.data.settings.exclusions;
  }
  private ensure() {
    this.signal.throwIfAborted();
    const { data, view, paper, alive } = this.host;
    if (!alive() || this.finished) throw new Error('这次操作已结束。');
    if (data.bindings[paper.id] !== this.previous) throw new Error('笔记关联已经变化，请重新打开新建窗口。');
    if (data.settings.exclusions !== this.exclusions) throw new Error('检索范围已经变化，请重新查找。');
    if (view && paperFromView(view)?.id !== paper.id)
      throw new Error('阅读内容已经关闭或更换，已停止这次操作。');
  }
  private async survey() {
    this.ensure();
    this.scan = await this.library.scan(this.signal, (i, n) =>
      this.host.status('正在对照笔记标题和正文', i, n),
    );
    this.ensure();
    if (!this.scan.skipped && !this.library.current(this.scan)) {
      this.scan = await this.library.scan(this.signal);
      this.ensure();
    }
    return this.scan;
  }
  allowed = (folder: string) => this.scan?.policy.allowed(folder) ?? false;
  get scoped() {
    return this.scan?.policy.scoped ?? false;
  }
  get inspected() {
    return this.scan?.count ?? 0;
  }
  get incomplete() {
    return !!this.scan?.skipped;
  }
  get busy() {
    return this.committing;
  }
  get selecting() {
    return !!this.classifying;
  }
  chooseManually() {
    this.classifying?.abort();
  }
  private matches(hits: Candidate[], message = '找到可能对应的笔记，请核对后选择。'): Result {
    return { kind: 'matches', hits, message };
  }
  private editor(folder?: string, reason = '', error?: string): Result {
    const fallback = this.host.data.settings.folder.trim().replace(/\/+$/, '');
    if (
      folder === undefined &&
      fallback &&
      this.allowed(fallback) &&
      this.host.app.vault.getFolderByPath(fallback)
    )
      folder = fallback;
    return { kind: 'editor', folder, reason, error, name: fileNameFor(this.evidence) };
  }
  async start(): Promise<Result> {
    this.ensure();
    const { app, paper, data, status, view } = this.host;
    if (this.previous) {
      const file = app.vault.getFileByPath(this.previous.path);
      if (file) {
        this.finished = true;
        return { kind: 'linked', file, reason: '该条目已经关联过笔记。' };
      }
    }
    status(paper.snapshot ? '正在读取快照标题和正文…' : '正在读取 Zotero 题录和 PDF 正文…');
    this.evidence = await (this.host.evidence ?? paperEvidence)(paper, view, this.signal);
    this.ensure();
    this.library = new PaperLibrary(app, this.evidence, this.exclusions);
    const scan = await this.survey();
    const best = pickExisting(scan.hits, !!scan.skipped);
    if (best && data.settings.noteFlow === 'auto' && this.library.current(scan)) return this.link(best);
    if (scan.hits.length)
      return this.matches(scan.hits, best ? '找到高度匹配的笔记，请确认关联。' : undefined);
    return this.propose(false);
  }
  async link(candidate: Candidate): Promise<Result> {
    this.ensure();
    if (this.committing) throw new Error('该条目正在处理。');
    if (!this.library.current(this.scan)) {
      const previousHits = this.scan.hits;
      const update = await this.survey();
      const unchanged = [...update.hits, ...update.nearby].find((x) => sameCandidate(x, candidate));
      if (
        !unchanged ||
        update.hits.some((h) => h !== unchanged && !previousHits.some((old) => sameCandidate(old, h)))
      ) {
        if (update.hits.length) return this.matches(update.hits, '查找期间笔记有变化，请核对最新结果。');
        if (!unchanged) throw new Error('候选笔记已变化，请重新查找。');
      }
    }
    const { file, path } = candidate;
    if (this.host.app.vault.getFileByPath(path) !== file || file.path !== path)
      throw new Error('目标笔记已变化，请重新查找。');
    this.ensure();
    this.committing = true;
    try {
      this.host.status('正在关联已有笔记…');
      await this.host.bind(this.host.paper, file);
      this.finished = true;
      return { kind: 'linked', file, reason: candidate.reasons.join(' · ') || '已关联已有笔记。' };
    } finally {
      this.committing = false;
    }
  }
  async propose(rejected: boolean): Promise<Result> {
    this.ensure();
    if (rejected) this.reviewed = [...this.scan.hits];
    // One answer can flag a near match and propose a directory. A manual
    // rejection can reuse the directory without a second model request.
    if (rejected && this.suggested) return this.place(this.suggested.path, this.suggested.reason);
    const { codex, status } = this.host;
    const pending = (this.classifying = new AbortController());
    const stop = () => pending.abort();
    this.signal.addEventListener('abort', stop, { once: true });
    status('正在选择主题文件夹…');
    let choice: ReturnType<typeof parsePlacement>;
    try {
      const input = placementInput(this.evidence, this.scan.topics, rejected ? [] : this.scan.nearby);
      const result = await codex.ask(input.prompt, placementRules, {
        purpose: 'placement',
        signal: pending.signal,
        onStep: status,
      });
      this.ensure();
      if (pending.signal.aborted) return this.editor();
      choice = parsePlacement(result, input);
    } catch (e) {
      this.ensure();
      return pending.signal.aborted ? this.editor() : this.editor(undefined, '', errorText(e));
    } finally {
      this.signal.removeEventListener('abort', stop);
      this.classifying = undefined;
    }
    if (choice.match) {
      if (choice.topic) this.suggested = { path: choice.topic.path, reason: choice.reason };
      const hit = { ...choice.match, reasons: ['可能是同一篇文章，请对照正文'] };
      return this.matches([hit], '选目录时发现一篇可能对应的旧笔记，请先核对。');
    }
    if (!choice.topic) return this.editor(undefined, choice.reason, '没有把握确定目录，请手动选择。');
    return this.place(choice.topic.path, choice.reason);
  }
  private async place(path: string, reason: string): Promise<Result> {
    if (this.scan.skipped || this.host.data.settings.noteFlow === 'confirm')
      return this.editor(
        path,
        reason,
        this.scan.skipped ? `有 ${this.scan.skipped} 篇笔记无法完整检查，请确认后再新建。` : undefined,
      );
    return this.create(path, fileNameFor(this.evidence), reason, true);
  }
  async create(folder: string, name: string, reason: string, automatic = false): Promise<Result> {
    this.ensure();
    if (this.committing) throw new Error('笔记正在保存。');
    const { app, paper, status } = this.host;
    // A case-insensitive filesystem can already contain an unindexed alias.
    // Do the asynchronous check before the final synchronous duplicate check.
    let occupied: boolean;
    try {
      const path = notePath(folder, name);
      if (!this.allowed(folder)) throw new Error('请选择允许新建笔记的主题文件夹。');
      if (this.scan.policy.deny(path)) throw new Error('目标路径已被排除，请选择其他位置。');
      occupied = await app.vault.adapter.exists(path);
    } catch (e) {
      if (!automatic) throw e;
      return this.editor(this.allowed(folder) ? folder : undefined, reason, errorText(e));
    }
    this.ensure();
    if (this.committing) throw new Error('笔记正在保存。');
    if (!this.library.current(this.scan)) {
      const update = await this.survey();
      const fresh = update.hits.filter((n) => !this.reviewed.some((old) => sameCandidate(old, n)));
      if (fresh.length) return this.matches(fresh, '选择目录期间发现新的匹配，请先核对。');
      if ((automatic && update.skipped) || (!update.skipped && !this.library.current(update)))
        return this.editor(folder, reason, '查重范围发生变化，请先确认目录。');
    }
    this.ensure();
    const content = paperNoteText(app, paper, this.evidence, new Date(), folder);
    try {
      if (!this.allowed(folder)) throw new Error('请选择允许新建笔记的主题文件夹。');
      const path = notePath(folder, name);
      if (this.scan.policy.deny(path)) throw new Error('目标路径已被排除，请选择其他位置。');
      ensureDestination(app, folder, path);
      if (occupied) throw new Error('目标位置已有同名文件，已停止新建。');
    } catch (e) {
      if (!automatic) throw e;
      return this.editor(
        this.allowed(folder) && app.vault.getFolderByPath(folder) ? folder : undefined,
        reason,
        errorText(e),
      );
    }
    this.committing = true;
    try {
      status('正在新建并关联笔记…');
      const file = await createPaperNote(app, folder, name, content);
      try {
        this.ensure();
        await this.host.bind(paper, file);
      } catch {
        throw new Error(`笔记已保存到「${file.path}」，但没有完成关联，请用“关联笔记”选择它。`);
      }
      this.finished = true;
      return { kind: 'created', file, reason };
    } finally {
      this.committing = false;
    }
  }
}
