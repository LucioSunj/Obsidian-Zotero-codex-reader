import type { App, TFile } from 'obsidian';

// Optional compatibility layer for ZotLit 2.2.x. The rest of the plugin must
// still work when ZotLit is disabled, loading its index or changes its API.
type ZotLit = {
  bridge: { runSync(effect: unknown): unknown };
  attachmentResolver: {
    resolve(absolutePath: string): unknown;
    lookup(indexedKey: string): unknown;
  };
  noteIndex?: { getNotesByItemKey(indexedKey: string): unknown };
};
type Attachment = {
  kind?: string;
  attachmentKey?: string;
  itemKey?: string | null;
  absolutePath?: string;
  openable?: boolean;
};

export function indexedKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z0-9]{8}(?:g[1-9]\d{0,14})?$/.test(value);
}

function services(app?: App) {
  return (app as (App & { plugins?: { plugins?: { zotlit?: { services?: ZotLit } } } }) | undefined)?.plugins
    ?.plugins?.zotlit?.services;
}

export function zotlitAttachment(app: App | undefined, path: string) {
  try {
    const z = services(app);
    if (!z) return;
    const match = z.bridge.runSync(z.attachmentResolver.resolve(path)) as Attachment;
    if (match?.kind !== 'resolved' || !indexedKey(match.attachmentKey)) return;
    return { key: match.attachmentKey, itemKey: indexedKey(match.itemKey) ? match.itemKey : undefined };
  } catch {
    return;
  }
}

export function zotlitPdfPath(app: App, key: string) {
  try {
    const z = services(app);
    if (!z || !indexedKey(key)) return;
    const result = z.bridge.runSync(z.attachmentResolver.lookup(key)) as Attachment;
    if (
      result?.kind === 'resolved' &&
      result.attachmentKey === key &&
      result.openable &&
      typeof result.absolutePath === 'string' &&
      /\.pdf$/i.test(result.absolutePath)
    )
      return result.absolutePath;
  } catch {
    return;
  }
}

// ZotLit indexes HTML attachments even though its own PDF viewer marks
// them as non-openable. Only the verified local snapshot reader uses this.
export function zotlitSnapshot(app: App, key: string) {
  if (!/^[A-Z0-9]{8}$/.test(key)) return;
  try {
    const z = services(app);
    if (!z) return;
    const attachment = z.bridge.runSync(z.attachmentResolver.lookup(key)) as Attachment;
    if (
      attachment?.kind === 'resolved' &&
      attachment.attachmentKey === key &&
      typeof attachment.absolutePath === 'string' &&
      /\.html?$/i.test(attachment.absolutePath) &&
      typeof attachment.itemKey === 'string' &&
      /^[A-Z0-9]{8}$/.test(attachment.itemKey)
    )
      return { path: attachment.absolutePath, itemKey: attachment.itemKey };
  } catch {
    return;
  }
}

export function zotlitNotes(app: App, itemKey?: string): TFile[] {
  try {
    const z = services(app);
    if (!z?.noteIndex || !indexedKey(itemKey)) return [];
    const items = z.bridge.runSync(z.noteIndex.getNotesByItemKey(itemKey));
    if (!Array.isArray(items)) return [];
    return items.filter((f) => f?.extension === 'md' && app.vault.getFileByPath(f.path) === f);
  } catch {
    return [];
  }
}
