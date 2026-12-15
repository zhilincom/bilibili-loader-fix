# Bilibili 断片修复 · 油猴脚本

解决 B 站视频播放到中间某段时，因为分片没加载成功而**直接跳过**、导致声音和画面不连续的问题。脚本会把“跳过”改成“暂停等待加载”，并增强分片重试；同一片段重试超过 10 次后弹窗询问是否继续。

同时直接监控音频 SourceBuffer，检测 B 站静音填充掩盖掉的音频空洞；支持全屏自动隐藏状态条、运行统计和油猴菜单显示/隐藏 UI。

- 脚本文件：`bilibili-loader-fix.user.js`
- 适用页面：`www.bilibili.com/video/*`、`/bangumi/play/*`、`/list/*`、`/medialist/play/*`、`/cheese/play/*`
- 运行时机：`document-start`（必须早于 B 站播放器脚本）

---

## 一、问题分析

以下结论来自对 B 站播放页实际加载的播放器核心 `core.js`（约 2.1 MB）的静态分析和浏览器实测，不是猜测。

### 1. 播放器架构

B 站新版 BPX 播放器内部使用的是**定制版 dash.js**：

- 播放器脚本入口：`s1.hdslb.com/bfs/static/player/main/core.<hash>.js`
- 播放页通过动态 `<script>` 加载 dash.js，并挂到 `window.dashjs`
- `DashPlayer.createPlayer()` 中执行：

  ```js
  var r = window.dashjs;
  var o = r.MediaPlayer().create();
  this.player = o;
  ```

- 视频/音频流是 fMP4 分片（`.m4s`），使用 `SegmentBase` 模式：

  ```json
  {
    "base_url": "https://.../xxx-1-30080.m4s?...",
    "segment_base": {
      "initialization": "0-1085",
      "index_range": "1086-1633"
    }
  }
  ```

  播放器先请求 init + sidx 索引，然后按字节 Range 拉取后续媒体分片。CDN 域名可能是 `*.bilivideo.com`、`*.mcdn.bilivideo.cn`、`*.edge.mountaintoys.cn` 等，所以不能只按域名识别分片。

### 2. 分片加载与重试

分片请求由 dash.js 的 `HTTPLoader` 发出，核心重试逻辑在 `J(n, r, g)` 中：

- `r`：本次请求剩余重试次数
- `g`：当前第几次重试
- 失败后执行 `r--`，延迟一段时间后递归调用 `J(n, r, g)` 继续重试
- 请求对象带有 `urls` 数组时，会按 `g` 轮换备用线路
- 重试耗尽后调用 `downloadError(...)`，该分片被放弃

也就是说，B 站本身有重试，但默认次数有限（通常是 3 次左右）。网络抖动稍长，分片就会被放弃，`buffered` 中留下空洞。

#### 重试间隔其实由播放器自己算

`setFragmentLoaderRetryInterval` 只把值写进配置表（`R[MEDIA_SEGMENT_TYPE]`），但定制版 `HTTPLoader` 的失败处理函数并没有读它（对 2026-12 线上 `core.9a572421.js` 的静态分析），而是按当前请求的情况自己算延迟：

| 失败情况 | 播放器安排下一次重试的延迟 |
| --- | --- |
| HTTP 4xx / 6xx | **0 ms**（事件和重发都立即） |
| 连接超时 / 下载超时 | 直接调用失败处理，**0 ms** |
| 快速失败（<50 ms）且是第 0–2 个分片或页面打开前 10 秒 | `10 ms × (重试次数 + 1)` |
| 快速失败（<50 ms）其他情况 | `1000 ms × (重试次数 + 1)`（逐次递增） |
| 其他失败（耗时 >50 ms 的 5xx / 网络错误） | **0 ms** |

所以「重试间隔 1000 ms」不能靠设置播放器参数实现，只能在 XHR 发送层兜底。另外，暂停很久后恢复播放时，播放器会同时调度当前分片和后续预取分片（视频、音频各一路），如果分片地址已过期（403）或连接失效，多路请求会一起失败、一起重试；状态条原先显示的是**全局累计事件数**，多路并行时每秒涨好几个，看起来就像「疯涨」。

### 3. 为什么播放时会“直接跳过”

dash.js 里有两个会**主动 seek** 的机制，它们才是“跳过”的直接原因：

