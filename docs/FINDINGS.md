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

上传落在 Files 面板当前显示的文件夹，**通常**等于 MATLAB 的 `pwd`。所以**先用 `cd` 切好目录，再上传**；不要在同一条命令里先 `cd` 再 `run`——脚本会被传到旧目录，`run` 必然找不到。

> ⚠️ 2026-12-03 更正：两者会**漂移**（面板目录跟随 `cd` 有滞后，后台页面还会停更），
> 详见 §12。当前实现遇到「未找到脚本」会用一次检索自愈。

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

> 2026-12-03 补充：插件的 `matlab_screenshot` 不再走 `exportgraphics`，而是直接导出
> IDE 渲染的图窗 canvas（秒级，见 §11）。本节的白底处理仍然适用于**用户要报告级图片**
> 的场景——让用户在 `matlab_run` 里自己 `exportgraphics`。

## 10. 会话自检与错误模型（2026-12-03 实测补充）

环境：全新笔记本、`Edge 156.0.4314.58`、MATLAB Online `R2026b`、构建 `R427387d161`、
Node v24.16.0。**同一账号的旧实验文件仍在 MATLAB Drive 里**，可用于验证状态判定与文件面板行为。

### 页面状态可以完全不依赖文案判断

| 状态 | 结构信号 |
|---|---|
| 登录页 | 存在 `input[type=password]`，或 URL 含 `login.mathworks.com` |
| 已登录未进 IDE | 页面上有文字匹配 `/MATLAB\s*Online/i` 的 `<button>`（「打开 MATLAB Online」），或标题匹配 `MATLAB Home` |
| IDE 就绪 | 执行上下文 origin 含 `matlab-1b`，且 IDE 内存在命令行结构 |

登录页标题实测是 `MATLAB 登录 | MATLAB 和 Simulink`（中文），Home 标题是 `MATLAB Home`，
IDE 页面标题会变成 `MATLAB Online R2026b`。**不要用标题做唯一判据**，用上表的结构信号。

### 构建哈希

IDE iframe 的 URL 形如
`https://matlab-1b.mathworks.com/matlab/ui/R427387d161/ui/webgui/src/index-matlabonlineserver.html?…`，
`location.href` 在 IDE 执行上下文里可直接读到，取 `/R[0-9a-f]{6,}/i` 即构建哈希。
本次环境与旧环境构建哈希一致（`R427387d161`）。

### 就绪后的深度探针（一条命令）

```
clc; fprintf('PWD=<%s>\n', pwd); try, v = ver('MATLAB'); fprintf('RELEASE=<%s>\n', v.Release); fprintf('VERSION=<%s>\n', v.Version); ...; end
```

实测返回 `pwd=/MATLAB Drive`、`ver('MATLAB').Release = '(R2026b)'`（**带括号**，
展示前要剥掉）、`Version = '26.2'`；`license('test','Signal_Toolbox')` 与
`Control_Toolbox` 均为 `1`。

## 11. 图形窗口截图：直接导出 canvas（2026-12-03 实测）

**结论：不需要 `exportgraphics`，也不需要文件下载，甚至不需要切换标签页。** IDE 里每个图窗就是一个
`.figureContentPane`（`id` 形如 `matlab_ui_FigureContentPane_N`），内含一个
`<canvas>`（元素 class 可能为 `SceneView`）。

```js
// 图窗标签页与内容面板通过 aria-controls 关联（与界面语言无关）
[...document.querySelectorAll('[role=tab][aria-controls]')]
  .filter(t => document.getElementById(t.getAttribute('aria-controls')).classList.contains('figureContentPane'))

// 每个面板的 canvas 都保留自己的渲染结果（即使面板 visibility:hidden）
document.getElementById(paneId).querySelector('canvas').toDataURL('image/png')
```

实测要点：

1. 图窗默认形成**标签页组**（标签文字 `Figure 1` / `Figure 2`，位于 `Figures` 组下）；
2. canvas 的 `width/height` 是**设备像素**（实测 CSS 385×400 → 770×800，2× DPI），
   画质足够模型读图；截图内容就是用户所见（深色主题图会以深色底导出）；
3. **隐藏标签页的 canvas 仍保留该图窗的渲染结果**（实测 hidden pane 的
   `toDataURL` 仍返回 70KB+ 的 PNG）——所以无需切页，逐个面板导出即可；
4. 早期实现是"点标签页 → 等面板 visible → 截图"，实测存在竞态：标签页会先切过去，
   但新图窗的画面要等服务器渲染返回，此时导出的还是上一张（曾复现两张图完全相同）；
   改为直接导出全部面板后问题消失；
