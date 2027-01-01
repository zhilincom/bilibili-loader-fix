# Bilibili 断片修复 · 油猴脚本

解决 B 站视频播放到中间某段时，因为分片没加载成功而**直接跳过**、导致声音和画面不连续的问题。脚本禁止播放器跳段，只有播放位置真正落到缺失数据上时才显示等待（不主动暂停视频），默认至少提前 20 秒缓冲后续内容（可在设置面板调整），并增强分片重试；第一次重试也失败后自动无缝刷新播放地址（不替换清单、不重建内核、不清缓冲、不改清晰度）；页面长时间未播放后点击播放会先刷新播放地址再请求分片（过期阈值可配置），换源后的重试达到上限仍失败才弹窗询问是否继续。

同时直接监控音频 SourceBuffer，检测 B 站静音填充掩盖掉的音频空洞；支持全屏自动隐藏状态条、运行统计和油猴菜单显示/隐藏 UI。当前页面已加载的视频/音频分片还会缓存到浏览器磁盘数据库（IndexedDB），回退或拖动进度条时优先从缓存回放（刷新/关闭后自动清理）。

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

脚本做以下几件事，并额外监控音频 SourceBuffer：

### 第一层：从源头关闭跳段

在 `document-start` 拦截 `window.dashjs`，包装 `MediaPlayer` 的 `create()`，拿到 dash.js 核心实例后：

- 包装 `setJumpGaps`，强制返回 `false`。即使 B 站随后再次调用 `setJumpGaps(true)`，也会被改回 `false`。
- 主动调用 `setJumpGaps(false)`。

这样播放器不会在缓冲剩余 0.5 秒时主动跳到下一段，而是让浏览器自然进入 `waiting` 状态，停在缺失片段前等待。

### 提前加载后续内容（默认 20 秒，可配置）

dash.js 用「当前缓冲余量 < 缓冲目标」来决定是否继续请求下一片：视频目标取 `stableBufferTime`、`bufferTimeAtTopQuality` 或 `bufferTimeAtTopQualityLongForm`，音频目标跟随视频缓冲。

脚本在接管内核后，给这三个缓冲目标设置下限，默认 **20 秒**，可在设置面板的“提前加载时长”里修改（范围 **10–120 秒**）：

- 包装 `setStableBufferTime`、`setBufferTimeAtTopQuality`、`setBufferTimeAtTopQualityLongForm`，只把低于设置值的值抬到设置值；B 站原本设置的更大目标（例如长视频的 40/70 秒）保持不变。
- 初始化时如果当前目标已经低于设置值，也会立即抬高；保存设置后立即按新值生效，并写入 `localStorage`。
- 不修改暂停时是否后台加载（`scheduleWhilePaused`），避免长时间暂停时后台继续消耗流量和重试次数。

这样播放位置前面始终至少保有所设时长（默认 20 秒）的已加载内容（网络跟得上时），不会等到缓冲快见底才开始请求下一片。脚本只抬高低值，不主动把 B 站已经设置的更大目标降到这个值。

### 第二层：增强重试 + 弹窗

- 包装 `setFragmentLoaderRetryAttempts`，把分片重试次数至少抬到设置里保存的**最大重试次数**（默认 10 次，可在设置面板修改）。弹窗里的「继续重试」只改页面内提示阈值，不会修改这个值，也不会修改播放器内核的全局重试上限。
- **发送层节流**：记录每个分片请求的完成时刻（成功、失败、abort、超时都记录），收到 `requestRetryed` 时把「同一分片的下一次发送」推迟到「完成时刻 + 重试间隔」。B 站播放器在 4xx/6xx、连接超时、abort 后立即重试等路径上会使用 0 延迟，只延迟 XHR 失败回调覆盖不到，必须在发送层兜底。
- **失败回调延迟**：同时包装分片 XHR 的 `onload` / `onerror` / `ontimeout` / `onloadend`，失败时延迟「重试间隔」后再调用原始回调；回调延迟上限 1500 ms，避免与 dash.js 的连接超时冲突。
- **有效重试计数**：播放器在 abort/超时等路径会在几十毫秒内连发多次 `requestRetryed`，但实际请求已被发送层节流。脚本只把「距上次有效事件达到间隔」的事件算作一次有效重试，状态条显示的是单分片有效次数，不再使用播放器给的 `retryTimes`，也不会因事件连发而疯涨。
- 监听 `requestRetryed`：
  - 状态条显示「片段加载失败，正在重试 n/上限」
  - **第一次重试也失败后不弹窗，直接自动无缝换源**：当有效重试计数达到 2（说明第 1 次重试已经失败）时，调用 `triggerLightSourceReload`：按当前的 `bvid`、`cid` 和用户请求的目标清晰度（`getQuality().newQ`，0 表示自动）请求一次带 WBI 校验的 `playurl`，校验新清单仍包含当前播放的视频/音频流后，只把新旧 URL 的文件名映射装进 XHR 层。后续分片请求在 `open()` 时自动换成新签名地址；它不调用 `core.updateSource()`、不替换清单、不重建内核、不清已有缓冲、不暂停视频、不重置播放时间、不改变清晰度。换源期间的重试事件不计数，成功后清空旧的重试计数，再重新累计。30 秒内只自动换源一次；30 秒内已有换源记录的失败重试视为「换源后的重试」，不再重复换源。普通 `/video/` 页面启用该路径；其他页面类型（番剧、课堂等）不自动换源，直接按有效重试次数累计到上限后弹窗。
  - **只有换源后的重试再次达到页面内阈值**（初始等于设置里的最大重试次数）时弹窗：
    - **继续重试**：只把页面内的重试提示阈值 +10，**不改设置里的最大重试次数、不改播放器内核的重试上限、不写入 localStorage**，刷新后恢复。如果检测到分片返回 403/404（地址已失效），改为触发一次重入口换源（`player.reloadAccess()`，会重建内核并回到原位置）；这一步是用户明确点击才会发生的
    - **跳过这一段**：seek 到下一个已缓冲区间
    - **暂停等待**：用户明确选择时才暂停在当前时间，等待加载（自动等待不会暂停视频）
