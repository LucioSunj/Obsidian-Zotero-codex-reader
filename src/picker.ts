import { Notice, SuggestModal } from 'obsidian';
import type { App } from 'obsidian';
import { DebouncedPaperSearch, getReadableAttachments, openZoteroPdf } from './zotero';
import type { ReadableAttachment, ZoteroPaper } from './zotero';

type OpenSnapshot = (key: string) => Promise<void>;
const webLabels = { forumPost: '推文 / 帖子', webpage: '网页', blogPost: '博客文章' };
const attachmentLabels = { pdf: 'PDF', snapshot: '网页快照' };

interface FallbackChoice {
  kind: 'fallback';
  message: string;
}

type PaperChoice = { kind: 'paper'; paper: ZoteroPaper } | FallbackChoice;

function message(error: unknown): string {
  return error instanceof Error ? error.message : '读取 Zotero 失败，请重试。';
}

function useZotLit(app: App, reason: string): void {
  const commands = (
    app as unknown as {
      commands?: { executeCommandById(id: string): boolean };
    }
  ).commands;
  for (const id of ['zotlit:note-quick-switcher', 'zotlit:open-library-view']) {
    try {
      if (commands?.executeCommandById(id)) {
        new Notice(
          `${reason}\n${
            id.endsWith('note-quick-switcher')
              ? '在 ZotLit 中选中文献后，按 Shift+Enter 打开 PDF。'
              : '请在 ZotLit 文献库中选择 PDF。'
          }`,
          9_000,
        );
        return;
      }
    } catch {
      // An unavailable command must not prevent trying ZotLit's other entry point.
    }
  }
  new Notice(`${reason}\n请先启用 ZotLit 插件，再运行“打开文献库”命令。`, 9_000);
}

async function openAttachment(
  app: App,
  attachment: ReadableAttachment,
  onOpen: () => void,
  openSnapshot?: OpenSnapshot,
): Promise<void> {
  try {
    if (attachment.kind === 'snapshot') {
      if (!openSnapshot) throw new Error('当前入口不支持网页快照。');
      await openSnapshot(attachment.key);
    } else {
      await openZoteroPdf(app, attachment.key);
    }
  } catch (error) {
    if (attachment.kind === 'snapshot') new Notice(message(error), 9_000);
    else useZotLit(app, message(error));
    return;
  }
  onOpen();
}

class AttachmentPicker extends SuggestModal<ReadableAttachment> {
  constructor(
    app: App,
    private readonly attachments: ReadableAttachment[],
    private readonly onOpened: () => void,
    private readonly openSnapshot?: OpenSnapshot,
  ) {
    super(app);
    this.setPlaceholder(openSnapshot ? '选择 PDF 或网页快照' : '这篇文献有多个 PDF，请选择附件');
    this.emptyStateText = '没有匹配的附件。';
    this.setInstructions([
      { command: '↑↓', purpose: '选择附件' },
      { command: 'Enter', purpose: openSnapshot ? '打开附件' : '打开 PDF' },
      { command: 'Esc', purpose: '取消' },
    ]);
  }

  getSuggestions(query: string): ReadableAttachment[] {
    const value = query.trim().toLocaleLowerCase();
    return this.attachments.filter((attachment) =>
      `${attachmentLabels[attachment.kind]} ${attachment.title} ${attachment.filename}`
        .toLocaleLowerCase()
        .includes(value),
    );
  }

  renderSuggestion(attachment: ReadableAttachment, el: HTMLElement): void {
    const label = this.openSnapshot ? `[${attachmentLabels[attachment.kind]}] ` : '';
    el.createDiv({ cls: 'cr-paper-title', text: label + attachment.title });
    if (attachment.filename && attachment.filename !== attachment.title) {
      el.createDiv({ cls: 'cr-paper-meta', text: attachment.filename });
    }
  }

  onChooseSuggestion(attachment: ReadableAttachment): void {
    void openAttachment(this.app, attachment, this.onOpened, this.openSnapshot);
  }
}