**（1）`PREDICT_SEEK`：预判跳段**

`PlaybackController` 中有一段逻辑：当前缓冲区间剩余不足 **0.5 秒**，且后面存在长度至少 1 秒的缓冲区间时，直接跳到下一个区间的起点。日志原文：

```
Gap has been prdiected,seek from <当前时间> to <下一个区间起点>
```

**（2）`JUMP_MEDIA_GAP`：检测到不连续后跳段**

`StreamController` 检测到 media gap / discontinuity 时会执行 `H.seek(l)`。日志原文：

```
Jumping media gap (discontinuity) at time <时间>. Jumping to time position <目标>
```

这两个行为由 dash.js 的 `getJumpGaps()` 开关控制，而 B 站在播放器初始化时写死了：

```js
i.setJumpGaps(!0);   // true
```

所以默认情况下，只要分片缺失，播放器就会“很聪明”地跳过去，而不是停下来等。

### 4. 可用的修复接口

通过接管 `window.dashjs.MediaPlayer().create()` 返回的实例，可以直接调用：

| 方法 | 作用 |
| --- | --- |
| `setJumpGaps(false)` | 关闭主动跳段 |
| `setFragmentLoaderRetryAttempts(n)` | 修改媒体分片重试次数 |
| `setFragmentLoaderRetryInterval(ms)` | 修改重试间隔 |
| `on('requestRetryed', fn)` | 监听每次分片重试，事件含 `retryTimes`、`url`、`range`、`mediaType` |
| `on('predictSeek', fn)` | 监听预判跳段 |
| `on('jumpMediaGap', fn)` | 监听实际跳段 |

以上接口均已在本机 Chrome + 实际 B 站播放页中验证可用。

---

## 二、脚本做了什么

脚本分三层工作，并额外监控音频 SourceBuffer：

### 第一层：从源头关闭跳段

在 `document-start` 拦截 `window.dashjs`，包装 `MediaPlayer` 的 `create()`，拿到 dash.js 核心实例后：

- 包装 `setJumpGaps`，强制返回 `false`。即使 B 站随后再次调用 `setJumpGaps(true)`，也会被改回 `false`。
- 主动调用 `setJumpGaps(false)`。

这样播放器不会在缓冲剩余 0.5 秒时主动跳到下一段，而是让浏览器自然进入 `waiting` 状态，停在缺失片段前等待。

### 第二层：增强重试 + 弹窗

- 包装 `setFragmentLoaderRetryAttempts`，把分片重试次数至少抬到 **10 次**（可在设置面板修改）。
- **发送层节流**：记录每个分片请求的完成时刻（成功、失败、abort、超时都记录），收到 `requestRetryed` 时把「同一分片的下一次发送」推迟到「完成时刻 + 重试间隔」。B 站播放器在 4xx/6xx、连接超时、abort 后立即重试等路径上会使用 0 延迟，只延迟 XHR 失败回调覆盖不到，必须在发送层兜底。
- **失败回调延迟**：同时包装分片 XHR 的 `onload` / `onerror` / `ontimeout` / `onloadend`，失败时延迟「重试间隔」后再调用原始回调；回调延迟上限 1500 ms，避免与 dash.js 的连接超时冲突。
- **有效重试计数**：播放器在 abort/超时等路径会在几十毫秒内连发多次 `requestRetryed`，但实际请求已被发送层节流。脚本只把「距上次有效事件达到间隔」的事件算作一次有效重试，状态条显示的是单分片有效次数，不再使用播放器给的 `retryTimes`，也不会因事件连发而疯涨。
- 监听 `requestRetryed`：
  - 状态条显示「片段加载失败，正在重试 n/上限」
  - 当有效次数达到上限时弹窗：
    - **继续重试**：临时把当前页面的上限 +10（**不写入 localStorage**，刷新后恢复）。如果检测到分片返回 403/404（地址已失效），改为触发一次官方换源
    - **跳过这一段**：seek 到下一个已缓冲区间
    - **暂停等待**：暂停在当前时间，等待加载

### 第三层：`currentTime` 兜底拦截

即使因为 B 站改版、脚本注入时机等原因没能接管 dash.js，脚本还会 hook：

- `HTMLMediaElement.prototype.currentTime` 的 setter
- `HTMLMediaElement.prototype.fastSeek`

