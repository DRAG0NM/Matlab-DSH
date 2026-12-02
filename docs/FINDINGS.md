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

## 8. 文件上传与产物下载（2026-12-02 实测补充）

### 上传：`#fileupload` + 文件选择器拦截

IDE 里有两个隐藏的 `<input type=file>`：`#fileupload`（多选）和 `#folderupload`。

跨域 iframe 里的节点**不能**用 `Runtime.evaluate` 拿到的 `objectId` 传给 `DOM.setFileInputFiles`（Chrome 报 `Object id doesn't reference a Node`）。正确做法是拦截文件选择器：

```
Page.setInterceptFileChooserDialog { enabled: true }
→ 在 iframe 上下文里 document.querySelector('#fileupload').click()
→ 等 Page.fileChooserOpened 事件，拿 backendNodeId
→ DOM.setFileInputFiles { files: [...], backendNodeId }
```

### 上传落点跟随"当前文件夹"

上传落在 Files 面板当前显示的文件夹，也就是 MATLAB 的 `pwd`。所以**先用 `cd` 切好目录，再上传**；不要在同一条命令里先 `cd` 再 `run`——脚本会被传到旧目录，`run` 必然找不到。

### 同名文件会弹「替换文件」确认框

重复上传同名文件时 MATLAB Online 会弹模态框，**把后续所有键盘输入卡死**（表现为 mrun 超时）。

处理：上传后检测并点击「全部替换」。或者给每次运行用唯一文件名。

### 中文不能"敲"进命令行

用 CDP 逐字符发键盘事件时，非 ASCII 字符（中文）会变成非法字符，MATLAB 报：

> 文本字符无效。请检查不受支持的符号、不可见的字符或非 ASCII 字符的粘贴。

所以：**路径、文件名、命令本身必须是纯 ASCII**；中文只能出现在上传的 `.m` 文件内容里（文件内 UTF-8 完全正常）。

### 命令行窗口只保留约 900 字符

实测 `.commandWindowView.innerText` 长度约 883 字符——**长输出的开始哨兵会被挤出窗口**。因此：

- 完成信号只能用**结束哨兵**（它总在最后）；
- 完整输出必须由 MATLAB 侧用 `evalc` 捕获后写入 `.log` 文件，再随产物一起下载。

### 脚本里的 `clear` 会清掉调用者变量

`run(script)` 在调用者工作区执行，脚本里的 `clear` 会把封装函数的哨兵变量一起清掉。解决：让脚本跑在一个**独立函数的工作区**里，`clear` 只影响那一层。

### 产物下载：右键 → 下载

`Page.setDownloadBehavior { behavior: 'allow', downloadPath }` 指定本地目录后，在 Files 面板里右键文件 → 「下载」即可。

注意两点：
1. 右键前必须 `scrollIntoView` 并确认元素落在可视区，否则右键会落在别的元素上；
2. 如果有 Figure 窗口挡在文件列表上，右键会打到窗口上——先 `close all force`。

## 9. 图形导出（2026-12-02 实测补充）

### 必须显式指定白底

MATLAB Online 默认**深色主题**，`figure('Color','w')` 只改图窗底色，坐标区仍是黑底白字。要拿到报告可用的白底图：

```matlab
f = figure('Color','w','Units','pixels','Position',[100 100 900 600], 'InvertHardcopy','off');
f.Theme = 'light';                      % R2025a+，用 try/catch 包住以兼容旧版本
ax = axes(f);
set(ax,'Color','w','XColor','k','YColor','k','GridColor',[0.15 0.15 0.15]);
exportgraphics(f,'x.png','Resolution',200,'BackgroundColor','white');
```

**关键教训（踩过一次）**：只在建图函数里设 `figure('Color','w')` 是不够的 ——
`subplot`/`nexttile` 生成的每个 axes 都独立继承主题，仍会是黑底。
必须在**导出前**遍历整张图统一处理：

```matlab
try, fig.Theme = 'light'; catch, end          % 首选：一次性翻主题
for ax = findall(fig,'Type','axes')'          % 兜底：逐个 axes 设色
    set(ax,'Color','w','XColor','k','YColor','k','GridColor',[0.15 0.15 0.15]);
end
for lg = findall(fig,'Type','legend')'
    set(lg,'TextColor','k','Color','w');
end
```

没有 `Theme` 属性时（旧版本），还要把偏白的 text 颜色改成黑色，否则白字白底。

### 中文字体

MATLAB Online 服务端中文渲染正常，**无缺字**。可以放心用中文标题/坐标轴。

### 云端出图慢

`exportgraphics` 在 MATLAB Online 上每张约 10–30 秒。一个脚本出 8 张图约需 3–5 分钟，**超时不要设小于 10 分钟**。

## 10. 待验证

- [ ] 会话空闲超时后的行为与恢复路径
- [ ] 英文界面下的状态文案，用于验证"去本地化"方案
- [ ] 多文件上传与大批量产物的打包下载（已用 zip 单包验证可行）