- 弹窗还开着时，如果同一分片已经加载成功（比如重试成功，或 B 站自动软恢复换了新地址），会自动关闭弹窗并按恢复流程继续，避免用户再按已经过期的提示操作。

### 第三层：`currentTime` 兜底拦截（只在已进入等待后）

即使因为 B 站改版、脚本注入时机等原因没能接管 dash.js，脚本还会 hook：

- `HTMLMediaElement.prototype.currentTime` 的 setter
- `HTMLMediaElement.prototype.fastSeek`

播放位置还没到缺口时，脚本不会为了“预防”跳段而拦截 seek，也不会因为前方存在空洞而提前进入等待。阻止播放器主动跳过缺口主要依赖 `setJumpGaps(false)`。`currentTime`/`fastSeek` hook 只在已经到达缺口、进入等待状态之后生效：如果播放器此时为了跳过缺口又补发向前的 seek，就拦下这次 seek，保持当前等待位置（不会暂停视频）。

### 音频 SourceBuffer 监控

音频和视频是独立的 DASH 流、独立的 SourceBuffer。`video.buffered` 只反映各 SourceBuffer 缓冲区的交集（音视频都有数据的区间），既无法分辨是哪一路缺数据，也不知道每路各自缓冲到哪里；音频中断时 `currentTime` 也不会跳变，所以仅靠 `video.buffered` 无法准确发现某一侧的缓冲空洞。

脚本会：

- Hook `URL.createObjectURL` 和 `MediaSource.prototype.addSourceBuffer`：记录 `video.src`（blob 地址）属于哪个 MediaSource，再记录每个 MediaSource 下的音频/视频 SourceBuffer。页面同时存在预览、预加载或其它视频流时，不会把它们的 SourceBuffer 错当成主播放器的缓冲。
- 音频/视频 SourceBuffer 的 `updateend` 后触发检查，250 ms 轮询兜底。
- 监听 B 站的 `splitGapAfterAppendChunk`（音频 gap，静音填充之前）和 `paddingFramesSuccess`（音频 gap 已被静音填充）。
- 只有当前播放时间确实不在音频缓冲区内（或当前视频位置卡住、`readyState < 3`），并且连续两次检查都命中时，才判定“已经播到缺失片段”并进入等待状态；只要存在音频 SourceBuffer，音频缓冲完全为空也按缺失处理。前方还有缓冲时不会提前等待，也不会调用 `pause()`。
- `predictSeek`、`jumpMediaGap`、`splitGapAfterAppendChunk` 仍然记录诊断事件，但不再用来提前进入等待；`paddingFramesSuccess`（B 站的静音填充）只记录诊断，不弹窗打扰。
- 音频 gap 的恢复条件检查音频 SourceBuffer，而不是 `video.buffered`。
- B 站自己的静音填充只在缺口不超过 5 秒、且缺口起点在当前位置至少 3 秒之后时触发；填充成功时脚本只记录 `core/padding-frames`，不会弹窗，也不会生成假数据。缺口已经走到当前位置时仍由脚本等待真实音频数据。

### 等待与恢复

只有播放位置真正落到缺失数据上时才会进入等待状态；进入后：

