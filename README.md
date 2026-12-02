# dsh-matlab-online

> 让 AI Agent 在你的浏览器里操作 **MATLAB Online** —— 用你自己的登录会话，不碰凭据、不绕访问控制。

**状态：`v0.1.0-alpha` — 仅原型验证阶段。** 目前真正跑通的只有底层的 CDP 驱动（见 `src/cdp/`，TypeScript）与本文档记录的全部协议事实。DSH 插件包本身尚未实现，不建议安装使用。

## 为什么做这个

学生和科研场景里常见的组合是：**有 MATLAB Online 许可，但装不了本地 MATLAB**（几 GB、要激活、共用机房）。而现有 agent 工具链要么只认本地 `matlab -batch`，要么根本没有 MATLAB 支持。

这个项目给 DSH 加一层"MATLAB 执行"能力，后端可切：

| 后端 | 依赖 | 适用 |
|---|---|---|
| `online` | 你自己的 MATLAB Online 会话 + Edge | 没有本地许可，但学校给了 Online 账号 |
| `local` | 本地 MATLAB 或 Octave | 有本地环境，最稳、可 CI |

## 已经验证到什么程度

在真实的 MATLAB Online R2026b 会话上，用**零依赖**（Node ≥ 22 自带的 `fetch` / `WebSocket`，不装 playwright）完成整条链路：

| 环节 | 结果 |
|---|---|
| 连接带调试端口的独立 Edge | `Edg/143`，CDP 9222 |
| 进入跨域 iframe 里的 IDE | ✅ executionContext 匹配 `matlab-1b.mathworks.com` |
| 定位命令行窗口输入区 | ✅ `textarea.keyCapture[aria-label="Command Window"]` |
| 发送真实键盘输入 | ✅ `disp(1+1)` 正确落键 |
| 判断执行完成 | ✅ 实时区域 `忙碌提示符` → `就绪提示符` |
| 读取输出 | ✅ `2` / `CHAIN-OK 42` / `5` 均准确 |

完整的踩坑记录与页面结构事实在 **[docs/FINDINGS.md](docs/FINDINGS.md)** —— 这是本项目最有价值的资产。

## 文档

- **[docs/DESIGN.md](docs/DESIGN.md)** — 架构、工具面、错误模型、安全边界、路线图
- **[docs/FINDINGS.md](docs/FINDINGS.md)** — MATLAB Online 页面结构与 CDP 协议实测事实
- **[docs/PUBLISHING.md](docs/PUBLISHING.md)** — DSH 插件如何分发、如何被更多人看到（官方索引机制）

## 快速开始（原型，仅开发者）

```powershell
# 1. 起一个独立 profile 的 Edge，开 CDP 调试端口
$edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
Start-Process $edge -ArgumentList @(
  "--remote-debugging-port=9222",
  "--user-data-dir=$env:USERPROFILE\.dsh\edge-matlab",
  "https://matlab.mathworks.com"
)
# 2. 在弹出的窗口里手动登录 MathWorks，进入 MATLAB Online
# 3. 安装依赖并构建，然后驱动
npm install
npm run build
node lib/cli/cdp.js frames
node lib/cli/cdp.js eval --frame matlab-1b "document.title"
node lib/cli/cdp.js type --guard --frame matlab-1b "disp(1+1)"
node lib/cli/cdp.js key Enter
```

## 安全边界（设计红线，不可协商）

1. **不接触凭据。** 不读密码、不接管登录、不导出 cookie。
2. **不绕过访问控制。** 只驱动用户已授权、已手动登录的会话。
3. **不碰私有协议。** 只操作可见界面，不逆向 MATLAB Online 的 WebSocket 协议。
4. **不提供服务化代跑。** 不做"帮你跑 MATLAB"的托管服务。

## 免责声明

本项目**未获 MathWorks 认可**，与 MathWorks 无任何关联。MATLAB 是 The MathWorks, Inc. 的商标。
许多许可条款禁止对服务进行自动化访问。**使用本项目前，请自行确认你的许可与所在机构规定允许你这样做。** 作者不对任何账号、许可或数据后果负责。

## 许可证

[MIT](LICENSE)
