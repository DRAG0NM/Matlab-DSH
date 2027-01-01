# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
并使用 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.2.0] - 2027-01-01

### 变更
- **DSH 0.4.0-rc.2 适配与多版本兼容**：`devDependencies` 升至 `@deepseek-ai/dsh-*@0.4.0-rc.2`、`@deepseek-ai/cordis@4.3.0`、`@deepseek-ai/schemastery@3.21.0`；`engines.dsh` 与 `peerDependencies.@deepseek-ai/dsh-tools` 扩展为 `>=0.2.2-rc.5 <0.3.0 || >=0.3.0-rc.4 <0.4.0 || >=0.4.0-rc.2 <0.5.0`，在保留 `0.2.2-rc.5` 与 `0.3.0-rc.4` 兼容的同时支持 `0.4.0-rc.2` 稳定预发布并排除 `0.4.1-alpha.1`；`dependencies.@deepseek-ai/schemastery` 保持 `^3.19.0`
- **TypeScript 配置**：`tsconfig.json` 启用 `skipLibCheck: true`，规避上游 `@deepseek-ai/dsh-llm@0.4.0-rc.2` 声明文件重复导出 `MessageSourceMap` 导致的 `TS2308` 编译失败
- **文档与索引同步**：整合社区 PR #2（`LOBOFE:compat-dsh-04-rc2`）的兼容性声明与取消修复，刷新 `site/index.json`（修复 PR #2 的 CI 一致性校验失败），并同步更新 `README*.md`、`docs/PUBLISHING.md`、`docs/DESIGN.md`、`THIRD_PARTY_NOTICES.md`

### 修复
- **取消后停止附加图窗与工具取消分类**：合并 PR #2 的 `attachImages` / `matlab_screenshot` `AbortSignal` 逐图中断与文件读取取消逻辑；同时在 `src/plugin.ts` 为全部 7 个工具补充 `rethrowToolError`，在 `signal` 已取消时原样透传 `AbortError` / `signal.reason`，使 `dsh-tools@0.4.0-rc.2` 能正确识别为 `ABORTED`
- **集成回归测试**：新增基于真实 `@deepseek-ai/cordis@4.3.0` + `@deepseek-ai/dsh-tools@0.4.0-rc.2` `ToolsService` 的插件激活、工具注册与取消分类测试

## [1.1.0] - 2026-12-19

### 变更
- **DSH 0.3.0-rc.4 适配**：`devDependencies` 升至 `@deepseek-ai/dsh-*@0.3.0-rc.4`、`@deepseek-ai/cordis@4.2.1`、`@deepseek-ai/schemastery@3.20.1`；`engines.dsh` 与 `peerDependencies.@deepseek-ai/dsh-tools` 设为 `>=0.2.2-rc.5 <0.3.0 || >=0.3.0-rc.4 <0.4.0`（修复 semver 预发布规则排除 `0.3.0-rc.4` 的问题，同时保留对 `0.2.2-rc.5` 的兼容），`@deepseek-ai/cordis` peer 放宽至 `>=4.1.0 <5.0.0`，`@deepseek-ai/schemastery` 运行时依赖设为 `^3.19.0`
- **插件索引切换 npm 源**：`scripts/build-site.mjs` 与 `site/index.json` 改用 `source.type: "npm"`（不再依赖 40 位 git commit），补齐 `octave` / `local` labels；CI 打包校验补入 `CHANGELOG.md` 与 `THIRD_PARTY_NOTICES.md`
- **文档与口径同步**：更新 `README*.md`、`docs/PUBLISHING.md`、`docs/DETAIL*.md`、`docs/LOCAL-SETUP.md`、`docs/DESIGN.md`、`THIRD_PARTY_NOTICES.md`

