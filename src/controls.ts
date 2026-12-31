import { FuzzySuggestModal, Notice, PluginSettingTab, Setting, setIcon, setTooltip } from 'obsidian';
import type { FuzzyMatch, TFile } from 'obsidian';
import { validNote } from './notes';
import { errorText } from './reading';
import type { Paper } from './pdf';
import type ReaderPlugin from './main';
import { zotlitNotes } from './zotlit';
import { catalog, labelRoute, modelId, routes, supportsLow } from './speeds';
import { ChatSelectors } from './chat-selectors';

export function icon(el: HTMLElement, name: string) {
  const span = el.createSpan({ cls: 'cr-icon' });
  setIcon(span, name);
  return span;
}
export function button(
  parent: HTMLElement,
  symbol: string,
  label: string,
  click: (evt: MouseEvent) => unknown,
  cls = '',
  text = '',
) {
  const b = parent.createEl('button', {
    cls: 'cr-btn ' + cls,
    attr: { type: 'button', 'aria-label': label },
  });
  if (symbol) icon(b, symbol);
  if (text) b.createSpan({ text });
  if (label && label !== text) setTooltip(b, label, { delay: 450 });
  b.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (b.disabled) return;
    try {
      const result = click(event);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        b.disabled = true;
        void Promise.resolve(result)
          .catch(notifyError)
          .finally(() => {
            b.disabled = false;
          });
      }
    } catch (error) {
      notifyError(error);
    }
  });
  return b;
}
export function notifyError(error: unknown) {
  new Notice(errorText(error), 6000);
}
export async function copyText(text: string) {
  await navigator.clipboard.writeText(text);
  new Notice('已复制', 1400);
}

export class LinkModal extends FuzzySuggestModal<TFile | null> {
  private recommended: Set<TFile>;
  constructor(
    private owner: ReaderPlugin,
    private paper: Paper,
    private after?: () => void,
  ) {
    super(owner.app);
    this.recommended = new Set(zotlitNotes(this.app, paper.itemKey));
    this.setPlaceholder('搜索要关联的笔记，或新建笔记');
    this.setInstructions([
      { command: '↑ ↓', purpose: '选择' },
      { command: '↵', purpose: '关联笔记' },
      { command: 'Esc', purpose: '取消' },
    ]);
  }
  getItems() {
    const recent = new Set(this.app.workspace.getLastOpenFiles());
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => validNote(f.path))
      .sort((a, b) => Number(recent.has(b.path)) - Number(recent.has(a.path)) || b.stat.mtime - a.stat.mtime);
    return [
      ...files.filter((f) => this.recommended.has(f)),
      null,
      ...files.filter((f) => !this.recommended.has(f)),
    ];
  }
  getItemText(f: TFile | null) {
    return f?.path ?? (this.paper.snapshot ? '新建阅读笔记' : '新建论文笔记');
  }
  renderSuggestion(match: FuzzyMatch<TFile | null>, el: HTMLElement) {
    const file = match.item;
    const row = el.createDiv({ cls: 'cr-link-option' });
    icon(row, file ? 'file-text' : 'file-plus-2');
    const copy = row.createDiv();
    copy.createDiv({
      cls: 'cr-paper-title',
      text: file?.basename ?? (this.paper.snapshot ? '查找或新建阅读笔记' : '查找或新建论文笔记'),
    });
    copy.createDiv({
      cls: 'cr-paper-meta',
      text: file ? (this.recommended.has(file) ? 'ZotLit 文献笔记 · ' : '') + file.path : this.paper.title,
    });
  }
  onChooseItem(file: TFile | null) {
    if (!file) {
      this.owner.newNote(this.paper, this.after);
      return;
    }
    void this.owner
      .bind(this.paper, file)
      .then(() => this.after?.())
      .catch(notifyError);
  }
}

