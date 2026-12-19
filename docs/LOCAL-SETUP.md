# 本地后端配置与官方 MCP 衔接

本文说明如何让本插件在**本机**运行 MATLAB / GNU Octave，以及如何把 MathWorks 官方的
[matlab-mcp-server](https://github.com/matlab/matlab-mcp-server) 接进 DSH。定位先说清楚：

- 对**本地用户**，本项目只做「**配置层 / 衔接层**」：引擎发现、子进程执行、日志与图窗回收（支撑 `matlab_run`、`matlab_upload_and_run`、`matlab_check_code`、`matlab_workspace`、`matlab_screenshot`、`matlab_read_file`、`matlab_session_status` 全部 7 个工具），
  以及在 `matlab_session_status` 里提示官方 server 是否已安装。**不 vendor** 官方的二进制、
  skills 或工具包——它们由用户自行安装，原因见下文第 4 节。
- 对**只有 MATLAB Online 的用户**，官方没有方案，本项目提供浏览器后端（`backend: 'online'`）。
- 调研结论与许可分析见 [docs/PRIOR-ART.md](PRIOR-ART.md)，分层与错误模型见 [docs/DESIGN.md](DESIGN.md)。

## 1. 安装引擎

### GNU Octave（免费，跨平台）

| 平台 | 一条安装命令 | 说明 |
|---|---|---|
| Windows | `winget install -e --id GNU.Octave` | 也可用 [octave.org 安装包](https://octave.org/download)；装完新开终端验证 |
| macOS | `brew install octave` | Homebrew 的 `octave` 包自带 `octave-cli` |
| Linux (Debian/Ubuntu) | `sudo apt install octave` | Fedora 等用 `sudo dnf install octave` |

装完确认 **`octave-cli` 在 PATH 里**：

```sh
octave-cli --version
octave --version        # octave-cli 缺失时插件会退回 octave
```

Windows 安装器一般把 `C:\Program Files\GNU Octave\Octave-<版本>\mingw64\bin` 加入 PATH；
如果没有，重新运行安装器勾选 PATH，或把该目录手动加进 PATH，或用下文 `localExecutable` 直接指定
`octave-cli.exe` 的完整路径。

### 本地 MATLAB

1. 安装 MATLAB。命令行批处理模式 `matlab -batch "..."` **需要 R2019a 或更新**（更早版本没有 `-batch`）。
2. 如果还要衔接官方 MCP Server，官方要求 **R2021a+**（见官方 README 的 Manual Setup）。
3. 把 MATLAB 的 `bin` 目录加入 PATH，或记住完整路径供 `localExecutable` 使用。官方 MCP 的
   `--matlab-root` 要求填 MATLAB 根目录（**不要带 `/bin`**）。

> 本插件不负责安装、激活或修复许可证；引擎启动失败时先在本机终端手动跑一次
> `matlab -batch "disp(version)"` / `octave-cli --eval "disp(version)"` 排除环境问题。

## 2. 探测规则

`localEngine: 'auto'`（默认）按 **MATLAB → `octave-cli` → `octave`** 的顺序找。对每个名字：

1. 先查 **PATH** 里的每个目录（Windows 上同时尝试 `名字` 与 `名字.exe`）；
2. 再查**平台常见安装目录**：
   - Windows：`C:\Program Files\MATLAB\R*`、`C:\Program Files (x86)\MATLAB\R*`、
     `C:\Program Files\GNU Octave\Octave-*\mingw64\bin`、`C:\Octave\Octave-*\mingw64\bin`；
   - macOS：`/Applications/MATLAB_R*.app`、`/usr/local/bin`、`/opt/homebrew/bin`；
   - Linux：`/usr/local/MATLAB/R*`、`/usr/bin`、`/usr/local/bin`、`/snap/bin`。
3. 版本目录（`R2026b`、`Octave-11.3.0` 等）按**版本从新到旧**排序，取最新可用的那个；
4. Windows 只检查文件存在，POSIX 还要求可执行位。

`localExecutable` 非空时**优先且必须可用**：它不会被 PATH / 常见目录覆盖；如果指向的路径不存在、
不是文件或不可执行，直接报 `local-unavailable`，**不会回退**到自动发现或 online。留空（默认）才会走上面的顺序。

发现阶段**不启动引擎**，只做路径检查，所以 `auto` 在线上/本地之间切换很快。真正启动引擎发生在
第一次 `matlab_run` / `matlab_upload_and_run`，或 `matlab_session_status` 的 `deep: true` 探针。

## 3. 配置示例

DSH 插件配置（JSON 片段；在 `cordis.patch.yml` 里就是同一个 `config:` 块）：

**只用本地后端**（没有本地引擎时直接报 `local-unavailable`，适合确定装了 MATLAB/Octave 的机器）：

```json
{
  "backend": "local"
}
```

**自动选择，优先 GNU Octave**（有 Octave 就用本地，没有则回退 online）：

```json
{
  "backend": "auto",
  "localEngine": "octave"
}
```

**显式指定可执行文件**（PATH 里没有、或想固定某个版本时；路径按你的安装实际修改）：

```json
{
  "backend": "local",
  "localEngine": "auto",
  "localExecutable": "C:\\Program Files\\GNU Octave\\Octave-11.3.0\\mingw64\\bin\\octave-cli.exe"
}
```

等价的 YAML 写法（`cordis.patch.yml`）：

```yaml
config:
  backend: auto
  localEngine: octave
```

`backend: 'auto'` 的规则是「先找本地，找到就用本地；找不到**回退 online**」——回退本身不报错，
直到真的调用 online 后端时才按浏览器/登录状态返回 `cdp-unavailable` / `needs-login` 等错误。
如果既没有本地引擎、也没有可用的 online 会话，`auto` 最终会以 online 的错误码失败；想强制要求本地，
就把 `backend` 写成 `local`。

## 4. 官方 matlab-mcp-server 衔接

官方 server 是 Go 写的本地 stdio MCP server，工具集是 `evaluate_matlab_code` /
`run_matlab_file` / `run_matlab_test_file` / `check_matlab_code` / `detect_matlab_toolboxes`。
它**只支持本地 MATLAB**（R2021a+），没有 MATLAB Online 接入方式。本仓库不重写这套能力，
只负责检测和文档衔接。

### 4.1 安装

按官方 README 的 Manual Setup：装好 MATLAB R2021a+ 并加入 PATH，然后

- Windows / Linux：从 [Latest Release](https://github.com/matlab/matlab-mcp-server/releases/latest) 下载二进制；
- macOS：下载对应架构的 release（`matlab-mcp-server-macos-arm64` / `macos-x64`），`chmod +x`；
- 或者用 Go 从源码构建：`go install github.com/matlab/matlab-mcp-server/cmd/matlab-mcp-server@latest`。

本插件不下载、不安装、不改写这些二进制，只在 `matlab_session_status` 里检测 PATH 与用户 npm
全局目录中的 `matlab-mcp-server` 并给出提示。

### 4.2 MCP 客户端配置

下面是官方 README 给出的配置形态（**以官方仓库 README 为准**，不同客户端字段名可能不同）。
VS Code 的 `.vscode/mcp.json`：

```json
{
  "servers": {
    "matlab": {
      "type": "stdio",
      "command": "C:\\fullpath\\to\\matlab-mcp-server-windows-x64.exe",
      "args": []
    }
  }
}
```

需要指定会话模式时，把参数放进 `args`（`--matlab-session-mode` 默认就是 `auto`，可省略）：

```json
{
  "servers": {
    "matlab": {
      "type": "stdio",
      "command": "C:\\fullpath\\to\\matlab-mcp-server-windows-x64.exe",
      "args": ["--matlab-session-mode=auto"]
    }
  }
}
```

Claude Code / Codex 用各自的 CLI 注册（官方 README 示例）：

```sh
claude mcp add --transport stdio matlab -- /fullpath/to/matlab-mcp-server-binary
codex mcp add matlab -- /fullpath/to/matlab-mcp-server-binary
```

Claude Desktop 用官方 release 里的 `.mcpb` bundle 安装。常用可选参数（均来自官方 README）：
`--matlab-root=<MATLAB 根目录>`、`--initial-working-folder=<目录>`、
`--matlab-display-mode=desktop|nodesktop`、`--initialize-matlab-on-startup=true`。

### 4.3 会话模式与既有会话

`--matlab-session-mode` 有三种：

- `new`：每次启动一个新 MATLAB；
- `auto`（默认）：优先连已有会话，找不到就新建；
- `existing`：只连已有会话（MATLAB R2023a+ 支持），需要先配置：

  1. 第一次用 `existing` 时运行 `./matlab-mcp-server --setup-matlab`，它会在 MATLAB 里安装
     「MATLAB MCP Server Toolbox」；
  2. 在**已经运行的 MATLAB** 命令行里执行 `shareMATLABSession()`；server 以
     `existing` 或 `auto` 启动时会连到最近一次执行 `shareMATLABSession()` 的那个会话。

  `existing` 模式不要同时传 `--matlab-root`、`--initial-working-folder`、`--matlab-display-mode`。
  也可以把 `shareMATLABSession()` 写进 MATLAB 的 startup 脚本。

### 4.4 许可注意（原话）

> MCP servers are only permitted to be used with MATLAB in accordance with the MathWorks Software License Agreement, and must not be shared by multiple users.

官方 README 紧接着说明：如果需要支持共享或集中式 server，请联系 MathWorks。官方 server 的
LICENSE.md 还要求修改与衍生版本「licensed solely for use in conjunction with MathWorks products」。

因此**不要把官方 skills 或二进制 vendor 进本仓库**：本仓库是 MIT 许可，而官方代码的使用被限制在
MathWorks 产品范围内，两者直接冲突。正确做法是让用户自行安装官方工具包，本仓库只做配置与文档衔接。

## 5. 本地 vs Online 差异

| 维度 | `local` 后端 | `online` 后端 |
|---|---|---|
| 依赖 | 本机 MATLAB（R2019a+）或 GNU Octave；无浏览器 | 本机 Edge（开 CDP）+ 已登录的 MATLAB Online 会话 |
| `cwd` 语义 | 本机文件系统路径 | MATLAB Drive 路径（支持中文/Unicode 路径） |
| 纯 ASCII 限制 | **无**，路径/文件名可用中文 | 已支持透明中转：脚本名、数据文件、`cwd` 与回读路径均可用中文/Unicode（底层自动通过临时 ASCII 别名或字符码表达式中转，命令行仍不直接输入非 ASCII 字符） |
| 图窗 | driver 自动导出 PNG（`exportgraphics`，失败回退 `print`；Octave 用 `print`） | 默认取图窗 canvas 的 `toDataURL('image/png')`（设备像素）；`highRes: true` 可走 MATLAB `exportgraphics` 导出 72–600 dpi 报告图 |
| 静态检查 / 工作区 | `matlab_check_code`（MATLAB `checkcode` / Octave parser）、`matlab_workspace`（`persistWorkspace: true` 时读 `.mat` 快照） | `matlab_check_code`（`checkcode`）、`matlab_workspace`（base `whos` 元数据） |
| 产物路径 | 系统临时目录 `dsh-local-*`（保留到下一次运行开始前） | MATLAB Drive（`matlab_read_file` 经命令行分块回读） |
| 超时与进程 | 超时/取消时强杀**整棵进程树**（Windows `taskkill /T /F`，POSIX 进程组 `SIGKILL`） | 用结束哨兵判断完成；`busy-timeout` 只报忙碌，无法杀远端会话进程 |
| 浏览器 | 不需要 | 必需，且窗口保持可见更可靠 |
| 许可证 | MATLAB 需有效许可；Octave 不需要 | 需要 MATLAB Online 许可（本项目不处理登录/凭据） |

## 6. 已知限制与验证状态

- **开发机没有 MATLAB/Octave**：`local` 后端目前只有单元测试与「真实子进程 + 假引擎」集成测试
  通过，**尚未在真实引擎上端到端验证**。
  首次在实机使用请先跑 `matlab_session_status`（`deep: true`），确认版本与工具链后再跑正式脚本。
- **Octave 差异**：Octave 没有 `license()`，所以深度探针的 Signal Toolbox 字段为「未知」；
  它也没有 MATLAB 的 `exportgraphics`，图窗走 `print`；部分 MATLAB 专有函数/工具箱不可用。
- **`-batch` 版本门槛**：MATLAB `-batch` 需要 R2019a+；官方 MCP Server 需要 R2021a+。
- **路径与权限**：`localExecutable` 必须存在且可执行（POSIX 还检查执行位）；Windows PATH 变更后
  需要重开终端/宿主。
- **本仓库未 vendor 官方代码**：官方 server / skills / 工具包需用户自行安装并接受其许可；
  本仓库与 MathWorks 无关联。
- **Online 自动化不在官方支持范围**：仅有 MATLAB Online 时请自行确认许可与机构规定允许自动化访问
  （见 README 的免责声明）。