5. `toDataURL` 在 WebGL canvas 上可能受 `preserveDrawingBuffer` 影响，需检查返回
   是否为空/过短，失败时短暂重试（本次实测可正常导出）。

### 图窗渲染表面缺失（客户端故障，实测复现）

页面**长时间不可见**（被其他窗口遮挡 / 后台节流）期间由 MATLAB 创建的图窗，
客户端可能根本没有为它们初始化 `<canvas>`：面板 `.figureContentPane` 存在，但
`pane.querySelector('canvas')` 为 `null`，此时：

- 点击图窗标签页、`window.dispatchEvent(new Event('resize'))`、`figure(n)` 重新激活
  **都不能**让 canvas 重新创建（实测三种手段都无效）；
- 该状态下 `drawnow` 等渲染相关调用可能让命令行长时间停在「忙碌提示符」；
- **恢复方式：刷新/重开 MATLAB Online 页面**。实测重开浏览器并重新进入 IDE 后，
  MATLAB 会话、workspace 变量和全部图窗都还在，三个图窗的 canvas 全部重新创建，
  截图恢复正常。所以报错提示用户刷新页面是安全建议（图窗不会丢）。

判断方法：`LIST_PANES` 里面板是否 `hasCanvas`；没有就提示刷新页面。

## 12. Files 面板与上传落点会漂移（2026-12-03 实测，v0.5 前必须重做）

这是本日踩到的最深的坑，先记事实：

1. **`#fileupload` 的落点是 Files 面板的当前目录，不一定是 MATLAB 的 `pwd`。**
   实测：`pwd=/MATLAB Drive`，但上传的脚本落在 `/MATLAB Drive/dsh_probe/`
   （面板此前跟随 `cd` 进过这个目录）；`dsh_run('x.m')` 因此报「未找到 x.m」。
2. **页面被后台节流时，Files 面板会停更。** 实测把 Edge 窗口放在后台/被遮挡数分钟后：
   - `document.visibilityState === 'hidden'`；
   - 面板里看不到后来新建的文件（`/MATLAB Drive` 下已有 100+ 文件，面板只显示载入时的旧列表）；
   - 右键菜单不弹（需要鼠标 `mouseMoved` + 选中行 + 右键才能弹出，且页面需 visible）；
   - `Page.setWebLifecycleState {state:'active'}` + `Emulation.setFocusEmulationEnabled`
     能把 `visibilityState` 变回 `visible`，**但不会立即刷新面板列表**。
3. 面板面包屑（`.addressBarContainer`）显示的是**顶层 Current Folder 工具栏**的路径
   （跟随 `pwd`），不能代表侧边 `Current Folder` 面板自己的目录。
4. 右键菜单可以稳定复现：先 `scrollIntoView` → 左键选中行 → `mouseMoved` 到行中心 →
   `mousePressed/Released button=right buttons=2/0`，菜单项含「打开 / 预览 / 复制路径 / 删除 /
   下载 …」。菜单 DOM 在 `.mwContextMenu`，项文字在 `.mwTextLine`。

→ 对产物的影响：**不要用「Files 面板右键下载」作为 v0.3 的截图路径**（已改成 canvas 导出）。
v0.5 收集产物时必须先解决"面板目录与 pwd 同步"，或改用不依赖面板的通道。

## 13. 产物回读：命令行窗口当数据通道（2026-12-03 实测）

Files 面板下载不可靠（§12），但又必须把 MATLAB Drive 里的产物取回本地。
可用通道：**让 MATLAB 把文件按块 base64 打到命令行窗口，驱动器边打边读**。

### 协议与实测参数

```text
[DSH:RD:<tok>:<序号4位>:<原始字节数>]<base64>
[DSH:RD:<tok>:total]<总字节数>:<字节和 mod (2^31-1)>
[DSH:RD:<tok>:end]
```

| 参数 | 取值 | 原因 |
|---|---|---|
| 每块原始字节数 | 256 | base64 后约 344 字符；命令行窗口滚动区约 900 字符，能同时看到约 2.5 块 |
| 每块停顿 | 0.15–0.4 s | 驱动器 50ms 轮询窗口，停顿太短会漏块 |
| 重读策略 | 校验失败换新 token，最多 3 次，块间隔 0.18/0.28/0.4 s | 漏块时放慢即可自愈 |

实测速度：20KB 二进制约 23s（含上传 helper 约 2s）；45 字节文本 1–2s。
**上限受窗口滚动区限制，约 1.5–2 KB/s**；单文件设 256KB 上限，更大的文件应让用户
自行从 MATLAB Drive 下载。

