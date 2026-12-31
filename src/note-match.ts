export type MatchPaper = {
  title: string;
  alternateTitles?: string[];
  abstract?: string;
  text?: string;
  doi?: string;
  arxiv?: string;
  authors?: string[];
  year?: string;
  itemKey?: string;
  zoteroKey?: string;
  id?: string;
};
export type MatchNote = {
  path: string;
  basename: string;
  body: string;
  frontmatter?: Record<string, unknown>;
  /** Set only after the caller validates a ZotLit index entry against this file. */
  zotlit?: boolean;
};
export type NoteMatch = {
  score: number;
  strength: 'strong' | 'possible' | 'none';
  reasons: string[];
  excerpt: string;
  topic: number;
  /** The only evidence is an unnamed fragment. The caller can estimate how
   * common this phrase is across the whole vault before asking the user. */
  fragmentOnly?: string;
  collection?: boolean;
};

const STOP = new Set(
  (
    'a an and are as at be been being but by can could do does for from had has have how i in into is it its ' +
    'of on or our that the their them these they this to use used using was we were what when where which who ' +
    'why will with would you your about all also based between each et al new not paper papers research study ' +
    'approach approaches method methods model models learning results system systems framework analysis ' +
    '通过 一个 一种 我们 本文 论文 研究 方法 模型 结果 进行 基于 使用 提出 可以 以及 其中'
  ).split(/\s+/),
);
const HAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]/u;
const MAX_BODY = 2_000_000;
const MAX_PAPER_TEXT = 60_000;
const MAX_TERMS = 64;
const GENERIC_TITLE = new Set(
  'deep large language long context neural network graph artificial intelligence natural processing transformer attention retrieval augmented generation machine reinforcement representation efficient effective scalable robust review survey introduction tutorial overview'.split(
    ' ',
  ),
);