当满足以下条件时，判定为“播放器想跳过未加载片段”，拦截这次 seek 并暂停：

- 目标是向前跳 1.2 秒以上
- 当前缓冲区间剩余不足 1.5 秒
- 目标在当前缓冲区间结束之后
- 不是用户主动拖动进度条/按方向键（用户操作后有 2 秒放行窗口）

另外，`timeupdate` 中会提前检查前方是否存在缓冲空洞（当前区间剩余不足 0.8 秒，且下一个区间起点至少晚 0.3 秒），提前暂停，避免播放器触发跳段。

### 音频 SourceBuffer 监控

音频和视频是独立的 DASH 流、独立的 SourceBuffer。`video.buffered` 是两者的并集，音频空洞会被视频缓冲掩盖，`currentTime` 也不会跳变，所以仅靠视频缓冲检查无法发现音频中断。

脚本会：

- Hook `MediaSource.prototype.addSourceBuffer`，按 `mimeType` 同时捕获音频和视频 SourceBuffer。
- 音频 `updateend` 后检查音频缓冲，250 ms 轮询兜底。
- 监听 B 站的 `splitGapAfterAppendChunk`（音频 gap，静音填充之前）和 `paddingFramesSuccess`（音频 gap 已被静音填充）。
- 当当前播放时间不在音频缓冲区内，或前方音频区间剩余不足 1.2 秒且存在大于 0.15 秒的空洞时，暂停等待。
- 音频 gap 的恢复条件检查音频 SourceBuffer，而不是 `video.buffered`。
- 如果 B 站已经用静音填充了音频 gap，会暂停并弹窗，提供“继续播放 / 跳过这一段”。

### 等待与恢复

暂停后会：

- **不再用反复 seek 来“催”加载**。`seek` 会让 dash.js 重新调度并打断正在下载/追加的分片，数据进不了 buffer；之后回退重播时同一位置仍是空洞，于是又触发等待。脚本只在确认播放器确实没有在加载（`isLoadingFragment()` 为假）时才兜底触发一次，且间隔至少 5 秒。
- 每 500 ms 检查缺失区间是否已经补上：**视频和音频都要覆盖**才算恢复。视频优先看视频 SourceBuffer（`video.buffered` 是音视频并集，音频有数据会让它看起来有缓冲）。
- 补上后自动恢复播放（如果暂停前正在播放）。
- 超过 15 秒仍未加载成功，弹窗询问：
  - **继续等待**
  - **换源重载**（调用 B 站自己的 `player.reloadAccess()` 重新请求播放地址，再回到原位置继续）
  - **跳过这一段**
  - **刷新页面**

### 重试失败时为什么不自己换源

B 站播放器自带的恢复分两级：

- **软恢复 `recoveryAtom.resume`**：分片错误、或缓冲见底且没有在拉分片时立即触发。它会马上 `prefetchPlayUrl()` 拿新地址，再用 `kernelStore.tryUpdateSource` → `dashKernel.updateSource(url)` 轻量换源。`updateSource` 只换 manifest 地址，**不清 buffer、不动播放时间轴**。
- **硬恢复 `infiniteRetry`**：软恢复失败后，间隔 9 秒（页面隐藏时 15 秒）+ 1 秒 × 次数，重新 `fetchPlayUrl`，最多 4 次，用尽后报错。

所以官方自己就会换源，而且走的是保留缓冲的那条路径。脚本如果在旁边反复 seek，反而会让 buffer 见底、触发 `PLAYER_PLAYBACK_LAG`，把播放器推进「重建内核」的路径，视频就表现为直接跳过一段。

脚本因此只做两件事：**不打断**（去掉 seek 催加载），**不抢跑**（不自动调用会重置进度的 `reloadAccess`）。只有用户手动点「换源重载」时才调用它，并自动 seek 回原位置。

### 附加能力：全屏隐藏、统计和油猴菜单

- **全屏自动隐藏**：进入全屏时隐藏右下角状态条并关闭设置面板，退出全屏后按“显示右下角状态条”的配置恢复。重试/超时弹窗仍会在全屏中显示，避免错过交互提示。
- **运行统计**：状态条默认只显示“断片守护 · 重试 N”；设置面板中仍会显示“触发重试 / 暂停等待 / 拦截跳段”三项计数，并提供“重置计数”按钮。统计保存在 `localStorage` 的 `bili_loader_fix_stats_v1` 中。
- **油猴菜单**：左键单击油猴扩展图标，菜单中提供“显示 Bili 断片守护 UI”“隐藏 Bili 断片守护 UI”“重置断片统计”。菜单项控制常驻状态条和设置面板，临时弹窗不受影响。