- **不主动暂停视频**：等待加载期间脚本不会调用 `video.pause()`；浏览器因缺少数据自然停在当前画面（`paused` 仍为 false，B 站仍会继续拉取分片），补齐后自动继续播放。只有用户手动选择「暂停等待」，或者手动选择「换源重载」/地址失效后点「继续重试」触发重入口换源（`player.reloadAccess()` 重建内核）时，才会暂停视频；自动换源不暂停视频。自然等待期间如果用户自己按了暂停，数据补齐后脚本会保持暂停，不会抢着调用 `play()`；只有用户主动选择的「暂停等待」才会由脚本在补齐后恢复播放。
- **不提前等待、不提前拦截**：播放位置还在已缓冲区间内时，即使前方有空洞、`predictSeek`/`jumpMediaGap`/`splitGapAfterAppendChunk` 事件出现，也只会记录诊断，不会进入等待状态；`checkCurrentPlaybackGap` 每 250 ms 检查当前播放位置，连续两次确认视频卡在当前帧或音频不再覆盖当前时间才触发。
- **不再用反复 seek 来“催”加载**。`seek` 会让 dash.js 重新调度并打断正在下载/追加的分片，数据进不了 buffer；之后回退重播时同一位置仍是空洞，于是又触发等待。脚本只在确认播放器确实没有在加载（`isLoadingFragment()` 为假）时才兜底触发一次，且间隔至少 5 秒。
- 每 500 ms 检查是否已经补上：**视频和音频各自都要从缺口起点开始连续覆盖 0.4 秒**，或者播放位置已经越过原缺口、且**当前播放位置前后也由视频和音频连续覆盖 0.4 秒**，才算恢复（必须是连续缓冲，不能用带容差的单点命中代替；检查的是当前视频所属 MediaSource 的视频/音频 SourceBuffer，而不是只反映交集的 `video.buffered`）。只要存在音频 SourceBuffer，即使它当前完全没有区间也按缺失处理，恢复时必须等音频连续覆盖，不能因为音频区间为空就跳过检查。这样自然等待期间播放位置走到后面的完整缓冲区间时，不会一直卡在等待状态直到超时。
- 补上后清除等待状态并继续：自然等待本来就没有暂停视频，不调用 `play()`；用户手动暂停的保持暂停；只有用户选择「暂停等待」导致脚本主动暂停时，才会调用 `play()` 恢复。
- 超过 15 秒仍未加载成功，弹窗询问（用户手动暂停期间不计时，恢复播放后继续累计；脚本主动选择「暂停等待」或自然等待期间正常计时）：
  - **继续等待**
  - **换源重载**（手动选择时调用 B 站自己的 `player.reloadAccess()` 重新请求播放地址，再回到原位置继续；自动换源不会走这条重入口）
  - **跳过这一段**
  - **刷新页面**

### 长时间未播放后点击播放：先刷新地址，再请求分片

B 站播放地址 URL 里带有 `deadline` 参数（Unix 秒时间戳）。实测点播地址在签发后约 **7200 秒（2 小时）**过期；视频流和音频流各自都有该参数。页面如果长时间暂停，旧地址可能已经失效；点击播放后才用旧地址请求分片会先收到 403/失败，再走重试和换源，既慢又容易让多路请求一起失败。

脚本现在记录当前视频的链接信息，并在以下时机检查是否过期：

- 用户点击播放（`video` 的 `play` 事件）时；
- 播放器发起新的媒体分片请求（XHR `open()`）前。

过期判定同时看两个时间：

- **真实过期**：当前地址里的 `deadline` 是否已经到达；
- **空闲过期**：距离最近一次实际播放前进、最近取得新地址、首次观察到当前链接中最晚的那个时刻，是否已经超过设置里的“链接过期时间”（默认 120 分钟，范围 5–1440 分钟）。

只要任一条件成立，脚本会先拉起一个“地址闸门”：

1. 所有新的媒体分片（`.m4s`）XHR 都延迟真正的 `open()`/`send()`，并保留 `Range`、`responseType`、`timeout`、`withCredentials` 等参数；**不会先按旧链接发出去**。
2. 同时按当前 `bvid/cid` 和用户请求清晰度走 WBI 签名请求刷新 `playurl`。
3. 新地址校验通过后安装映射并释放闸门：之前等待的 XHR 直接以新签名地址打开并发送，之后的请求在 `open()` 时直接改写成新地址。
4. 如果刷新失败，闸门保持关闭，等待中的请求不会回退到旧链接；脚本在 1.5 秒后自动重试一次，仍失败就提示“刷新播放地址失败，请重新点击播放”。用户再次点击播放会重新尝试，失败期间 B 站超时放弃的请求会被清理，不会囤积。成功后再释放剩余等待请求。

闸门只拦截媒体分片请求，不影响 B 站页面接口、弹幕、播放器事件；也不暂停视频、不清缓冲、不改清晰度。诊断日志中记录 `script/link-gate`（start / released / fail / abandoned）、`xhr/gate-defer`、`xhr/gate-hold`、`xhr/gate-open` 和 `script/link-gate-unmapped`。

### 重试失败后的自动换源（无缝改址换源）

B 站播放器自带的恢复分两级：

- **软恢复 `recoveryAtom.resume`**：分片错误、或缓冲见底且没有在拉分片时立即触发。它会马上 `prefetchPlayUrl()` 拿新地址，再用 `kernelStore.tryUpdateSource` → `dashKernel.updateSource(url)` 轻量换源。`updateSource` 只换 manifest 地址，**不清 buffer、不动播放时间轴**。
- **硬恢复 `infiniteRetry`**：软恢复失败后，间隔 9 秒（页面隐藏时 15 秒）+ 1 秒 × 次数，重新 `fetchPlayUrl`，最多 4 次，用尽后报错。

官方自己的软恢复保留缓冲，但要等播放器把它自己的重试次数耗尽（默认 10 次）并判定失败后才会触发。为了让地址过期或 CDN 线路失效时更早换到新地址，脚本在第一次重试也失败后自动使用“无缝改址换源”：