function canonical(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/<[^>\n]{0,512}>/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function stem(value: string): string {
  if (/^[a-z]{5,}$/.test(value)) {
    if (value.endsWith('ies')) return value.slice(0, -3) + 'y';
    if (value.endsWith('s') && !/(?:ss|us|is)$/.test(value)) return value.slice(0, -1);
  }
  return value;
}

/** A single pass, including Chinese bigrams, rather than one scan per paper word. */
function tokens(value: string, visit: (term: string, index: number) => void): void {
  const pattern = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+/gu;
  for (const match of value.matchAll(pattern)) {
    const word = match[0];
    if (HAN.test(word)) {
      let previous = '';
      let offset = match.index;
      for (const character of word) {
        if (previous && !STOP.has(previous + character))
          visit(previous + character, offset - previous.length);
        previous = character;
        offset += character.length;
      }
    } else if (word.length >= 3 && !/^\d+$/.test(word) && !STOP.has(word)) {
      const term = stem(word);
      if (!STOP.has(term)) visit(term, match.index);
    }
  }
}

function termSet(value: string): Set<string> {
  const result = new Set<string>();
  tokens(value, (term) => result.add(term));
  return result;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function doi(value: string): string | undefined {
  const found = /\b10\.\d{4,9}\/[^\s<>"\[\]{}]+/i.exec(decode(value.trim()))?.[0];
  if (!found) return;
  let result = found.toLowerCase().replace(/[.,;:'!?]+$/, '');
  // DOI suffixes may contain balanced parentheses; prose often adds one more.
  while (result.endsWith(')') && result.split(')').length > result.split('(').length)
    result = result.slice(0, -1);
  return result;
}

function arxiv(value: string): string | undefined {
  const cleaned = decode(value.trim())
    .replace(/^(?:https?:\/\/)?(?:www\.)?arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arxiv\s*:\s*/i, '')
    .replace(/\.pdf(?:[?#].*)?$/i, '');
  const found = /^(\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?(?:[\s.,;:)?#]|$)/i.exec(cleaned);
  return found?.[1].toLowerCase();
}

function zoteroKey(value: string): string | undefined {
  const found = /^([a-z0-9]{8})(?:g([1-9]\d{0,14}))?$/i.exec(value.trim());
  return found ? found[1].toUpperCase() + (found[2] ? 'g' + found[2] : '') : undefined;
}

type Link = { key: string; role: 'attachment' | 'item'; index: number };

function zoteroLink(value: string, index = 0): Link | undefined {
  try {
    const url = new URL(value.replace(/&amp;/g, '&'));
    if (url.protocol === 'obsidian:' && url.hostname === 'codex-reader' && !url.pathname.replace(/\//g, '')) {
      const keys = [...url.searchParams.getAll('snapshot'), ...url.searchParams.getAll('item')];
      const key = keys.length === 1 ? zoteroKey(keys[0]) : undefined;
      if (key) return { key, role: 'attachment', index };
    }
    if (url.protocol !== 'zotero:' || !['open-pdf', 'select'].includes(url.hostname)) return;
    const part = /^\/(?:library|groups\/([1-9]\d{0,14}))\/items\/([A-Z0-9]{8})\/?$/i.exec(url.pathname);
    if (!part) return;
    return {
      key: part[2].toUpperCase() + (part[1] ? 'g' + part[1] : ''),
      role: url.hostname === 'open-pdf' ? 'attachment' : 'item',
      index,
    };
  } catch {
    return;
  }
}

type Field = { key: string; value: string; index: number };
const FIELD = /^(?:[\p{L}_][\p{L}\p{N}_ -]{0,40})\s*:/u;

function values(value: unknown): string[] {
  if (typeof value === 'string') return [value.slice(0, 4096)];
  if (typeof value === 'number' && Number.isFinite(value)) return [String(value)];
  if (Array.isArray(value))
    return value.slice(0, 32).flatMap((part) => (typeof part === 'string' ? [part.slice(0, 4096)] : []));
  return [];
}

function fieldKey(value: string): string {
  return value.toLowerCase().replace(/[\s_-]/g, '');
}

function unquote(value: string): string {
  const text = value.trim().replace(/\s+#.*$/, '');
  return /^(?:"[\s\S]*"|'[\s\S]*')$/.test(text) ? text.slice(1, -1) : text;
}

/** Obsidian's parsed cache wins. This small fallback only reads known scalar/list fields. */
function fields(note: MatchNote, body: string): { entries: Field[]; start: number } {
  const result: Field[] = [];
  let start = 0;
  const lines = body.slice(0, 24_000).split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, '').trim() === '---') {
    const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
    if (end > 0) {
      let active = '';
      let index = lines[0].length + 1;
      for (const line of lines.slice(1, end)) {
        const match = /^([\w -]{1,40}):\s*(.*)$/.exec(line);
        if (match) {
          active = fieldKey(match[1]);
          const raw = match[2].trim();
          const parts = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1).split(/,\s*/) : [raw];
          for (const part of parts)
            if (part.trim()) result.push({ key: active, value: unquote(part), index });
        } else if (active && /^\s+-\s+/.test(line)) {
          result.push({ key: active, value: unquote(line.replace(/^\s+-\s+/, '')), index });
        } else if (line.trim()) active = '';
        index += line.length + 1;
      }
      // Find the actual end, so CRLF and a BOM do not shift the content slice.
      const ending = /\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/g.exec(body.slice(0, 24_000));
      start = ending ? ending.index + ending[0].length : index + lines[end].length + 1;
    }
  }
  for (const [key, value] of Object.entries(note.frontmatter ?? {})) {
    const normalized = fieldKey(key);
    for (let i = result.length - 1; i >= 0; i--) if (result[i].key === normalized) result.splice(i, 1);
    for (const part of values(value)) result.push({ key: normalized, value: part, index: 0 });
  }
  // A top-level DOI: line is a deliberate paper label; a bibliography bullet is not.
  let offset = start;
  let fence = '';
  const labelEnd = Math.min(start + 3000, start + referencesStart(body.slice(start)));
  for (const line of body.slice(start, labelEnd).split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (marker) fence = fence === marker ? '' : fence || marker;
    const match =
      /^(doi|arxiv(?:[_ -]?id)?|paper[_ -]?id|zotero[_ -]?key|item[_ -]?key|attachment[_ -]?key)\s*:\s*(\S.*)$/i.exec(
        line,
      );
    if (match && !fence) result.push({ key: fieldKey(match[1]), value: unquote(match[2]), index: offset });
    offset += line.length + 1;
  }
  return { entries: result, start };
}

type Title = { text: string; terms: Set<string>; distinctive: boolean; candidate: boolean; pattern: RegExp };

function phraseExpression(value: string): string {
  return value
    .split(' ')
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^\\p{L}\\p{N}]{1,40}');
}

function makeTitle(value: string): Title | undefined {
  const text = canonical(value.replace(/\.pdf$/i, '').slice(0, 800));
  if (
    text.length < 5 ||
    /^(?:\d{4} \d{4,5}(?:v\d+)?|[a-z0-9]{8,32}|untitled|document|未命名文献|未命名|pdf)$/.test(text)
  )
    return;
  const terms = termSet(text);
  if (!terms.size) return;
  const han = [...text].filter((character) => HAN.test(character)).length;
  const words = text.split(' ');
  const specific = [...terms].filter((term) => !GENERIC_TITLE.has(term)).length;
  const broadChinese = /(?:综述|概述|入门|研究进展|基础介绍)$/.test(text);
  const distinctive =
    (text.length >= 28 && words.length >= 4 && terms.size >= 3 && specific >= 2) ||
    (han >= 12 && terms.size >= 6 && !broadChinese);
  const candidate =
    distinctive ||
    (text.length >= 22 && words.length >= 3 && terms.size >= 2 && specific >= 2) ||
    (text.length >= 22 && words.length >= 4 && terms.size >= 2 && specific >= 1) ||
    (han >= 10 && terms.size >= 5 && !broadChinese);
  const boundary = '[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}]';
  return {
    text,
    terms,
    distinctive,
    candidate,
    pattern: new RegExp(
      (WORD.test(text[0]) ? `(?<!${boundary})` : '') +
        phraseExpression(text) +
        (WORD.test(text.at(-1)!) ? `(?!${boundary})` : ''),
      'iu',
    ),
  };
}

/** Only a substantial contiguous piece of a distinctive title can be a partial match. */
function titleFragments(title: Title): string[] {
  if (!title.distinctive) return [];
  const result = new Set<string>();
  const words = title.text.split(' ');
  if (words.length > 3)
    for (const size of [3, 4, 5, 6]) {
      for (let start = 0; start + size <= words.length; start++) {
        const value = words.slice(start, start + size).join(' ');
        const terms = termSet(value);
        const specific = [...terms].filter((term) => !GENERIC_TITLE.has(term)).length;
        if (
          value !== title.text &&
          value.length >= 26 &&
          terms.size >= 3 &&
          specific >= 2 &&
          terms.size / title.terms.size >= 0.4
        )
          result.add(value);
        if (result.size >= 8) return [...result];
      }
    }
  if (words.length === 1 && HAN.test(title.text)) {
    const characters = [...title.text];
    for (const start of [0, Math.floor((characters.length - 16) / 2), characters.length - 16]) {
      const value = characters.slice(Math.max(0, start), Math.max(0, start) + 16).join('');
      if (value !== title.text && value.length >= 16 && termSet(value).size / title.terms.size >= 0.55)
        result.add(value);
    }
  }
  return [...result];
}

function phrasePosition(value: string, phrase: string): number {
  let offset = 0;
  while (offset < value.length) {
    const index = value.indexOf(phrase, offset);
    if (index < 0) return -1;
    const end = index + phrase.length;
    if (
      (!index || !WORD.test(phrase[0]) || !WORD.test(value[index - 1])) &&
      (end === value.length || !WORD.test(phrase.at(-1)!) || !WORD.test(value[end]))
    )
      return index;
    offset = end;
  }
  return -1;
}

function abstractFrom(text: string): string {
  const start = /(?:^|\n)\s*(?:abstract|摘要)\s*[:：.—-]?\s*/i.exec(text.slice(0, 12_000));
  if (!start) return '';
  const value = text.slice(start.index + start[0].length, start.index + start[0].length + 4500);
  const end = /(?:\n|\s{2,})(?:\d[.\s]+)?(?:introduction|keywords|引言|关键词)\b/i.exec(value)?.index;
  return value.slice(0, end ?? value.length);
}

function anchors(value: string, limit: number): string[] {
  const text = canonical(value.slice(0, MAX_PAPER_TEXT));
  if (text.length < 90) return [];
  const result: string[] = [];
  const size = HAN.test(text) ? 36 : 80;
  const step = Math.max(size, Math.ceil(text.length / limit));
  for (let index = 0; index + size <= text.length && result.length < limit; index += step) {
    let start = index;
    // Do not make an English anchor start halfway through a word.
    if (start && WORD.test(text[start - 1])) {
      const space = text.indexOf(' ', start);
      if (space < 0 || space - start > 30) continue;
      start = space + 1;
    }
    const part = text.slice(start, start + size);
    if (part.length === size && termSet(part).size >= (HAN.test(part) ? 8 : 5)) result.push(part);
  }
  return [...new Set(result)];
}

function referencesStart(body: string): number {
  const found =
    /(?:^|\n)\s{0,3}(?:#{1,6}\s*)?(?:references|bibliography|works cited|参考文献|引用文献|文献列表)\s*[:：]?\s*(?:\r?\n|$)/i.exec(
      body,
    );
  return found ? found.index : body.length;
}

function lineAt(body: string, index: number): string {
  const start = body.lastIndexOf('\n', index - 1) + 1;
  const end = body.indexOf('\n', index);
  return body.slice(start, end < 0 ? body.length : end).slice(0, 1800);
}

function citationLine(value: string): boolean {
  return (
    /^\s*(?:[-*+]\s|\[[^\]\n]{1,40}\](?::|\s)|\d+[.)]\s|>)/.test(value) ||
    /\bet\s+al\.?\s*[,([]?\s*(?:19|20)\d{2}/i.test(value) ||
    (!/^\s*#/.test(value) && /[([](?:19|20)\d{2}[a-z]?[)\]]/.test(value))
  );
}

function inCode(body: string, index: number): boolean {
  let fence = '';
  for (const match of body.slice(0, Math.max(0, index)).matchAll(/^\s{0,3}(`{3,}|~{3,})/gm)) {
    const marker = match[1][0];
    fence = fence === marker ? '' : fence || marker;
  }
  return !!fence;
}

function secondaryContext(body: string, index: number): boolean {
  const stack: { level: number; secondary: boolean }[] = [];
  for (const match of body.slice(0, Math.max(0, index)).matchAll(/^\s{0,3}(#{1,6})\s+([^\n]+)$/gm)) {
    const level = match[1].length;
    while (stack.length && stack.at(-1)!.level >= level) stack.pop();
    stack.push({
      level,
      secondary:
        /\b(?:related work|related papers?|comparisons?|further reading|other papers?)\b|相关(?:工作|研究|论文|文献)|对比|比较|延伸阅读|其他论文/i.test(
          canonical(match[2]),
        ),
    });
  }
  if (stack.some((heading) => heading.secondary)) return true;
  const prefix = body.slice(Math.max(body.lastIndexOf('\n', index - 1) + 1, index - 220), index);
  return /\b(?:compare[ds]?|comparison|baseline|unlike|cites?|cited|see also)\b|相比|对比|比较|引用|提及|参见/i.test(
    prefix,
  );
}

function excerpt(body: string, index: number): string {
  const at = Math.max(0, index);
  let start = Math.max(0, at - 90);
  const newline = body.lastIndexOf('\n', at);
  if (newline >= start) start = newline + 1;
  const part = body
    .slice(start, start + 440)
    .replace(/<[^>]*>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\b(?:zotero|obsidian|file):[^\s<>"'()[\]{}]+/gi, '')
    .replace(/&(?:lt|gt);|[<>]/g, '')
    .replace(/&amp;/g, '&')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!part) return '';
  return (
    (start ? '…' : '') + part.slice(0, 240) + (part.length > 240 || start + 440 < body.length ? '…' : '')
  );
}

/** Prepare bounded paper queries once; the returned matcher has no accumulating state. */
export function makeMatcher(paper: MatchPaper): (note: MatchNote) => NoteMatch {
  const paperId = paper.id;
  const snapshot = paperId?.startsWith('snapshot:');
  const paperYear = paper.year;
  const paperText = (paper.text ?? '').slice(0, MAX_PAPER_TEXT);
  const abstract = (paper.abstract || abstractFrom(paperText)).slice(0, MAX_PAPER_TEXT);
  const rawTitles = [paper.title, ...(paper.alternateTitles ?? []).slice(0, 12)];
  const primary = canonical(paper.title);
  // Zotero's shortTitle can be a name such as "RoboDex 2.0". Only an
  // exact note name or alias merits review. Prose mentions do not count.
  const shortNames = new Set(
    rawTitles
      .slice(1)
      .map(canonical)
      .filter(
        (s) =>
          s.length >= 4 &&
          primary.startsWith(s + ' ') &&
          /\p{L}/u.test(s) &&
          (/\d/.test(s) || [...termSet(s)].some((term) => !GENERIC_TITLE.has(term))),
      ),
  );
  // A PDF filename can be only a hash. Its first text lines can still supply a title.
  if (!snapshot && !makeTitle(paper.title)?.distinctive && paperText) {
    const first = paperText
      .slice(0, 1600)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^(?:arxiv\b|\d{4}\.\d{4,5}|abstract\b|摘要)/i.test(line))
      .slice(0, 3);
    rawTitles.push(...first, first.slice(0, 2).join(' '));
  }
  const titles = rawTitles.map(makeTitle).filter((title): title is Title => !!title);
  const seenTitles = new Set<string>();
  const uniqueTitles = titles.filter((title) => !seenTitles.has(title.text) && !!seenTitles.add(title.text));
  const partialQueries = [...new Set(uniqueTitles.flatMap(titleFragments))]
    .slice(0, 24)
    .map((text) => ({ text, pattern: new RegExp(phraseExpression(text), 'iu') }));
  const expectedDoi =
    doi(paper.doi ?? '') ??
    (/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(paper.id ?? '')
      ? doi(paper.id!)
      : undefined);
  const expectedArxiv = arxiv(paper.arxiv ?? '') ?? arxiv(paper.id ?? '');
  const attachment =
    zoteroKey(paper.zoteroKey ?? '') ?? zoteroKey((paper.id ?? '').replace(/^(?:zotero|snapshot):/i, ''));
  const item = zoteroKey(paper.itemKey ?? '');
  const abstractAnchors = anchors(abstract, 12);
  const textAnchors = anchors(paperText.slice(0, 16_000), 8);
  const abstractQueries = abstractAnchors.map((text) => ({
    text,
    pattern: new RegExp(phraseExpression(text), 'iu'),
  }));
  const textQueries = textAnchors.map((text) => ({
    text,
    pattern: new RegExp(phraseExpression(text), 'iu'),
  }));
  const query = new Map<string, number>();
  for (const title of uniqueTitles)
    for (const term of title.terms) if (query.size < MAX_TERMS) query.set(term, 4);
  const addTerms = (value: string, weight: number, limit: number) => {
    const counts = new Map<string, number>();
    tokens(canonical(value), (term) => counts.set(term, (counts.get(term) ?? 0) + 1));
    let added = 0;
    for (const [term] of [...counts].sort((a, b) => b[1] - a[1])) {
      if (query.has(term)) continue;
      if (query.size >= MAX_TERMS || added >= limit) break;
      query.set(term, weight);
      added++;
    }
  };
  addTerms(abstract, 2, 22);
  addTerms(paperText, 1, 24);
  const authorTerms = (paper.authors ?? [])
    .slice(0, 16)
    .map((name) => canonical(name.slice(0, 240)).split(' ').at(-1) ?? '')
    .filter((name) => name.length >= 3 && !STOP.has(name));

  return (note) => {
    const body = note.body.slice(0, MAX_BODY);
    const metadata = fields(note, body);
    const mainStart = metadata.start;
    const refStart = referencesStart(body.slice(mainStart)) + mainStart;
    const main = body.slice(mainStart, Math.min(refStart, mainStart + 16_000));
    const normalized = body.normalize('NFKC').toLowerCase();
    const folded = canonical(normalized);
    let visible: string | undefined;
    const textPosition = (pattern: RegExp): number =>
      pattern.exec(body)?.index ??
      pattern.exec((visible ??= normalized.replace(/<[^>\n]{0,512}>/g, (tag) => ' '.repeat(tag.length))))
        ?.index ??
      -1;
    const top = canonical(body.slice(mainStart, mainStart + 3000));
    const basename = canonical(note.basename.replace(/\.md$/i, ''));
    const folder = canonical(note.path.slice(0, Math.max(0, note.path.lastIndexOf('/'))));
    const reasons: string[] = [];
    let evidenceAt = -1;
    let identity = false;
    let conflict = false;
    let slugMatch = false;
    const add = (reason: string, index = 0) => {
      if (!reasons.includes(reason)) reasons.push(reason);
      if (evidenceAt < 0) evidenceAt = index;
    };
    const compare = (
      found: string | undefined,
      expected: string | undefined,
      reason: string,
      index: number,
    ) => {
      if (!found || !expected) return;
      if (found === expected) {
        identity = true;
        add(reason, index);
      } else conflict = true;
    };
    const noteTitles = [basename];
    for (const field of metadata.entries) {
      const { key, value, index } = field;
      if (['title', 'papertitle', 'alias', 'aliases'].includes(key)) noteTitles.push(canonical(value));
      if (key === 'doi') compare(doi(value), expectedDoi, 'DOI 一致', index);
      if (['arxiv', 'arxivid', 'eprint'].includes(key))
        compare(arxiv(value), expectedArxiv, 'arXiv 编号一致', index);
      if (['zoteroitems', 'zotero', 'zoterouri', 'zoterourl', 'source', 'url'].includes(key)) {
        const link = zoteroLink(value);
        if (link) compare(link.key, link.role === 'item' ? item : attachment, 'Zotero 文献来源一致', index);
        else if (/doi\.org\//i.test(value)) compare(doi(value), expectedDoi, 'DOI 一致', index);
        else if (/arxiv\.org\//i.test(value)) compare(arxiv(value), expectedArxiv, 'arXiv 编号一致', index);
      }
      if (
        [
          'zoterokey',
          'zoteroitemkey',
          'itemkey',
          'attachmentkey',
          'zoteroattachmentkey',
          'zoteroattachment',
        ].includes(key)
      ) {
        const source = zoteroLink(value);
        const found = zoteroKey(value) ?? source?.key;
        if (key.includes('attachment') && source?.role === 'item') {
          if (attachment) conflict = true;
          continue;
        }
        const accepted = key.includes('attachment')
          ? [attachment]
          : key === 'itemkey' || key === 'zoteroitemkey'
            ? [item]
            : [item, attachment];
        if (found && accepted.some(Boolean)) {
          if (accepted.includes(found)) {
            identity = true;
            add('Zotero 编号一致', index);
          } else conflict = true;
        }
      }
      if (key === 'paperid') {
        if (doi(value)) compare(doi(value), expectedDoi, '论文编号一致', index);
        else if (arxiv(value)) compare(arxiv(value), expectedArxiv, 'arXiv 编号一致', index);
        else if (/^zotero:/i.test(value)) {
          const found = zoteroKey(value.replace(/^zotero:/i, ''));
          if (found && (attachment || item)) {
            if ([attachment, item].includes(found)) {
              identity = true;
              add('Zotero 编号一致', index);
            } else conflict = true;
          }
        } else if (paperId && value.trim() === paperId) {
          identity = true;
          add('论文编号一致', index);
        } else if (uniqueTitles.some((title) => title.text === canonical(value) && title.distinctive)) {
          slugMatch = true;
          add('论文标题编号一致', index);
        } else if (paperId && !/^(?:vault|external|zotero|doi|arxiv):/i.test(paperId)) {
          conflict = true;
        }
      }
    }

    let bestTitle: Title | undefined;
    let namedTitle = false;
    let bodyTitleAt = -1;
    let topic = 0;
    let topicAt = -1;
    const hits = new Set<string>();
    tokens(normalized, (term, index) => {
      if (query.has(term) && !hits.has(term)) {
        hits.add(term);
        topic += query.get(term)!;
        if (topicAt < 0) topicAt = index;
      }
    });
    for (const [value, weight] of [
      [basename, 3],
      [folder, 4],
    ] as const) {
      const found = termSet(value);
      for (const term of found) topic += (query.get(term) ?? 0) * weight;
    }
    for (const title of uniqueTitles) {
      if (!title.candidate) continue;
      const named = noteTitles.some((value) => value === title.text);
      const found = phrasePosition(folded, title.text);
      let position = -1;
      if (found >= 0) position = textPosition(title.pattern);
      if (named || position >= 0) {
        if (!bestTitle || (named && !namedTitle) || (title.distinctive && !bestTitle.distinctive)) {
          bestTitle = title;
          namedTitle = named;
          bodyTitleAt = position;
        }
      }
    }
    if (bestTitle) add(namedTitle ? '笔记标题或别名一致' : '正文含完整论文标题', Math.max(0, bodyTitleAt));
    const shortName = !bestTitle && noteTitles.some((t) => shortNames.has(t));
    if (shortName) add('笔记名称与 Zotero 短标题一致');
    let partialTitle = '';
    if (!bestTitle && !shortName)
      for (const fragment of partialQueries) {
        if (phrasePosition(folded, fragment.text) < 0) continue;
        const position = textPosition(fragment.pattern);
        if (position < 0) continue;
        partialTitle = fragment.text;
        add('正文含连续的独特标题片段', position);
        break;
      }
    const metadataNamedTitle = metadata.entries.some(
      (field) =>
        ['title', 'papertitle', 'alias', 'aliases'].includes(field.key) &&
        uniqueTitles.some((title) => title.candidate && title.text === canonical(field.value)),
    );
    const differentMetadataTitle = metadata.entries.some(
      (field) =>
        ['title', 'papertitle'].includes(field.key) &&
        canonical(field.value).length >= 5 &&
        !uniqueTitles.some((title) => title.text === canonical(field.value)),
    );
    const primaryHeading = /^\s{0,3}#(?!#)\s+(.+)$/m.exec(main)?.[1];
    const differentHeading =
      !!primaryHeading &&
      !!makeTitle(primaryHeading)?.candidate &&
      !uniqueTitles.some(
        (title) => title.candidate && phrasePosition(canonical(primaryHeading), title.text) >= 0,
      );
    const differentMainTitle = differentMetadataTitle || differentHeading;
    const secondaryTitle = bodyTitleAt >= 0 && secondaryContext(body, bodyTitleAt);

    let abstractHits = 0;
    let overlapAt = -1;
    for (const anchor of abstractQueries) {
      if (folded.includes(anchor.text)) {
        abstractHits++;
        if (overlapAt < 0) overlapAt = textPosition(anchor.pattern);
      }
    }
    let textHits = 0;
    if (abstractHits < 2)
      for (const anchor of textQueries)
        if (folded.includes(anchor.text)) {
          textHits++;
          if (overlapAt < 0) overlapAt = textPosition(anchor.pattern);
        }
    if (abstractHits) add('摘要文字重合', overlapAt >= 0 ? overlapAt : mainStart);
    else if (textHits >= 2) add('论文正文有多处重合', overlapAt >= 0 ? overlapAt : mainStart);

    const links: Link[] = [];
    for (const match of body.matchAll(/\b(?:zotero|obsidian):\/\/[^\s<>"'()[\]{}]{1,2048}/gi)) {
      const link = zoteroLink(match[0], match.index);
      if (link) links.push(link);
      if (links.length >= 256) break;
    }
    const mainIds = new Set<string>();
    let identifierMention = false;
    for (const match of body.matchAll(
      /\b(?:10\.\d{4,9}\/[^\s<>"\[\]{}]+|(?:arxiv\s*:\s*|arxiv\.org\/(?:abs|pdf)\/)(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?)(?![\p{L}\p{N}])/giu,
    )) {
      const foundDoi = doi(match[0]);
      const foundArxiv = foundDoi
        ? undefined
        : arxiv(match[0].replace(/^arxiv\.org\//i, 'https://arxiv.org/'));
      const found = foundDoi ?? foundArxiv;
      if (found && match.index < refStart && match.index < mainStart + 16_000) mainIds.add(found);
      if ((foundDoi && foundDoi === expectedDoi) || (foundArxiv && foundArxiv === expectedArxiv)) {
        identifierMention = true;
        add(foundDoi ? '正文含相同 DOI' : '正文含相同 arXiv 编号', match.index);
      }
    }
    for (const link of links)
      if (link.index < refStart && link.index < mainStart + 16_000) mainIds.add(link.key);
    const digestLabel =
      /(?:^|\b)(?:daily|weekly)\s*(?:digest|papers?|reading|notes?|review)|(?:paper|literature|reading|research)\s*(?:digest|roundup|list)|日报|周报|今日论文|论文速递|论文合集|文献汇总|阅读清单|文献清单/i.test(
        canonical(note.path + '\n' + body.slice(mainStart, mainStart + 350)),
      ) || /(?:^|\/)(?:daily|dailies|daily notes|journal|日记|每日)(?:\/|$)/i.test(note.path);
    const collectionLabel =
      /(?:^|\/)(?:\d+[_ -])?(?:daily|dailies|daily notes|to[ _-]*be[ _-]*read)(?:\/|\.md(?=\n|$))|论文推荐|待阅读清单/i.test(
        note.path + '\n' + body.slice(mainStart, mainStart + 350),
      );
    const headings = [...main.matchAll(/^\s{0,3}#{1,3}\s+(.{12,180})$/gm)].length;
    const firstHeading = /^\s{0,3}#{1,3}\s+(.+)$/m.exec(main);
    const ownFirstHeading =
      !!firstHeading &&
      bodyTitleAt >= mainStart + firstHeading.index &&
      bodyTitleAt < mainStart + firstHeading.index + firstHeading[0].length;
    const digest =
      collectionLabel ||
      (digestLabel &&
        (mainIds.size >= 2 || headings >= 3 || (main.match(/^\s*[-*+]\s/gm)?.length ?? 0) >= 3)) ||
      (!identity && !namedTitle && !ownFirstHeading && mainIds.size >= 3 && headings >= 3);
    const analysis =
      /(?:^|\n)\s{0,3}#{1,6}\s*(?:summary|analysis|notes|key (?:ideas|takeaways)|contributions?|limitations?|method|摘要|总结|解读|思考|方法|贡献|局限|实验|阅读笔记)(?![\p{L}\p{N}])|(?:这篇|该论文|本文|作者|实验表明|核心思想|我的理解)|\b(?:the (?:paper|authors)|we (?:find|observe)|key insight|my (?:notes|understanding)|limitations? of)\b/iu.test(
        main,
      );
    const prose = main
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:#|[-*+>]|\[\d+\])/.test(line) && !FIELD.test(line))
      .join(' ')
      .replace(/\b(?:https?|zotero|obsidian):\/\/\S+/g, '')
      .trim();
    const substantive = (analysis && canonical(prose).length >= 40) || canonical(prose).length >= 220;
    const bodyFocused =
      bodyTitleAt >= mainStart &&
      bodyTitleAt < Math.min(refStart, mainStart + 2600) &&
      !differentMainTitle &&
      !secondaryTitle &&
      !inCode(body, bodyTitleAt) &&
      !citationLine(lineAt(body, bodyTitleAt));
    const abstractSupport = abstractHits >= 2 || (abstractAnchors.length === 1 && abstractHits === 1);
    let linked = false;
    let linkMention = false;
    for (const link of links) {
      const expected = link.role === 'attachment' ? attachment : item;
      const line = lineAt(body, link.index);
      const sourceLabel = /^\s*(?:来源|原文|source|pdf|论文链接)\s*[:：·-]?/i.test(line);
      const focused =
        link.index < refStart &&
        (!differentMainTitle || metadataNamedTitle) &&
        !secondaryContext(body, link.index) &&
        !inCode(body, link.index) &&
        !citationLine(line) &&
        (sourceLabel ||
          (link.index < mainStart + 1800 &&
            (substantive || !!bestTitle || body.trim().split(/\r?\n/).length <= 3)));
      if (link.key === expected) {
        linkMention = true;
        if (focused) linked = true;
        add('论文来源链接一致', link.index);
      } else if (
        expected &&
        (focused ||
          (snapshot && link.role === 'attachment' && link.index < refStart && !inCode(body, link.index)))
      ) {
        // Two saved versions can share a parent item. A different attachment
        // takes precedence over a parent match, even after a title change.
        conflict = true;
      }
    }
    if (note.zotlit) {
      identity = true;
      add('ZotLit 已索引此笔记');
    }
    const authorMetadata = canonical(
      metadata.entries
        .filter((field) => ['author', 'authors', 'year', 'date'].includes(field.key))
        .map((field) => field.value)
        .join(' '),
    );
    const authorYear =
      authorTerms.some((term) => phrasePosition(top + ' ' + authorMetadata, term) >= 0) &&
      !!paperYear &&
      (top + ' ' + authorMetadata).includes(paperYear);
    const titleStrong =
      !!bestTitle &&
      bestTitle.distinctive &&
      (metadataNamedTitle || (!differentMainTitle && (namedTitle || bodyFocused))) &&
      (substantive || abstractSupport || slugMatch || authorYear);
    // A post can be titled after a paper it discusses. Require a matching
    // source for automatic binding; matching titles still merit user review.
    const strong =
      !conflict &&
      !digest &&
      (identity || linked || (!snapshot && (titleStrong || (slugMatch && substantive))));
    const otherEvidence =
      strong ||
      identity ||
      linked ||
      linkMention ||
      identifierMention ||
      slugMatch ||
      !!bestTitle ||
      shortName ||
      abstractHits > 0 ||
      textHits >= 2;
    const possible = otherEvidence || !!partialTitle;
    if (authorYear) {
      topic += 5;
      if (possible) add('作者和年份相符', topicAt);
    }
    if (conflict) reasons.unshift('存在不同的论文编号，需核对');
    if (digest && possible) reasons.unshift('汇总笔记，可能只是提及');
    if (!strong && bestTitle && !metadataNamedTitle && (differentMainTitle || secondaryTitle))
      add('正文可能仅引用该论文');
    if (bestTitle && bodyTitleAt >= refStart && !namedTitle) add('标题位于参考文献中');
    const strength = strong ? 'strong' : possible ? 'possible' : 'none';
    const evidenceScore =
      (identity ? 35 : linked ? 31 : 0) +
      (bestTitle ? (namedTitle ? 25 : 22) : shortName ? 21 : partialTitle ? 14 : 0) +
      Math.min(abstractHits * 4 + textHits * 2, 14) +
      (substantive ? 3 : 0);
    const score = Math.round(
      strong
        ? 75 + Math.min(24, evidenceScore / 3 + topic / 25)
        : possible
          ? Math.min(69, 30 + evidenceScore + Math.min(topic / 8, 8))
          : Math.min(24, topic / 6),
    );
    return {
      score,
      strength,
      ...(digest && possible ? { collection: true } : {}),
      ...(partialTitle &&
      !otherEvidence &&
      !authorYear &&
      !noteTitles.includes(partialTitle) &&
      canonical(primaryHeading ?? '') !== partialTitle
        ? { fragmentOnly: partialTitle }
        : {}),
      reasons: reasons.slice(0, 6),
      excerpt: excerpt(
        body.slice(mainStart),
        Math.max(0, (evidenceAt >= 0 ? evidenceAt : topicAt) - mainStart),
      ),
      topic: Math.round(topic * 10) / 10,
    };
  };
}
