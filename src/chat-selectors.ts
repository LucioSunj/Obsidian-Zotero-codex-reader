import { Modal, Notice, setIcon } from 'obsidian';
import type ReaderPlugin from './main';
import { catalog, type ModelInfo } from './speeds';
import { MODEL_TTL_MS, PICKER_TTL_MS } from './plan';
import {
  chatChoices,
  chatRoute,
  effortLabel,
  modelLabel,
  speedLabel,
  switchModel,
  validSpeed,
  type ChatSelection,
} from './chat-options';

const fields = {
  model: ['对话模型', 'box'],
  chatSpeed: ['速度', 'zap'],
  chatEffort: ['推理强度 · Reasoning effort', 'brain'],
} as const;
type Field = keyof typeof fields;
type Option = [value: string, label: string];

function picker(root: HTMLElement, field: Field, change: (v: string) => void) {
  const [title, icon] = fields[field];
  const item = root.createEl('label', { cls: 'cr-pick cr-pick-' + field });
  setIcon(item.createSpan({ cls: 'cr-pick-icon' }), icon);
  item.createSpan({ cls: 'cr-pick-title', text: title });
  const caption = item.createSpan({ cls: 'cr-pick-value' });
  setIcon(item.createSpan({ cls: 'cr-pick-chevron' }), 'chevron-down');
  const select = item.createEl('select', { attr: { 'aria-label': title } });
  select.addEventListener('change', () => change(select.value));
  let last = '';
  return (value: string, options: Option[], fallback: string, ready: boolean) => {
    const found = options.find(([v]) => value === v);
    const text = found?.[1] ?? fallback;
    const stamp = JSON.stringify([value, options, fallback, ready]);
    // Reconnecting after idle returns new objects, often with the same options.
    // Don't disturb an open native menu unless its own choices actually changed.
    if (stamp === last && select.value === value) return text;
    last = stamp;
    select.empty();
    if (!found) {
      select.createEl('option', { value, text: fallback + (ready ? '（不可用）' : '') }).disabled = true;
    }
    for (const [key, label] of options) select.createEl('option', { value: key, text: label });
    select.disabled = options.length === 0;
    select.value = value;
    caption.setText(text);
    item.toggleClass('is-unavailable', ready && !found);
    item.title = select.title = title + ' · ' + text + (ready && !found ? '（不可用，请重新选择）' : '');
    return text;
  };
}

/** Keep the native selects mounted across streamed answers, page changes and
 * editor focus events. All surfaces edit the same persisted vault settings. */
export class ChatSelectors {
  private root: HTMLElement;
  private draw: Record<Field, ReturnType<typeof picker>>;
  private compact?: HTMLButtonElement;
  private retry: HTMLButtonElement;
  private info?: HTMLElement;
  private models?: ModelInfo[];
  private pending?: AbortController;
  private stop: () => void;
  private failedAt?: number;
  private stamp = '';
  private closed = false;
  private dialog?: ChatDialog;