1. 仅对普通 `/video/` 页面启用。从 `player.getManifest()` 取当前 `bvid`、`cid`，从 `player.getQuality()` 取用户请求的目标清晰度 `newQ`（对应官方的 `requestQ`；0 表示自动，不能优先取 `realQ`）。先请求 `/x/web-interface/nav` 取 WBI 密钥，再请求带 `w_rid`/`wts` 签名的 `https://api.bilibili.com/x/player/wbi/playurl`（带页面登录凭据 `credentials: include`）。如果接口返回错误码（可能是 WBI 密钥已轮换），脚本会清掉内存里的旧密钥、重新取一次密钥并重试 `playurl` 一次，仍失败才报错（诊断事件 `script/wbi-key-retry`）。登录态、大会员高清晰度以及番剧/课堂等页面类型尚未完整验证；不支持的页面不会自动换源。
2. 校验 `code === 0`、`cid`/`bvid` 与当前视频一致、`dash.video`/`dash.audio` 非空，并用内核 `getCurrentPlayURLFor()` 核对新清单文件名仍覆盖当前正在播放的视频和音频流（拿不到当前 URL 时退回检查当前清晰度档位是否存在）。任一项不满足就拒绝切换，保留旧地址，避免换源后清晰度下降或音轨失效。
3. 校验通过后，按媒体文件名（如 `137649199_da2-1-100022.m4s`）建立「旧文件名 → 新签名 baseUrl」映射，只替换后续分片 XHR 在 `open()` 时使用的地址；**不调用 `core.updateSource()`**，不替换播放器清单、不重建内核、不清缓冲、不 seek、不暂停、不改变清晰度。已经在下载的旧请求允许完成，新请求直接走新地址；缓存键仍使用文件名 + Range，不受域名/签名变化影响。
4. 换源期间的重试事件不计数；成功后清空旧重试计数，地址失效提示也一并清掉。30 秒内只自动触发一次；30 秒内的失败重试视为「换源后的重试」，继续累计到页面内上限再弹窗。
5. 无缝换源失败（网络、WBI/playurl 返回错误、清单校验失败、新地址缺少当前流）时**不会退回重建内核**，也不会替换现有地址映射，而是继续累计重试，达到上限后弹重试弹窗。弹窗里的「继续重试」（地址过期时）和超时弹窗里的「换源重载」仍是手动重入口：调用 `player.reloadAccess()`，会暂停视频、重建内核并回到原位置；这是用户明确点击才发生的操作。

实测（2027-01-01，未登录无头 Chrome，视频 BV1GJ411x7h7）：WBI 签名请求成功，约 140 ms 建好 9 个文件名的地址映射；换源期间视频保持播放（`paused=false`）、画面分辨率与播放器当前流 URL 不变、播放时间连续前进未停顿；之后的新分片请求实际使用了新地址。此前的 `core.updateSource()` 路径实测会让播放器停顿约 4 秒，现已不再使用。

### 已加载分片的磁盘缓存（IndexedDB）

- **作用**：在 MSE 内存缓冲和浏览器 HTTP 缓存之外，脚本把当前页面成功下载的视频/音频分片额外存进 IndexedDB，用于本页内回退或拖动到之前播放过的片段。它只是缓存已下载内容，不是离线下载，刷新或关闭页面后失效。
- **写入**：成功返回 `200`/`206` 且 `responseType === 'arraybuffer'` 的 `.m4s` XHR 响应，在回传播放器的同时复制字节，并把 `Content-Type`、`Content-Range`、`Content-Length`、`Accept-Ranges` 等响应头一起保存；写入异步进行，不阻塞播放器当前的回调。
- **命中**：再次请求同一分片时，脚本在 XHR `send()` 阶段用「当前会话 ID + 文件名 + 归一化后的 Range」查找缓存（不含 CDN 域名、query 和签名参数，换 CDN/地址不影响命中）。命中时从 IndexedDB 取出字节，把 `status`、`statusText`、`responseURL`、`response`、`getResponseHeader()` 等属性模拟成一个 `206 Partial Content` 的 XHR 响应，再派发 `readystatechange`、`load`、`loadend` 事件；不调用原生 `send()`，服务器请求次数不增加。播放器仍会把这批字节 append 进 SourceBuffer，所以只是省掉下载/地址等待，不改变内存缓冲窗口。若该分片的磁盘写入尚未完成，命中会等写入完成后再回放。过期地址闸门等待期间若请求命中缓存，会立即回放，不等待新地址刷新；未命中的请求仍会等新地址。被闸门延迟、随后放行的分片请求也会先查缓存，网络响应返回后照常写入缓存；如果缓存回放失败，闸门路径会回到正常的“用新地址打开并发送”流程，不会在未打开的 XHR 上直接调用 `send()`。
- **容量**：设置面板可配置上限（默认 **512 MB**，范围 **32–4096 MB**）。超过上限时按最久未使用优先淘汰（同时删除 IndexedDB 记录和内存索引）；单条分片大于上限时不缓存。面板还有「清空本页缓存」按钮。
- **生命周期**：每次页面加载生成一个新会话 ID 并记在 `sessionStorage`。正常刷新时由新页面删除上一会话；关闭/跳转时 `pagehide` 尽力删除当前会话；另外用 Web Locks API 标记活跃标签页，新页面启动时清扫已无活跃锁的崩溃残留。浏览器不支持 Web Locks 时，新页面会清扫其它会话（其它标签页只是缓存失效，不影响正常播放）。切换视频（`bvid` 或 `p` 参数变化）时清掉旧视频的缓存。若页面进入浏览器的前进/后退缓存（`pagehide` 的 `persisted=true`），脚本不做永久清理，返回页面后轮询、等待检查和缓存继续使用；只有真正关闭/离开页面才清理。强杀进程或崩溃时无法保证瞬间清理完成，残留会在下次打开 B 站页面时清扫。
- **范围与降级**：只拦截 XHR（当前 B 站点播分片走 XHRLoader）；只缓存 `arraybuffer` 的 `.m4s` 响应。若播放器以后改走 fetch/P2P/NC 下载、浏览器禁用 IndexedDB 或配额不足，缓存自动不生效或使用网络请求，不影响正常播放；缓存开关关闭后立即停用并清空当前会话缓存。

