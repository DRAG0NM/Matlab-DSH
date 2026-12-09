# dsh-matlab-online

[English](README.md) · [简体中文](README.zh-CN.md)

> 让 DeepSeek Harness 的 agent 跑 MATLAB —— 在本机 **MATLAB / GNU Octave** 上，或在你自己的**已登录 MATLAB Online** 会话里。

![插件预览](docs/preview.svg)

**状态：** `v1.0.0-alpha.0` · 7 个工具 · 后端：**Local + Online**

`DSH >= 0.2.2-rc.5` · `Node >= 22` · `Backends Local + Online` · `License MIT`

## 为什么做这个

学生和科研场景里常见的组合是：**有 MATLAB Online 许可，但装不了本地 MATLAB**（几个 GB、要激活、共用机房）。MathWorks 官方的 [MATLAB MCP Server](https://github.com/matlab/matlab-mcp-server) 与 [Agentic Toolkit](https://github.com/matlab/matlab-agentic-toolkit) **只支持本地 MATLAB** —— `shareMATLABSession()` 需要一个本机进程；第三方实现（`matlab-mcp-python`、`octave-mcp` 等）也都依赖本地可执行文件。

**MATLAB Online 是官方的空缺**，本项目补的就是它；本机有引擎时也直接驱动本机。

| 后端 | 依赖 | 状态 |
|---|---|---|
| `online` | 你自己的 MATLAB Online 会话 + 开了调试端口的 Edge | 稳定（真机验证） |
| `local` | 本机 MATLAB（`-batch`，R2019a+）或 GNU Octave | 代码、单测与真实子进程假引擎测试通过；**尚未在真实本地引擎上跑过** |

本项目是独立的 MIT 实现：不 vendor 任何 MathWorks 二进制、skills 或私有协议代码（见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。

## 安装（DSH 插件）

### 作为插件 bundle 安装

```text
DSH → 插件 → 添加插件 → 选择本目录
```

或由 agent 执行 `plugin_manager` 的 `install_bundle`（target 为本目录绝对路径）。

### Online 前置条件（插件不会替你启动浏览器）

1. 用**独立 profile** 启动开了调试端口的 Edge：

   ```powershell
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --remote-debugging-port=9222 `
     --user-data-dir="$env:USERPROFILE\.dsh\edge-matlab" `
     --disable-extensions `
     https://matlab.mathworks.com
   ```

   > Chromium 136 起，默认 profile 会忽略 `--remote-debugging-port`，必须给独立 `--user-data-dir`。

2. 在弹出的窗口里**手动登录** MathWorks 账号，点「打开 MATLAB Online」，等命令行窗口出现。

请保持 Edge 窗口可见（不要最小化）：后台节流会让文件面板与命令行窗口的更新变慢甚至停更。

### Local 前置条件

安装 MATLAB 或 GNU Octave 并确保在 `PATH` 里（或用 `localExecutable` 指定完整路径）。引擎发现规则、官方 `matlab-mcp-server` 衔接与许可注意见 **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)**。

## 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `backend` | `auto` | `auto`（优先本地，找不到回退 online）\| `online` \| `local` |
| `localEngine` | `auto` | `auto`（MATLAB → Octave）\| `matlab` \| `octave` |
| `localExecutable` | `''` | 显式指定 `matlab` / `octave-cli` 的完整路径；非空时优先使用 |
| `persistWorkspace` | `false` | 跨调用保留变量（Online 用 MATLAB base 工作区；Local 用原子 `.mat` 快照） |
| `cleanupTempScripts` | `true` | 删除一次性 `dsh_code_*.m` / `dsh_readfile_*.m`；不删 `.log`，也绝不碰用户自己的 `.m` |
| `cdpPort` | `9222` | Edge 的 DevTools Protocol 端口（仅 online） |
| `frame` | `matlab-1b` | IDE iframe 的 origin 子串（仅 online） |
| `timeoutSeconds` | `180` | 单次调用默认超时；出图多的脚本要调大 |

配置写在插件配置里（与 `cordis.patch.yml` 的 config 同一份）：

```yaml
- insert:
    - id: matlab-online
      name: dsh-matlab-online
      config:
        backend: auto
        persistWorkspace: false
        cleanupTempScripts: true
        cdpPort: 9222
```

## 工具

| 工具 | 参数 | Online | Local |
|---|---|---|---|
| `matlab_run` | `code`, `timeoutSeconds?`, `persistWorkspace?` | 把代码敲进 MATLAB Online 命令行，完整输出写进 Drive 的 `.log`，返回尾部（被截断时有显式标记） | 在隔离临时目录里跑 `matlab -batch` / `octave-cli --eval` |
| `matlab_upload_and_run` | `main`, `files?`, `cwd?`, `timeoutSeconds?`, `persistWorkspace?` | 上传脚本与配套数据，以脚本目录为工作目录运行；中文名走临时 ASCII 别名中转 | 把文件复制进临时运行目录后执行 |
| `matlab_check_code` | `code` 或 `path`, `timeoutSeconds?` | 对临时脚本跑 `checkcode`，返回结构化 `issues`（`line`、`column`、`severity`、`message`） | MATLAB 用 `checkcode`；Octave 做 parser 级语法检查 |
| `matlab_workspace` | `timeoutSeconds?` | 列出 base 工作区变量的元数据（`name`、`size`、`class`、`bytes`），从不返回矩阵内容 | `persistWorkspace` 开启时报告保存的 `.mat` 快照 |
| `matlab_screenshot` | `figure?`, `highRes?`, `dpi?` | 默认导出图窗 canvas（设备像素）；`highRes` 用 `exportgraphics` 生成 72–600 dpi 报告图，经中转副本回读 | 读取本地 driver 导出的 PNG |
| `matlab_read_file` | `path`, `timeoutSeconds?` | 经命令行窗口回读 MATLAB Drive 文件（校验和、256KB 上限、允许中文路径） | 直接读本地文件 |
| `matlab_session_status` | `deep?` | 页面/登录/IDE 状态、构建哈希、结构检查；`deep` 附加 pwd、release、工具箱 | 引擎类型、路径、版本与官方 `matlab-mcp-server` 检测 |

失败一律带稳定错误码与下一步建议（`needs-login`、`ide-closed`、`busy-timeout`、`ui-changed`、`focus-refused`、`no-figures`、`local-unavailable` …），agent 不用猜。

## 安全边界（设计红线，不可协商）

1. **不接触凭据。** 不读密码、不接管登录、不导出 cookie。
2. **不绕过访问控制。** 只驱动用户已授权、已手动登录的会话。
3. **不碰私有协议。** 只操作可见界面与页面自身渲染，不逆向 MATLAB Online 的 WebSocket 协议。
4. **不提供服务化代跑。** 不做「帮你跑 MATLAB」的托管服务。

## 真机实测（Edge 143 + CDP 9222 + MATLAB Online R2026b，构建 R427387d161）

Local 后端目前用真实子进程假引擎验证，测试机上没有真实 MATLAB/Octave。

| 环节 | 结果 |
|---|---|
| 快速输入 | `Input.insertText`：403 字符命令 ~5 ms 上屏、端到端 ~1.0 s（逐字输入 ~6.6 s / 8.0 s）；116 字符 6 ms / 681 ms vs 2.9 s / 3.7 s；无丢字或错序 |
| helper 复用 | 版本升级后首次安装 ~6.2 s；热运行 ~2.1–2.6 s（Wave 1 前约 5.6 s） |
| 输出窗口 | 300 行短行与单行 1200 字符时，尾部落盘提示行仍带 `已省略前面 N 字符`；完整 `.log` 字节级校验通过 |
| 回读 | 480 B 块 / 0.08 s 间隔：8 KB 约 1.9–2.2 s（≈4 KB/s），600 B 日志约 2.6–4.4 s，`attempts=1`；50 KB 文本约 11.9 s |
| 清理 | 一次性脚本与回读 helper 自动删除；`.log` 保留 |
| 中文中转 | 中文脚本/数据名上传并运行（2.8 s）；中文结果文件回读（3.6 s），本地保留原文件名、内容一致 |
| 高清截图 | 300 dpi 报告图：**≈1965×1575**（随图窗尺寸变化）、约 91 KB、单图约 31 s（4 图约 188 s）；中转临时文件已清理 |
| 工作区 | `persistWorkspace` 跨调用读变量；关闭时保持隔离；`matlab_workspace` 不再污染 `ans`/`i`/`p`/`r` |
| 会话自检 | `deep` 探针返回 pwd `/MATLAB Drive`、release `R2026b`、version `26.2`，Signal/Control 工具箱可用 |

## 文档

- **[docs/DESIGN.md](docs/DESIGN.md)** — 架构、工具面、错误模型、安全边界、路线图
- **[docs/FINDINGS.md](docs/FINDINGS.md)** — MATLAB Online 页面结构与 CDP 行为的实测事实（含 Wave 0–3 踩坑）
- **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)** — 本地引擎安装/发现、官方 `matlab-mcp-server` 衔接、本地 vs Online 差异
- **[docs/PUBLISHING.md](docs/PUBLISHING.md)** — 插件如何经 DSH 索引分发
- **[docs/PRIOR-ART.md](docs/PRIOR-ART.md)** — 官方与第三方同类项目调研
- **[docs/DETAIL.md](docs/DETAIL.md)** / **[docs/DETAIL.zh.md](docs/DETAIL.zh.md)** — 插件详情页
- **[CHANGELOG.md](CHANGELOG.md)** · **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**

## 免责声明

本项目**未获 MathWorks 认可**，与 MathWorks 无任何关联。MATLAB 是 The MathWorks, Inc. 的商标。许多许可条款禁止对服务进行自动化访问；**使用前请自行确认你的许可与所在机构规定允许这样做**。作者不对任何账号、许可或数据后果负责。

## 许可证

[MIT](LICENSE)
