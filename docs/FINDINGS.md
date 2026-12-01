# 实测事实：MATLAB Online 页面结构与 CDP 协议

> 全部结论来自 2026-12-01 在真实环境上的实测：`MATLAB Online R2026b`、`Microsoft Edge 143.0.3650.80`、Windows 11、Node v24.16.0。
> 标注「需复核」的条目随 MATLAB 版本而变化。

## 1. 连接方式

### 必须用独立 `--user-data-dir`

Chromium 136 起（Edge 同源），使用**默认** user-data-dir 时 `--remote-debugging-port` 会被忽略。所以必须：

```powershell
Start-Process msedge -ArgumentList @(
  "--remote-debugging-port=9222",
  "--user-data-dir=C:\...\.dsh\edge-matlab",
  "--no-first-run", "--no-default-browser-check"
)
```

**副作用（实测）**：全新 profile 在 Edge 自动用 Windows 账号登录后会**同步用户的扩展**（实测同步进来 5 个扩展 + 一个 Adblock content script 的 isolated world）。自动化 profile 建议加 `--disable-extensions`。

### 不需要 playwright

Node ≥ 22 自带全局 `WebSocket` 与 `fetch`，直接用 CDP：

| 用途 | 端点 |
|---|---|
| 版本/浏览器 | `GET http://127.0.0.1:9222/json/version` |
| 目标列表 | `GET http://127.0.0.1:9222/json/list` |
| 页面会话 | `ws://...`（每个 target 的 `webSocketDebuggerUrl`） |

## 2. 登录与进入 IDE

- 未登录时目标页标题是 `MathWorks Account Sign In`，URL 在 `login.mathworks.com/embedded-login/...`。
- 登录后跳回 `https://matlab.mathworks.com/`，标题 `MATLAB Home`。
- 进入 IDE 的控件是 **`<button>`，不是链接**：

```js
[...document.querySelectorAll('button')].find(e => /MATLAB\s*Online/i.test(e.innerText)).click()
```

点击后**同一个标签页**内 SPA 切换，`<title>` 变为 `MATLAB`。

## 3. IDE 在跨域 iframe 里（关键）

```
https://matlab.mathworks.com/            ← 主页面，body 内只有一个 iframe
  └─ iframe → https://matlab-1b.mathworks.com/matlab/ui/R427387d161/ui/webgui/src/index-matlabonlineserver.html?...
```

实测要点：

1. **该 iframe 不是独立 CDP target**——`/json/list` 里没有 `type: iframe` 的条目（OOPIF 未暴露）。
2. 因此 `Runtime.evaluate` 在主上下文里只能看到 `document.body.children`，看不到 IDE。
3. 正确做法：`Runtime.enable`，收集 `Runtime.executionContextCreated` 事件，按 `origin` 匹配后带 `contextId` 求值：

```js
// 实测拿到的两个 default 上下文
// { origin: "https://matlab.mathworks.com",     frameId: <主框架>, isDefault: true }
// { origin: "https://matlab-1b.mathworks.com",  frameId: <iframe>, isDefault: true }
```

4. URL 里的 `R427387d161` 是**构建哈希**，MATLAB 每次发版都变 —— 不能拿它做选择器条件，但非常适合做**版本探测**。

## 4. 命令行窗口

### 输入区：两个同名 `keyCapture`

实测 `document.querySelectorAll('textarea.keyCapture')` 返回 **2 个**：

| 索引 | 位置 | `aria-label` | 归属 |
|---|---|---|---|
| 0 | 底部（y≈712~763） | `Command Window` | 命令行窗口 |
| 1 | 中部（y≈212） | `null` | **代码编辑器** |

两者 class 完全一样。**第一次实现时按 `querySelector` 取第一个元素、且 `focus()` 未生效，导致字符被注入用户正在编辑的 `code1.m`，污染了真实文件。**

→ 硬规则：**打字前必须断言** `document.activeElement` 是 `TEXTAREA` 且 `aria-label === 'Command Window'`，否则拒绝输入。`src/cdp.mjs` 的 `--guard` 即此实现。

### 输入必须用真实键盘事件

应用监听 `keydown`（Dojo 组件），直接给 `textarea.value` 赋值**不会**被识别。

```js
// 每个可打印字符
Input.dispatchKeyEvent { type:'keyDown', key:ch, code:keyCodeName(ch), text:ch,
                         unmodifiedText:ch, windowsVirtualKeyCode:..., nativeVirtualKeyCode:... }
Input.dispatchKeyEvent { type:'keyUp', ...同 base，但去掉 text/unmodifiedText }
// 回车
Input.dispatchKeyEvent { type:'rawKeyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 }
Input.dispatchKeyEvent { type:'char',      key:'Enter', text:'\r', unmodifiedText:'\r' }
Input.dispatchKeyEvent { type:'keyUp',     key:'Enter' }
```

逐字符间隔 ~10 ms 足够。

## 5. 完成判定（执行同步点）

命令行窗口上有两个 `aria-live` 区域：

| 选择器 | 内容 |
|---|---|
| `.commandWindowLiveRegion.commandWindowLiveRegion`（历史/状态） | `就绪提示符` / `忙碌提示符` |
| `.liveOutputRegion` | 最近一次执行的输出文本 |

这是**天然的同步点**，比 `sleep` 可靠得多：提交 → 等状态变 `忙碌` → 再等变回 `就绪` → 读 `.liveOutputRegion`。

> ⚠️ **不要用本地化文案做判定条件。** `就绪提示符` 只是中文界面的取值，英文环境是 `Ready` / `Busy`，日文又是别的。产品实现必须改用 `[aria-live]` 区域 + 结构特征，或对照已知语言字典。

## 6. 读输出的三个坑

1. **长输出被截断。** 实测 `ver()` 的输出末尾出现「输出已截断。文本超出命令行窗口显示的最大行长度」——命令行窗口有单行长度上限。
2. **`innerText` 会残留陈旧内容。** 执行 `clc` 后，`.commandWindowView.innerText` 仍可能返回清屏前的内容；**截图才是权威状态**。这与内部虚拟化滚动/隐藏节点有关。
3. **不要抓整个窗口的 innerText**——它会包含历史滚动区，取"最后一段"极易错位（本项目原型就因 `lastIndexOf` 命中了命令回显而读错结果）。

**推荐策略**：提交前 `clc`，用唯一哨兵包裹，从 `.liveOutputRegion` 取区间：

```matlab
clc; fprintf('<<<DSH:BEGIN:1847>>>\n'); disp(1+1); fprintf('<<<DSH:END:1847>>>\n')
```

## 7. 环境能力（本账号实测）

`license('test',...)` 与 `exist(...)` 结果：

| 项 | 值 |
|---|---|
| Signal Processing Toolbox | ✅ `1` |
| Control System Toolbox | ✅ `1` |
| `rectpuls` / `impulse` / `tf` / `ode45` | ✅ 均存在 |
| `lfilter` | ❌（Python/scipy 名字，符合预期） |

→ 指导书中的 MATLAB 代码基本可以照原样运行；`rectpuls`、`impulse`、`tf` 均可用，**不需要**改写成 base MATLAB 替代实现。

## 8. 待验证

- [ ] 会话空闲超时后的行为与恢复路径
- [ ] 图形窗口（figure canvas）的截图质量与导出方式
- [ ] 从 MATLAB Drive 把文件批量下载回本地的可行路径（`Browser.setDownloadBehavior` + Files 面板）
- [ ] 英文界面下的状态文案，用于验证"去本地化"方案
- [ ] 多文件上传（`DOM.setFileInputFiles`）到 MATLAB Drive