  constructor(
    private plugin: ReaderPlugin,
    parent: HTMLElement,
    detail = false,
  ) {
    this.root = parent.createDiv({
      cls: detail ? 'cr-choices cr-choices-detail' : 'cr-choices cr-choices-inline',
      attr: { role: 'group', 'aria-label': 'Codex 对话设置' },
    });
    const make = (key: Field) => picker(this.root, key, (v) => this.change(key, v));
    this.draw = { model: make('model'), chatSpeed: make('chatSpeed'), chatEffort: make('chatEffort') };
    if (!detail) {
      const compact = (this.compact = this.root.createEl('button', {
        cls: 'cr-btn cr-chat-options',
        attr: { type: 'button' },
      }));
      setIcon(compact.createSpan({ cls: 'cr-icon' }), 'sliders-horizontal');
      compact.createSpan({ cls: 'cr-compact-name' });
      compact.onclick = () => {
        this.dialog?.close();
        this.dialog = new ChatDialog(plugin);
        this.dialog.open();
      };
    }
    this.retry = this.root.createEl('button', {
      cls: 'cr-btn cr-choices-retry',
      attr: { type: 'button', 'aria-label': '重试加载 Codex 模型' },
    });
    setIcon(this.retry.createSpan({ cls: 'cr-icon' }), 'refresh-cw');
    if (detail) this.info = this.retry.createSpan();
    this.retry.onclick = () => void this.load(0);
    const codex = this.plugin.reading.codex;
    const unsubscribe = codex.watchModels((list) => {
      if (this.closed) return;
      this.models = list;
      this.stamp = '';
      this.failedAt = undefined;
      this.refresh();
      this.status();
    });
    const doc = this.root.ownerDocument,
      win = doc.defaultView!;
    const interact = () => this.discover(PICKER_TTL_MS);
    const visible = () =>
      !doc.hidden &&
      this.root.isConnected &&
      this.root.offsetWidth > 0 &&
      !this.root.closest('.cr-pane-folded, .is-collapsed');
    const wake = () => {
      if (visible()) interact();
    };
    const composer = this.root.closest('.cr-field') ?? this.root;
    this.root.onpointerenter = interact;
    composer.addEventListener('focusin', interact);
    win.addEventListener('focus', wake);
    win.addEventListener('online', wake);
    doc.addEventListener('visibilitychange', wake);
    const visibility = new win.IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) wake();
    });
    visibility.observe(this.root);
    // Don't keep a local CLI session alive just because a hidden tab exists.
    const timer = win.setInterval(() => {
      if (doc.hasFocus() && visible()) interact();
    }, MODEL_TTL_MS);
    this.stop = () => {
      win.clearInterval(timer);
      visibility.disconnect();
      composer.removeEventListener('focusin', interact);
      win.removeEventListener('focus', wake);
      win.removeEventListener('online', wake);
      doc.removeEventListener('visibilitychange', wake);
      unsubscribe();
    };
    this.refresh();
    this.status();
    this.discover(PICKER_TTL_MS);
  }

  private discover(maxAge: number) {
    if (this.pending || this.closed || this.plugin.reading.codex.modelsFresh(maxAge)) return;
    const age = Date.now() - (this.failedAt ?? 0);
    if (age >= 0 && age < 15_000) return;
    void this.load(maxAge);
  }
  private status() {
    const failed = this.failedAt != null;
    const title = failed ? '重试加载 Codex 模型' : '刷新模型列表';
    this.retry.hidden = !this.info && !failed;
    this.retry.toggleClass('is-failed', failed);
    this.retry.setAttribute('aria-label', title);
    if (!failed) this.retry.title = '只刷新模型、速度和推理强度，不检查额度';
    if (this.info) {
      const time = this.plugin.reading.codex.modelsCheckedAt;
      const stamp = time ? new Date(time).toLocaleTimeString('zh-CN', { hour12: false }) + ' 更新' : '';
      const last = this.models?.length
        ? [this.models.length + ' 个模型', stamp].filter(Boolean).join(' · ')
        : '';
      this.info.setText(
        this.pending
          ? '正在更新模型列表…'
          : [title, failed && last ? '保留上次列表' : last].filter(Boolean).join(' · '),
      );
    }
  }
  private async load(maxAge: number) {
    if (this.pending || this.closed) return;
    const ctrl = (this.pending = new AbortController());
    this.root.setAttribute('aria-busy', 'true');
    this.retry.disabled = true;
    this.status();
    try {
      const models = await this.plugin.reading.codex.models(ctrl.signal, maxAge);
      if (!this.closed) {
        this.failedAt = undefined;
        if (this.models !== models) {
          this.models = models;
          this.stamp = '';
        }
        this.refresh();
      }
    } catch (e) {
      if (this.closed) return;
      this.failedAt = Date.now();
      this.retry.title = (e instanceof Error ? e.message : '无法加载 Codex 模型。') + ' 点击重试。';
    } finally {
      this.pending = undefined;
      this.root.removeAttribute('aria-busy');
      this.retry.disabled = false;
      if (!this.closed) this.status();
    }
  }

  refresh() {
    if (this.closed) return;
    const s = this.plugin.data.settings;
    const live = this.plugin.reading.codex.lastModels;
    const key = JSON.stringify([s.model, s.chatSpeed, s.chatEffort]);
    if (live && live !== this.models) {
      this.models = live;
      this.failedAt = undefined;
      this.status();
    } else if (key === this.stamp) return;
    this.stamp = key;
    const list = catalog(this.models ?? []);
    const ready = list.length > 0;
    const options: Option[] = list.map((m) => [m.model, modelLabel(m.model, m.displayName)]);
    let choices: ReturnType<typeof chatChoices> | undefined;
    if (ready) {
      try {
        const automatic = chatChoices(list, 'auto');
        options.unshift(['auto', '自动 · ' + modelLabel(automatic.id, automatic.model.displayName)]);
      } catch {
        /* only explicitly selectable models */
      }
      try {
        choices = chatChoices(list, s.model);
      } catch {
        /* keep an unavailable selection visible for the user to correct */
      }
    }
    const model = this.draw.model(s.model, options, modelLabel(s.model), ready);
    const speed = this.draw.chatSpeed(
      s.chatSpeed,
      choices?.available.map((v) => [v, speedLabel(v, choices.names)]) ?? [],
      speedLabel(s.chatSpeed),
      !!choices,
    );
    const levels: Option[] = choices?.efforts.map((v) => [v, effortLabel(v)]) ?? [];
    if (choices) levels.unshift(['auto', '自动 · ' + effortLabel(choices.defaultEffort)]);
    const effort = this.draw.chatEffort(s.chatEffort, levels, effortLabel(s.chatEffort), !!choices);
    if (this.compact) {
      this.compact.title = '模型、速度和推理强度 · ' + [model, speed, effort].join(' · ');
      this.compact.setAttribute('aria-label', this.compact.title);
      this.compact.querySelector<HTMLElement>('.cr-compact-name')?.setText(model);
    }
  }

  private change(field: Field, value: string) {
    if (this.closed || !this.models) return;
    const s = this.plugin.data.settings;
    const list = this.plugin.reading.codex.lastModels ?? this.models;
    try {
      const next: ChatSelection = switchModel(list, field === 'model' ? value : s.model, s);
      if (field === 'chatSpeed' && validSpeed(value)) next.chatSpeed = value;
      if (field === 'chatEffort') next.chatEffort = value;
      chatRoute(list, next);
      const adjustments: string[] = [];
      if (field !== 'chatSpeed' && s.chatSpeed !== next.chatSpeed) adjustments.push('速度改为标准');
      if (field !== 'chatEffort' && s.chatEffort !== next.chatEffort)
        adjustments.push('推理强度跟随模型默认值');
      Object.assign(s, next);
      this.refresh();
      this.plugin.redraw();
      if (adjustments.length) new Notice('新模型不支持原档位，' + adjustments.join('，') + '。', 3600);
      void this.plugin
        .persist()
        .catch(() => new Notice('当前对话设置已生效，但未能保存到仓库，重启后可能丢失。'));
    } catch (e) {
      this.stamp = '';
      this.refresh();
      new Notice(e instanceof Error ? e.message : '请重新选择对话设置。');
    }
  }

  destroy() {
    this.closed = true;
    this.stop();
    this.pending?.abort();
    this.dialog?.close();
    this.root.remove();
  }
}

class ChatDialog extends Modal {
  private selectors?: ChatSelectors;
  constructor(private owner: ReaderPlugin) {
    super(owner.app);
  }
  onOpen() {
    this.setTitle('对话设置');
    this.contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: '所有对话共用，从下一条消息生效。加速和更高的推理强度可能消耗更多套餐额度。',
    });
    this.selectors = new ChatSelectors(this.owner, this.contentEl, true);
    const done = this.contentEl
      .createDiv({ cls: 'modal-button-container' })
      .createEl('button', { cls: 'mod-cta', text: '完成' });
    done.onclick = () => this.close();
  }
  onClose() {
    this.selectors?.destroy();
    this.contentEl.empty();
  }
}
