# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
并使用 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 计划中
- `v0.3`：`matlab_screenshot`（把 figure 作为图片返回给模型）、错误模型细分、启动自检
- `v0.4`：本地后端（`matlab -batch` / Octave），Online 降为可选
- `v0.5`：文件上传/下载与产物收集

## [0.2.0-alpha.0] - 2026-12-02

### 新增
- **成为可安装的 DSH bundle**：`package.json` 声明 `dsh.bundle.patch`，附 `cordis.patch.yml`、
  `locale/en.json`、`locale/zh.json`、原创 `icon.svg`
- **`matlab_run` 工具**：在用户自己已登录的 MATLAB Online 会话里执行代码并返回命令行输出；
  配置项 `cdpPort` / `frame` / `timeoutSeconds`，用 Schemastery 校验
- **GitHub Actions CI**：类型检查 → 构建 → 单元测试 → **校验 npm 打包清单**
  （防住 locale/icon/patch 漏打包这类常见问题）

### 变更
- 包入口改为 `lib/plugin.js`（插件），库 API 移到子路径 `./api`
- `peerDependencies` 锁 `@deepseek-ai/cordis@4.1.0` 与 `@deepseek-ai/dsh-tools@0.2.2-rc.5`，
  `dependencies` 只保留 `@deepseek-ai/schemastery`，其余为 devDependencies 提供类型

## [0.1.0-alpha] - 2026-12-01

### 新增
- 零依赖 CDP 驱动 `src/cdp.mjs`：目标发现、跨域 iframe 上下文求值、真实键盘输入、截图
- 焦点断言 `--guard`：拒绝在命令行窗口之外的元素上打字（防止污染用户文件）
- `docs/FINDINGS.md`：MATLAB Online R2026b 页面结构与协议的完整实测记录
- `docs/DESIGN.md`：分层架构、工具面、错误模型、安全边界、路线图
- `docs/PUBLISHING.md`：DSH 插件索引分发机制与曝光杠杆（官方文档依据）

### 已验证
- MATLAB Online R2026b + Edge 143 上完成「定位命令行窗口 → 键盘输入 → 等待就绪 → 读回输出」全链路
- 本账号 Signal Processing Toolbox / Control System Toolbox 均授权可用

### 已知问题
- 完成判定目前依赖中文界面文案（`就绪提示符`／`忙碌提示符`），英文环境需改用结构特征
- 超长输出会被命令行窗口截断，需改用落盘回读