### 踩坑

1. helper 文件名必须等于函数名，且**每次用唯一 token 生成**：
   - 同名上传会弹「替换文件」对话框，把后续输入全部卡住；
   - 旧副本会被 `dir` 检索到，跑的是旧逻辑（实测曾因此拿到 192 字节块版本）。
   生成方式：读模板 → 把 `function dsh_readfile(` 替换成 `function dsh_readfile_<tok>(`，
   写到系统临时目录的同名文件再上传。**Windows 临时文件的 basename 必须就是函数名**
   （曾因加了 `.tmp-` 前缀导致 MATLAB 找不到函数）。
2. 上传后按 `dir('**/<name>.m')` + 最新 `datenum` 定位 helper 所在目录并 `addpath`，
   兼容上传落点漂移（§12）。
3. 命令行窗口读取存在竞态：某次轮询可能只读到某块的一部分（窗口内容被截断），
   所以必须做**完整性校验**并支持整次重读，不能假设一次就能收全。
4. 字节和用 `mod(sum(double(data)), 2147483647)`（MATLAB 侧 `sum` 先转 double），
   Node 侧同样取模后再比较，避免大文件溢出。
5. 远程路径含中文时**无法逐字符输入**（§8），工具层直接给出「先 copyfile 成 ASCII 名」
   的可行动错误。

### 上传脚本的运行目录（runDir）

`matlab_upload_and_run` 把脚本与数据文件一起上传，但上传落点（Files 面板目录）可能
不是 `pwd`。若脚本用相对路径读数据文件，在 `pwd` 里会失败。解决方案是在 helper 里
**运行期间临时 `cd` 到上传目录**（`dsh_run(fname, tok, runDir)`，用 `finally` 恢复
原目录）：实测 `demo_main.m` 用 `readmatrix('demo_data.csv')` 能读到同批上传的数据，
且用户会话的 `pwd` 在运行后保持不变。脚本本身按「递归检索 + 最新 mtime」定位。

## 14. 待验证

- [ ] 会话空闲超时后的行为与恢复路径（本次会话持续使用中未触发）
- [ ] 英文界面下的完整回归（结构判据已去文案化，但错误文案仍是中文）
- [ ] 多文件上传与大批量产物的打包下载（受 §12 面板问题影响）
- [ ] 图窗被拖成浮动窗口（而非标签页）时的截图覆盖
- [ ] 图窗在隐藏期间被程序改动后，canvas 里是否为最新画面（当前按"所见即所得"处理）
- [ ] 回读通道在页面后台节流时的漏块率（当前靠校验+重读兜底）

## 15. Wave 0–3 真机补充（2026-12-08，R2026b / 构建 R427387d161 / Edge 143）

Wave 0–3 的实现与验收在真实 Edge 9222 + MATLAB Online 上完成，以下是本轮新增的实测事实与坑。

### 15.1 Dojo 命令行 textarea 的尾随换行

`textarea.keyCapture[aria-label="Command Window"]` 的 `value` 在输入一条命令后**总会带一个尾随 `\n`**：

- 空闲时形如 `"就绪提示符\n"`（长度 7）；
- 输入 `clc; disp(7)` 后形如 `"就绪提示符 clc; disp(7)\n"`（长度 19，最后 3 个字符是 `"7)\n"`）。

因此输入校验不能用 `value.endsWith(text)`（会永远为假，表现为所有命令都报 `input-failed`），
必须先 `replace(/[\r\n]+$/, '')` 再比对（或直接 `includes`）。

### 15.2 `Input.insertText` 对比逐字 `typeText`

在同一会话、同一命令下实测（墙钟）：

| 方式 | 命令长度 | 成功 | 注入耗时 | 端到端 |
|---|---|---|---|---|
| `Input.insertText` | 116 字符 | 5/5 | 约 6 ms | 681 ms |
| `typeText`（逐字符） | 116 字符 | 5/5 | 2933 ms | 3736 ms |
| `Input.insertText` | 403 字符 | 5/5 | 约 5 ms | 1028 ms |
| `typeText`（逐字符） | 403 字符 | 5/5 | 6580 ms | 8030 ms |

- 两种方式都没有丢字符或错序，`insertText` 后回读 textarea 完整包含整条命令，Enter 能正常执行；
- 逐字符输入的真实成本约 **16–37 ms/字符**（每字符两次 CDP 往返 + 10ms sleep），远高于名义 10ms；
- 命令长度到 1200 字符时 `insertText` 仍可完整上屏，问题只出现在标识符/字符内容上（见 15.3）。

