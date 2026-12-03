# dsh-matlab-online

> 让 AI Agent 在你的浏览器里操作 **MATLAB Online** —— 用你自己的登录会话，不碰凭据、不绕访问控制。

**状态：`v1.0.0-alpha`** —— 已可作为 DSH 插件安装，提供 5 个工具：
`matlab_run`（执行代码）、`matlab_upload_and_run`（上传本地脚本与数据后运行）、
`matlab_screenshot`（把图窗截图回传给模型）、`matlab_read_file`（把 MATLAB Drive 里的产物读回本地）、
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
| `local` | 本地 MATLAB / Octave | 路线图 v0.4（官方 MCP Server 已覆盖，届时只做衔接） |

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
| `cdpPort` | `9222` | 本机 Edge 的 CDP 调试端口 |
| `frame` | `matlab-1b` | IDE iframe 的 origin 子串，用于定位执行上下文 |
| `timeoutSeconds` | `180` | 单次执行默认超时；出图多的脚本要调大 |

### 工具

| 工具 | 作用 |
|---|---|
| `matlab_run` | 把 MATLAB 代码送进 MATLAB Online 命令行并返回输出；`timeoutSeconds` 可按次覆盖 |
| `matlab_upload_and_run` | 上传本地 `.m` 脚本 + 配套数据文件后运行；脚本在上传目录里执行，相对路径能读到同批数据 |
| `matlab_screenshot` | 直接导出打开着的图窗 canvas（设备像素、所见即所得），随工具结果回传图片 |
| `matlab_read_file` | 把 MATLAB Drive 里的文件读回本地：UTF-8 文本直接内联返回（超长截断），二进制保存到本地并返回路径；单文件上限 256KB，路径需纯 ASCII |
| `matlab_session_status` | 只读自检：是否登录、是否已进 IDE、构建哈希、关键结构是否齐全；`deep: true` 时附带 pwd / 版本 / 工具箱授权 |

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
| 错误路径 | ✅ 未登录、无图窗、序号越界、文件不存在/过大/非 ASCII 路径都返回带「下一步」的错误码 |

图窗截图不经过 `exportgraphics` 与文件下载：IDE 里每个图窗就是一个
`.figureContentPane` + `<canvas>`，直接遍历面板导出 `canvas.toDataURL('image/png')`
即可——不需要切换标签页，秒级完成，也不依赖 Files 面板。

真实用途验证：本项目已在 MATLAB Online 里完整跑完一份《信号与系统的时域分析》实验
（5 个步骤、24 张图、报告数据），见 `docs/FINDINGS.md` 里的实测记录。

完整的踩坑记录与页面结构事实在 **[docs/FINDINGS.md](docs/FINDINGS.md)** —— 这是本项目最有价值的资产。

## 文档

- **[docs/DESIGN.md](docs/DESIGN.md)** — 架构、工具面、错误模型、安全边界、路线图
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