### 附加能力：全屏隐藏、统计和油猴菜单

- **全屏自动隐藏**：进入全屏时隐藏右下角状态条并关闭设置面板，退出全屏后按“显示右下角状态条”的配置恢复。重试/超时弹窗仍会在全屏中显示，避免错过交互提示。
- **运行统计**：状态条默认只显示“断片守护 · 重试 N”；设置面板中仍会显示“触发重试 / 等待加载 / 拦截跳段”三项计数，并提供“重置计数”按钮。统计保存在 `localStorage` 的 `bili_loader_fix_stats_v1` 中。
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
| 最大重试次数 | 10 | 单个分片在播放器内核里的最大重试次数，保存到配置。弹窗里的「继续重试」不修改这个值，只调整当前页面内的重试提示阈值（不保存，刷新后恢复） |
| 重试间隔 | 1000 ms | 同一分片两次网络请求的最小间隔（以请求完成时刻为基准）；失败回调也按这个时间延迟。为避免与播放器约 2 秒的连接超时冲突，两者实际生效上限都是 1500 ms |
| 提前加载时长 | 20 秒 | 缓冲目标下限（10–120 秒）；只抬高低于该值的目标，更大的目标保持不变；修改后立即生效并保存 |
| 链接过期时间 | 120 分钟 | 长时间未播放/播放地址过期的判定阈值（5–1440 分钟）；实际过期取 URL 里的 `deadline` 与“最近取得地址/最近播放 + 本设置”中更早者；过期后点击播放先刷新播放地址，再请求分片 |
| 分片缓存到磁盘 | 开启 | 把本页成功加载的视频/音频 `.m4s` 分片额外缓存到 IndexedDB，回退/拖动时优先回放；刷新或关闭页面后失效清理；关闭后立即停用并清空当前会话的缓存 |
| 分片缓存上限 | 512 MB | 当前页面会话的分片缓存上限（32–4096 MB）；超过后优先淘汰最久未使用的分片 |
| 等待超时 | 15 秒 | 进入等待状态超过该时间仍未加载成功时弹窗 |
| 关闭播放器预判跳段 | 开启 | 包装 `setJumpGaps`，强制关闭主动跳段 |
| 启用缺失片段检测与等待 | 开启 | 启用当前播放位置的真实缺口检测（视频卡住或音频不覆盖当前时间时等待），以及在等待状态下拦截跳段 seek；不提前检测前方空洞，也不主动暂停视频（配置键名仍为 `autoPauseOnGap`） |
| 显示右下角状态条 | 开启 | 关闭后仍可用 `Alt+B` 打开设置 |
| 调试日志 | 关闭 | 开启后在控制台输出 `[BiliFix]` 日志 |
| 记录诊断埋点 | 开启 | 默认开启；采集页面、分片请求、播放器内核和缓冲状态，用于排查长时间暂停后的重试异常。关闭后不记录 |

配置保存在 `localStorage` 的 `bili_loader_fix_config_v1` 中，B 站页面之间共享。

### 运行统计

设置面板顶部显示三项统计：

| 统计项 | 含义 |
| --- | --- |
| 触发重试 | 收到有效 `requestRetryed` 事件（距上次有效事件达到重试间隔）且 `retryTimes > 0` 的次数 |
| 等待加载 | 播放位置真正缺数据（视频卡住或音频不覆盖当前时间）而进入等待状态的次数（不主动暂停视频） |
| 拦截跳段 | `currentTime`/`fastSeek` 拦截跳段的次数 |

点击“重置计数”或油猴菜单中的“重置断片统计”可清零。统计保存在 `localStorage` 的 `bili_loader_fix_stats_v1` 中，按站点累计。

### 油猴菜单

左键单击浏览器工具栏中的油猴扩展图标，菜单中会出现：

- **显示 Bili 断片守护 UI**：显示右下角状态条（等价于在设置中勾选“显示右下角状态条”）
- **隐藏 Bili 断片守护 UI**：隐藏状态条并关闭设置面板
- **重置断片统计**：把三项统计清零
- **导出 Bili 诊断日志**：把最近几个页面会话的埋点导出为 JSON 文件
- **清空 Bili 诊断日志**：删除当前站点保存的埋点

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

// 页面内重试提示阈值（弹窗「继续重试」只改这个值；不改设置里的最大重试次数和播放器内核上限，不写入 localStorage）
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

### 诊断埋点（排查长时间暂停后重试异常）

1.4.0 开始脚本默认记录诊断埋点，专门用于查两类问题：