### 15.3 MATLAB 不接受 `_` 开头的标识符

生成的命令里若使用 `__dsh_run_dir` 这类变量名，整条命令会被 MATLAB 拒绝并报：

> 错误: 文本字符无效。请检查不受支持的符号、不可见的字符或非 ASCII 字符的粘贴。

实测 `clc; __x = 1; disp(__x)` 必现，`clc; dsh_x = 1; disp(dsh_x)` 正常；`insertText` 与 `typeText`
都一样。所有生成的临时变量必须用字母开头（现统一为 `dshv_*` / `dshl_internal_*`）。

### 15.4 helper 遮蔽：`which` 会先命中旧副本

会话里若某目录（实测 `/MATLAB Drive/hw3/dsh_run.m`，1486 字节旧版）也有 `dsh_run.m`，`cd` 到该目录
之后 `which('dsh_run')` 会指向旧副本。解决：固定使用 `/MATLAB Drive/dsh_run.m`，文件头带
`% DSH_RUN_VERSION=wave3-p3` 版本标记，命令先 `addpath('/MATLAB Drive','-begin')`、`clear dsh_run`、
校验标记后再调用；调用前 `cd('/MATLAB Drive')`、调用后恢复原目录。

### 15.5 窗口预算与“小窗”下的省略标记

- `.commandWindowView` 的保留字符数随面板高度变化：曾测得约 883 字符，也实测过 1528×195 px、
  `innerText` 仅约 **462 字符** 的小窗；
- 560 字符正文的摘要在小窗里会把**开始哨兵与省略标记顶出滚动区**，只留尾部；
- 解决办法（Option A）：把省略信息并入**落盘提示行**——
  `[dsh_run] 完整输出已写入 x.log（600 字符，已省略前面 41 字符）`。
  它紧邻结束哨兵，无论窗口多小都保留；plugin 在 sanitize 前解析该行即可。

### 15.6 `jsonencode` 的单条告警退化

`matlab_check_code` 用 `checkcode` + `jsonencode` 回传结构化结果时，`1×1 struct` 会被编码成
**对象**而不是数组，导致“正好一条告警”时字段丢失。修复：先把结果包成 cell/数组再 `jsonencode`。

### 15.7 `exportgraphics` 产物在 MATLAB Drive 上可能读不出来

`exportgraphics` 写出的 PNG（实测 93,853 / 96,927 字节）在 `dir` 里有大小，但 MATLAB 侧读取会
**返回 EOF**：`fread` 得到 0 字节、`ferror` = -4「已到达文件末尾」、`fileread` 为 0、`imread` 报不支持 PNG。
对同一文件 `copyfile` 出副本后再 `fread` 则完全正常（96,927 字节，可回读）。
→ `highRes` 截图先写 `dsh_highres_stage_<tok>_<idx>.png`，`copyfile` 成最终文件，回读副本，最后删除两者。

### 15.8 探测代码对 base 工作区的副作用

在 MATLAB base 工作区里执行 `addpath(...)` / `fwrite(...)` / `fclose(...)` 等**带返回值**的语句会把结果落到
`ans`（或 `i` / `p` / `r` 等），污染用户工作区。修复：所有返回值先接到 `dshv_*` 临时变量，结束时统一 `clear`；
`matlab_workspace` 实测已做到“干净 base 连续两次查询都不新增变量”。

### 15.9 工作区持久化与真机耗时参考

- Online `persistWorkspace` 用 `evalin('base', ...)` 执行，变量留在 base；关闭时脚本跑在隔离函数帧里。
- Local 后端用 `.mat` 原子快照（`load` 旧快照 → 执行 → `save` 下一份快照），变量为函数句柄/图形句柄时跳过并写 note。
- 真机数字（供后续回归对照）：helper 安装约 6.2 s；热运行约 2.1–2.6 s；8 KB 回读约 1.9–2.2 s（≈4 KB/s）；
  300 dpi 单图约 31 s、4 图约 188 s（1965×1575，约 91 KB/张）。

### 15.10 会话空闲超时与恢复

实测 MATLAB Online 会话空闲后会显示「会话超时 / 点击“继续”从您离开的地方继续」，IDE iframe 消失、
只剩主页面上下文（status 会报 `loading`）。点击「继续」后会话恢复、构建哈希不变；恢复后的第一次回读
可能连续失败一次，重试即正常。插件侧不需要特殊处理，但 agent 遇到 `ui-changed`/超时提示时可以先让用户点「继续」。
