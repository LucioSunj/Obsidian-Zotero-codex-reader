import { catalog, chooseModel, supportsTier, type ModelInfo } from './speeds';

const speeds = { standard: '标准', fast: 'Fast', ultrafast: 'Ultrafast' } as const;
export type ChatSpeed = keyof typeof speeds | `tier:${string}`;
export type ChatSelection = { model: string; chatSpeed: ChatSpeed; chatEffort: string };
export type ChatRoute = { model: string; tier: string | null; effort: string; speedName?: string };
const tiers = { standard: null, fast: 'priority', ultrafast: 'ultrafast' } as const;

export const validSpeed = (value: string): value is ChatSpeed =>
  Object.hasOwn(speeds, value) || /^tier:[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(value);
export const validEffort = (value: string) => /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(value);
const extra = (s: ChatSpeed): s is `tier:${string}` => s.startsWith('tier:');
export function speedLabel(speed: ChatSpeed, names?: Map<ChatSpeed, string>) {
  return names?.get(speed) ?? (extra(speed) ? speed.slice(5) : speeds[speed]);
}

// Keep the three existing saved values stable. New tiers are opt-in and
// use the exact id and name from the signed-in client's picker, never an
// inferred ranking or an untrusted saved value alone.
function speedOptions(model: ModelInfo) {
  const names = new Map<ChatSpeed, string>([['standard', speeds.standard]]);
  for (const s of ['fast', 'ultrafast'] as const) if (supportsTier(model, tiers[s])) names.set(s, speeds[s]);
  if (Array.isArray(model.serviceTiers)) {
    for (const t of model.serviceTiers) {
      if (typeof t?.id !== 'string' || typeof t.name !== 'string') continue;
      const label = t.name.trim();
      if (!label || label.length > 80 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(label))
        continue;
      if (t.id === 'fast') {
        names.set('fast', speeds.fast);
        continue;
      }
      if (['auto', 'default', 'standard', 'priority', 'ultrafast'].includes(t.id)) continue;
      const key = `tier:${t.id}`;
      if (validSpeed(key) && !names.has(key)) names.set(key, label);
    }
  }
  return names;
}
export function modelLabel(id: string, displayName?: string) {
  if (id !== 'auto' && !/^gpt-[0-9.]+-/i.test(id) && typeof displayName === 'string' && displayName.trim())
    return displayName.trim();
  return id === 'auto'
    ? '自动'
    : id.replace(
        /^gpt-([0-9.]+)-(.+)$/i,
        (_, v: string, family: string) =>
          'GPT-' + v + ' ' + family.replace(/(^|-)[a-z]/g, (s) => s.toUpperCase()),
      );
}
export function effortLabel(id: string) {
  if (id === 'auto') return '自动';
  if (id === 'xhigh') return 'XHigh';
  return id.charAt(0).toUpperCase() + id.slice(1);
}
export function chatLabel(route: ChatRoute) {
  const speed =
    route.speedName ??
    (route.tier === 'priority' || route.tier === 'fast'
      ? 'Fast'
      : route.tier === 'ultrafast'
        ? 'Ultrafast'
        : (route.tier ?? '标准'));
  return [modelLabel(route.model), speed, effortLabel(route.effort)].join(' · ');
}

export function chatChoices(models: ModelInfo[], requested: string) {
  const list = catalog(models);
  const id = chooseModel(list, 'chat', requested);
  const model = list.find((m) => m.model === id)!;
  const names = speedOptions(model);
  const available = [...names.keys()];
  const efforts =
    model.supportedReasoningEfforts == null
      ? ['medium']
      : Array.isArray(model.supportedReasoningEfforts)
        ? [
            ...new Set(
              model.supportedReasoningEfforts
                .map((e) => e?.reasoningEffort)
                .filter((e) => typeof e === 'string' && e !== 'auto' && validEffort(e)),
            ),
          ]
        : [];
  if (!efforts.length) throw new Error('未获得这个模型的推理强度列表，请刷新或更换模型。');
  const preferred = model.defaultReasoningEffort;
  const defaultEffort =
    preferred && efforts.includes(preferred) ? preferred : efforts.includes('medium') ? 'medium' : efforts[0];
  return { id, available, names, efforts, defaultEffort, model };
}

// Only an explicit model change can reset incompatible preferences. A failed
// send or a changed account must never cause an automatic paid-tier retry.
export function switchModel(models: ModelInfo[], model: string, previous: ChatSelection): ChatSelection {
  const { available, efforts } = chatChoices(models, model);
  return {
    model,
    chatSpeed: available.includes(previous.chatSpeed) ? previous.chatSpeed : 'standard',
    chatEffort:
      previous.chatEffort === 'auto' || efforts.includes(previous.chatEffort) ? previous.chatEffort : 'auto',
  };
}

export function chatRoute(models: ModelInfo[], choice: ChatSelection): ChatRoute {
  const options = chatChoices(models, choice.model);
  if (!options.available.includes(choice.chatSpeed))
    throw new Error('当前模型不支持所选速度，请在输入框旁重新选择。');
  const effort = choice.chatEffort === 'auto' ? options.defaultEffort : choice.chatEffort;
  if (!options.efforts.includes(effort))
    throw new Error('当前模型不支持所选推理强度，请在输入框旁重新选择。');
  const speed = choice.chatSpeed;
  if (extra(speed))
    return { model: options.id, tier: speed.slice(5), speedName: options.names.get(speed), effort };
  const tier = speed === 'fast' && !supportsTier(options.model, 'priority') ? 'fast' : tiers[speed];
  return { model: options.id, tier, effort };
}
