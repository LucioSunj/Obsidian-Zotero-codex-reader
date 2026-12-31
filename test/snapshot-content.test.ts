import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractSnapshot } from '../src/snapshot-content';

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=';
const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

test('X 文章按顺序保留封面、段落、内联样式和去重的视频封面', () => {
  const result = extractSnapshot(
    '<main><article data-testid="tweet"><div>周边消息</div>' +
      '<article data-testid="twitterArticleReadView">' +
      '<div data-testid="tweetPhoto"><img alt="封面" src="' +
      png +
      '"></div>' +
      '<div data-testid="twitter-article-title">一场<span>试验</span></div>' +
      '<div role="group"><button>赞</button><a>999</a></div>' +
      '<div data-testid="twitterArticleRichTextView">' +
      '<div data-block="true"><span style="font-weight:bold">粗体</span>和' +
      '<div><a href="https://example.org/a?b=1&amp;c=2"><span style="font-style:italic">链接</span></a></div>。</div>' +
      '<h2 data-block="true">结果</h2>' +
      '<section data-block="true"><div data-testid="videoPlayer">' +
      '<video poster="' +
      gif +
      '" src="https://example.org/clip"></video>' +
      '<img src="' +
      gif +
      '"><button>播放</button><span>00:18</span></div></section>' +
      '<div data-block="true">最后一句。</div></div></article><aside>私信</aside></article></main>',
    { title: '网页标题' },
  );
  assert.equal(result.kind, 'article');
  assert.equal(result.title, '一场试验');
  assert.deepEqual(
    result.blocks.map((b) => b.kind),
    ['image', 'p', 'h2', 'image', 'p'],
  );
  assert.deepEqual(result.blocks[0], { kind: 'image', src: png, alt: '封面' });
  assert.equal(result.blocks[3]?.kind === 'image' && result.blocks[3].src, gif);
  assert.equal(result.blocks[3]?.kind === 'image' && result.blocks[3].video, true);
  const paragraph = result.blocks[1];
  assert.ok(paragraph?.kind === 'p' && paragraph.runs);
  assert.equal(paragraph.text, '粗体和链接。');
  assert.equal(paragraph.runs.map((run) => run.text).join(''), paragraph.text);
  assert.equal(paragraph.runs[0]?.bold, true);
  const link = paragraph.runs.find((run) => run.href);
  assert.equal(link?.href, 'https://example.org/a?b=1&c=2');
  assert.equal(link?.italic, true);
  assert.deepEqual(result.blocks[4], { kind: 'p', text: '最后一句。' });
});

test('推文按永久链接而非正文引用匹配，过滤回复、头像和引用卡片', () => {
  const result = extractSnapshot(
    '<article data-testid="tweet"><a href="/one/status/11"><time></time></a>' +
      '<div data-testid="tweetText"><a href="/two/status/22">引用</a></div></article>' +
      '<article data-testid="tweet"><div data-testid="User-Name"><a href="/two/status/22"><time></time></a></div>' +
      '<img src="' +
      png +
      '"><div data-testid="tweetText">正文<br>第二行' +
      '<img src="https://example.org/emoji" alt="🌿"></div>' +
      '<div data-testid="tweetPhoto"><img alt="照片" src="' +
      gif +
      '"></div>' +
      '<div data-testid="quoteTweet"><div data-testid="tweetText">卡片</div>' +
      '<div data-testid="tweetPhoto"><img src="' +
      png +
      '"></div></div><div role="link"><div data-testid="tweetText">内嵌引用</div>' +
      '<div data-testid="tweetPhoto"><img src="' +
      png +
      '"></div></div></article>' +
      '<article data-testid="tweet"><a href="/three/status/33"><time></time></a>' +
      '<div data-testid="tweetText">回复</div></article>',
    { url: 'https://twitter.com/two/status/22?s=20', title: '已保存推文' },
  );
  assert.deepEqual(result, {
    title: '已保存推文',
    kind: 'post',
    blocks: [
      { kind: 'p', text: '正文\n第二行🌿' },
      { kind: 'image', src: gif, alt: '照片' },
    ],
  });
});

test('离线重开时确认快照原帖，缺少标识或标识互相冲突时拒绝猜测', () => {
  const thread = [11, 22, 33]
    .map(
      (id) =>
        '<article data-testid="tweet"><a href="/user/status/' +
        id +
        '"><time></time></a>' +
        '<div data-testid="tweetText">Post ' +
        id +
        '</div></article>',
    )
    .join('');
  const url = 'https://x.com/user/status/22';
  const single = '<!--\n Page saved with SingleFile \n url: ' + url + '?s=10 \n saved date: today\n-->';
  const canonical = '<link rel="canonical" href="' + url + '">';
  for (const meta of [
    single,
    canonical,
    single + canonical,
    '<meta property="og:url" content="' + url + '">',
  ]) {
    const saved = extractSnapshot(meta + thread);
    assert.deepEqual(saved.blocks, [{ kind: 'p', text: 'Post 22' }]);
    assert.equal(saved.savedPost, url);
  }
  assert.throws(() => extractSnapshot(thread), /多条推文/);
  assert.throws(() => extractSnapshot(canonical.replace('x.com', 'example.org') + thread), /多条推文/);
  assert.throws(() => extractSnapshot(single + canonical.replace('22', '11') + thread), /不一致/);
  assert.deepEqual(extractSnapshot(single + thread, { url: url.replace('22', '33') }).blocks, [
    { kind: 'p', text: 'Post 33' },
  ]);
});

