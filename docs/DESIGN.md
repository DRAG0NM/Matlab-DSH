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
│ Tools（agent 可见）                               │
│  matlab_run / matlab_upload_and_run               │
│  matlab_screenshot / matlab_session_status        │
└───────────────────────┬──────────────────────────┘
                        │ 统一的执行语义与错误模型
┌───────────────────────▼──────────────────────────┐
│ Backend（可切换）                                  │
│  ├─ online: MatlabOnlineBackend（浏览器驱动）      │
│  └─ local : LocalMatlabBackend（matlab -batch）    │
└───────────────────────┬──────────────────────────┘
                        │
┌───────────────────────▼──────────────────────────┐
│ Transport                                         │
│  ├─ CdpClient（零依赖，Node ≥ 22）                 │
│  └─ ChromeLauncher（独立 profile + 调试端口）      │
└──────────────────────────────────────────────────┘
```

`src/cdp.mjs` 是 Transport 层的最小实现，已在其上验证了全部页面事实（见 `FINDINGS.md`）。

## 工具面（草稿）

| 工具 | 入参 | 返回 |
|---|---|---|
| `matlab_run` | `code`, `backend?`, `timeoutMs?` | 文本输出、执行耗时、是否有警告/错误 |
| `matlab_upload_and_run` | 本地 `.m` 路径列表、`script?` | 上传后的执行输出 + 产物文件清单 |
| `matlab_screenshot` | `figureName?` | 图片（直接交给多模态模型看波形） |
| `matlab_session_status` | — | 后端、登录态、检测到的 MATLAB 版本/构建哈希、工具箱可用性 |

设计原则：**执行类工具一次调用返回完整可判断的结果**，不要让模型用 4-5 次调用拼一次执行（当前原型的往返成本就是教训）。

## 错误模型

错误必须**可区分且可行动**，因为它们决定 agent 下一步做什么：

| 错误码 | 含义 | agent 应做 |
|---|---|---|
| `needs-login` | 会话失效或未登录 | 停手，请用户手动登录 |
| `ui-changed` | 关键选择器 / 构建哈希不匹配 | 停手，报告版本，不要瞎点 |
| `busy-timeout` | 超过 `timeoutMs` 仍为忙碌 | 报告，可重试一次 |
| `toolbox-missing` | 需要的工具箱未授权 | 建议替代写法 |
| `output-truncated` | 输出超限 | 建议落盘后读文件 |
| `focus-refused` | 焦点不在命令行窗口 | 内部错误，拒绝输入（防污染） |

## 自检（专业性的关键）

插件启动 / 首次调用时做一次**能力探针**，失败就明确报版本不匹配而不是产生乱七八糟的行为：

1. 探测 IDE 构建哈希（iframe URL 里的 `R<hash>`）并上报；
2. 断言关键结构存在（`:has(textarea.keyCapture)`、`[aria-live]` 状态区、`.liveOutputRegion`）；
3. 断言 `Signal_Toolbox` / `Control_Toolbox` 授权状态；
4. 维护一张「已验证版本」表，未列出的版本标记为 `untested`，照常运行但提示。

## 执行协议

```matlab
clc;
fprintf('<<<DSH:BEGIN:%TOKEN%>>>\n');
<用户代码>
fprintf('\n<<<DSH:END:%TOKEN%>>>\n');
```

- 用唯一 token 收敛输出，避免读到历史回显；
- 超长输出自动改走 `diary` 落盘 + 文件回读；
- 执行前记录 `.liveOutputRegion` 的初始状态，执行后只取增量。

## 安全边界

1. 只连 **localhost** 的 CDP 端口，且端口由本插件启动的浏览器创建；
2. `--allowed-origins` 白名单到 `matlab.mathworks.com` / `mathworks.com` 域；
3. 不读取、不导出、不持久化任何 cookie 或凭据；
4. 破坏性操作（删文件、清工作区）需要在工具层显式确认开关；
5. 会话目录（profile）可随时整体删除，不留残留。

## 路线图

| 版本 | 内容 |
|---|---|
| `v0.1` | CDP 驱动 + 事实文档（**当前**） |
| `v0.1.1` | TypeScript 迁移：源码分层为 `src/cdp` + `src/matlab` + `src/cli`，`lib/` 为构建产物，新增 `node:test` 单测 |
| `v0.2` | DSH bundle 骨架：`package.json` + `cordis.patch.yml` + locale + 图标 + `matlab_run` 单工具 |
| `v0.3` | `matlab_screenshot` + 哨兵输出协议 + 错误模型 + 自检 |
| `v0.4` | 本地后端（`matlab -batch` / Octave），Online 降为可选 |
| `v0.5` | 文件上传/下载、产物收集 |
| `v1.0` | 双语文档、详情页、索引条目、CI 发布 |

## 未决问题

- **DSH 宿主内如何拉起 GUI 浏览器**：插件跑在 Electron 主进程，`spawn` 一个 GUI 进程在 Windows 上是否需要特殊处理（实测从 pwsh 启动可正常工作，宿主内待验证）。
- **同一 profile 的并发**：Playwright/Chrome 的 profile 同一时刻只能被一个实例使用；多 session 并发需要排队或独立 profile。
- **长时任务**：MATLAB Online 空闲会断连，工具需要"重连并续跑"还是"失败重试"，取决于实测。
