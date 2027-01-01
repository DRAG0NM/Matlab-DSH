# 架构设计

## 目标与非目标

**目标**：给 DSH agent 一套可靠的 MATLAB 执行能力，后端可切换（MATLAB Online / 本地 MATLAB / Octave），让"跑一段 MATLAB、看图、取数"变成一次工具调用。

**非目标**：

- 不做 MATLAB Online 的私有协议客户端；
- 不托管、不代跑、不共享会话；
- 不替用户处理登录凭据；
- 不做通用浏览器自动化（那是 `browser-use` 的职责，不是本项目的）。

## 分层

```
┌──────────────────────────────────────────────────┐
│ Tools（agent 可见，v1.0 已实现 7 个）               │
│  matlab_run / matlab_upload_and_run /               │
│  matlab_check_code / matlab_workspace /             │
│  matlab_screenshot / matlab_read_file /             │
│  matlab_session_status                              │
└───────────────────────┬──────────────────────────┘
                        │ 统一的执行语义与错误模型
┌───────────────────────▼──────────────────────────┐
│ Backend（v0.4 已实现 online + local，auto 可回退） │
│  ├─ online: MatlabOnlineBackend（浏览器驱动）✅    │
│  └─ local : LocalMatlabBackend（matlab -batch /  │
│              octave-cli --eval）✅               │
└───────────────────────┬──────────────────────────┘
                        │
┌───────────────────────▼──────────────────────────┐
│ Transport / 会话                                    │
│  ├─ CdpClient（零依赖，Node ≥ 22）                 │
│  ├─ session（选页、页面状态、IDE 结构断言）         │
│  └─ local（引擎发现、子进程、UTF-8 日志、图窗导出） │
└──────────────────────────────────────────────────┘
```

代码分工：`src/cdp` 是 Transport；`src/matlab/session.ts` 负责会话发现与状态；
`src/matlab/run.ts` 是 online 执行原语（哨兵协议、焦点断言、超时）；
`src/matlab/local.ts` 是 local 执行原语（引擎发现、driver 脚本、进程树强杀、图窗导出）；
`src/matlab/backend.ts` 负责 auto/online/local 的调度；`src/matlab/status.ts` 自检
（online 页面健康 / local 引擎与版本）；`src/matlab/screenshot.ts` online 图窗截图；
`src/plugin.ts` 只做 DSH 适配（配置、工具声明、错误翻译、附件回传）。

## 工具面

| 工具 | 入参 | 返回 | 状态 |
|---|---|---|---|
| `matlab_run` | `code`, `timeoutSeconds?`, `persistWorkspace?` | 文本输出 + 截断提示 | ✅ online + local（v1.0） |
| `matlab_upload_and_run` | `main`（本地 `.m`）, `files?`, `cwd?`, `persistWorkspace?` | 上传后的执行输出（脚本在上传目录里跑） | ✅ online + local（v1.0） |
| `matlab_check_code` | `code` 或 `path`, `timeoutSeconds?` | 结构化 `issues`（line/column/severity/message）+ count | ✅ online + local（v1.0） |
| `matlab_workspace` | `timeoutSeconds?` | 变量元数据（name/size/class/bytes），不含矩阵内容 | ✅ online + local（v1.0） |
| `matlab_screenshot` | `figure?`, `highRes?`, `dpi?` | PNG 文件路径 + 图片块（模型支持图像时） | ✅ online + local（v1.0） |
| `matlab_read_file` | `path`, `timeoutSeconds?` | 文本内联 + 本地保存路径（二进制只给路径） | ✅ online + local（v1.0） |
| `matlab_session_status` | `deep?` | 状态 / 构建哈希 / 结构检查 / 可选 pwd+版本+工具箱 | ✅ online + local（v1.0） |

设计原则：**执行类工具一次调用返回完整可判断的结果**，不要让模型用 4-5 次调用拼一次执行
（当前原型的往返成本就是教训）。

## 错误模型

错误必须**可区分且可行动**，因为它们决定 agent 下一步做什么。每个失败都是
`{ code, message, hint }`，模型看到的是「错误码 + 原因 + 下一步」。