---

## 三、安装

1. 安装用户脚本管理器：Tampermonkey（篡改猴）、Violentmonkey（暴力猴）或 ScriptCat。
2. 打开管理器的“新建脚本”，把 `bilibili-loader-fix.user.js` 的全部内容粘贴进去。
3. 保存并启用。
4. 打开任意 B 站视频页，右下角出现“断片守护”状态条即表示生效。
5. 如果之前已经打开视频页，刷新一次页面。

> 脚本使用 `@grant unsafeWindow` 访问页面的 `window.dashjs`、`HTMLMediaElement` 等对象，并使用 `@grant GM_registerMenuCommand` 注册油猴菜单。请保留这两个 `@grant` 声明；如果改成 `@grant none`，油猴菜单不会出现，且脚本无法通过 `unsafeWindow` 访问页面播放器。

---

## 四、配置

点击右下角状态条，或按 `Alt+B`，打开设置面板：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| 最大重试次数 | 10 | 单个分片的最大重试次数；达到后弹窗。弹窗里的「继续重试」只临时提高当前页面的上限，不写入配置，刷新后恢复 |
| 重试间隔 | 1000 ms | 同一分片两次网络请求的最小间隔（以请求完成时刻为基准）；失败回调也按这个时间延迟。为避免与播放器约 2 秒的连接超时冲突，两者实际生效上限都是 1500 ms |
| 等待超时 | 15 秒 | 暂停等待超过该时间后弹窗 |
| 关闭播放器预判跳段 | 开启 | 包装 `setJumpGaps`，强制关闭主动跳段 |
| 检测到跳段时自动暂停 | 开启 | 启用 `currentTime` 拦截和前方空洞检测 |
| 显示右下角状态条 | 开启 | 关闭后仍可用 `Alt+B` 打开设置 |
| 调试日志 | 关闭 | 开启后在控制台输出 `[BiliFix]` 日志 |

配置保存在 `localStorage` 的 `bili_loader_fix_config_v1` 中，B 站页面之间共享。

### 运行统计

设置面板顶部显示三项统计：

| 统计项 | 含义 |
| --- | --- |
| 触发重试 | 收到有效 `requestRetryed` 事件（距上次有效事件达到重试间隔）且 `retryTimes > 0` 的次数 |
| 暂停等待 | 因视频/音频缓冲空洞或跳段而进入暂停等待的次数 |
| 拦截跳段 | `currentTime`/`fastSeek` 拦截跳段的次数 |

点击“重置计数”或油猴菜单中的“重置断片统计”可清零。统计保存在 `localStorage` 的 `bili_loader_fix_stats_v1` 中，按站点累计。

### 油猴菜单

左键单击浏览器工具栏中的油猴扩展图标，菜单中会出现：

- **显示 Bili 断片守护 UI**：显示右下角状态条（等价于在设置中勾选“显示右下角状态条”）
- **隐藏 Bili 断片守护 UI**：隐藏状态条并关闭设置面板
- **重置断片统计**：把三项统计清零

如果菜单中没有这些项目，请确认脚本已启用，且管理器支持 `GM_registerMenuCommand`（Tampermonkey、Violentmonkey、ScriptCat 均支持）。

---

## 五、调试

在任意 B 站视频页的控制台：

