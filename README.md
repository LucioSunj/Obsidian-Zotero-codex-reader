# Codex Reader

在 Obsidian 里读 Zotero 论文和保存的推文，划选原文看翻译，边和 Codex 讨论边写 Markdown。点笔记里的来源链接，可以回到 PDF 对应页或网页快照对应段落。

**[下载 Codex Reader 1.8.0 安装包](https://github.com/LucioSunj/Obsidian-Zotero-codex-reader/releases/download/1.8.0/codex-reader-1.8.0.zip)** · [全部版本](https://github.com/LucioSunj/Obsidian-Zotero-codex-reader/releases) · [完整使用指南](docs/guide.md) · [MIT 许可证](LICENSE)

当前支持 **macOS 桌面版**。界面为简体中文。安装包已编译好，直接解压即可，不需要 Git、Node.js 或 OpenAI API Key。

[从零安装](#从零安装) · [跟着截图试一次](#跟着截图试一次) · [阅读保存的推文](#阅读保存的推文)

![左侧阅读论文，右上方的 Codex 根据选段总结结果，右下方的 Markdown 笔记显示结论和第 1 页来源链接](docs/images/reading-workspace.png)

左边读 PDF，右上角问 Codex，右下角直接写 Markdown。图里，Codex 把「成功率从 62% 提升至 84%」写进了《少样本机器人学习》。点笔记末尾的绿色链接就能回到第 1 页。

*截图来自 Obsidian 中运行的 Codex Reader 1.8.0。论文、数据、Zotero 条目和推文均为演示样例。译文和回答由 Codex 实际生成。*

## 从零安装

### 1. 准备 Obsidian 和 Codex

先安装 [Obsidian 桌面版](https://obsidian.md/download)，打开或新建一个仓库（Vault）。插件按仓库安装。只想读本地文件时，可以先跳过 Codex 登录。

要使用对话、翻译和智能归档，请准备有 Codex 使用权限的 ChatGPT 账号。在 Mac 的「终端」里运行以下命令。第一行适用于已安装 [Homebrew](https://brew.sh/) 的用户，也可以按 [Codex CLI 官方安装指南](https://developers.openai.com/codex/cli/) 安装后从第二行开始。

```sh
brew install --cask codex
codex --version
codex login
codex login status
```

在浏览器中选择 **使用 ChatGPT 登录**。最后一行应显示 `Logged in using ChatGPT`。如果已经这样登录过，可直接检查状态。插件支持 [ChatGPT 登录](https://developers.openai.com/codex/auth/)，不接受 API Key 登录。

### 2. 把插件放进仓库

1. 在 Obsidian 的 **设置 → 第三方插件** 中启用社区插件。如果看到受限模式，先了解[第三方插件权限](https://help.obsidian.md/community-plugins)，再选择开启。
2. [下载安装包](https://github.com/LucioSunj/Obsidian-Zotero-codex-reader/releases/download/1.8.0/codex-reader-1.8.0.zip)，解压得到 `codex-reader` 文件夹。GitHub 自动生成的 `Source code` 压缩包用于开发，需要先编译。
3. 在 Finder 打开仓库根目录。按 **⌘ Shift .** 显示隐藏文件，进入 `.obsidian/plugins/`。如缺少 `plugins`，就在 `.obsidian` 里创建它。使用自定义配置目录时，请将 `.obsidian` 换成对应目录名。
4. 将整个 `codex-reader` 文件夹放进去。确认文件结构如下，尤其注意不要多套一层同名文件夹。

```text
你的仓库/
└── .obsidian/
    └── plugins/
        └── codex-reader/
            ├── main.js
            ├── manifest.json
            └── styles.css
```

5. 重启 Obsidian，在 **设置 → 第三方插件 → 已安装插件** 中打开 **Codex Reader**。
6. 按 **⌘ P**，运行 **Codex Reader: 打开 Codex 侧栏**。点侧栏右上角 **… → 模型与设置 → 检查**，确认能看到套餐信息和可用模型。检查不会把笔记发送给模型。

> **第一次试用**　新建一篇临时笔记，写入「周五前整理访谈记录，下周一发初稿」。在侧栏输入「这篇笔记里有哪两个截止时间？」。确认回答正确，再点回答下方的 **写入笔记**，检查原文后是否追加了回答。

### 3. 接入 Zotero（按需）

| 你想做的事 | 还需要准备 |
| --- | --- |
| 阅读仓库里的 Markdown 和 PDF | 无需 Zotero |
| 在侧栏搜索个人文库，阅读已保存的推文、网页 | [Zotero 桌面版](https://www.zotero.org/download/) 和本机读取接口 |
| 在 Obsidian 打开 Zotero 管理的外部 PDF | 完成上一步，再安装 [ZotLit](https://zotlit.com/docs/install-zotlit) |

1. 打开 Zotero，在 **设置 → 高级** 中勾选允许本机其他应用与 Zotero 通信的选项。内置搜索通过 [Zotero 本机接口](https://www.zotero.org/support/dev/web_api/v3/local_api) 读取个人库，使用时请保持 Zotero 运行。
2. 要读外部 PDF，在 Obsidian 的 **设置 → 第三方插件 → 浏览** 中搜索 `ZotLit`，安装并启用。等它识别文库后，确认能在 ZotLit 文库视图打开一篇 PDF。基础阅读无需 PDF++ 或 ZotLit Companion。
3. 在 Zotero 中确认附件已下载。回到 Codex 侧栏点 **Zotero**，输入标题或作者并按回车。有多份附件时，选 **[PDF]** 或 **[网页快照]**。群组库 PDF 可从 [ZotLit 文库视图](https://zotlit.com/docs/how-to/open-pdf-in-obsidian) 打开。

<img src="docs/images/zotero.png" width="700" alt="在 Zotero 选择器中按作者搜索，结果包括论文、推文和网页，按回车打开所选条目">

上图按作者搜索了演示文库。试用时请换成自己文库里的标题或作者。想读推文，请先[保存网页快照](#阅读保存的推文)。

## 日常使用

### 跟着截图试一次

**1. 打开论文，选好笔记**

[下载截图里的单页 PDF](https://raw.githubusercontent.com/LucioSunj/Obsidian-Zotero-codex-reader/master/docs/Learning%20from%20Fewer%20Demonstrations.pdf)，把它放进仓库，在 Obsidian 里打开。这个例子无需 Zotero。按 **⌘ P** 运行 **打开 Codex 侧栏**，核对论文标题。默认参考当前页，也可切换为 **整篇论文**。

新建一篇名为「少样本机器人学习」的 Markdown 笔记。想和截图一致，可以先写上下面几行。回到 PDF，点 **关联笔记** 选中它。

```md
## 实验设置

- 任务　抓取桌上的杯子
- 对照　固定位置 vs. 改变位置和角度

## 结果
```

读自己的论文时，也可以直接点 **查找或新建**。插件会按来源、标题和正文查重，明确匹配时直接关联，不确定时请你选择。没找到时，会尝试用 High 推理选文件夹，也可手动选择。

**2. 划选原文，查看悬浮翻译**

在 **Results** 下划选以 `At a fixed budget` 开头的第一句。松开鼠标，译文就会出现在原文旁。点 **Add to Codex** 把原文带进聊天框。只想摘录时，点 **原文和译文写入笔记**。按 **Esc** 关闭浮窗。

<img src="docs/images/selection.png" width="620" alt="选中 Results 第一句后，PDF 上浮出中文译文、Add to Codex 和原文和译文写入笔记按钮">

**3. 让 Codex 只回答，或直接写入**

想先讨论，可以问「图 1 中的两条线分别代表什么？」想把结果直接存下来，输入下面这句，确认输入框上方显示 **回答将写入 少样本机器人学习**，再按 **Enter**。

```text
/写入 把这段结果整理成一句实验结论，保留数据。
```

<img src="docs/images/compose.png" width="500" alt="聊天框上方显示来自第 1 页的选段和目标笔记，输入框中填入了写入指令">

**4. 打开原笔记，继续写**

点 **记笔记**，就能在右下角直接编辑关联的 Markdown 文件。下图中「实验设置」是手写内容，「结果」下方是刚追加的回答和来源。自己写时，点 **插入第 1 页链接** 就能在光标处插入出处。

<img src="docs/images/saved-note.png" width="500" alt="关联笔记保留手写的实验设置，末尾新增成功率提升 22 个百分点的结论，以及可点回 PDF 的来源链接">

对话栏和笔记栏可以分别收起、展开。拖动分隔线可调整高度。要移动笔记，点笔记名旁的文件夹图标。

### 阅读保存的推文

在浏览器安装 [Zotero Connector](https://www.zotero.org/download/)，打开 X 长文或普通推文，等正文加载完整再保存带网页快照的条目。回到侧栏，点 **Zotero** 搜索标题，打开 **[网页快照]**。只有网址时，插件无法读取正文。

![左侧是保存的 X 长文和插图，右侧显示当前为第 1 段，可以梳理作者观点、解释当前段落或关联笔记](docs/images/snapshot.png)

点 **解释当前段落** 试试。快照默认参考正文，也可切换为 **当前段落**。记笔记时点 **插入第 N 段链接**，以后就能直接跳回那一段。阅读器支持本机 HTML 附件（最大 32 MiB），显示已保存的文字和内嵌图片。视频请点 **查看原文** 播放。

### 提问、查库和写入

| 在聊天框中输入 | 结果 |
| --- | --- |
| `用两句话解释这段话` | 只回复。需要时手动保存 |
| `/查找 长期记忆` | 在当前仓库检索相关 Markdown 笔记 |
| `/写入 把选段整理成三条中文笔记，保留英文术语` | 将本次回答追加到当前笔记或关联笔记末尾 |

发送前确认目标笔记和 **回答将写入** 提示。点提示旁的 **×** 可以取消本次自动写入。写错了可以执行 **撤销最近一次追加**。如果追加后正文又有变化，插件会停止撤销，便于你手动核对。

打开 **… → 模型与设置** 可以调整以下选项。

- **对话**　模型、速度和推理强度来自本机 Codex 返回的可用列表。聊天框下方也能切换。同一仓库的对话共用上次选择，重启后保留。需要时点 **刷新模型列表**。
- **划选与翻译**　翻译独立选择模型。「自动」优先尝试可用的 Ultrafast、Fast，最后使用标准速度。加速可能更快消耗套餐额度。
- **检索与笔记**　默认按需查库，可设为仅明确要求时检索或关闭。可在 **不参与检索** 中逐行填写要排除的路径。
- **论文与阅读笔记**　如果希望每次创建或关联前都先核对，选择 **关联和新建前都确认**。[完整指南](docs/guide.md) 还列出了归档目录规则、长度限制和快捷键。

## 数据和额度

- **PDF 和网页快照的划选自动翻译默认开启**。即使关闭了侧栏，选中文字也可能发起翻译。处理私密文件前可在设置里关闭。笔记自动翻译默认关闭。
- 读取附件、手写笔记、复制来源和本机查重不调用模型。提问、翻译和智能选目录需要联网。聊天可能发送当前文档正文或节选、选段、关联笔记、近期对话和最多 5 条查库节选。自动归档可能发送候选目录名和相邻笔记的标题、片段。排除检索的笔记在主动打开或关联后仍可能成为上下文。
- 插件检查 ChatGPT 登录和 Codex 返回的套餐状态。无法确认可用额度时停止发送，不会切换到 API Key 或自动购买积分。实际用量及账号已有积分如何结算由服务端决定，插件无法为账号设置硬性消费上限。
- 偏好和文献关联保存在 `.obsidian/plugins/codex-reader/data.json`。插件内的聊天草稿、对话和译文缓存仅保留在内存中。重启或重载前请把要保留的回答写进笔记。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 已安装列表里没有 Codex Reader | 核对仓库、第三方插件开关、目录层级和三个文件名。确认下载了编译好的 ZIP，重启 Obsidian |
| 终端能用 Codex，插件却找不到 | 用 `command -v codex` 查看位置。插件检查 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin` 等固定位置，不读取终端的自定义 PATH。可按第一步用 Homebrew 安装 |
| 无法确认套餐或模型 | 执行 `codex login status`，确认是 ChatGPT 登录。更新 Codex CLI，重启 Obsidian 并再次点 **检查** |
| 搜不到文献或 PDF 打不开 | 检查 Zotero 是否运行、本机接口是否开启、附件是否已下载。外部 PDF 再检查 ZotLit 是否已启用并读到文库 |
| 选中文字没有翻译 | 检查语言开关和可用额度。扫描件需要先做 OCR。单次翻译最多 6,000 字 |
| 新仓库无法自动归档 | 先在仓库创建主题文件夹，例如 `阅读笔记/方法`，或在弹窗中手动选位置 |

## 升级或卸载

升级前保存需要的回答并停用插件。下载[新版本](https://github.com/LucioSunj/Obsidian-Zotero-codex-reader/releases/latest)，只替换 `main.js`、`manifest.json` 和 `styles.css`，**保留原来的 `data.json`**，重新启用。卸载前可单独备份 `data.json`。已写入的 Markdown 笔记保留在仓库里。

## 从源码构建

开发需要 Git、Node.js 22 或更新版本和 npm。

```sh
git clone https://github.com/LucioSunj/Obsidian-Zotero-codex-reader.git
cd Obsidian-Zotero-codex-reader
npm ci
npm run format:check
npm run check
npm test
npm run build
```

将 `dist/` 内的三个文件复制到仓库的 `.obsidian/plugins/codex-reader/` 下。测试使用模拟数据，无需登录 Codex 或打开个人文库。

`manifest.json` 声明的 Obsidian 最低版本是 1.14.4。ZotLit 有[独立的应用和安装程序版本要求](https://zotlit.com/docs/install-zotlit)。1.8.0 已在 macOS、Obsidian 1.16.2、ZotLit 2.2.4、Zotero 10.0.10、Codex CLI 0.180.0 的组合下验证。尚未验证 Windows 和 Linux，移动端不支持。

## 许可证

本项目由 [LucioSunj](https://github.com/LucioSunj) 以 [MIT 许可证](LICENSE) 发布。构建产物保留了随插件分发的 parse5 和 entities 的许可声明。项目独立于 Obsidian、Zotero、ZotLit 和 OpenAI。