### 修复与优化
- **超时校验与一致性**：`src/plugin.ts` 新增 `resolveTimeoutMs`，拒绝 `0` / 负数 / `NaN` / `Infinity`；`matlab_read_file` 默认超时改为继承插件配置的 `cfg.timeoutSeconds`（保留 30s 下限）；`parseArgs` 的 `--timeout` 同步校验有限正数
- **多标签页选择**：`pickPage` 在存在 URL 命中 `match` 的非 Home 标签页时优先从命中子集挑选，避免被无关页面抢占
- **回读防覆盖**：`readRemoteFile` 通过 `open(..., 'wx')` 与随机后缀重试避免同目录同 basename 覆盖已有产物
- **取消后远端清理**：`readRemoteFile`、`captureHighResFigures`、`cleanupUploadAliases` 在主 `signal` 已取消时改用独立短超时 signal（8s / 10s）做 best-effort 清理，减少 MATLAB Drive 临时文件残留
- **下载稳定性**：`downloadRemoteFile` 要求新增文件大小在连续两次轮询间稳定，并在多候选时优先匹配目标文件名
- **本地工作目录引用计数**：`local.ts` 为 `workDir` 增加轻量引用计数与延迟清理队列，避免并发 `readLocalFile` / `captureLocalFigures` 与新运行提交竞态

## [1.0.1] - 2026-12-12

### 修复
- **本地并发与转义**：`withWorkspaceLock` 的取消等待者不再提前释放锁；`lastLocalRun` 补齐串行队列与安全目录切换；`buildDriverScript` 修复脚本路径在两层 MATLAB 字符串里的单引号转义
- **Online / CDP 稳定性**：移除 `readRemoteFile` 在浏览器上下文里无效的 `eval('clc')`；`collectRead` 遇到非上下文异常不再静默吞错，且不再突破总超时预算；补齐 `Runtime.executionContextDestroyed` 事件处理与 `refreshOnlineIdeContext` 先 `Runtime.disable` 再重拉上下文；`setFileInput` 用 `try/finally` 关闭文件选择器拦截并防止孤儿拒绝
- **执行与文档**：`--cd` 改用分段拼接的唯一哨兵，避免命令回显自匹配；`cwd` 搭配 ASCII 伴随文件时同步复制到运行目录；清理 `docs/LOCAL-SETUP.md` 与 `CHANGELOG.md` 的过时发布口径

## [1.0.0] - 2026-12-09

### 新增
- **本地后端（v0.4）**：`backend: 'auto' | 'online' | 'local'` 与 `LocalMatlabBackend`
  （`matlab -batch` / `octave-cli --eval`），引擎发现覆盖 PATH 与平台常见目录（版本取新）、
  `local-unavailable` 错误码、本地图窗导出、`matlab_workspace` 的 `.mat` 原子快照，
  以及 `docs/LOCAL-SETUP.md` 与官方 `matlab-mcp-server` 的配置衔接说明
- **7 个工具**：新增 `matlab_check_code`（`checkcode` 结构化诊断）与 `matlab_workspace`
  （变量元数据，从不返回矩阵内容）；`matlab_run` / `matlab_upload_and_run` 支持
  `persistWorkspace`
- **在线执行提速**：`Input.insertText` 快路径（403 字符命令约 5 ms 上屏）、helper 版本门禁与
  进程内复用（热运行约 2.1–2.6 s）、回读默认 480 B / 0.08 s（8 KB 约 2 s，≈4 KB/s）
- **`highRes` 报告图**：`exportgraphics` 72–600 dpi（300 dpi 实测约 1965×1575、约 91 KB）
- **非 ASCII 路径透明中转**：上传走临时 ASCII 别名再恢复原名；回读路径编码为纯 ASCII
  的 MATLAB 表达式，中文文件名可正常上传/运行/回读
- **`cleanupTempScripts`（默认开）**：运行结束后清理一次性 `dsh_code_*.m` /
  `dsh_readfile_*.m`，保留 `.log`，绝不删除用户自己的 `.m`；失败路径也会清理
