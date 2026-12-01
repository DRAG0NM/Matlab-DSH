# 竞品与先行者调研

> 调研时间：2026-12-01。结论会影响本项目的定位，修改前请先读。

## 一、官方：MathWorks 已经下场了

这是最重要的事实，**它改变了本项目的定位**。

| 项目 | 是什么 | 关键限制 |
|---|---|---|
| [matlab/matlab-mcp-server](https://github.com/matlab/matlab-mcp-server) | 官方 MCP Server（Go 编写，开源） | **必须本地安装 MATLAB R2021a+** |
| [matlab/matlab-agentic-toolkit](https://github.com/matlab/matlab-agentic-toolkit) | 官方工具包：装 MCP Server + 100+ 精选 skills | 同上 |
| [matlab/agentic-toolkit-installer](https://github.com/matlab/agentic-toolkit-installer) | 一键配置 Claude Code / Copilot / Codex / Gemini | 同上 |

官方 MCP Server 提供的工具（`evaluate_matlab_code` / `run_matlab_file` / `run_matlab_test_file` / `check_matlab_code` / `detect_matlab_toolboxes`）正是我们想要的能力集合。

### 会话模式

`--matlab-session-mode`：

- `new`：MCP server 启动一个新的 MATLAB；
- `auto`（默认）：优先连已有会话，找不到就新建；
- `existing`：连已有会话（R2023a+），需要在 MATLAB 命令行执行 `./matlab-mcp-server --setup-matlab` 装一次 toolbox，再运行 `shareMATLABSession()`。

### 对我们的三个直接结论

1. **「AI 操控 MATLAB」的合法性疑虑基本消除**。MathWorks 官方提供并在市场推广这条路径，`evaluate_matlab_code` 这类工具就是官方设计。
2. **但它只覆盖本地 MATLAB**。官方 README 里没有任何 MATLAB Online / 云端的接入方式——`shareMATLABSession()` 需要本地进程。所以：
   - 有本地 MATLAB 的用户 → 用官方 server，我们的浏览器方案是多余的；
   - **只有 MATLAB Online 的用户 → 官方没有方案，这是我们的真实空缺**。
3. **不要重复造轮子**。本项目的正确形态是：
   - 对本地用户：作为 DSH 的**配置层**，把官方 MCP Server 接进来（MCP client 一行配置）；
   - 对 Online 用户：提供官方缺失的**浏览器后端**。

### 许可注意（原话）

> MCP servers are only permitted to be used with MATLAB in accordance with the MathWorks Software License Agreement, and must not be shared by multiple users. Contact MathWorks if you need to support shared or centralized server use.

官方 server 的 LICENSE.md 还要求：修改与衍生版本「licensed solely for use in conjunction with MathWorks products」。

→ **不要把官方的 skills 或二进制 vendor 进本仓库**（本仓库是 MIT，会冲突）。让用户自行安装官方工具包，我们只做配置与衔接。

## 二、第三方：都在做「本地进程」这一件事

| 项目 | 语言/机制 | 备注 |
|---|---|---|
| [jklinry/matlab-mcp-server](https://github.com/jklinry/matlab-mcp-server) | 桥接 Codex/Claude 与本地 MATLAB & Simulink | 与官方同赛道 |
| [matlab-mcp-python (PyPI)](https://pypi.org/project/matlab-mcp-python/) | Python + MATLAB Engine API | 含 Plotly 图、异步长任务、引擎池 |
| [fmcato/octave-mcp](https://github.com/fmcato/octave-mcp) | Go + GNU Octave | **不需要 MATLAB 许可** |
| [scicompute-mcp](https://pypi.org/project/scicompute-mcp/) | 多后端（Mathematica/Octave/Python/R/Sage） | 含 Octave 后端 |

**共同点：全部基于本地可执行进程（MATLAB Engine / CLI / Octave CLI）。没有一个支持 MATLAB Online。**

这印证了空缺的真实性，也说明"浏览器驱动"是这块领域里唯一没人做、且官方明确不做的方向。

## 三、对仓库的影响

1. `README.md` 的定位句要改：不是"MATLAB 执行工具"，而是"**补上官方工具链缺失的 MATLAB Online 后端**，并把官方 MCP Server 接进 DSH"。
2. 不要做"通用浏览器自动化"，只做 MATLAB Online 这一个场景。
3. 双后端设计从"可选优化"升级为核心架构：
   - `local` 后端 → 委托官方 `matlab-mcp-server`（我们不重写）；
   - `online` 后端 → 本项目唯一的自研部分。
4. 官方 skills 通过文档引导用户安装，不 vendor。
5. 风险章节要更新：条款风险下降（官方背书方向），但"MATLAB Online 自动化"仍然不在官方支持范围内，需用户自判。
