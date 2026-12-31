import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5';

type Element = DefaultTreeAdapterTypes.Element;
type Parent = DefaultTreeAdapterTypes.ParentNode;
type TextKind = 'p' | 'h2' | 'h3' | 'quote' | 'li' | 'code';
type Run = { text: string; bold?: boolean; italic?: boolean; href?: string; code?: boolean };
export type SnapshotBlock =
  | { kind: TextKind; text: string; runs?: Run[] }
  | { kind: 'image'; src: string; alt: string; video?: boolean };
export type SnapshotContent = {
  title: string;
  kind: 'article' | 'post' | 'web';
  blocks: SnapshotBlock[];
  savedPost?: string;
};
type Options = { title?: string; url?: string };

const noContent = '快照中没有可读正文，请在原网页加载完成后重新保存。';

function parseDocument(html: string) {
  if (typeof html !== 'string' || !html) throw new Error(noContent);
  if (html.length > 32 * 1024 * 1024) throw new Error('快照过大，无法安全读取。');

  // Abort during parsing, before deeply nested or very wide input fills memory.
  let depth = 0;
  let count = 0;
  return parse(html, {
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        if (++count > 150000) throw new Error('快照结构过于复杂，无法安全读取。');
        return defaultTreeAdapter.createElement(...args);
      },
      onItemPush() {
        if (++depth > 256) throw new Error('快照嵌套层数过多，无法安全读取。');
      },
      onItemPop() {
        depth--;
      },
    },
  });
}

const attr = (el: Element, key: string) => el.attrs.find((a) => a.name === key)?.value;
const testId = (el: Element) => attr(el, 'data-testid');
const ignored = new Set([
  'script',
  'style',
  'template',
  'noscript',
  'iframe',
  'object',
  'embed',
  'canvas',
  'svg',
  'math',
  'xmp',
  'plaintext',
  'nav',
  'aside',
  'footer',
  'menu',
  'dialog',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'audio',
]);
const ignoredIds = new Set([
  'sidebarColumn',
  'quoteTweet',
  'card.wrapper',
  'app-text-transition-container',
  'socialContext',
  'reply',
  'retweet',
  'like',
  'bookmark',
]);

function visible(el: Element): boolean {
  return (
    !ignored.has(el.tagName) &&
    !ignoredIds.has(testId(el) ?? '') &&
    attr(el, 'hidden') === undefined &&
    attr(el, 'aria-hidden') !== 'true' &&
    !/^(navigation|complementary|dialog|menu|button|toolbar|banner|contentinfo)$/i.test(
      attr(el, 'role') ?? '',
    ) &&
    !/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr(el, 'style') ?? '') &&
    !/(?:^|[\s_-])(?:sidebar|comments?|related|recommendations?|share|social|cookie|advertisement)(?:$|[\s_-])/i.test(
      (attr(el, 'class') ?? '') + ' ' + (attr(el, 'id') ?? ''),
    )
  );
}

function* descendants(root: Parent, stop?: (el: Element) => boolean): Generator<Element> {
  for (const child of root.childNodes) {
    if (!('tagName' in child) || !visible(child)) continue;
    yield child;
    if (!stop?.(child)) yield* descendants(child, stop);
  }
}

function textOf(el?: Element): string {
  if (!el) return '';
  return el.childNodes
    .map((n) => ('value' in n ? n.value : 'tagName' in n && visible(n) ? textOf(n) : ''))
    .join('');
}

function httpUrl(raw?: string, base?: string): URL | undefined {
  if (!raw || raw.length > 4096 || !raw.trim()) return;
  try {
    const url = new URL(raw, base);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url;
  } catch {
    /* Keep the link label even when the URL is invalid. */
  }
}

function isX(url?: URL) {
  return !!url && /(?:^|\.)(?:x|twitter)\.com$/i.test(url.hostname);
}
function statusId(url?: URL) {
  if (url && isX(url)) return /^\/(?:[^/]+|i\/web)\/status(?:es)?\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
}

// When reopening offline, ZotLit knows the file path but not the original URL.
// Only use status permalinks in the SingleFile header or document metadata.
function savedStatus(html: string, page: Element[]) {
  const header = /<!--\s*Page saved with SingleFile\s+url:\s*(https?:\/\/[^\s<>]+)/i.exec(
    html.slice(0, 8192),
  );
  const candidates = [header?.[1]];
  const head = page.find((el) => el.tagName === 'head');
  if (head)
    for (const el of descendants(head)) {
      if (el.tagName === 'link' && /(?:^|\s)canonical(?:\s|$)/i.test(attr(el, 'rel') ?? ''))
        candidates.push(attr(el, 'href'));
      if (el.tagName === 'meta' && attr(el, 'property')?.toLowerCase() === 'og:url')
        candidates.push(attr(el, 'content'));
    }
  let found: URL | undefined;
  for (const raw of candidates) {
    const candidate = httpUrl(raw);
    if (!candidate || !statusId(candidate)) continue;
    if (found && statusId(candidate) !== statusId(found))
      throw new Error('快照内的推文链接不一致，请打开 Zotero 后重试。');
    candidate.search = candidate.hash = '';
    found ??= candidate;
  }
  return found;
}