- **文档**：新增英文主 `README.md` 与 `README.zh-CN.md`、`THIRD_PARTY_NOTICES.md`；
  `docs/FINDINGS.md` 增补 Wave 0–3 真机结论，`docs/DESIGN.md` 补 7 工具与工作区/中继/高清设计

### 修复
- `typeAndVerify` 对 Dojo textarea **尾随换行**的校验（先剥离 `\r?\n` 再比对），
  不再把所有命令误判为“未落键”
- MATLAB **禁止 `_` 开头的标识符**：生成的临时变量统一改为 `dshv_*` / `dshl_internal_*`
- **helper 遮蔽**：固定使用 `/MATLAB Drive/dsh_run.m` + 版本标记 `wave3-p3`，
  避免旧副本（如 `/MATLAB Drive/hw3/dsh_run.m`）抢先被 `which` 命中
- **小窗口省略标记**：把「已省略前面 N 字符」并入落盘提示行（紧邻结束哨兵），
  窗口再小也不会把提示顶出滚动区
- `matlab_check_code` 单条告警的 `jsonencode` 退化（1×1 struct 被编码为对象而非数组）
- `highRes` 回读：`exportgraphics` 产物在 MATLAB Drive 上可能 `fread` 返回 EOF，
  改为先写 stage 文件、`copyfile` 副本回读并删除中转原件
- `matlab_workspace` / `matlab_check_code` 对 base 工作区的 `ans` / `i` / `p` / `r` 污染
  （写文件与 `addpath` 的返回值全部接住并 `clear`）
- `readRemoteFile` 的 helper 清理移入 `finally`，重试耗尽也会删除

### 变更
- **视觉资产**：`icon.svg` 与 `docs/preview.svg` 更新为工程控制与示波器风（纯几何 SVG）
- `package.json` 升至 `1.0.0`（作用域包 `@drag0nm/matlab-dsh`，设置 `publishConfig.access: "public"` 与收窄 `files` 白名单），`files` 增加 `README.zh-CN.md`、`THIRD_PARTY_NOTICES.md`、`CHANGELOG.md`、`SECURITY.md` 与 `docs/images/`，并刷新 `site/index.json`

### 计划中
- 真实本地 MATLAB / GNU Octave 的实机回归（当前仅有单测与假引擎集成测试）

## [1.0.0-alpha.0] - 2026-12-03

### 新增
- **插件详情页**：`docs/DETAIL.md` + `docs/DETAIL.zh.md`（各一张特性图）与
  `docs/preview.svg`（640×300 自包含、无文字/脚本/动画，亮暗主题都可读）；
  `locale/en.json` 与 `locale/zh.json` 声明 `meta.detail`
- **自定义插件索引**：`scripts/build-site.mjs` 由 `package.json` + locale + 当前 git 提交
  生成 `site/index.json` 与 `site/icons/`（Git source + 40 位 commit + engines），
  `--check` 校验索引与版本/引擎一致、详情页与预览图符合打包规范
- **GitHub Pages 工作流**：推送 main 时生成索引并部署 `site/`
- CI 增加「详情页/预览图/索引一致性」校验，打包清单校验补上详情页与预览图

### 变更
- 版本 `1.0.0-alpha.0`；README 首页加预览图与详情页入口
- `docs/PUBLISHING.md` 记录当前发布进度（npm 发布仍需人工执行）

### 待办（发布）
- `npm publish` 需要维护者 npm 凭据，尚未执行（alpha 阶段尚为 `private: true`，`1.0.0` 已放开 `public` 发布）
- GitHub Pages 需在仓库设置里把 Source 设为 GitHub Actions

## [0.4.1-alpha.0] - 2026-12-03

### 修复
- **首次调用偶发失败**：刚打开/刚重连 IDE 时命令行结构已出现，但文件上传控件
  `#fileupload` 还要晚几秒挂载，上传会报 `file input selector did not resolve`。
  现在执行前等 IDE 真正就绪（结构轮询，默认 10s）、上传前等上传控件就绪（默认 6s），
  超时才返回可行动错误
