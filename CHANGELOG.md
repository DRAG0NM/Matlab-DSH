# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
并使用 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 变更
- 源码从零散 `.mjs` 迁移到 TypeScript：`src/cdp/`（CDP 客户端 / 帧选择 / 键映射）、`src/matlab/`（执行器 / 下载器 / 文件面板）、`src/cli/`（CLI 入口），`lib/` 为构建产物；运行时仍零依赖
- 测试改用 Node 内置 `node:test`，覆盖键映射、`pickPage` 打分、哨兵提取
- MATLAB 端 helper 从 `src/matlab/dsh_run.m` 移到仓库根 `matlab/dsh_run.m`

### 计划中
- `v0.2`：DSH bundle 骨架（manifest + `cordis.patch.yml` + locale + 图标）与 `matlab_run` 工具
- `v0.3`：`matlab_screenshot`、哨兵输出协议、错误模型、启动自检
- `v0.4`：本地后端（`matlab -batch` / Octave）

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
- 尚未实现 DSH 插件包本体