const isPost = (el: Element) =>
  testId(el) === 'tweet' || el.tagName === 'article' || attr(el, 'role') === 'article';
const isBody = (el: Element) =>
  ['tweetText', 'twitterArticleReadView', 'twitterArticleRichTextView'].includes(testId(el) ?? '');
// X can also mark a quoted post as a clickable card without a quoteTweet test id.
const isCard = (el: Element) => el.tagName === 'div' && attr(el, 'role') === 'link';
const isDataBlock = (el: Element) => attr(el, 'data-block') !== undefined;

function ownerOf(body: Element) {
  for (let p = body.parentNode; p && 'tagName' in p; p = p.parentNode) {
    if (isPost(p)) return p;
  }
  return body;
}

// The surrounding thread can contain earlier posts, replies and quoted statuses.
// The timestamp link belongs to the post. Links inside tweetText belong to its author.
function selectPost(bodies: Element[], url?: URL) {
  const posts = new Map<Element, Element>();
  for (const body of bodies) {
    const owner = ownerOf(body);
    if (!posts.has(owner) || testId(body) === 'twitterArticleReadView') posts.set(owner, body);
  }
  const target = statusId(url);
  if (!target && posts.size > 1) throw new Error('快照包含多条推文，无法确认原帖。请打开 Zotero 后重试。');
  for (const [owner, body] of posts) {
    if (!target) return { owner, body };
    let id: string | undefined;
    if (owner !== body) {
      for (const el of descendants(owner, (n) => isBody(n) || isPost(n) || isCard(n))) {
        if (el.tagName !== 'a') continue;
        const value = statusId(httpUrl(attr(el, 'href'), url?.href));
        if (!value) continue;
        id ??= value;
        if ([...descendants(el)].some((n) => n.tagName === 'time')) {
          id = value;
          break;
        }
      }
    }
    if (id === target || (!id && posts.size === 1)) return { owner, body };
  }
  throw new Error('快照中找不到指定推文的正文。');
}

function bitmap(src?: string) {
  if (!src) return;
  const prefix = /^data:image\/(png|jpeg|gif|webp);base64,/i.exec(src);
  if (!prefix) return;
  const data = src.slice(prefix[0].length);
  if (data.length < 16 || data.length % 4 || !/^[a-z0-9+/]+={0,2}$/i.test(data)) return;
  // An SVG can be mislabeled as a bitmap. Check the first bytes as well as the MIME type.
  const head = atob(data.slice(0, 16));
  switch (prefix[1]?.toLowerCase()) {
    case 'png':
      if (head.startsWith('\x89PNG\r\n\x1a\n')) return src;
      break;
    case 'jpeg':
      if (head.startsWith('\xff\xd8\xff')) return src;
      break;
    case 'gif':
      if (/^GIF8[79]a/.test(head)) return src;
      break;
    case 'webp':
      if (head.startsWith('RIFF') && head.endsWith('WEBP')) return src;
      break;
  }
}

function media(container: Element, blocks: SnapshotBlock[]) {
  const elements = [container, ...descendants(container)];
  const video = elements.find((el) => el.tagName === 'video');
  const images = elements.filter((el) => el.tagName === 'img');
  if (video || testId(container) === 'videoPlayer') {
    const src =
      (video && bitmap(attr(video, 'poster'))) || images.map((n) => bitmap(attr(n, 'src'))).find(Boolean);
    if (src) blocks.push({ kind: 'image', src, alt: '视频封面', video: true });
    return;
  }
  for (const img of images) {
    const src = bitmap(attr(img, 'src'));
    if (src) blocks.push({ kind: 'image', src, alt: attr(img, 'alt') ?? '' });
  }
}

function inlineStyle(el: Element, parent: Omit<Run, 'text'>, base?: string) {
  const style = { ...parent };
  const css = attr(el, 'style') ?? '';
  if (['strong', 'b'].includes(el.tagName) || /(?:^|;)\s*font-weight\s*:\s*(?:bold|[6-9]00)\b/i.test(css))
    style.bold = true;
  if (['em', 'i'].includes(el.tagName) || /(?:^|;)\s*font-style\s*:\s*italic\b/i.test(css))
    style.italic = true;
  if (el.tagName === 'code') style.code = true;
  if (el.tagName === 'a') {
    const url = httpUrl(attr(el, 'href'), base);
    if (url) style.href = url.href;
  }
  return style;
}

const kinds: Record<string, TextKind> = {
  h1: 'h2',
  h2: 'h2',
  h3: 'h3',
  h4: 'h3',
  h5: 'h3',
  h6: 'h3',
  blockquote: 'quote',
  li: 'li',
  pre: 'code',
};