```js
// 当前配置
window.__biliFix.config

// 内部状态，包括是否拿到 dash.js 核心实例
window.__biliFix.state

// dash.js 核心实例（拿到后才有）
window.__biliFix.state.core

// 确认 jumpGaps 是否已关闭
window.__biliFix.state.core?.getJumpGaps?.()

// 确认 dash.js 是否已被接管
window.dashjs?.__biliFixPatched

// 音频 SourceBuffer 监控状态
window.__biliFix.state.audioSb
window.__biliFix.state.audioSbReady
window.__biliFix.state.audioSb?.buffered

// 手动触发一次音频 gap 检查（调试用）
window.__biliFix.checkAudioGap()

// 运行统计
window.__biliFix.state.stats

// 当前页面生效的重试上限（弹窗「继续重试」会临时提高它，不写入 localStorage）
window.__biliFix.state.runtimeMaxRetries
window.__biliFix.effectiveMaxRetries()

// 查看某个分片的发送冷却和有效重试计数（调试重试节奏）
window.__biliFix.state.retrySendAt
window.__biliFix.state.retryRecords
window.__biliFix.retryIdentity('https://x/abc-1-30080.m4s?x=1', 'bytes=0-100')

// 手动增加/重置统计（调试用）
window.__biliFix.bumpStat('retries')
window.__biliFix.resetStats()

// 显示/隐藏页面 UI
window.__biliFix.setPageUIEnabled(false)
window.__biliFix.setPageUIEnabled(true)

// 刷新状态条和面板中的统计数字
window.__biliFix.updateStatsUI()

// 手动测试弹窗
window.__biliFix.showRetryDialog(
  { url: 'test', range: '0-100', mediaType: 'video', retryTimes: 10 },
  10,
  'test-key'
)
```

如果状态条出现但 `state.core` 为空，说明脚本注入晚于播放器创建。刷新页面通常可以解决；如果仍然为空，说明 B 站播放器版本变化，`window.dashjs` 或 `MediaPlayer` 的结构已改变，需要更新脚本中的接管逻辑。此时 `currentTime` 拦截仍会作为兜底生效，但重试次数和 `jumpGaps` 无法修改。

`getKernel()` 走的是另一条路：`window.player.__core()` 返回的 dash 内核。它和 `state.core` 一般是同一个实例；即使没能接管 `dashjs`，也可以用它读 `isLoadingFragment()`、判断播放器是否真的在下载，从而避免无效 seek。

---

## 六、已知限制

1. **播放器改版风险**：脚本依赖 dash.js 的 `setJumpGaps`、`setFragmentLoaderRetryAttempts` 和 `requestRetryed` 事件。B 站更新播放器后，这些内部接口可能改名或移除。
2. **不是网络修复**：脚本只改变播放器的行为，不能修复 CDN 故障、DNS 污染或本地网络问题。
3. **URL 过期**：如果分片 URL 因 `deadline` 过期返回 403，重试同一个 URL 不会成功。脚本会把状态条提示改成「等待播放器自动换源」，交给 B 站自己的软恢复 `recoveryAtom.resume` 处理（它会立刻重新请求 playurl 并保留缓冲）。如果播放器一直没恢复，可以在超时弹窗里点「换源重载」手动触发，代价是进度会重建一次。
4. **长时间等待**：关闭 `jumpGaps` 后，如果缺失片段永远加载不上，视频会停在空洞前等待，直到超时弹窗。你可以选择“跳过这一段”继续观看。
5. **直播/互动视频/DRM**：这些场景可能使用不同的播放路径，脚本未做针对性适配。
6. **多个视频元素**：脚本只守护页面上被识别为主播放器的第一个 `video`；广告、预览等次要视频不会被拦截。
7. **全屏检测**：脚本通过 Fullscreen API（含 webkit 前缀）和 B 站播放器容器的全屏类名判断全屏状态。如果 B 站以后改用其他全屏实现，状态条可能不会自动隐藏；此时可用油猴菜单手动隐藏。
8. **油猴菜单兼容性**：菜单项依赖 `GM_registerMenuCommand`。如果管理器不支持，菜单项不会出现，但仍可通过状态条或 `Alt+B` 打开设置面板。
9. **统计持久化**：统计按站点保存在 `localStorage`，清除站点数据、换浏览器或使用隐私模式后会清零。
10. **XHR 重试间隔**：发送层节流和失败回调延迟都依赖 hook `XMLHttpRequest`。B 站点播分片当前走 `XHRLoader`（`useFetch` 只在低延迟直播时开启），所以有效；如果以后点播也改用 `fetch` 加载分片，这条路径会失效，需要补 `fetch` hook。
11. **P2P / NC 通道**：B 站播放器在加载了 P2P SDK（`window.bpNC`）时，可能改走 NC 下载器，这条通道不经过 `XMLHttpRequest`，脚本无法在发送层节流；此时只能靠事件层的有效计数抑制状态条和弹窗的误报，实际请求间隔由播放器决定。可在控制台用 `!!window.bpNC` 判断当前页面是否加载了 P2P SDK。
12. **SourceBuffer 捕获时机**：脚本在 `document-start` 时 hook `MediaSource.prototype.addSourceBuffer`。如果脚本注入晚于播放器创建 MediaSource，两个 SourceBuffer 都抓不到，此时恢复判断退回 `video.buffered`（并集），可能漏判视频空洞；刷新页面即可恢复精确判断。
13. **多音轨/直播**：音频监控按最新的 `audio/*` SourceBuffer 工作；多音轨、直播或特殊 DRM 场景可能需要额外适配。
14. **主动换源能力有限**：`window.player` 只暴露 `reloadAccess()`，没有直接暴露内部 `rootStore`。`reloadAccess` 会重建内核、把进度归零，所以脚本不自动调用它；真正「保留缓冲」的 `recoveryAtom.resume` 和 `kernelStore.tryUpdateSource` 需要 `rootStore`，属于播放器内部链路，脚本不越界调用。