- `waitForIdeReady` / `isIdeReady` 提取为可测试的会话工具函数，新增轮询与超时单测

### 已验证
- 单测 89 项通过；实机 `matlab_run` 正常；回读不存在的文件仍返回正确的 `read-failed`
- 说明：该修复针对的是实测中出现过一次的冷启动竞态，正常热会话行为不变

## [0.4.0-alpha.0] - 2026-12-03

### 新增
- **`matlab_upload_and_run` 工具**：把本地 `.m` 脚本与配套数据文件一起上传到
  MATLAB Online 并运行。脚本在**上传目录**里执行（运行期间临时切换、结束自动恢复
  pwd），所以脚本里的相对路径能读到同批上传的数据文件；返回命令行输出
- `matlab/dsh_run.m` 增加可选 `runDir` 参数（隔离工作区 + 临时 cd + finally 恢复）
- 上传模式的命令自带「递归检索最新副本 + miss 标记 + 结束哨兵」，脚本没上传成功时
  快速失败并提示刷新页面，不再干等超时

### 变更
- `matlab_screenshot` 更稳：图窗渲染表面缺失（页面长时间不可见时创建图窗会出现
  canvas 未初始化的客户端故障）时，先尝试点标签页激活重绘，仍失败则明确提示
  「刷新页面（会话与图窗不会丢失）」，不再只报一句 canvas 为空

### 已验证
- 实机：上传 `demo_main.m` + `demo_data.csv` → 脚本读到同目录数据、输出 `SUM=10`、
  画出图；上传脚本报错时错误信息正确返回
- 实机：3 个图窗（含恢复渲染后）全部截图成功；图窗渲染表面缺失的判定与提示已走通
- 单测 86 项通过；打包清单校验通过

## [0.3.1-alpha.0] - 2026-12-03

### 新增
- **`matlab_read_file` 工具**：把 MATLAB Drive 里的产物读回本地。MATLAB 侧按块
  base64 打到命令行窗口，驱动器边打印边读取，用「总字节数 + 字节和」本地校验，
  不完整自动重读；UTF-8 文本直接内联返回（超长截断），二进制保存到本地返回路径
- **`src/matlab/transfer.ts`**：回读协议（唯一 helper 名、最新副本定位、分块解析、
  校验和验证、最多 3 次自适应重读），错误码 `read-failed`
- **`matlab/dsh_readfile.m`**：回读 helper（先查文件大小，超过 256KB 直接报错）

### 已验证
- 45 字节中文文本一次读回；20KB 二进制约 23s、与 MATLAB 侧数据字节级一致
  （用 `0..255` 循环模式做端到端比对）
- 错误路径实测：文件不存在 / 超过上限 / 非 ASCII 路径都返回带「下一步」的错误
- 单测 83 项通过（新增回读协议解析、校验、命令构造、本地文件名安全化等用例）

### 已知限制
- 回读速度约 1.5–2 KB/s：适合中小产物，超大文件请用户自行从 MATLAB Drive 下载
- 远程路径必须是纯 ASCII（命令行无法逐字符输入中文）；中文名文件先用
  `matlab_run` 里的 `copyfile` 改成 ASCII 名

## [0.3.0-alpha.0] - 2026-12-03

### 新增
- **`matlab_screenshot` 工具**：逐个导出 IDE 里图窗的 `<canvas>`（设备像素、所见即所得），
  并随工具结果回传图片；比 `exportgraphics` 快一个数量级，不依赖 Files 面板与文件下载，
  也不需要切换标签页
- **`matlab_session_status` 工具**：只读自检，识别未登录 / 已登录未进 IDE / 就绪 /
  结构不匹配，报告 IDE 构建哈希与已验证状态；`deep: true` 附带 pwd、MATLAB 版本、
  Signal/Control 工具箱授权