- 长时间暂停后继续播放，脚本一直重试到上限并弹窗，但「后台其实已经加载成功」；
- 刷新页面后同一视频一切正常，为什么刷新前后表现不一样。

#### 记录了哪些内容

所有事件按同一时间线写入，每条带 `q`（会话内序号）、`t`（距会话开始毫秒）、`c`（类别）、`e`（事件名）、`d`（数据）；`h: 1` 表示高频采样，超容量时优先丢弃。

| 类别 `c` | 采集内容 |
| --- | --- |
| `session` | 脚本版本、页面地址（去参数）、UA、窗口大小、配置、当时统计 |
| `page` | `visibilitychange` / `pageshow` / `pagehide` / `pagehide-persisted`（进入前进/后退缓存、跳过清理）/ `freeze` / `resume` / `focus` / `blur` |
| `video` | `play` / `pause` / `playing` / `waiting` / `stalled` / `seeking` / `seeked` / `ended` / `loadedmetadata` / `ratechange` / `error` 等；`timeupdate`、`progress` 节流采样 |
| `core` | dash 内核事件：`frag-start` / `frag-done` / `frag-abandon` / `frag-error`、`buffer-stalled`、`buffer-loaded`、`playback-waiting` / `playing` / `paused`、`predict-seek`、`jump-gap`、`split-gap`、`padding-frames`、`stream-init`、`error` |
| `xhr` | 每个分片的发送（`send` / `sent`，含是否被节流排队及 `rw` 是否改写地址）、回调执行（`callback` / `cb-run`，含延迟时间）、请求结果（`result` 含状态码、耗时、`Content-Range`/`Content-Length`/`Content-Type`（字段 `mime`）、响应字节数；`done` 含状态码、耗时、字节数）、`abort`（**附调用栈**，能看出是谁取消了请求）、地址闸门（`gate-defer` / `gate-hold` / `gate-open`） |
| `cache` | 本页分片磁盘缓存：`ready`（就绪）、`store`（写入，含文件标识/字节数/总量/条数）、`hit`（命中回放）、`replay-fail`（回放失败改走网络）、`evict`（超限淘汰）、`sweep`（清理遗留会话）、`clear`（手动/配置关闭/刷新清理）、`scope-change`（切换视频清空缓存）、`error` |
| `retry` | 每次 `requestRetryed` 的原始 `retryTimes`、`status`、`code`、`effective`（是否计入有效重试）、`cnt`（当前有效计数），并平铺当时的快照：`ct`、`rs`、`paused`、`em`（video.buffered）、`vsb`、`asb`、`k`（内核 `bufV`/`bufA`/`loadV`/`loadA`/`urlV`/`urlA` 等） |
| `sb` | SourceBuffer `add`（含所属 MediaSource 编号 `ms`）/ `appendBuffer`（字节数、抛错）/ `updateend`（耗时、当前 buffered）/ `remove` / `abort` / `error` |
| `script` | 脚本动作：`pause-gap`（进入等待状态；事件名沿用旧名，现在不暂停视频）、`nudge`（含 why：loading / no-kernel / too-soon / seek）、`watchdog`（wait / recovered / timeout）、`block-seek`、`skip-gap`、`retry-current`、`source-reload`（手动重入口换源，start/resumed/fail）、`light-source-reload`（自动无缝换源，start/done/fail，mode: url-rewrite，含耗时、清晰度、播放时间、是否暂停、错误）、`wbi-key-retry`（playurl 返回错误后清 WBI 密钥重试一次，含错误码）、`auto-source-reload`（自动换源决策，mode: url-rewrite）、`reset-gap`、`link-gate`（过期播放地址闸门：start / released / fail / abandoned）、`link-gate-unmapped`、`source-scope-reset` |
| `dialog` | 重试弹窗 / 超时弹窗的显示与用户选择；片段加载成功后自动关闭过期重试弹窗记为 `auto-dismiss` |
| `health` | 每 5 秒一次的状态快照：`v`（currentTime / paused / readyState / networkState / seeking / ended / duration / rate / buffered）、`vsb`、`asb`（当前视频所属 MediaSource 的视频/音频 SourceBuffer 缓冲）、`k`（内核缓冲、是否在加载、当前 CDN URL、当前缓冲目标 `stable`/`top`/`long`）、`gap`、`stats` |
| `user` | 用户点击进度条 / 方向键的 seek 意图 |
| `config` | 设置保存 |

分片 URL 做了脱敏：只保留主机名、文件名，以及 `deadline` / `expires` / `txTime` / `wsTime` 这类可能影响「地址是否过期」的时间参数，不保存完整 query、Cookie 或请求头。

#### 存储与导出

- 每次页面加载创建一个「会话」，事件写入 `localStorage` 的 `bili_loader_fix_diag_s_<会话ID>`，索引在 `bili_loader_fix_diag_index_v1`。
- 每个会话最多保留最近 2500 条事件；超出时优先删除最早的高频事件（`h: 1`），关键事件予以保留。
- **保留最近 3 个会话**，所以刷新页面后，刷新前的异常会话与刷新后的正常会话会同时存在，便于直接对比。
- 导出：点击右下角状态条（或按 `Alt+B`）打开设置面板，点「导出诊断日志」下载 JSON；也可以点「复制诊断日志」复制到剪贴板。油猴菜单中也有「导出 Bili 诊断日志」。
- 控制台方式：