function readBlocks(root: Element, blocks: SnapshotBlock[], base?: string, title?: Element) {
  let runs: Run[] = [];
  function flush(kind: TextKind) {
    const line = runs;
    runs = [];
    const start = line.findIndex((run) => run.text.trim().length > 0);
    if (start < 0) return;
    if (kind !== 'code') {
      line.splice(0, start);
      while (!line.at(-1)!.text.trim()) line.pop();
      line[0]!.text = line[0]!.text.trimStart();
      const last = line.at(-1)!;
      last.text = last.text.trimEnd();
    }
    const text = line.map((r) => r.text).join('');
    const formatted = line.some((r) => r.bold || r.italic || r.code || r.href);
    blocks.push(formatted ? { kind, text, runs: line } : { kind, text });
  }

  // X wraps inline links in divs. Only data-block boundaries separate these paragraphs.
  function visit(el: Element, kind: TextKind, style: Omit<Run, 'text'>, inline: boolean) {
    const tag = el.tagName;
    if (el === title || tag === 'header' || (el !== root && (isPost(el) || isBody(el)))) return;
    if (tag === 'br') {
      runs.push({ text: '\n' });
      return;
    }
    if (
      tag === 'img' ||
      tag === 'video' ||
      testId(el) === 'videoPlayer' ||
      testId(el) === 'tweetPhoto' ||
      (tag === 'section' && isDataBlock(el))
    ) {
      const alt = attr(el, 'alt') ?? '';
      if (
        tag === 'img' &&
        alt.length <= 16 &&
        /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(alt)
      ) {
        runs.push({ text: alt, ...style });
      } else {
        const pictures: SnapshotBlock[] = [];
        media(el, pictures);
        if (pictures.length) {
          flush(kind);
          for (const picture of pictures) blocks.push(picture);
        }
      }
      return;
    }
    const atomic = isDataBlock(el) || testId(el) === 'tweetText';
    const separate =
      !inline && (atomic || Object.hasOwn(kinds, tag) || /^(div|p|section|figure|figcaption|tr)$/.test(tag));
    if (separate) flush(kind);
    const current = Object.hasOwn(kinds, tag) ? kinds[tag]! : kind;
    const next = inlineStyle(el, style, base);
    for (const child of el.childNodes) {
      if ('value' in child) {
        const text =
          inline || atomic || current === 'code' ? child.value : child.value.replace(/[\t\r\n ]+/g, ' ');
        if (text) runs.push({ text, ...next });
      } else if ('tagName' in child && visible(child)) visit(child, current, next, inline || atomic);
    }
    if (separate) flush(current);
  }
  visit(root, 'p', {}, false);
  flush('p');
}

export function extractSnapshot(html: string, options: Options = {}): SnapshotContent {
  const doc = parseDocument(html);
  const page = [...descendants(doc, (el) => isBody(el) || isCard(el))];
  const blocks: SnapshotBlock[] = [];
  const bodies = page.filter(isBody);
  const supplied = httpUrl(options.url);
  const saved =
    bodies.length && (!supplied || (isX(supplied) && !statusId(supplied)))
      ? savedStatus(html, page)
      : undefined;
  const url = saved ?? supplied;
  let kind: SnapshotContent['kind'] = 'web';
  let title = '';
  if (bodies.length) {
    const post = selectPost(bodies, url);
    if (testId(post.body) === 'tweetText') {
      kind = 'post';
      readBlocks(post.body, blocks, url?.href);
      const isMedia = (n: Element) => testId(n) === 'tweetPhoto' || testId(n) === 'videoPlayer';
      if (post.owner !== post.body) {
        for (const el of descendants(post.owner, (n) => isBody(n) || isPost(n) || isCard(n) || isMedia(n))) {
          if (isMedia(el)) media(el, blocks);
        }
      }
    } else {
      kind = 'article';
      const parts =
        testId(post.body) === 'twitterArticleRichTextView'
          ? [post.body]
          : [...descendants(post.body, isBody)];
      const rich = parts.find((el) => testId(el) === 'twitterArticleRichTextView');
      if (!rich) throw new Error(noContent);
      const heading =
        parts.find((el) => testId(el) === 'twitter-article-title') ?? parts.find((el) => el.tagName === 'h1');
      title = textOf(heading);
      const cover = parts.slice(0, parts.indexOf(rich)).find((el) => testId(el) === 'tweetPhoto');
      if (cover) media(cover, blocks);
      const rows = [...descendants(rich, (n) => isDataBlock(n) || isPost(n) || isBody(n))].filter(
        isDataBlock,
      );
      for (const row of rows.length ? rows : [rich]) readBlocks(row, blocks, url?.href, heading);
    }
  } else {
    const article = page.find((el) => el.tagName === 'article');
    const main = article ?? page.find((el) => el.tagName === 'main' || attr(el, 'role') === 'main');
    if (!main || isX(url) || page.some((el) => testId(el) === 'tweet' || testId(el) === 'primaryColumn'))
      throw new Error(noContent);
    const heading = [...descendants(main)].find((el) => el.tagName === 'h1');
    title = textOf(heading) || textOf(page.find((el) => el.tagName === 'title'));
    readBlocks(main, blocks, url?.href, heading);
  }
  if (!blocks.some((block) => block.kind !== 'image')) throw new Error(noContent);
  title = title.trim() || options.title?.trim() || { article: 'X 文章', post: '推文', web: '网页快照' }[kind];
  return { kind, title, blocks, ...(saved ? { savedPost: saved.href } : {}) };
}
