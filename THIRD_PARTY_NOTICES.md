# Third-Party Notices / 第三方声明

`@drag0nm/matlab-dsh` is an independent MIT-licensed project. It does **not** vendor or redistribute any
third-party binary, source tree, skill package or private protocol implementation. This file documents
the dependencies it builds on, for transparency only.

本项目是独立的 MIT 项目，**不 vendor、不再分发**任何第三方二进制、源码树、skills 包或私有协议实现。
本文件仅用于说明它依赖的第三方组件。

## Runtime dependencies / 运行时依赖

Only one package is a real runtime dependency; DSH provides the rest as host services (peer dependencies).

| Package | Version | License | Role |
|---|---|---|---|
| `@deepseek-ai/schemastery` | `^3.19.0` (resolves `3.21.0` with DSH 0.4) | MIT | Declarative plugin configuration schema and defaults |
| `@deepseek-ai/cordis` (peer) | `>=4.1.0 <5.0.0` | MIT | Plugin host / context provided by DSH |
| `@deepseek-ai/dsh-tools` (peer) | `>=0.2.2-rc.5 <0.3.0 \|\| >=0.3.0-rc.4 <0.4.0 \|\| >=0.4.0-rc.2 <0.5.0` | MIT | Tool definition and execution APIs provided by DSH |

Everything else the plugin uses is a Node.js built-in (`node:fs`, `node:child_process`, `node:path`,
`node:os`, `node:url`, global `fetch`/`WebSocket` on Node ≥ 22). No browser automation library, no
Playwright/Puppeteer, no HTTP client package.

插件其余能力全部来自 Node 内置模块；不使用 Playwright/Puppeteer 等浏览器自动化库，也不引入 HTTP 客户端包。

## Development dependencies / 开发依赖

| Package | Version (package.json range) | Installed | License | Role |
|---|---|---|---|---|
| `@deepseek-ai/cordis` | `4.3.0` | 4.3.0 | MIT | Type/context surface for plugin tests |
| `@deepseek-ai/dsh-attachment` | `0.4.0-rc.2` | 0.4.0-rc.2 | MIT | Tool result image attachment types |
| `@deepseek-ai/dsh-llm` | `0.4.0-rc.2` | 0.4.0-rc.2 | MIT | LLM content-block types |
| `@deepseek-ai/dsh-package-manifest` | `0.4.0-rc.2` | 0.4.0-rc.2 | MIT | Package manifest helpers used by build scripts |
| `@deepseek-ai/dsh-tools` | `0.4.0-rc.2` | 0.4.0-rc.2 | MIT | `defineTool` for unit tests |
| `@deepseek-ai/schemastery` | `3.21.0` | 3.21.0 | MIT | Config schema in tests |
| `typescript` | `^5.9.3` | 5.9.3 | Apache-2.0 | Build and type checking |
| `@types/node` | `^24.19.4` | 24.19.4 | MIT | Node.js type definitions |

License texts are shipped by each package (see `node_modules/<package>/LICENSE` or the upstream
repository). This project does not modify them.

各依赖的许可证原文随包分发（见 `node_modules/<package>/LICENSE` 或上游仓库），本项目未修改它们。

## Not bundled / 不在本仓库中

The following are **not** part of this repository and are **not** redistributed by it. Users install
and license them separately:

- MathWorks **MATLAB MCP Server** (`matlab/matlab-mcp-server`) and **Agentic Toolkit**
  (`matlab/matlab-agentic-toolkit`) binaries, skills and toolboxes. The plugin only *detects* an
  installed `matlab-mcp-server` for status reporting and documents how to bridge it; it does not
  download, install, embed or modify it.
- MathWorks **MATLAB** / MATLAB Online and **GNU Octave** binaries or runtimes. Users run their own
  licensed installations.
- Any MATLAB Online private protocol or WebSocket implementation. Only the visible UI and the page's
  own rendering are used, as documented in `docs/DESIGN.md`.

上述官方 server、skills、MATLAB/Octave 二进制均需用户自行安装并遵守各自许可；本仓库只做检测与文档衔接，
不下载、不安装、不内嵌、不修改它们。

## Licensing boundaries / 许可边界

- This repository: **MIT** (see `LICENSE`).
- MathWorks' MATLAB MCP Server is distributed under its own licence and may only be used in accordance
  with the MathWorks Software License Agreement; it “must not be shared by multiple users”. Do not
  copy its code or skills into this MIT repository.
- MATLAB and Simulink are trademarks of The MathWorks, Inc. This project is not affiliated with or
  endorsed by MathWorks.