```js
window.__biliFix.exportDiagnostics()      // 下载 JSON
window.__biliFix.getDiagnosticsJSON()     // 返回包含所有会话的 JSON 字符串
window.__biliFix.summarizeDiagnostics()   // 按会话汇总：事件计数、分片成功/失败次数、重试次数、弹窗次数
window.__biliFix.diagState.events         // 当前会话事件数组
window.__biliFix.clearDiagnostics()       // 清空当前站点保存的全部诊断日志
```

导出文件结构为 `{ schema, exportedAt, scriptVersion, sessions: [...] }`，`sessions` 按时间从旧到新排列，每个会话包含 `id`、`startedAt`、`page`、`ua`、`config` 和 `events`。

#### 怎么用它定位「一直重试但后台已加载」

1. 复现问题：暂停很久 → 继续播放 → 等到弹窗；如果愿意，再刷新页面确认恢复正常。
2. 打开设置面板，点「导出诊断日志」，把 JSON 文件提供给排查者（或自己用上面的 `summarizeDiagnostics()` 看汇总）。
3. 重点对比同一分片在异常会话与刷新后会话里的记录：
   - `xhr/send` → `sent` 的 `wait` 与 `waited`：实际请求是否被脚本延迟；
   - `xhr/result` / `xhr/done` 的 `st`、`ok`、`dt`、`bytes`、`cr`：请求是否真的失败（还是浏览器拿到了数据却被上层当成失败）；
   - `xhr/abort` 的 `stack`：如果分片在成功前被取消，这里是取消方的调用栈；
   - `retry/event` 的 `times`、`eff`、`cnt` 和同一时刻的 `k.loadV`/`k.loadA`、`em`/`vsb`/`asb`：重试事件爆发时播放器是否还在下载、缓冲里到底有没有数据；
   - `sb/append` → `sb/updateend` 的 `bytes`、`ms`、`buf`：数据有没有真正追加进 SourceBuffer；
   - `video/waiting`、`play`、`pause`、`playing`、`seeking`、`seeked` 与 `core/*` 的先后顺序：看是脚本先进入等待、播放器先跳段，还是恢复后又被判定为空洞。

---

## 六、已知限制