| 错误码 | 含义 | agent 应做 |
|---|---|---|
| `cdp-unavailable` | 调试端口连不上（浏览器没起/端口不对） | 停手，让用户按 README 启动 Edge |
| `page-not-found` | 端口上没有 MATLAB 页面 | 停手，让用户打开 MATLAB Online |
| `needs-login` | 停在登录页 / 登录态失效 | 停手，请用户手动登录 |
| `ide-closed` | 已登录但没进 IDE | 请用户点「打开 MATLAB Online」 |
| `ui-changed` | 页面结构/选择器不匹配 | 停手，报告 `matlab_session_status` 结果 |
| `busy-timeout` | 超时仍在忙碌 | 报告最后输出；可调大 timeout 重试一次 |
| `focus-refused` | 焦点不在命令行，拒绝输入 | 内部错误，避免污染用户文件 |
| `input-failed` | 命令没有完整落键 | 重试；仍失败让用户刷新页面 |
| `no-figures` | 没有打开的图窗 / 序号越界 | 先画图，或用合法序号 |
| `screenshot-failed` | 图窗 canvas 导出失败 | 改用 exportgraphics 或重试 |
| `download-failed` | Files 面板下载产物失败 | 产物收集按 v0.5 实测结论另做 |
| `upload-failed` | 脚本/helper 没到 MATLAB 能找到的位置 | 刷新页面重进 IDE 后重试 |
| `read-failed` | 回读 Drive 文件失败（不存在/超上限/不完整） | 检查路径是否纯 ASCII；拆小文件或手动下载 |
| `local-unavailable` | 本机找不到 matlab / octave-cli，或显式 `localExecutable` 不可执行 | 安装 GNU Octave 或本地 MATLAB，或把 `backend` 设为 `online` |
| `connect-failed` | 连上但收集执行上下文失败 | 刷新页面后重试 |

## 自检（专业性的关键）

`matlab_session_status` 不执行任何用户代码即可回答「现在能不能跑」：

1. 页面状态用**与界面语言无关**的结构信号判断：密码框 → 未登录；IDE 入口按钮 → 未进 IDE；
   执行上下文 + 命令行结构 → 就绪；
2. 从 IDE iframe 的 URL 取构建哈希（`R<hash>`），维护一张已验证构建表（当前
   `R427387d161`），未列出的构建照常运行但提示 `untested`；
3. 断言执行必需结构：`textarea.keyCapture[aria-label="Command Window"]`、
   `.commandWindowView`；`.liveOutputRegion` 缺失只提示不阻塞；
4. `deep: true` 时敲一条只读探针，取回 `pwd`、MATLAB release/version、
   Signal/Control 工具箱授权。

## 执行协议

```matlab
clc;
fprintf('<<<DSH:BEGIN:%TOKEN%>>>\n');
<用户代码>
fprintf('\n<<<DSH:END:%TOKEN%>>>\n');
```

- 用唯一 token 收敛输出，避免读到历史回显；
- 命令行窗口只保留约 900 字符滚动区：结束哨兵才是可靠完成信号，
  完整输出由 helper 写入 `.log`，超出窗口时 matlab_run 明确提示截断；
  560/690 的窗口预算已在 R2026b（构建 R427387d161、Edge 143）真机实测确认：
  300 行短行与单行 1200 字符两种截断场景里省略标记都可见、`.log` 完整；
- 上传落点跟随 Files 面板当前目录，可能与 `pwd` 漂移：执行"脚本未找到"时
  用一次 `dir('**/…')` 检索副本并重试（脚本从未执行，不会重复副作用）；
- 一次性脚本清理（`cleanupTempScripts`，默认开）：只有 code 模式在上传脚本的
  `dsh_run(..., '', true)` 里开启，运行结束、`.log` 与摘要都写完后按绝对路径
  `delete` 本次脚本；`matlab_upload_and_run` / `--run` 永远传 `false`，绝不删
  用户自己的 `.m`。回读 helper 也只在数据校验通过、落盘之后才用
  `which('<helper>')` 删除（重读需要 helper 仍在），失败静默忽略；`.log` 一律保留。

### 产物回读协议（v0.5 阶段一）

Files 面板下载不可靠（见 FINDINGS §12），改用命令行窗口当数据通道：

```text
[DSH:RD:<tok>:<序号>:<字节数>]<base64>
[DSH:RD:<tok>:total]<总字节数>:<字节和 mod 2^31-1>
[DSH:RD:<tok>:end]
```

- helper 每次用唯一名字（文件名=函数名），避免「替换文件」对话框与旧副本；
- MATLAB 每块停 `pause(k)` 秒，驱动器 50ms 轮询窗口、累积所有看到的块；
- 本地校验「块序号连续 + 每块长度 + 总长度 + 校验和」，任一不符就换新 token
  整次重读（重读逐步放慢块间隔），最多 3 次；
