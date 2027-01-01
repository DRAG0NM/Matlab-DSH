# DSH 插件的分发与被发现（官方机制）

> 依据：本机安装版 DSH 的官方文档 `docs/user/guide/plugin-market.zh.md`（`@deepseek-ai/dsh` 0.2.2-rc.5，Desktop 版，文档位于 `app.asar` 内）。
> 本文只记录官方文档确认的事实，不掺杂推测；推测会显式标注。

## 结论先说

**DSH 没有中心化应用商店，也没有"提交审核"入口。** 分发由两条正交的通道组成：

1. **包本身**发布到 npm（或可从 Git 提交安装）；
2. **索引文件（插件索引）** 由你放在任意静态主机上，用户把索引 URL 加进「发现」页。

所以"上架"的实际动作 = 发 npm + 写一份 `index.json` + 告诉用户加这个 URL。

## 一条硬前提：用户必须手动打开实验性组合包

官方文档明确：**DSH 不内置任何索引源**；且「发现」标签页来自实验性组合包**自定义插件索引**（`dsh-experimental-plugin-market-bundle`），默认关闭。

→ 所以推广文案的第一步永远是：**插件 → 实验性插件 → 打开「自定义插件索引」→ 发现 → 添加索引源**。

## 索引文件

- UTF-8 JSON，默认上限 128 MiB；
- 必须以 2xx 返回，**不经过重定向**；
- 托管：GitHub Pages、GitLab Pages、任意 https 对象存储皆可（纯静态）。

### 最小可用索引

```json
{
  "format": 1,
  "title": { "en": "dsh-matlab", "zh": "MATLAB 执行能力" },
  "plugins": [
    {
      "name": "@drag0nm/matlab-dsh",
      "title": { "en": "MATLAB Online", "zh": "MATLAB Online 执行器" },
      "description": { "en": "Run MATLAB in your own MATLAB Online session", "zh": "在你自己的 MATLAB Online 会话里执行 MATLAB" },
      "icon": "icons/matlab-dsh.svg",
      "author": "Drag0nM",
      "homepage": "https://github.com/DRAG0NM/Matlab-DSH#readme",
      "repository": { "url": "https://github.com/DRAG0NM/Matlab-DSH" },
      "versions": [
        {
          "version": "1.2.0",
          "publishTimestamp": 1798789491,
          "source": { "type": "npm" },
          "engines": { "dsh": ">=0.2.2-rc.5 <0.3.0 || >=0.3.0-rc.4 <0.4.0 || >=0.4.0-rc.2 <0.5.0" }
        }
      ]
    }
  ]
}
```

### 图标规则

- 内联：`data:` URL（SVG/PNG/JPEG/WebP，≤ **32 KiB**）；
- 独立文件：URL，**相对路径相对于索引 URL 解析**（`"icon": "icons/foo.svg"` + 索引放 `https://host/dsh/index.json` → 请求 `https://host/dsh/icons/foo.svg`）；
- 指向其他源的绝对 URL **必须 https**。

→ 仓库里放 `site/index.json` + `site/icons/`，GitHub Pages 直接就能服务。

### 版本来源

两种 `source`：

| 类型 | 写法 | 安装命令 |
|---|---|---|
| npm | `{"type":"npm","registry"?:url}` | `name@version` |
| Git | `{"type":"git","url":"https://…","commit":"<40位SHA>","path"?:dir}` | `git+<url>.git#<commit>&path:/<dir>` |

`engines.dsh` 写该版本可运行的 DSH 版本范围；省略则不限制。安装时 DSH 会再校验一次。

## 如何让更多人看到（官方给的杠杆）

搜索匹配**名称、作者、关键词，以及所有语言的标题/描述/分类/标签**，且容忍拼写错误。排序支持：

1. **`metadata.sortKeys`** —— 官方推荐两个统一口径的键：
   - `github_stars`：仓库 star 数
   - `npm_weekly_downloads`：npm `last-week` 窗口的下载量
   用的是这两个键时，必须在根级 `metadata.sortKeys` 声明，并在每个插件条目里填值。
2. **`publishTimestamp`** —— "发布时间"排序按每个插件最新版本时间。
3. **分类 / 标签** —— 卡片筛选用，索引里要声明 `metadata.categories` / `metadata.labels`。

另外：