export class ReaderSettings extends PluginSettingTab {
  private check?: AbortController;
  private choices?: ChatSelectors;
  private unwatch?: () => void;
  constructor(private owner: ReaderPlugin) {
    super(owner.app, owner);
  }
  hide() {
    this.check?.abort();
    this.unwatch?.();
    this.unwatch = undefined;
    this.choices?.destroy();
    this.choices = undefined;
  }
  display() {
    const root = this.containerEl,
      plugin = this.owner,
      s = plugin.data.settings;
    this.choices?.destroy();
    this.unwatch?.();
    root.empty();
    const changed = () => {
      void plugin.persist().catch(notifyError);
      plugin.prepareReading();
      plugin.redraw();
    };
    new Setting(root).setName('Codex 套餐').setHeading();
    const status = root.createDiv({ cls: 'cr-settings-account' });
    const codex = plugin.reading.codex;
    const account = codex.lastAccount;
    const showAccount = () => {
      const current = codex.lastAccount;
      if (!current) {
        status.setText('只使用本机 Codex 的 ChatGPT 登录。无法确认套餐可用时停止发送。');
        return;
      }
      const limit = current.limits.rateLimitsByLimitId?.codex ?? current.limits.rateLimits;
      const details = [`ChatGPT ${current.plan.toUpperCase()}`];
      for (const window of [limit?.primary, limit?.secondary]) {
        if (typeof window?.usedPercent !== 'number') continue;
        const mins = window.windowDurationMins;
        const name = mins === 10080 ? '7 天' : mins && mins % 60 === 0 ? `${mins / 60} 小时` : '当前周期';
        details.push(`${name}剩余 ${Math.max(0, 100 - window.usedPercent)}%`);
      }
      if (codex.checkedAt)
        details.push(new Date(codex.checkedAt).toLocaleTimeString('zh-CN', { hour12: false }) + ' 检查');
      status.setText(details.join(' · '));
    };
    showAccount();
    new Setting(root)
      .setName('检查连接与额度')
      .setDesc('更新登录状态、可用模型和套餐余量。不会发送笔记或调用模型。')
      .addButton((b) =>
        b.setButtonText('检查').onClick(async () => {
          this.check?.abort();
          const ctrl = (this.check = new AbortController());
          b.setDisabled(true);
          status.setText(account ? status.getText() + ' · 正在刷新…' : '正在检查…');
          try {
            await codex.check(ctrl.signal);
            if (!ctrl.signal.aborted) {
              plugin.redraw();
              this.display();
            }
          } catch (e) {
            if (!ctrl.signal.aborted) status.setText(errorText(e));
          } finally {
            b.setDisabled(false);
          }
        }),
      );
    new Setting(root).setName('对话').setHeading();
    root.createEl('p', {
      cls: 'setting-item-description',
      text: '自动从本机 Codex 更新可用模型和档位。所有对话共用上次选择，重启后仍保留。切换从下一条消息生效。加速和更高的推理强度可能消耗更多套餐额度。',
    });
    this.choices = new ChatSelectors(plugin, root, true);
    new Setting(root).setName('划选与翻译').setHeading();
    new Setting(root)
      .setName('翻译模型')
      .setDesc(
        '优先 Ultrafast，其次 Fast。手选模型也用该模型最快的档位。翻译使用低推理强度，加速会更快消耗套餐额度。',
      )
      .addDropdown((d) => {
        const draw = () => {
          let auto = '自动';
          const models = catalog(codex.lastModels ?? []).filter(supportsLow);
          if (models.length) {
            try {
              auto = '自动 · ' + labelRoute(routes(models, 'translation')[0]);
            } catch {
              /* only explicitly selectable models */
            }
          }
          d.selectEl.empty();
          d.addOption('auto', auto);
          for (const m of models) d.addOption(m.model, m.model);
          if (modelId(s.translateModel) && !models.some((m) => m.model === s.translateModel))
            d.addOption(s.translateModel, s.translateModel + (codex.lastModels ? '（不可用）' : ''));
          d.setValue(s.translateModel);
        };
        draw();
        this.unwatch = codex.watchModels(draw);
        d.onChange((v) => {
          s.translateModel = v;
          plugin.overlay.dismiss();
          changed();
        });
      });
    const toggle = (
      key: 'translation' | 'translateNotes' | 'selectionToolbar',
      label: string,
      desc: string,
    ) =>
      new Setting(root)
        .setName(label)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(s[key]).onChange((on) => {
            s[key] = on;
            plugin.overlay.dismiss();
            changed();
          }),
        );
    toggle(
      'translation',
      'PDF 和快照划选自动翻译',
      '松开鼠标后仅将所选文字发送给 Codex。结果悬浮在原文上，不进入对话。',
    );
    toggle('translateNotes', '笔记划选自动翻译', '编辑与阅读模式都生效。默认仅在手动点翻译时发送。');
    toggle('selectionToolbar', '划选工具条', '在所选文字旁显示 Add to Codex 和翻译。关闭后仍可用命令面板。');
    new Setting(root).setName('翻译成').addDropdown((d) => {
      for (const v of [
        '简体中文',
        '繁體中文',
        'English',
        '日本語',
        '한국어',
        'Deutsch',
        'Français',
        'Español',
      ])
        d.addOption(v, v);
      d.setValue(s.language).onChange((v) => {
        s.language = v;
        changed();
      });
    });
    new Setting(root).setName('检索与笔记').setHeading();
    new Setting(root)
      .setName('仓库检索')
      .setDesc('仅检索本库 Markdown 笔记，最多发送 5 条命中节选。')
      .addDropdown((d) => {
        d.addOptions({ auto: '自动按需查找', ask: '只在明确要求时', off: '关闭' })
          .setValue(s.search)
          .onChange((v) => {
            s.search = v as typeof s.search;
            changed();
          });
      });
    new Setting(root)
      .setName('不参与检索')
      .setDesc('每行一个文件夹或笔记路径。排除项仍可在你打开后作为当前上下文。')
      .addTextArea((a) => {
        a.setPlaceholder('私人笔记/\n日记/')
          .setValue(s.exclusions)
          .onChange((v) => {
            s.exclusions = v;
            plugin.reading.search.clear();
            changed();
          });
      });
    new Setting(root).setName('论文与阅读笔记').setHeading();
    new Setting(root)
      .setName('查找或新建')
      .setDesc('先在本机对照标题、正文和文献标识。没有匹配时，让支持 High 推理的模型按论文内容选择主题目录。')
      .addDropdown((d) =>
        d
          .addOptions({
            auto: '明确时直接关联或新建',
            confirm: '关联和新建前都确认',
            choose: '只在关联前确认',
          })
          .setValue(s.noteFlow)
          .onChange((v) => {
            s.noteFlow = v as typeof s.noteFlow;
            changed();
          }),
      );
    new Setting(root)
      .setName('手动新建时的起始文件夹')
      .setDesc('只用于手动选择时的初始位置。自动归类会根据论文内容选择目录。')
      .addText((t) => {
        t.setValue(s.folder).onChange((v) => {
          s.folder = v;
          changed();
        });
      });
    root.createEl('p', {
      cls: 'setting-item-description',
      text: '提问会将当前笔记、PDF 文字或快照正文、已关联的笔记、选段和最近几轮对话发送给 Codex。智能归类会发送摘要和节选、候选目录名、少量相近笔记的标题和片段。关联关系和设置保存在插件目录。聊天与翻译缓存只保留在内存。',
    });
  }
}