1. **播放器改版风险**：脚本依赖 dash.js 的 `setJumpGaps`、`setFragmentLoaderRetryAttempts` 和 `requestRetryed` 事件。B 站更新播放器后，这些内部接口可能改名或移除。
2. **不是网络修复**：脚本只改变播放器的行为，不能修复 CDN 故障、DNS 污染或本地网络问题。
3. **URL 过期**：如果分片 URL 因 `deadline` 过期返回 403，重试同一个 URL 不会成功。普通 `/video/` 页面会在长时间未播放后点击播放（或新的媒体请求到来）时先判断过期，并通过地址闸门先刷新 `playurl` 再发送分片，不会尝试旧链接；刷新失败期间会保持等待并在 1.5 秒后自动重试一次，仍失败会提示重新点击播放。播放过程中如果第一次重试也失败，会自动走无缝改址换源（重新请求 playurl，只更新后续请求的地址映射，30 秒内只触发一次）；换源后重试达到上限仍失败才弹重试弹窗。自动换源不可用或失败时不会自动重建内核，只在弹窗里提供手动重入口（「继续重试」在地址已失效时、或超时弹窗里的「换源重载」会调用 `player.reloadAccess()`，会暂停并重建内核）。
4. **长时间等待**：关闭 `jumpGaps` 后，如果缺失片段永远加载不上，视频会在空洞处自然等待（脚本不会主动暂停视频），直到超时弹窗。等待只会在播放位置到达缺口后开始，不会因为前方空洞提前进入；你也可以选择“跳过这一段”继续观看。只有手动选择重入口换源或用户选择「暂停等待」时才会主动暂停/重建内核，自动无缝换源不会。
5. **直播/互动视频/DRM**：这些场景可能使用不同的播放路径，脚本未做针对性适配。
6. **多个视频元素**：脚本只守护页面上被识别为主播放器的第一个 `video`；广告、预览等次要视频不会被拦截。
7. **全屏检测**：脚本通过 Fullscreen API（含 webkit 前缀）和 B 站播放器容器的全屏类名判断全屏状态。如果 B 站以后改用其他全屏实现，状态条可能不会自动隐藏；此时可用油猴菜单手动隐藏。
8. **油猴菜单兼容性**：菜单项依赖 `GM_registerMenuCommand`。如果管理器不支持，菜单项不会出现，但仍可通过状态条或 `Alt+B` 打开设置面板。
9. **统计持久化**：统计按站点保存在 `localStorage`，清除站点数据、换浏览器或使用隐私模式后会清零。
10. **XHR 拦截范围**：发送层节流、失败回调延迟和本页分片磁盘缓存都依赖 hook `XMLHttpRequest`。B 站点播分片当前走 `XHRLoader`（`useFetch` 只在低延迟直播时开启），所以有效；如果以后点播也改用 `fetch` 加载分片，这些路径会失效，需要补 `fetch` hook。分片缓存还要求响应的 `responseType` 是 `arraybuffer`。
11. **P2P / NC 通道**：B 站播放器在加载了 P2P SDK（`window.bpNC`）时，可能改走 NC 下载器，这条通道不经过 `XMLHttpRequest`，脚本无法在发送层节流；此时只能靠事件层的有效计数抑制状态条和弹窗的误报，实际请求间隔由播放器决定。可在控制台用 `!!window.bpNC` 判断当前页面是否加载了 P2P SDK。
12. **SourceBuffer 捕获时机**：脚本在 `document-start` 时 hook `URL.createObjectURL` 和 `MediaSource.prototype.addSourceBuffer`。如果脚本注入晚于播放器创建并挂载 MediaSource，就抓不到对应的 SourceBuffer，此时恢复判断退回旧的兜底值，可能看错缓冲；刷新页面即可恢复精确判断。
13. **多音轨/直播**：音频监控按当前视频所属 MediaSource 的 `audio/*` SourceBuffer 工作；多音轨、直播或特殊 DRM 场景可能需要额外适配。
14. **自动换源的前提与代价**：自动换源目前只对普通 `/video/` 页面启用，依赖 `player.getManifest()`、`player.getQuality()`、`getKernel().getCurrentPlayURLFor()`、`/x/web-interface/nav` 和 `/x/player/wbi/playurl`，以及 B 站播放器的分片请求继续走 XHR。新地址必须包含当前播放的视频/音频文件名，否则拒绝切换（宁可继续重试也不降低清晰度）；如果请求失败或校验不通过，不会退回重建内核，而是继续累计重试次数到上限后弹窗。脚本不再调用 `core.updateSource()`，因此不会触发它带来的数秒停顿、清单重置或清晰度重置；不过地址切换后如果旧分片的重试耗尽，仍可能需要在弹窗里手动选择「换源重载」或「跳过这一段」。手动点「换源重载」或地址失效时点「继续重试」仍会调用 `player.reloadAccess()`，它会重建内核、清空 buffer 并把进度归零，脚本只能先记录位置、等新内核稳定后再 seek 回去。B 站如果以后把分片加载改成 fetch 或其它下载器，当前改址机制会失效，需要在 XHR/fetch hook 中补上同样的地址改写。
15. **缓冲下限是目标不是网速保证**：脚本保证播放器设置的缓冲目标不低于“提前加载时长”（默认 20 秒，可设为 10–120 秒），但实际能否提前加载这么久仍取决于网络和 CDN。如果 B 站因试看、切清晰度或内存配额主动把缓冲上限压到设置值以下，脚本也会把它抬回设置值；需要完全保留 B 站的临时上限时，请停用脚本后对比。
16. **磁盘缓存只是本页回放优化**：分片缓存保存在浏览器管理的 IndexedDB 中（通常在浏览器用户数据目录里），不是普通视频文件，也不提供离线观看。刷新或关闭页面后失效；`pagehide` 清理是尽力而为，崩溃/强杀时来不及完成的清理会在下次打开 B 站页面时补做。若浏览器处于隐私模式、禁用站点存储或配额不足，缓存可能不生效或写满后淘汰，但不影响正常网络播放。缓存保存的是完整分片响应，命中后仍要经过 SourceBuffer 追加，不能消除 MSE 自身的缓冲限制；跨播放器版本或切换视频（`bvid`/`p` 变化）时不会复用旧会话缓存。
17. **轻量换源的页面与接口限制**：目前只适配普通 `/video/` 页面的 `bvid` + `cid` 路径，番剧、课堂、互动视频等仍走普通重试和手动弹窗，不会自动调用 `reloadAccess()`。换源按“用户请求的目标清晰度”请求官方 WBI 接口，并核对新清单包含当前播放流；未登录或权限不足导致接口不给当前档位、WBI 密钥/算法变化或接口风控时，换源会失败而不是降级切换。脚本会记录 `script/light-source-reload`（`mode: url-rewrite`）的 `phase: fail` 和 `err`，并在重试达到上限后弹窗，你可以手动刷新页面或使用重入口换源。只要 B 站的点播分片仍走 XHR，新请求会在 `open()` 时换成新地址；如果 B 站以后改用 fetch、Service Worker 或 P2P 直连，旧地址不会被改写，需要重新适配。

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
| 手动换源入口 | `window.player.reloadAccess()` → `mpdStore.reloadPlayUrl(Reload_Access)`（会重建内核、进度归零） |
| 自动无缝换源 | `GET /x/web-interface/nav` 取 WBI 密钥 → 用 `qn=player.getQuality().newQ`（0=自动）请求签名 `GET /x/player/wbi/playurl` → 校验新清单包含当前视频/音频文件名 → 在 XHR `open()` 时按文件名改写为新的签名 baseUrl；不调用 `core.updateSource()` / `reloadAccess()`，不改清单、缓冲或清晰度 |
| 本页分片缓存 | IndexedDB `bili_loader_fix_segment_cache_v1`：成功 `.m4s`（200/206、arraybuffer）异步写入 `segments` store，命中时用实例属性覆盖 + `readystatechange/load/loadend` 事件模拟 206 响应；会话元数据在 `sessions` store，结合 Web Locks 与 `pagehide` 清理 |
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