- **推荐版本 = 与当前 DSH 兼容、且非预发布里的最高版本**。`engines.dsh` 写太窄会让你的插件在用户那里显示"无兼容版本"，直接失去 "安装" 按钮。**预发布版本（`-rc` / `-alpha`）不会被推荐**，发布时别把 alpha 当默认。
- **多语言 LocalizedText** 是加分项：`{"en": "...", "zh": "..."}`，对象必须含 `en`。中文用户搜得到，就多一半曝光。
- `homepage` / `repository` 会渲染成插件页里的链接，是转化路径。

## 参考生成器

DSH 源码仓库里有 `apps/plugin-market-generator`：输入一份纯文本清单（每行一个 npm 包名或 https Git URL），输出 `index.json` + `icons/`。它会：

- 对 npm 包：列出所有**未弃用、非 private、声明了 `dsh.bundle`** 的版本；
- 对 Git 仓库：抓默认分支的 bundle 与 `vX.Y.Z` / `X.Y.Z` / `<name>@X.Y.Z` 标签；
- 设置 `GITHUB_TOKEN` 时采集 star 数，并保持 npm 周下载量。

> 注意：这个生成器在**源码仓库**里，不在本机安装版中。我们要么用官方仓库跑它，要么自己写一个等价的构建脚本（后者更可控，可进 CI）。

## 对外的硬性要求（来自插件打包规范）

要从一个普通 npm 包变成市场里可安装的 DSH bundle，包本身必须：

- 声明 `dsh.bundle`（组合包 manifest），带 `cordis.patch.yml`；
- 提供本地化的 `meta.title` / `meta.description`（`locale/en.json`、`locale/zh.json`）；
- 提供原创或已授权的图标；
- 可选 `meta.detail` 指向 `docs/DETAIL.md`（**恰好一张特性图**，640×300 自包含 SVG，禁 `text`/`foreignObject`/脚本/动画，单图上限与本地校验脚本 `scripts/build-site.mjs` 对齐为 1 MiB）；
- `files` 数组要包含 `docs`、patch、图标等运行时与展示文件；
- `engines.dsh` 与实际 peer 依赖一致。

## 「官方目录」？

`plugin_bundles` 里标记 `official: true` 的条目是**随发行版提供**的目录，外部开发者无法提交进去（这是本机观察 + 文档未提供提交渠道的合理推断，非文档明文）。

→ 外部项目的现实目标是：**npm + 自建索引 + 让用户加索引 URL**。真正决定成败的是仓库成熟度和文档，而不是"上架"。

## 发布检查清单（我们的目标态）

- [x] npm 公开发布，`package.json` 非 private，声明 `dsh.bundle`
- [x] `engines.dsh` 覆盖 `0.2.2-rc.5`、`0.3.0-rc.4` 与 `0.4.0-rc.2`（`>=0.2.2-rc.5 <0.3.0 || >=0.3.0-rc.4 <0.4.0 || >=0.4.0-rc.2 <0.5.0`），避免 semver 预发布规则漏掉 `-rc` 版本并排除 `0.4.1-alpha.1`
- [x] `locale/en.json` + `locale/zh.json` 完整（title/description/detail）
- [x] 图标 SVG 原创、32 KiB 以内（当前 `icon.svg` 1171 B）
- [x] `docs/DETAIL.md` + `docs/preview.svg`（双语详情页）
- [x] `site/index.json` 由 CI 自动生成（使用 `source.type: "npm"`，版本与 `engines.dsh` 与 `package.json` 对齐，`publishTimestamp` 取提交时间）
- [x] `site/icons/` 与索引同目录，GitHub Pages 托管（工作流 `.github/workflows/pages.yml`）
- [x] README 首屏写清：这是什么、怎么装、有什么风险
- [ ] 声明 `github_stars` / `npm_weekly_downloads` 排序键并自动采集（需要仓库公开统计数据）

## 当前进度（2026-12-19）

已完成：BUNDLE 骨架、locale、图标、双语详情页（`docs/DETAIL*.md` + 640×300 `docs/preview.svg`）、
npm 公开发布（`@drag0nm/matlab-dsh`）、GitHub Pages 索引上线（`https://drag0nm.github.io/Matlab-DSH/index.json`），
以及 `scripts/build-site.mjs` 切换为 `source.type: "npm"`（发布新版本后由 Pages 自动更新索引）。

后续可选维护：
1. 若要启用 `github_stars` / `npm_weekly_downloads` 排序键，可在索引构建脚本中补充采集步骤。
2. `publishTimestamp` 目前取 git 提交时间，如需精确对齐 npm 发布时间可改为查询 registry 元数据。