- **统一错误模型**（`src/matlab/errors.ts`）：每个失败带稳定错误码与「下一步」建议
  （`needs-login` / `ide-closed` / `busy-timeout` / `ui-changed` / `focus-refused` /
  `no-figures` / `download-failed` 等）
- **会话发现层**（`src/matlab/session.ts`）：连接、选页、页面状态判定、IDE 结构断言
  收敛到一处，run / status / screenshot 共用
- **输出截断提示**：解析 `dsh_run` 的日志摘要，完整输出比窗口取回内容长时明确提示
- **上传落点漂移的自愈**：脚本被传到 Files 面板当前目录而 `pwd` 不同时，
  用一次检索 `dir('**/...')` 找回并重试（脚本从未执行，不会重复副作用）

### 变更
- `matlab_run` 失败信息改为「错误码 + 原因 + 下一步」；后台页面会尽力激活
  （`Page.bringToFront` + 生命周期 active + 焦点模拟），减少 UI 同步滞后
- `scripts/e2e.mjs` 支持 `run` / `status [--deep]` / `screenshot [序号]` 三种验收
- README / DESIGN / FINDINGS / locale 同步 v0.3 能力与实测结论

### 已验证
- 新笔记本环境（Edge 156 + MATLAB Online R2026b，构建 `R427387d161`）实测通过：
  `matlab_run` 执行、`matlab_session_status`（未登录 / 未进 IDE / 就绪 / 深度探针）、
  `matlab_screenshot` 双图窗导出与序号选择、无图窗/越界/未登录错误路径

### 已知问题
- 图窗截图是「所见即所得」的屏幕分辨率，不做报告级白底重排；报告用图请在
  `matlab_run` 里用 `exportgraphics` 自行导出
- 图形窗口若被用户收进浮动窗口而非标签页，截图只覆盖可见图窗

## [0.2.0-alpha.0] - 2026-12-02

### 新增
- **成为可安装的 DSH bundle**：`package.json` 声明 `dsh.bundle.patch`，附 `cordis.patch.yml`、
  `locale/en.json`、`locale/zh.json`、原创 `icon.svg`
- **`matlab_run` 工具**：在用户自己已登录的 MATLAB Online 会话里执行代码并返回命令行输出；
  配置项 `cdpPort` / `frame` / `timeoutSeconds`，用 Schemastery 校验
- **GitHub Actions CI**：类型检查 → 构建 → 单元测试 → **校验 npm 打包清单**
  （防住 locale/icon/patch 漏打包这类常见问题）

### 变更
- 包入口改为 `lib/plugin.js`（插件），库 API 移到子路径 `./api`
- `peerDependencies` 锁 `@deepseek-ai/cordis@4.1.0` 与 `@deepseek-ai/dsh-tools@0.2.2-rc.5`，
  `dependencies` 只保留 `@deepseek-ai/schemastery`，其余为 devDependencies 提供类型

## [0.1.0-alpha] - 2026-12-01

### 新增
- 零依赖 CDP 驱动 `src/cdp.mjs`：目标发现、跨域 iframe 上下文求值、真实键盘输入、截图
- 焦点断言 `--guard`：拒绝在命令行窗口之外的元素上打字（防止污染用户文件）
- `docs/FINDINGS.md`：MATLAB Online R2026b 页面结构与协议的完整实测记录
- `docs/DESIGN.md`：分层架构、工具面、错误模型、安全边界、路线图
- `docs/PUBLISHING.md`：DSH 插件索引分发机制与曝光杠杆（官方文档依据）

### 已验证
- MATLAB Online R2026b + Edge 143 上完成「定位命令行窗口 → 键盘输入 → 等待就绪 → 读回输出」全链路
- 本账号 Signal Processing Toolbox / Control System Toolbox 均授权可用

### 已知问题
- 完成判定目前依赖中文界面文案（`就绪提示符`／`忙碌提示符`），英文环境需改用结构特征
- 超长输出会被命令行窗口截断，需改用落盘回读
