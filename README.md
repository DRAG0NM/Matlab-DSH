# dsh-matlab-online

> 让 AI Agent 直接在**本机 MATLAB / GNU Octave** 或你自己的 **MATLAB Online** 会话里跑代码 —— 本地零浏览器依赖，云端不碰凭据、不绕访问控制。

**状态：`v1.0.0-alpha`** —— 已可作为 DSH 插件安装，提供 5 个工具：
`matlab_run`（执行代码）、`matlab_upload_and_run`（上传本地脚本与数据后运行）、
`matlab_screenshot`（把图窗截图回传给模型）、`matlab_read_file`（把产物读回本地）、
`matlab_session_status`（会话自检）。插件详情页与自定义索引已就绪（`site/index.json`）。

![插件预览](docs/preview.svg)

## 为什么做这个

学生和科研场景里常见的组合是：**有 MATLAB Online 许可，但装不了本地 MATLAB**（几 GB、要激活、共用机房）。
而 MathWorks 官方的 [MATLAB MCP Server](https://github.com/matlab/matlab-mcp-server) 与
[Agentic Toolkit](https://github.com/matlab/matlab-agentic-toolkit) **只支持本地 MATLAB**，
`shareMATLABSession()` 需要一个本机进程；第三方实现（`matlab-mcp-python`、`octave-mcp` 等）也都基于本地可执行文件。

**MATLAB Online 这块是官方空缺**，本项目补的就是它。

| 后端 | 依赖 | 状态 |
|---|---|---|
| `online` | 你自己的 MATLAB Online 会话 + Edge | ✅ v0.3 可用 |
| `local` | 本机 MATLAB 或 GNU Octave | ✅ v0.4 可用（需要本机 MATLAB 或 GNU Octave；官方 matlab-mcp-server 只做检测与衔接，不 vendor） |

## 安装（DSH 插件）

前置条件（插件不会替你做这两件事）：

1. 用**独立 profile** 启动一个开了调试端口的 Edge，并手动登录 MATLAB Online：

   ```powershell
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --remote-debugging-port=9222 `
     --user-data-dir="$env:USERPROFILE\.dsh\edge-matlab" `
     --disable-extensions `
     https://matlab.mathworks.com
   ```

   > Chromium 136 起，默认 profile 不允许开调试端口，所以必须给独立 `--user-data-dir`。

2. 在弹出的窗口里**手动登录** MathWorks 账号，点「打开 MATLAB Online」，等 IDE 出现命令行窗口。

然后安装插件（本目录即为 bundle）：

```text
DSH → 插件 → 添加插件 → 选择本目录
```

或由 agent 执行 `plugin_manager` 的 `install_bundle`（target 为本目录绝对路径）。

### 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `backend` | `auto` | `auto`（优先本地，找不到回退 online）\| `online` \| `local` |
| `localEngine` | `auto` | `auto`（MATLAB → Octave）\| `matlab` \| `octave` |
| `localExecutable` | `''` | 显式指定 `matlab` / `octave-cli` 的完整路径；非空时优先使用 |
| `cleanupTempScripts` | `true` | 运行结束后清理插件生成的一次性脚本（`dsh_code_*.m` / `dsh_readfile_*.m`）；不删 `.log`，也绝不碰用户自己的 `.m` |
| `cdpPort` | `9222` | 本机 Edge 的 CDP 调试端口（仅 online 用） |
| `frame` | `matlab-1b` | IDE iframe 的 origin 子串，用于定位执行上下文（仅 online 用） |
| `timeoutSeconds` | `180` | 单次执行默认超时；出图多的脚本要调大 |

### 本地后端（v0.4）

设置 `backend: 'local'`（或保持默认 `auto` 且本机有引擎）后，插件不再启动/连接浏览器：

- **引擎发现**：`localEngine: 'auto'` 按 MATLAB → `octave-cli` → `octave` 的顺序找 PATH 与常见安装目录
  （Windows 的 `C:\Program Files\MATLAB\R*`、`GNU Octave\Octave-*`；macOS 的 `/Applications/MATLAB_R*.app`；
  Linux 的 `/usr/local/MATLAB/R*` 等），版本目录取最新。`localExecutable` 非空时直接用它，找不到就报
  `local-unavailable`，不会静默回退。
- **执行**：`matlab -batch "<code>"` / `octave-cli --no-gui --silent --eval "<code>"`，驱动脚本把完整输出以
  UTF-8 写入临时目录的 `artifacts/output.log`（Windows 控制台编码不可靠，日志才是权威正文），stdout/stderr
  只用于排错。超时会强杀整棵进程树。
- **图窗**：driver 用 `exportgraphics`（MATLAB，失败回退 `print`）/ `print`（Octave）把每个图窗导出成
  `artifacts/fig_N.png`，`matlab_screenshot` 直接读这些 PNG。
- **产物路径**：每次运行在系统临时目录建 `dsh-local-*`，`matlab_read_file` 可回读 `output.log` 或脚本产生的
  文件；下一次运行开始时清理上一次的临时目录。
- **官方 MCP**：只检测 PATH / npm 全局目录里的 `matlab-mcp-server` 并在 `matlab_session_status` 中提示，
  不安装、不 vendor。官方 server 的安装、MCP 客户端配置、`--setup-matlab` / `shareMATLABSession()`
  会话模式与许可注意见 **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)**。

> 本机（开发环境）没有 MATLAB/Octave，因此本地后端当前只有代码、单测与真实子进程假引擎集成测试通过；
> **尚未在真实 MATLAB / GNU Octave 上验证**。首次使用请先跑一次 `matlab_session_status`（`deep: true`）。

### 工具

| 工具 | 作用 |
|---|---|
| `matlab_run` | 按 `backend` 在 MATLAB Online 或本机 MATLAB/Octave 执行代码并返回输出；`timeoutSeconds` 可按次覆盖 |
| `matlab_upload_and_run` | 运行本地 `.m` 脚本 + 配套数据文件：online 上传到 MATLAB Online，local 复制到临时运行目录；脚本在运行目录里执行，相对路径能读到同批数据 |
| `matlab_screenshot` | 导出图窗：online 直接取 canvas（设备像素、所见即所得）；local 读取本地 driver 导出的 PNG，随结果回传图片 |
| `matlab_read_file` | 把产物读回本地：online 经 MATLAB Drive（文本内联、二进制存本地，单文件上限 256KB、路径需纯 ASCII）；local 直接读本地文件并允许非 ASCII 路径 |
| `matlab_session_status` | 只读自检：online 报页面/构建哈希/关键结构，local 报引擎类型/路径/版本与官方 matlab-mcp-server 检测；`deep: true` 时附只读探针 |

失败语义：每个失败都带稳定错误码和「下一步」建议（`needs-login` / `ide-closed` /
`busy-timeout` / `ui-changed` / `focus-refused` / `no-figures` …），agent 不用猜。
命令行窗口只保留约 900 字符滚动区，长输出会被截断并明确提示。

> 实操建议：把带调试端口的 Edge 窗口留在可见状态（不要最小化）。浏览器会节流
> 后台页面的 UI 同步，插件会尽力把页面激活，但保持窗口可见能让上传/文件面板更可靠。

## 已验证到什么程度

在真实的 MATLAB Online R2026b 会话上，用**零运行时依赖**（Node ≥ 22 自带的 `fetch` / `WebSocket`，
不装 playwright）完成整条链路：

| 环节 | 结果 |
|---|---|
| 连接带调试端口的独立 Edge | 实机验证 Edge 143 / 156，CDP 9222 |
| 进入跨域 iframe 里的 IDE | ✅ executionContext 匹配 `matlab-1b.mathworks.com` |
| 定位命令行窗口输入区 | ✅ `textarea.keyCapture[aria-label="Command Window"]` |
| 发送真实键盘输入 | ✅ `disp(1+1)` 正确落键 |
| 判断执行完成 | ✅ 用哨兵标记收敛，不依赖界面语言 |
| 读取输出 | ✅ 短输出、多行输出均准确取回 |
| 会话自检 | ✅ 未登录 / 已登录未进 IDE / 就绪三态识别，构建哈希 `R427387d161` 已验证 |
| 图窗截图 | ✅ 两个图窗逐张导出，770×800 设备像素，所见即所得；3 图窗与渲染恢复后均通过 |
| 产物回读 | ✅ 文本/二进制文件经命令行窗口分块回传 + 校验和验证；20KB 文件约 23s，字节级一致 |
| 脚本上传 | ✅ 本地 `.m` + 数据文件一起上传运行，脚本能读到同目录数据；脚本报错信息正确返回 |
| 窗口预算与临时脚本清理 | ✅ R2026b（构建 R427387d161、Edge 143）真机：300 行短行与单行 1200 字符时「已省略前面 N 字符」标记均可见、`.log` 完整；删除一次性 `dsh_code_*.m` 后上传/运行正常，`cleanupTempScripts` 默认开启 |
| 错误路径 | ✅ 未登录、无图窗、序号越界、文件不存在/过大/非 ASCII 路径都返回带「下一步」的错误码 |

图窗截图不经过 `exportgraphics` 与文件下载：IDE 里每个图窗就是一个
`.figureContentPane` + `<canvas>`，直接遍历面板导出 `canvas.toDataURL('image/png')`
即可——不需要切换标签页，秒级完成，也不依赖 Files 面板。

真实用途验证：本项目已在 MATLAB Online 里完整跑完一份《信号与系统的时域分析》实验
（5 个步骤、24 张图、报告数据），见 `docs/FINDINGS.md` 里的实测记录。

完整的踩坑记录与页面结构事实在 **[docs/FINDINGS.md](docs/FINDINGS.md)** —— 这是本项目最有价值的资产。

## 文档

- **[docs/DESIGN.md](docs/DESIGN.md)** — 架构、工具面、错误模型、安全边界、路线图
- **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)** — 本机 MATLAB/Octave 安装与探测、配置示例、官方 MCP 衔接、本地 vs Online 差异
- **[docs/FINDINGS.md](docs/FINDINGS.md)** — MATLAB Online 页面结构与 CDP 协议实测事实
- **[docs/PUBLISHING.md](docs/PUBLISHING.md)** — DSH 插件如何分发、如何被更多人看到（官方索引机制）
- **[docs/PRIOR-ART.md](docs/PRIOR-ART.md)** — 官方与第三方同类项目调研，以及本项目为何只做 MATLAB Online
- **[docs/DETAIL.md](docs/DETAIL.md)** / **[docs/DETAIL.zh.md](docs/DETAIL.zh.md)** — 插件详情页（仅一张特性图）

## 安全边界（设计红线，不可协商）

1. **不接触凭据。** 不读密码、不接管登录、不导出 cookie。
2. **不绕过访问控制。** 只驱动用户已授权、已手动登录的会话。
3. **不碰私有协议。** 只操作可见界面，不逆向 MATLAB Online 的 WebSocket 协议。
4. **不提供服务化代跑。** 不做"帮你跑 MATLAB"的托管服务。

## 免责声明

本项目**未获 MathWorks 认可**，与 MathWorks 无任何关联。MATLAB 是 The MathWorks, Inc. 的商标。
许多许可条款禁止对服务进行自动化访问。**使用本项目前，请自行确认你的许可与所在机构规定允许你这样做。**
作者不对任何账号、许可或数据后果负责。

## 许可证

[MIT](LICENSE)
