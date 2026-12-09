<p align="center">
  <img src="docs/images/banner.svg" alt="Matlab-DSH —— 面向 DeepSeek Harness 的双后端 MATLAB 与 Octave 自动化" width="100%">
</p>

# Matlab-DSH

很多学生和科研人员只有 MATLAB Online 许可，装不了几个 GB 的桌面 MATLAB；而官方 MCP 桥接又需要本机进程。Matlab-DSH 为 DeepSeek Harness 的 agent 同时接上两种后端：执行脚本、检查 checkcode 诊断、保留工作区状态、导出 300 dpi 图窗，并从已登录的 MATLAB Online 会话或本机 MATLAB / GNU Octave 取回文件。

<p align="center">
  <b>简体中文</b> · <a href="README.md">English</a>
</p>

<p align="center">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.5-0f766e?style=flat-square&labelColor=0f172a">
  <img alt="Node.js" src="https://img.shields.io/badge/Node-%3E%3D22-0f766e?style=flat-square&labelColor=0f172a">
  <img alt="Backends" src="https://img.shields.io/badge/Backends-Local%20%2B%20Online-1d4ed8?style=flat-square&labelColor=0f172a">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-0f766e?style=flat-square&labelColor=0f172a">
</p>

## 功能

很多学生和科研人员拿到的只是 **MATLAB Online** 许可，而所用机器装不了几个 GB 的桌面 MATLAB：共用机房、轻薄本、受限账号都很常见。MathWorks 官方的 [MATLAB MCP Server](https://github.com/matlab/matlab-mcp-server) 与 [Agentic Toolkit](https://github.com/matlab/matlab-agentic-toolkit) 只面向本地桌面安装（`shareMATLABSession()` 需要本机进程），第三方桥接（`matlab-mcp-python`、`octave-mcp` 等）同样依赖本地可执行文件。

**Matlab-DSH**（`@drag0nm/matlab-dsh`）把两种环境都接上：

- **直接执行 MATLAB Online**：在你已登录的浏览器会话里，通过 Edge DevTools 把整条命令一次注入（**约 5 ms**，403 字符命令端到端约 1.0 s，逐字符输入约 8.0 s），热运行 **约 2.1–2.6 s**。
- **产物与图窗的完整链路**：**约 75 ms** 的实时 canvas 截图，或 **72–600 dpi** 的报告级 PNG（300 dpi 的 `exportgraphics`，约 1965×1575）；Drive 回读带校验和，**约 4 KB/s**；中文脚本、数据与路径透明可用。
- **代码质量与有状态流程**：结构化的 `checkcode` 预检（`matlab_check_code`）、可选的跨调用状态保留（`persistWorkspace`）、不返回矩阵内容的变量元数据查询（`matlab_workspace`）。

| 后端 | 目标运行时 | 能力 |
|---|---|---|
| `online` | 已登录的 MATLAB Online 会话 + Edge 远程调试（`9222`） | 完整 7 工具链路；已在 MATLAB Online R2026b（`R427387d161`）端到端验证 |
| `local` | 本机 MATLAB（`-batch`，R2019a+）或 GNU Octave（`octave-cli --eval`） | 双后端路由、进程树取消清理、PNG 图窗导出与原子 `.mat` 工作区快照 |

这是一个独立的 MIT 实现，不 vendor MathWorks 的二进制、skills 或私有协议代码（见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。

## 快速开始

```powershell
dsh plugin --profile web add @drag0nm/matlab-dsh
```

安装后重启 profile（例如 `dsh web`）。

### 方式一：DSH 自定义插件索引

仓库自带一份可直接托管的 DSH 插件索引（`site/index.json`）。在 fork 或上游仓库开启 GitHub Pages 之后：

1. 在 DSH 打开 **插件 → 实验性插件 → 自定义插件索引**。
2. 打开 **发现 → 添加索引源**，填入已发布的索引地址（上游开启 Pages 后为 `https://drag0nm.github.io/Matlab-DSH/index.json`，详见 [docs/PUBLISHING.md](docs/PUBLISHING.md)）。
3. 从目录里安装 `@drag0nm/matlab-dsh`。

### 方式二：从 Git 克隆本地构建

```powershell
git clone https://github.com/DRAG0NM/Matlab-DSH.git
cd Matlab-DSH
npm install
npm run build
```

然后在 DSH 里 **插件 → 添加插件 → 选择本目录**（或让 agent 用 `plugin_manager` 的 `install_bundle` 指向仓库路径）。

### Online 前置条件（插件不会替你启动浏览器或登录）

1. 用**独立 profile** 启动开启远程调试的 Edge：

   ```powershell
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --remote-debugging-port=9222 `
     --user-data-dir="$env:USERPROFILE\.dsh\edge-matlab" `
     --disable-extensions `
     https://matlab.mathworks.com
   ```

   > Chromium 136 起，默认 profile 会忽略 `--remote-debugging-port`，必须使用独立的 `--user-data-dir`。

2. 手动登录 MathWorks，点 **Open MATLAB Online**，等命令行窗口就绪。

保持 Edge 窗口可见（不要最小化），否则浏览器后台节流会让面板更新停滞。

### Local 前置条件

把 MATLAB（`-batch` 需要 R2019a+）或 GNU Octave 装到 `PATH` 上，或用 `localExecutable` 指向可执行文件。引擎发现规则、官方 `matlab-mcp-server` 衔接、许可注意与当前本地引擎的验证状态都写在 **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)**。

## 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `backend` | `auto` | `auto`（优先本地，找不到回退 online）\| `online` \| `local` |
| `localEngine` | `auto` | `auto`（MATLAB → Octave）\| `matlab` \| `octave` |
| `localExecutable` | `''` | 显式指定 `matlab` 或 `octave-cli` 的路径；设置后优先使用 |
| `persistWorkspace` | `false` | 跨调用保留变量（Online 用 MATLAB base 工作区；Local 用原子 `.mat` 快照） |
| `cleanupTempScripts` | `true` | 自动清理临时的执行与文件传输辅助文件；保留 `.log` 产物与用户自己的 `.m` 文件 |
| `cdpPort` | `9222` | Edge DevTools Protocol 端口（online 后端） |
| `frame` | `matlab-1b` | IDE iframe 的 origin 子串（online 后端） |
| `timeoutSeconds` | `180` | 单次调用默认超时；重绘图或长仿真要调大 |

配置示例（`cordis.patch.yml` 格式）：

```yaml
- insert:
    - id: matlab
      name: '@drag0nm/matlab-dsh'
      config:
        backend: auto
        persistWorkspace: false
        cleanupTempScripts: true
        cdpPort: 9222
```

## 工具

| 工具 | 参数 | Online | Local |
|---|---|---|---|
| `matlab_run` | `code`, `timeoutSeconds?`, `persistWorkspace?` | 在 MATLAB Online 执行代码，完整输出落盘到 Drive，返回尾部；被截断时带省略提示 | 在隔离临时目录里跑 `matlab -batch` / `octave-cli --eval` |
| `matlab_upload_and_run` | `main`, `files?`, `cwd?`, `timeoutSeconds?`, `persistWorkspace?` | 上传主 `.m` 与配套数据，在目标目录里运行；Unicode 路径自动中转 | 复制文件到临时工作目录后执行 |
| `matlab_check_code` | `code` 或 `path`, `timeoutSeconds?` | 跑 MATLAB `checkcode`，返回结构化 `issues`（`line`、`column`、`severity`、`message`） | MATLAB 用 `checkcode`；Octave 做解析器语法检查 |
| `matlab_workspace` | `timeoutSeconds?` | 列出 base 工作区变量元数据（`name`、`size`、`class`、`bytes`），不返回矩阵内容 | `persistWorkspace` 开启时检查保存的 `.mat` 快照 |
| `matlab_screenshot` | `figure?`, `highRes?`, `dpi?` | 默认即时 canvas PNG（约 75 ms）；`highRes` 用 72–600 dpi 的 `exportgraphics` 导出并完整回读 | 返回本地驱动导出的 PNG |
| `matlab_read_file` | `path`, `timeoutSeconds?` | 以带校验和的分块传输读 MATLAB Drive 文件（最大 256 KB，支持 Unicode 路径） | 直接读本地文件 |
| `matlab_session_status` | `deep?` | 报告页面/登录/IDE 状态、构建哈希与结构检查；`deep` 附加 `pwd`、release 与工具箱 | 报告引擎类型、可执行文件路径、版本与官方 `matlab-mcp-server` 检测结果 |

失败会返回稳定的机器可读错误码与可执行的下一步建议（`needs-login`、`ide-closed`、`busy-timeout`、`ui-changed`、`focus-refused`、`no-figures`、`local-unavailable` …）。

## 安全边界

1. **不接触凭据**：不读密码、不自动填写登录表单、不导出 cookie。
2. **只操作已授权会话**：仅使用用户已经打开并登录的会话。
3. **只用标准接口**：通过可见界面与公开的 DevTools API 操作，不逆向私有协议。
4. **只在本机运行**：没有云端托管执行服务，也没有第三方中转。

完整安全范围与漏洞披露方式见 **[SECURITY.md](SECURITY.md)**。

## 真机实测

以下数据在 **Edge 143 + CDP 9222 + MATLAB Online R2026b（构建 R427387d161）** 上端到端记录。本机 MATLAB/Octave 的安装与环境差异见 [docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)。

| 环节 | 实测结果 |
|---|---|
| 命令注入 | 403 字符命令 **约 5 ms** 上屏、**约 1.0 s** 完成（逐字符输入约 6.6 s / 8.0 s）；116 字符命令 6 ms / 681 ms，逐字符为 2.9 s / 3.7 s；无丢字符 |
| 热执行 | 首次运行安装会话辅助文件约 6.2 s；之后热运行 **约 2.1–2.6 s**（不复用辅助文件时约 5.6 s） |
| 长输出 | 300 行 / 1200 字符的输出被截断时，省略数量在尾部仍可见；完整 `.log` 经字节级校验一致 |
| 文件回读 | 分块回读（约 4 KB/s）：8 KB 约 1.9–2.2 s，600 B 的 `.log` 首次约 2.6–4.4 s，50 KB 文本约 11.9 s |
| 工作区与 Drive 清理 | 临时辅助文件在成功和失败时都会清理；用户 `.m` 与 `.log` 不受影响；`matlab_workspace` 不会在 `base` 留下多余变量 |
| Unicode 支持 | 中文脚本与数据文件上传执行约 2.8 s；中文结果文件回读约 3.6 s，保留原文件名与相同字节 |
| 高清图窗 | 300 dpi 的 `exportgraphics` PNG（**约 1965×1575**，约 91 KB）单图约 31 s 完成导出与回读（4 图约 188 s）；临时导出自动删除 |
| 深度探针 | 返回 `/MATLAB Drive`、release `R2026b`、version `26.2`、Signal Processing 与 Control System 工具箱可用性 |

## 文档

- **[docs/DESIGN.md](docs/DESIGN.md)** — 架构、工具面、错误模型、安全与路线图
- **[docs/FINDINGS.md](docs/FINDINGS.md)** — MATLAB Online 页面结构、DOM 选择器与 CDP 行为的实测事实
- **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)** — 本地引擎安装与发现、官方 `matlab-mcp-server` 衔接、本地与 Online 差异、验证状态
- **[docs/PUBLISHING.md](docs/PUBLISHING.md)** — DSH 插件索引打包与分发说明
- **[docs/PRIOR-ART.md](docs/PRIOR-ART.md)** — 与官方及社区同类项目的对比
- **[docs/DETAIL.md](docs/DETAIL.md)** / **[docs/DETAIL.zh.md](docs/DETAIL.zh.md)** — 插件商店详情页
- **[CHANGELOG.md](CHANGELOG.md)** · **[SECURITY.md](SECURITY.md)** · **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**

## 免责声明

本项目与 The MathWorks, Inc. 无关联，也未获其认可。MATLAB 是 The MathWorks, Inc. 的注册商标。自动化访问可能受你的软件许可与所在机构规定约束；运行前请确认允许这样使用。

## 许可证

[MIT](LICENSE)

## DRAG0NM 的更多项目

- [Pare-DSH](https://github.com/DRAG0NM/Pare-DSH) —— DeepSeek Harness 插件，将 Pare 的只读 AI 磁盘调查与需审批的可撤回隔离清理接入 DSH。
- [Bridge-DSH](https://github.com/DRAG0NM/Bridge-DSH) —— 面向 DeepSeek Harness（Web 与桌面端）的可视化委派控制面板与 TLS 证书固定 MCP 桥接工具。
- [Protean-DSH](https://github.com/DRAG0NM/Protean-DSH) —— 以数据定义电路设计：集原理图、网表与 ERC 检查引擎于一体，为 DeepSeek Harness 智能体提供原生 EDA 工作流。
- [astro-theme-interleaf](https://github.com/DRAG0NM/astro-theme-interleaf) —— 注重安静阅读体验、精致排版与克制日式美学的 Astro 多语言博客主题。
- [Pare](https://github.com/DRAG0NM/Pare) —— 面向 Windows 的独立桌面版与 CLI AI 磁盘调查工具，提供可审查清理方案与可撤回隔离区。
- [heartwork](https://github.com/DRAG0NM/heartwork) —— 基于个人基线对比的本地优先健康画布，内置经证据门控的 AI 教练。
- [SiteMind](https://github.com/DRAG0NM/SiteMind) —— 面向设施资产的认知型多智能体，将手册、SOP、费率表与工单转化为可溯源的决策。