test('单独保存的富文本视图仅提取内容块，首张配图不重复', () => {
  const result = extractSnapshot(
    '<div data-testid="twitterArticleRichTextView"><span>推荐账号</span>' +
      '<div data-block="true">正文</div>' +
      '<section data-block="true"><div data-testid="tweetPhoto"><img src="' +
      png +
      '"></div></section>' +
      '<div data-block="true"><strong>收尾</strong></div><span>个人资料</span></div>',
  );
  assert.deepEqual(
    result.blocks.map((b) => (b.kind === 'image' ? b.src : b.text)),
    ['正文', png, '收尾'],
  );
});

test('推文和文章视图同属一帖时，正文优先于预览文字', () => {
  const result = extractSnapshot(
    '<article data-testid="tweet"><div data-testid="tweetText">预览</div>' +
      '<article data-testid="twitterArticleReadView"><h1>标题</h1>' +
      '<div data-testid="twitterArticleRichTextView"><p>文章正文</p></div></article></article>',
    { url: 'https://x.com/sample/status/4' },
  );
  assert.equal(result.kind, 'article');
  assert.equal(result.title, '标题');
  assert.deepEqual(result.blocks, [{ kind: 'p', text: '文章正文' }]);
});

test('普通文章保留语义段落，禁止脚本、样式、导航、隐藏内容和不安全链接', () => {
  const result = extractSnapshot(
    '<main><header>登录信息</header><article><header><h1>我的笔记</h1></header>' +
      '<p>首句<script>敏感字</script><img src="https://example.org/remote"><a href="javascript:alert(0)">甲</a>' +
      '<a href="/notes">乙</a><a href="file:///etc/hosts">丙</a>' +
      '<a href="data:text/html,hello">丁</a><a href="https://user:pw@example.org">戊</a></p>' +
      '<style>敏感字</style><svg><text>敏感字</text></svg><aside>敏感字</aside><nav>敏感字</nav>' +
      '<p hidden>敏感字</p><p aria-hidden="true">敏感字</p><div style="DISPLAY : none">敏感字</div>' +
      '<form>敏感字</form><div class="comments">敏感字</div><button>敏感字</button>' +
      '<h3>小节</h3><blockquote><p>引用</p></blockquote><ol><li>列表</li></ol>' +
      '<pre><code>if (n &lt; 1)\n  n++</code></pre><footer>敏感字</footer></article><p>敏感字</p></main>',
    { url: 'https://example.org/post' },
  );
  assert.equal(result.title, '我的笔记');
  assert.equal(result.kind, 'web');
  assert.deepEqual(
    result.blocks.map((b) => b.kind),
    ['p', 'h3', 'quote', 'li', 'code'],
  );
  assert.deepEqual(
    result.blocks.map((b) => b.kind !== 'image' && b.text),
    ['首句甲乙丙丁戊', '小节', '引用', '列表', 'if (n < 1)\n  n++'],
  );
  const first = result.blocks[0];
  assert.ok(first?.kind === 'p' && first.runs);
  assert.deepEqual(first.runs.map((run) => run.href).filter(Boolean), ['https://example.org/notes']);
  assert.equal(first.runs.map((run) => run.text).join(''), first.text);
});

test('仅保留真实内嵌位图，拒绝远程图片、SVG、伪装图片和损坏的 base64', () => {
  const sources = [
    'https://example.org/remote.png',
    'file:///Users/demo/avatar.jpg',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/png;base64,PHN2ZyBjbGFzcz0iYSIvPg==',
    png + '#fragment',
    png + '%',
    png,
  ];
  const result = extractSnapshot(
    '<main><p>正文</p>' + sources.map((src) => '<img src="' + src + '">').join('') + '</main>',
  );
  assert.deepEqual(
    result.blocks.map((b) => (b.kind === 'image' ? b.src : b.text)),
    ['正文', png],
  );
});

test('找不到指定推文或可读正文时，拒绝返回账号页面、回复或整页文本', () => {
  const options = { url: 'https://x.com/a/status/22' };
  for (const input of [
    '',
    'garbage',
    '<main>账号列表</main>',
    '<main><article data-testid="tweet"><a href="/a/status/23">永久链接</a><div data-testid="tweetText">回复</div></article></main>',
    '<main><article data-testid="twitterArticleReadView"><button>123</button></article></main>',
  ])
    assert.throws(() => extractSnapshot(input, options), /正文|快照|推文/);
  assert.throws(
    () => extractSnapshot('<main><aside>sidebar</aside><script>alert(0)</script></main>'),
    /正文|快照/,
  );
  assert.throws(() => extractSnapshot('<main>' + '<div>'.repeat(10000) + '任意文本'), /层|复杂/);
  assert.throws(() => extractSnapshot('x'.repeat(32 * 1024 * 1024 + 1)), /过大/);
});