---

## 七、实现依据摘要

| 证据 | 位置/日志 |
| --- | --- |
| 定制版 dash.js，`window.dashjs` 全局 | `DashPlayer.createPlayer()` |
| SegmentBase + Range 拉取 `.m4s` | `SegmentBaseLoader`、`HTTPLoader` |
| 分片重试 `J(n, r, g)`，每次 `r--` | `HTTPLoader` |
| 官方软恢复（保缓冲） | `recoveryAtom.resume` → `mpdStore.prefetchPlayUrl()` → `kernelStore.tryUpdateSource` → `dashKernel.updateSource(url)` |
| 官方硬恢复（重建内核） | `recoveryAtom.infiniteRetry`，间隔 `9000/15000 + 1000×(irc+1)` ms，上限 4 次 |
| `updateSource` 不清 buffer | `updateSource:function(n){...eo.video={},eo.audio={},E=n,V.load(E,Q)}`，无 `removeBuffer` |
| `switchSource` 清零状态 | `ea.min=0,ea.video=0,ea.audio=0,...F.setCachedDurationOffset(...,0),F.setAppendingSourceState(!1)` |
| 内核 seek 在追加中会失败 | `else if(i.state.appendingSourceState)u({msg:"Call seek function error while appending source,..."})` |
| 卡死判定 | `PLAYER_PLAYBACK_LAG`：`bufferLength < .01 && !isLoadingFragment()` 时上报 `DASH_MEDIA_LAG` |
| 换源入口 | `window.player.reloadAccess()` → `mpdStore.reloadPlayUrl(Reload_Access)`（会重建内核、进度归零） |
| 重试间隔不读配置表 | `setFragmentLoaderRetryInterval` 只写 `R[MEDIA_SEGMENT_TYPE]`，`getRetryIntervalForType` 无调用点；`HTTPLoader` 的失败处理里延迟 `d` 是硬编码计算 |
| 4xx/6xx 与超时立即重试 | 失败处理中 `(i>=400&&i<500||i>=600)&&(d=0,c=0)`；连接超时定时器直接调用失败处理 |
| 快速失败按 10 ms 级重试 | `Date.now()-eR<50` 且 `!m.index||m.index<=2||performance.now()<1e4` 时 `d=1e3*(u+1)/100` |
| 预判跳段 | 日志 `Gap has been prdiected,seek from ...` |
| 不连续跳段 | 日志 `Jumping media gap (discontinuity) at time ...` |
| 默认开启跳段 | `i.setJumpGaps(!0)` |
| 重试事件 | `requestRetryed`，含 `retryTimes` |
| 跳段事件 | `predictSeek`、`jumpMediaGap` |
| 音频 gap 检测 | 日志 `Gap detected after append for type: audio` |
| 音频静音填充 | `getPaddingFrames`，事件 `PADDING_FRAMES_SUCCESS` |
| 音频 gap 事件 | `SPLIT_GAP_AFTER_APPEND_CHUNK`，含 `mediaType` |

---

## 八、免责声明

本脚本仅用于改善个人观看体验，不修改 B 站服务器数据，不绕过付费/DRM/地区限制。请遵守 B 站用户协议和当地法律法规。

---

## 九、开源协议

本项目采用 [MIT License](LICENSE)。