- 速度约 1.5–2 KB/s（受命令行窗口滚动区限制），单文件上限 256KB；
- 远程路径必须纯 ASCII（命令行走键盘逐字符输入）。

### 本地后端执行（v0.4）

```
matlab -batch "cd('<workdir>'); addpath('<workdir>'); dsh_local_driver_<tok>('<artifacts>', '<runDir>')"
octave-cli --no-gui --silent --eval "<同上>"
```

- **发现阶段不启动引擎**：`discoverLocalEngine` 只查 PATH 与平台常见安装目录（版本目录取最新），
  显式 `localExecutable` 不可用时直接报 `local-unavailable`；`auto` 找不到本地引擎回退 online；
- **driver 脚本**：`evalc('run(''<绝对脚本路径>'')')` 捕获输出（脚本里的 `clear` 由子函数工作区承受，
  不会清掉 driver 的 fid/路径），错误追加成 `[mrun] MATLAB 错误: …`；
- **UTF-8 日志通道**：完整输出用 `fopen(...,'w','n','UTF-8')` 写 `artifacts/output.log`，这是权威正文；
  stdout/stderr 重定向到文件只用于排错（Windows 控制台编码不可靠，且避免受限环境的管道问题）；
- **图窗导出**：`findobj('Type','figure')` 按序导出 `fig_<n>.png`，MATLAB 优先
  `exportgraphics(...,'Resolution',150)`、失败回退 `print`，Octave 用 `print`；单图失败不中断；
- **进程管理**：超时/取消时 Windows 用 `taskkill /pid <pid> /T /F`，POSIX 用进程组 `SIGKILL`，
  成功后清定时器与 abort 监听；退出码非 0 但 `output.log` 有内容时仍返回正文并附 note；
- **产物保留**：成功运行保留临时工作目录供 `matlab_read_file` / `matlab_screenshot` 读取，
  下一次运行开始时删除上一次目录；失败路径立即清理。

### 工作区持久化（v1.0.0）

默认每次执行都是隔离的（Online 跑在 helper 的函数帧里，Local 跑在独立进程里）。`persistWorkspace: true`
时改为跨调用保留变量，两种后端的实现不同：

- **Online**：`dsh_run(..., persistBase=true)` 用 `evalin('base', ...)` 在 MATLAB base 工作区执行脚本，
  变量留在 base；`matlab_workspace` 通过一条 raw 命令把 base 的 `whos` 元数据写成 JSON 文件，
  再经 `matlab_read_file` 回读（从不取矩阵内容）。探测命令的所有返回值都接进 `dshv_*` 临时变量并统一
  `clear`，保证不污染用户的 `ans` / `i` / `p` / `r`。
- **Local**：引擎进程本身无状态，`persistWorkspace` 用**原子 `.mat` 快照**——每次运行前 `load` 上一份快照，
  运行结束后 `save` 到下一份路径再原子替换；函数句柄、图形句柄等不可序列化对象会跳过并写入 note。
  `matlab_workspace` 报告该快照的变量元数据。

### 非 ASCII 路径透明中转（v1.0.0）

命令行只能逐字符输入 ASCII，但用户脚本/数据/产物经常是中文名。v1.0.0 在两个方向做了透明处理：

- **上传**：`matlab_upload_and_run` 先把非 ASCII 文件以唯一 ASCII 别名（`dsh_alias_<tok>_<idx>.<ext>`）上传，
  再在 MATLAB 侧 `copyfile`/`movefile` 恢复成原名；`finally` 里无论成功失败都清理别名与中转文件；
- **回读**：`matlab_read_file` 把非 ASCII 远程路径编码成**纯 ASCII 的 MATLAB 表达式**（char 码拼接）传给
  helper，因此命令行里不出现中文字符；本地保存仍用原始文件名。

真机实测：中文脚本 + 中文数据上传运行约 2.8 s，中文结果文件回读约 3.6 s，内容字节一致。

### 高清报告图导出（v1.0.0）

`matlab_screenshot({ highRes: true, dpi: 72–600 })` 不复用 canvas，而是让 MATLAB 自己导出：

1. `exportgraphics(fig, '/MATLAB Drive/dsh_highres_stage_<tok>_<idx>.png', 'Resolution', dpi)`；
2. `copyfile` 成最终文件 `dsh_highres_<tok>_<idx>.png`；
3. 经回读通道取回**副本**（`exportgraphics` 产物在 MATLAB Drive 上可能 `fread` 直接返回 EOF，副本可读；
   见 FINDINGS §15.7）；
