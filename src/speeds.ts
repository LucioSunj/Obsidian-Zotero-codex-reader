export type Purpose = 'translation' | 'chat';
export type ModelInfo = {
  model: string;
  id?: string;
  displayName?: string;
  inputModalities?: string[];
  defaultReasoningEffort?: string;
  isDefault?: boolean;
  hidden?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  serviceTiers?: { id: string; name?: string; description?: string }[] | null;
  additionalSpeedTiers?: string[] | null;
};
export type Route = { model: string; tier: 'ultrafast' | 'priority' | null };

const INVALID_MODEL =
  '这个模型当前不在 Codex 套餐的可用模型列表里。请在输入框旁或插件设置中换用其他模型，或改回自动选择。';
const NO_MODELS = '没有可用的 Codex 套餐模型。请检查 ChatGPT 登录和模型列表。';
const SPECIAL_MODEL = /(?:^|[._-])(?:law|legal|research|cyber(?:security)?)(?:$|[._-])/i;
const SOL_OR_SANE = /(?:^|[._-])(?:sol|sane)(?:$|[._-])/i;
const LIGHT_MODEL = /(?:^|[._-])(?:luna|mini)(?:$|[._-])/i;

export function modelId(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name !== 'auto' &&
    /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,125}[A-Za-z0-9])?$/.test(name)
  );
}

export function catalog(models: ModelInfo[]): ModelInfo[] {
  const seen = new Set<string>();
  return models.filter((entry) => {
    if (
      !entry ||
      !modelId(entry.model) ||
      entry.hidden ||
      // The OpenAI picker can introduce new families. Only legacy entries
      // without the full picker metadata need the original GPT prefix.
      (!/^gpt-[A-Za-z0-9]/.test(entry.model) &&
        !(
          typeof entry.id === 'string' &&
          entry.id &&
          typeof entry.displayName === 'string' &&
          entry.displayName.trim()
        )) ||
      (Array.isArray(entry.inputModalities) && !entry.inputModalities.includes('text')) ||
      seen.has(entry.model)
    )
      return false;
    seen.add(entry.model);
    return true;
  });
}

export function supportsLow(model: ModelInfo): boolean {
  if (model.supportedReasoningEfforts == null) return true;
  return (
    Array.isArray(model.supportedReasoningEfforts) &&
    model.supportedReasoningEfforts.some((effort) => effort?.reasoningEffort === 'low')
  );
}

export function supportsTier(model: ModelInfo, tier: Exclude<Route['tier'], null>): boolean {
  // New catalogs are authoritative, even when they advertise no extra tiers.
  if (model.serviceTiers != null)
    return Array.isArray(model.serviceTiers) && model.serviceTiers.some((entry) => entry?.id === tier);
  const legacyTier = tier === 'priority' ? 'fast' : 'ultrafast';
  return Array.isArray(model.additionalSpeedTiers) && model.additionalSpeedTiers.includes(legacyTier);
}

function rank(model: ModelInfo, tier: Route['tier']): number {
  const name = model.model.toLowerCase();
  if (tier === 'ultrafast') {
    if (name === 'gpt-6.2-sol') return 0;
    if (SOL_OR_SANE.test(name)) return 1;
    return model.isDefault ? 2 : 3;
  }
  if (tier === 'priority') {
    if (name === 'gpt-6-luna') return 0;
    if (name === 'gpt-5.6-luna') return 1;
    if (name === 'gpt-6.2-sol') return 2;
    if (SOL_OR_SANE.test(name)) return 3;
    if (model.isDefault) return 4;
    return LIGHT_MODEL.test(name) ? 5 : 6;
  }
  // Older catalogs have no speed metadata; retain their lightweight preference.
  if (name === 'gpt-5.6-luna') return 0;
  if (name === 'gpt-6-luna') return 1;
  if (LIGHT_MODEL.test(name)) return 2;
  if (model.isDefault) return 3;
  if (name === 'gpt-6.2-sol') return 4;
  return SOL_OR_SANE.test(name) ? 5 : 6;
}

export function routes(models: ModelInfo[], purpose: Purpose, requested?: string): Route[] {
  const list = catalog(models);
  const explicit = requested && requested !== 'auto' ? list.find((m) => m.model === requested) : undefined;
  if (requested && requested !== 'auto' && !explicit) throw new Error(INVALID_MODEL);
  if (purpose === 'chat') {
    const ordinary = list.filter((model) => !SPECIAL_MODEL.test(model.model));
    const selected = explicit ?? ordinary.find((model) => model.isDefault) ?? ordinary[0];
    if (!selected) throw new Error(NO_MODELS);
    return [{ model: selected.model, tier: null }];
  }
  if (explicit && !supportsLow(explicit))
    throw new Error('这个模型不支持翻译需要的低推理强度。请更换翻译模型或改回自动选择。');
  const available = explicit
    ? [explicit]
    : list.filter((model) => !SPECIAL_MODEL.test(model.model) && supportsLow(model));
  if (!available.length)
    throw new Error('没有可用且支持低推理强度的 Codex 套餐翻译模型。请检查模型列表或修改翻译模型设置。');
  return (['ultrafast', 'priority', null] as const).flatMap((tier) =>
    available
      .filter((model) => tier === null || supportsTier(model, tier))
      .sort((a, b) => rank(a, tier) - rank(b, tier))
      .map((model) => ({ model: model.model, tier })),
  );
}

export function chooseModel(models: ModelInfo[], purpose: Purpose, requested?: string): string {
  return routes(models, purpose, requested)[0].model;
}

/** Folder selection always requires advertised high reasoning. Never reuse the translation route. */
export function placementModel(models: ModelInfo[]): string {
  const high = catalog(models).filter(
    (m) =>
      !SPECIAL_MODEL.test(m.model) &&
      Array.isArray(m.supportedReasoningEfforts) &&
      m.supportedReasoningEfforts.some((e) => e?.reasoningEffort === 'high'),
  );
  const selected =
    high.find((m) => m.model === 'gpt-6.3-astra') ??
    high.find((m) => m.isDefault && /astra/.test(m.model)) ??
    high.find((m) => /astra/.test(m.model)) ??
    high.find((m) => m.isDefault) ??
    high.find((m) => SOL_OR_SANE.test(m.model)) ??
    high[0];
  if (!selected) throw new Error('套餐中没有支持 High 推理的可用模型，请手动选择文件夹。');
  return selected.model;
}

export function labelRoute(route: Route): string {
  const speed = route.tier === 'ultrafast' ? 'Ultrafast' : route.tier === 'priority' ? 'Fast' : '标准';
  return `${route.model} · ${speed}`;
}
