/** Vault-relative folder paths are accepted exactly as supplied, without cleanup. */
export function safeFolder(path: string): boolean {
  if (typeof path !== 'string') return false;
  if (path === '') return true;
  if (/[\\\u0000-\u001f\u007f-\u009f:*?"<>|]/u.test(path)) return false;
  if (/[\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(path)) return false;
  return path.split('/').every((part) => {
    if (!part || part !== part.trim() || part.startsWith('.') || part.endsWith('.')) return false;
    return !['node_modules', '__macosx', '$recycle.bin', 'system volume information'].includes(
      part.toLowerCase(),
    );
  });
}

/** Includes the root and the requested folder, in root-to-leaf order. */
export function folderLineage(path: string): string[] {
  if (!safeFolder(path)) return [];
  if (!path) return [''];
  const parts = path.split('/');
  return ['', ...parts.map((_, index) => parts.slice(0, index + 1).join('/'))];
}

export interface FolderNode {
  readonly path: string;
  readonly name: string;
  readonly parent: string | null;
  readonly children: readonly string[];
}

export type FolderIndex = ReadonlyMap<string, FolderNode>;

/** Never invent missing parent folders, even if a child path was supplied. */
export function buildFolderTree(paths: Iterable<string>): FolderIndex {
  const supplied = new Set([...paths].filter(safeFolder));
  supplied.add('');
  const children = new Map<string, string[]>();
  for (const path of supplied) {
    if (folderLineage(path).every((parent) => supplied.has(parent))) children.set(path, []);
  }
  for (const path of children.keys()) {
    if (!path) continue;
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    children.get(parent)!.push(path);
  }
  const tree = new Map<string, FolderNode>();
  for (const [path, nested] of children) {
    nested.sort(
      (a, b) =>
        a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' }) || a.localeCompare(b, 'zh-CN'),
    );
    tree.set(
      path,
      Object.freeze({
        path,
        name: path ? path.slice(path.lastIndexOf('/') + 1) : '库根目录',
        parent: path ? (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '') : null,
        children: Object.freeze(nested),
      }),
    );
  }
  return tree;
}

export interface FolderFilter {
  readonly searching: boolean;
  readonly visible: ReadonlySet<string>;
  readonly matches: ReadonlySet<string>;
  readonly expanded: ReadonlySet<string>;
}

/** Keep search matches in their actual hierarchy, including navigation-only ancestors. */
export function filterFolders(
  tree: FolderIndex,
  query: string,
  options: { rootLabel?: string; allowed?: (path: string) => boolean } = {},
): FolderFilter {
  const retained = new Set<string>(['']);
  for (const path of tree.keys()) {
    if (!options.allowed || options.allowed(path)) {
      for (const ancestor of folderLineage(path)) retained.add(ancestor);
    }
  }
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!tokens.length) {
    return { searching: false, visible: retained, matches: new Set(), expanded: new Set() };
  }
  const matches = new Set<string>();
  const visible = new Set<string>();
  const expanded = new Set<string>();
  for (const path of tree.keys()) {
    if (!retained.has(path)) continue;
    const text = (path || options.rootLabel || '库根目录').toLocaleLowerCase();
    if (!tokens.every((token) => text.includes(token))) continue;
    matches.add(path);
    const lineage = folderLineage(path);
    for (const ancestor of lineage) visible.add(ancestor);
    for (const ancestor of lineage.slice(0, -1)) expanded.add(ancestor);
  }
  return { searching: true, visible, matches, expanded };
}