4. `finally` 里删除 stage 与最终文件，本地只保留下载后的 PNG。

真机实测 300 dpi：1965×1575、约 91 KB/张，单图约 31 s（4 图约 188 s）；canvas 模式约 75 ms。

### 静态检查与工作区查询（v1.0.0）

- `matlab_check_code`：把 `code` 写成临时 `.m`（或直接用 `path`）→ MATLAB `checkcode` / Octave parser →
  结果先包成数组再 `jsonencode` 写入文件回读（避免 1×1 struct 退化成对象，见 FINDINGS §15.6）；
  临时脚本在 `finally` 中删除。
- `matlab_workspace`：Online 走 base `whos` 元数据文件；Local 读 `.mat` 快照。两者都只返回
  `name/size/class/bytes`，不返回矩阵内容；探测自身不污染工作区。

## 安全边界

1. 只连 **localhost** 的 CDP 端口，且端口由用户自己启动的浏览器创建；
2. 只操作可见界面与页面自身的渲染结果（不逆向 MATLAB Online 的 WebSocket 协议）；
3. 不读取、不导出、不持久化任何 cookie 或凭据；
4. 破坏性操作（删文件、清工作区）需要在工具层显式确认开关；
5. 会话目录（profile）可随时整体删除，不留残留；
6. 本地后端直接跑本机引擎，读取本地文件仅限工具显式请求的路径——不扫描、不收集其它文件。

## 路线图

| 版本 | 内容 |
|---|---|
| `v0.1` ✅ | CDP 驱动 + 事实文档 |
| `v0.1.1` ✅ | TypeScript 迁移：源码分层为 `src/cdp` + `src/matlab` + `src/cli`，`lib/` 为构建产物，新增 `node:test` 单测 |
| `v0.2` ✅ | DSH bundle 骨架 + locale + 图标 + `matlab_run` 单工具（已安装验证） |
| `v0.3` ✅ | `matlab_screenshot`（canvas 截图回传）+ `matlab_session_status` 自检 + 错误模型 + 输出截断提示（实测通过） |
| `v0.4` ✅ | 本地后端（`matlab -batch` / `octave-cli --eval`）+ `backend=auto/online/local` 调度 + 本地图窗导出/回读/自检。**代码与单测完成；本机无 MATLAB/Octave，真实引擎待有环境的机器验证** |
| `v0.5` ✅ | 产物收集：`matlab_read_file`（分块回读 + 校验和）、`matlab_upload_and_run`（上传脚本与数据后运行） |
| `v1.0.0` ✅ | 7 工具（+`matlab_check_code` / `matlab_workspace`）、`persistWorkspace`、`Input.insertText` 快路径、helper 版本门禁、480B/0.08s 回读、Unicode 透明中转、`highRes` 报告图、`cleanupTempScripts`；双语 README、第三方声明、工程控制视觉与 `site/index.json` 刷新（真实本地 MATLAB/Octave 引擎待有环境机器验证） |
| `v1.0.1` ✅ | 加固本地并发互斥与路径引号转义、CDP 上下文销毁/重连与 `setFileInput` 清理 |
| `v1.1.0` ✅ | 适配 DSH `0.3.0-rc.4`（兼容 `0.2.2-rc.5`）、`site/index.json` 切换 `npm` 源、超时校验与统一默认超时、标签页 URL 匹配优先、回读防覆盖、取消时短超时远端清理、下载稳定性与本地工作目录引用计数保护 |
| `v1.2.0` ✅ | 适配 DSH `0.4.0-rc.2`（保留 `0.2.2-rc.5` 与 `0.3.0-rc.4` 兼容、排除 `0.4.1-alpha.1`）、整合 PR #2 取消时停止附加图窗修复、7 工具取消透传以兼容 `dsh-tools@0.4.0-rc.2` 的 `ABORTED` 归类、Cordis 4.3 + ToolsService 集成验证与 `site/index.json` 刷新 |

## 未决问题

- **DSH 宿主内如何拉起 GUI 浏览器**：插件跑在 Electron 主进程，`spawn` 一个 GUI 进程在 Windows 上是否需要特殊处理（实测从 pwsh 启动可正常工作，宿主内待验证）。
- **同一 profile 的并发**：Playwright/Chrome 的 profile 同一时刻只能被一个实例使用；多 session 并发需要排队或独立 profile。
- **长时任务**：MATLAB Online 空闲会断连，工具需要"重连并续跑"还是"失败重试"，仍可结合场景继续细化。