class PaperPicker extends SuggestModal<PaperChoice> {
  private readonly search = new DebouncedPaperSearch();

  constructor(
    app: App,
    private readonly onOpened: () => void,
    private readonly openSnapshot?: OpenSnapshot,
  ) {
    super(app);
    this.limit = 50;
    this.setPlaceholder(
      openSnapshot
        ? '按标题或作者搜索 Zotero 文献、网页和推文'
        : '搜索 Zotero 文献（标题、作者）；留空查看最近文献',
    );
    this.emptyStateText = '正在读取 Zotero 条目…';
    this.setInstructions([
      { command: '↑↓', purpose: '选择条目' },
      { command: 'Enter', purpose: openSnapshot ? '打开 PDF 或网页快照' : '打开 PDF' },
      { command: 'Esc', purpose: '取消' },
    ]);
  }

  async getSuggestions(query: string): Promise<PaperChoice[]> {
    const result = await this.search.run(query);
    if (result.cancelled) return [];
    if (result.error) return [{ kind: 'fallback', message: result.error.message }];
    if (!result.papers.length && !query.trim()) {
      return [{ kind: 'fallback', message: 'Zotero 中没有找到条目。请先在 Zotero 中添加条目和附件。' }];
    }
    this.emptyStateText = '没有找到条目。换个标题或作者试试。';
    return result.papers.map((paper) => ({ kind: 'paper', paper }));
  }

  renderSuggestion(choice: PaperChoice, el: HTMLElement): void {
    if (choice.kind === 'fallback') {
      el.createDiv({ cls: 'cr-paper-title', text: '通过 ZotLit 选择 PDF' });
      el.createDiv({
        cls: 'cr-paper-meta',
        text: `${choice.message} 按 Enter 使用 ZotLit；选中文献后按 Shift+Enter 打开 PDF。`,
      });
      return;
    }
    const { title, author, year, itemType } = choice.paper;
    const label = this.openSnapshot && itemType ? `${webLabels[itemType]} · ` : '';
    el.createDiv({ cls: 'cr-paper-title', text: title });
    el.createDiv({ cls: 'cr-paper-meta', text: `${label}${author} · ${year}` });
  }

  onChooseSuggestion(choice: PaperChoice): void {
    if (choice.kind === 'fallback') {
      useZotLit(this.app, choice.message);
      return;
    }
    void this.choosePaper(choice.paper);
  }

  onClose(): void {
    this.search.cancel();
    super.onClose();
  }

  private async choosePaper(paper: ZoteroPaper): Promise<void> {
    const notice = new Notice(this.openSnapshot ? '正在查找 PDF 和网页快照…' : '正在查找 PDF 附件…', 0);
    const webItem = this.openSnapshot && paper.itemType;
    let attachments: ReadableAttachment[];
    try {
      attachments = await getReadableAttachments(paper.key);
      if (!this.openSnapshot) attachments = attachments.filter((attachment) => attachment.kind === 'pdf');
    } catch (error) {
      if (webItem) new Notice(message(error), 9_000);
      else useZotLit(this.app, message(error));
      return;
    } finally {
      notice.hide();
    }
    if (!attachments.length) {
      if (webItem) new Notice('这条记录没有 PDF 或网页快照。请先在 Zotero 中保存网页快照。', 9_000);
      else useZotLit(this.app, '这篇文献没有可用的本机 PDF 附件。请在 Zotero 中检查附件。');
    } else if (attachments.length === 1) {
      await openAttachment(this.app, attachments[0], this.onOpened, this.openSnapshot);
    } else {
      new AttachmentPicker(this.app, attachments, this.onOpened, this.openSnapshot).open();
    }
  }
}

export function pickPaper(app: App, onOpen: () => void, openSnapshot?: OpenSnapshot): void {
  new PaperPicker(app, onOpen, openSnapshot).open();
}
