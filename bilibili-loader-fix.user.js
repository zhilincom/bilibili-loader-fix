// ==UserScript==
// @name         Bilibili 断片修复 · 暂停等待加载
// @namespace    https://github.com/zhilincom/bilibili-loader-fix
// @version      1.6.0
// @description  阻止 B 站播放器跳过未加载的视频片段，只在播放位置真正缺数据时等待加载且不主动暂停视频；默认至少提前 20 秒缓冲后续分片（可配置）；长时间未播放后点击播放先刷新播放地址（过期时间可配置），不尝试旧链接；分片失败自动重试并无缝改址换源（不替换清单、不重建内核、不清缓冲、不改清晰度）；已加载分片缓存到本页 IndexedDB，回退/拖动时优先回放；重试达到上限才弹窗询问；支持诊断、设置和油猴菜单控制。
// @author       Lone
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/medialist/play/*
// @match        https://www.bilibili.com/cheese/play/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  // @grant 模式下脚本运行在油猴沙箱中，必须通过 unsafeWindow 访问页面的
  // pageWindow.dashjs / pageWindow.HTMLMediaElement 等对象；@grant none 时回退到 window。
  const pageWindow = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  const pageDocument = pageWindow.document;

  /* =========================================================================
   * 说明
   * -------------------------------------------------------------------------
   * B 站新版播放器（BPX）内部使用定制版 dash.js，分片为 SegmentBase + Range
   * 请求的 .m4s 文件。当某个分片下载失败且重试耗尽后，dash.js 会产生 buffer
   * 空洞；它的 StreamController / PlaybackController 会在缓冲剩余不足 0.5 秒
   * 时主动 seek 到下一个已缓冲区间（日志："Jumping media gap" /
   * "Gap has been predicted"），于是观众看到的就是“直接跳过一段”。
   *
   * 本脚本主要做这些事：
   *   1. 接管 pageWindow.dashjs.MediaPlayer 创建的实例，强制关闭 jumpGaps，
   *      从源头阻止“预判跳段”。
 *   2. 把分片重试次数提高到 10 次（可配置），并监听 requestRetryed；
 *      第一次重试也失败后无缝刷新播放地址；换源后的重试再次达到上限才弹窗询问。
   *   3. 把播放器的缓冲目标下限设为可配置值（默认 20 秒），保证提前加载后续分片。
   *   4. 只有当前播放位置真正缺数据（视频 readyState<3/卡在当前帧，或音频不
   *      覆盖当前时间）并连续两次确认后才进入等待状态；不提前检查前方空洞，
   *      不提前拦截 seek，也不调用 pause()。进入等待后拦截播放器为跳过缺口补发
   *      的 seek；补齐后自动继续，由浏览器自然缓冲/B 站继续加载分片。
   *   5. 普通 /video/ 页自动换源时用 WBI 签名请求新的 playurl，按媒体文件名
   *      建立地址映射，在 XHR open() 时把后续分片请求改写到新签名地址；
   *      不调用 core.updateSource()，不替换清单、不重建内核、不清已有缓冲、
   *      不改变清晰度。手动重试弹窗里的失效换源 / 超时弹窗里的换源重载仍走
   *      player.reloadAccess() 重入口。
   *   6. 长时间未播放或地址超过 deadline 后点击播放/发起媒体请求时，先进入
   *      地址闸门：媒体 XHR 延迟 open/send，等新地址就绪后再以新地址发送，
   *      不会先尝试旧链接。链接过期时间可在设置面板配置。
   *   7. 成功下载的 .m4s 分片在本页会话内额外缓存到 IndexedDB；同一分片再次
   *      被请求时（CDN/签名变化不影响）直接从缓存回放给播放器，刷新或关闭页面
   *      后失效清理；残留会话在下次打开 B 站页面时清扫。
   * ======================================================================= */

  const STORAGE_KEY = 'bili_loader_fix_config_v1';
  const STATS_KEY = 'bili_loader_fix_stats_v1';
  const LOG_PREFIX = '[BiliFix]';
  const SCRIPT_VERSION = '1.6.0';
  const DIAG_INDEX_KEY = 'bili_loader_fix_diag_index_v1';
  const DIAG_SESSION_PREFIX = 'bili_loader_fix_diag_s_';
  const DIAG_SCHEMA = 1;
  const DIAG_MAX_EVENTS = 2500;    // 单个会话保留的事件数，超出时优先丢最早的高频采样
  const DIAG_MAX_SESSIONS = 3;     // localStorage 保留最近几次页面会话，刷新后可对比
  const DIAG_SAMPLE_INTERVAL = 5000; // 定期健康采样间隔（毫秒）
  const SEGMENT_CACHE_DB_NAME = 'bili_loader_fix_segment_cache_v1';
  const SEGMENT_CACHE_DB_VERSION = 1;
  const SEGMENT_CACHE_STORE = 'segments';
  const SEGMENT_CACHE_SESSIONS_STORE = 'sessions';
  const SEGMENT_CACHE_SESSION_STORAGE_KEY = 'bili_loader_fix_cache_session_v1';
  const SEGMENT_CACHE_LOCK_PREFIX = 'bili_loader_fix_cache_lock_';
  const DEFAULTS = Object.freeze({
    maxRetries: 10,          // 分片最大重试次数
    retryInterval: 1000,     // 重试基础间隔（毫秒）
    minBufferAhead: 20,      // 缓冲目标下限（秒，10–120），提前加载后续分片
    linkExpiryMinutes: 120,  // 链接过期/长时间未播放的刷新阈值（分钟，5–1440）
    segmentCache: true,      // 把已加载分片缓存到当前页面会话的 IndexedDB（刷新/关闭后清理）
    segmentCacheLimitMB: 512, // 分片缓存上限（MB，32–4096）
    disableJumpGaps: true,   // 关闭 dash.js 的 jumpGaps（预判跳段）
    autoPauseOnGap: true,    // 只在播放位置真正缺数据时进入等待（不主动暂停视频；键名沿用旧名）
    waitTimeout: 15,         // 等待加载超时（秒）
    showStatus: true,        // 显示右下角状态条
    debug: false,            // 控制台调试日志
    diagnostics: true,       // 记录诊断埋点（用于排查长时间暂停后重读异常）
  });

  const config = loadConfig();

  const state = {
    core: null,                 // dash.js 核心实例
    video: null,                // 当前 video 元素
    player: null,               // pageWindow.player
    pendingGap: null,           // { from, to, at, reason }
    wasPlaying: false,
    gapPausedByScript: false,   // 只有用户选择“暂停等待”时脚本才主动暂停并负责恢复
    watchdog: null,
    nudgeTimer: null,
    lastNudgeAt: 0,
    userSeekUntil: 0,
    allowSeekOnce: false,
    retryDialogKeys: new Set(),
    dialogQueue: [],
    dialogActive: false,
    dialogCurrent: null,
    statusTimer: null,
    lastGapCheck: 0,
    lastStatus: '',
    stats: loadStats(),
    retrySendAt: new Map(),
    retryDoneAt: new Map(),     // 分片身份 -> 上一次请求完成时刻
    retryRecords: new Map(),    // 分片身份 -> { count, lastEffectiveAt }
    msUrls: new Map(),          // blob URL -> MediaSource，用来区分主视频和预览/预加载的 SourceBuffer
    msBuffers: new WeakMap(),   // MediaSource -> { video: SourceBuffer, audio: SourceBuffer }
    msIds: new WeakMap(),       // MediaSource -> 诊断编号
    msSeq: 0,
    runtimeMaxRetries: config.maxRetries, // 页面内弹窗阈值，不写 localStorage，也不改播放器内核上限
    lastUrlExpiredAt: 0,        // 最近一次分片 403/404（链接失效）时刻
    expiredHintAt: 0,           // 最近一次提示「等待换源」的时刻
    sourceReloadAt: 0,          // 最近一次触发换源（轻量或手动重入口）的时刻
    sourceReloadTimer: null,
    sourceReloadBusy: false,    // 换源进行中：旧内核的重试事件不计入换源后的次数
    diagTimer: null,
    audioSb: null,
    audioSbMime: '',
    audioSbReady: false,
    videoSb: null,
    videoSbMime: '',
    audioUpdateTimer: null,
    audioGapTimer: null,
    audioGapCandidate: null,
    fullscreenHidden: false,
    lastFullscreenState: null,
    ui: { bar: null, panel: null, dialog: null },
  };

  // 当前页面的分片缓存会话。内存里只保留索引，用来在 XHR send 时同步判断
  // “这个分片本页已经下载过”；真正的字节放在 IndexedDB。
  const segmentCacheState = {
    enabled: false,
    initialized: false,
    starting: false,
    supported: false,
    db: null,
    sessionId: '',
    previousSessionId: '',
    scope: '',
    index: new Map(),         // key -> { size, ts, scope, pending }
    totalBytes: 0,
    generation: 0,
    lastError: '',
  };

  // 无缝换源的地址映射：key 是媒体文件名（如 xxx_da2-1-100022.m4s），
  // value 是刚从 playurl 拿到的新签名地址。这里只替换后续请求的 URL，
  // 不修改播放器当前清单，因此不会重建流、清缓冲或改变清晰度。
  const sourceLinks = {
    map: new Map(),
    bvid: '',
    cid: 0,
    acquiredAt: 0,
    deadlineAt: 0,        // URL 里的 deadline 最早过期时刻（毫秒时间戳）
    desiredQn: 0,
    realQ: 0,
    refreshCount: 0,
    lastError: '',
    pendingRefresh: null,
    observedAt: 0,        // 首次观察到当前视频链接的时刻（用于长时间未播放判断）
    lastPlaybackAt: 0,    // 最近一次实际播放前进的时刻
    // 过期播放前的地址闸门：新地址就绪前，媒体请求不打开、不发送，绝不使用旧链接。
    gate: {
      active: false,
      failed: false,
      attempts: 0,
      reason: '',
      err: '',
      startedAt: 0,
      retryTimer: null,
      waiters: [],
      releaseWaiters: null,
    },
  };

  // WBI 校验参数缓存。B 站的 wbi_img 密钥会轮换，因此只在内存中短时缓存。
  const wbiState = {
    mixinKey: '',
    fetchedAt: 0,
    pending: null,
  };

  /* =========================================================================
   * 基础工具
   * ======================================================================= */

  function log(...args) {
    if (config.debug) console.log('%c' + LOG_PREFIX, 'color:#fb7299;font-weight:bold', ...args);
  }

  function warn(...args) {
    console.warn(LOG_PREFIX, ...args);
  }

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  // WBI 验签需要 MD5，而 Web Crypto 不提供 MD5，这里用一个同步的纯 JS 实现。
  // 只处理 UTF-8 字符串输入，输出 32 位小写十六进制。
  const MD5_K = new Uint32Array([
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ]);
  const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const WBI_MIXIN_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
  ];

  function utf8Bytes(str) {
    const text = String(str);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i++;
        }
      }
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return new Uint8Array(out);
  }

  function md5Hex(input) {
    const bytes = utf8Bytes(input);
    const bitLen = bytes.length * 8;
    const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6;
    const data = new Uint8Array(paddedLen);
    data.set(bytes);
    data[bytes.length] = 0x80;
    const low = bitLen >>> 0;
    const high = Math.floor(bitLen / 0x100000000) >>> 0;
    for (let i = 0; i < 4; i++) {
      data[paddedLen - 8 + i] = (low >>> (i * 8)) & 0xff;
      data[paddedLen - 4 + i] = (high >>> (i * 8)) & 0xff;
    }
    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    const M = new Uint32Array(16);
    for (let offset = 0; offset < paddedLen; offset += 64) {
      for (let i = 0; i < 16; i++) {
        const j = offset + i * 4;
        M[i] = (data[j] | (data[j + 1] << 8) | (data[j + 2] << 16) | (data[j + 3] << 24)) >>> 0;
      }
      let A = a0;
      let B = b0;
      let C = c0;
      let D = d0;
      for (let i = 0; i < 64; i++) {
        let F;
        let g;
        if (i < 16) {
          F = (B & C) | (~B & D);
          g = i;
        } else if (i < 32) {
          F = (D & B) | (~D & C);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          F = B ^ C ^ D;
          g = (3 * i + 5) % 16;
        } else {
          F = C ^ (B | ~D);
          g = (7 * i) % 16;
        }
        const sum = (F + A + MD5_K[i] + M[g]) >>> 0;
        const s = MD5_S[i];
        const rotated = ((sum << s) | (sum >>> (32 - s))) >>> 0;
        A = D;
        D = C;
        C = B;
        B = (B + rotated) >>> 0;
      }
      a0 = (a0 + A) >>> 0;
      b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0;
      d0 = (d0 + D) >>> 0;
    }
    function wordHex(n) {
      let out = '';
      for (let i = 0; i < 4; i++) out += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
      return out;
    }
    return wordHex(a0) + wordHex(b0) + wordHex(c0) + wordHex(d0);
  }

  function fmtTime(t) {
    if (!isFinite(t) || t < 0) return '--:--';
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function loadConfig() {
    const cfg = Object.assign({}, DEFAULTS);
    try {
      const raw = pageWindow.localStorage.getItem(STORAGE_KEY);
      if (!raw) return cfg;
      const parsed = JSON.parse(raw);
      for (const key of Object.keys(DEFAULTS)) {
        if (parsed && typeof parsed[key] === typeof DEFAULTS[key]) cfg[key] = parsed[key];
      }
    } catch (err) {
      /* localStorage 不可用时使用默认值 */
    }
    cfg.maxRetries = clamp(parseInt(cfg.maxRetries, 10) || DEFAULTS.maxRetries, 1, 100);
    cfg.retryInterval = clamp(parseInt(cfg.retryInterval, 10) || DEFAULTS.retryInterval, 200, 10000);
    cfg.minBufferAhead = clamp(parseInt(cfg.minBufferAhead, 10) || DEFAULTS.minBufferAhead, 10, 120);
    cfg.linkExpiryMinutes = clamp(parseInt(cfg.linkExpiryMinutes, 10) || DEFAULTS.linkExpiryMinutes, 5, 1440);
    cfg.segmentCacheLimitMB = clamp(parseInt(cfg.segmentCacheLimitMB, 10) || DEFAULTS.segmentCacheLimitMB, 32, 4096);
    cfg.waitTimeout = clamp(parseInt(cfg.waitTimeout, 10) || DEFAULTS.waitTimeout, 5, 120);
    return cfg;
  }

  function saveConfig() {
    try {
      pageWindow.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch (err) {
      /* 忽略写入失败 */
    }
  }

  function loadStats() {
    const stats = { retries: 0, waits: 0, blocked: 0 };
    try {
      const raw = pageWindow.localStorage.getItem(STATS_KEY);
      if (!raw) return stats;
      const parsed = JSON.parse(raw);
      stats.retries = Math.max(0, parseInt(parsed.retries, 10) || 0);
      // 兼容 1.0.0 的 gaps 字段。
      stats.waits = Math.max(0, parseInt(parsed.waits, 10) || parseInt(parsed.gaps, 10) || 0);
      stats.blocked = Math.max(0, parseInt(parsed.blocked, 10) || 0);
    } catch (err) {
      /* 统计读取失败时从 0 开始 */
    }
    return stats;
  }

  function saveStats() {
    try {
      pageWindow.localStorage.setItem(STATS_KEY, JSON.stringify(state.stats));
    } catch (err) {
      /* 忽略写入失败 */
    }
  }

  function defaultStatusText() {
    // 状态条只展示重试次数；等待加载等统计保留在设置面板中。
    return '断片守护 · 重试 ' + state.stats.retries;
  }

  function bumpStat(key) {
    if (!state.stats || typeof state.stats[key] !== 'number') return;
    state.stats[key] += 1;
    saveStats();
    updateStatsUI();
    // 当前状态条显示的是默认文本时，同步刷新统计数字。
    if (!state.lastStatus || state.lastStatus.indexOf('断片守护') === 0) {
      showStatus(defaultStatusText(), 'ok', 0);
    }
  }

  function resetStats() {
    state.stats = { retries: 0, waits: 0, blocked: 0 };
    saveStats();
    updateStatsUI();
    showStatus('统计计数已重置', 'ok', 3000);
  }

  function updateStatsUI() {
    if (!state.ui.panel) return;
    const set = (id, value) => {
      const el = state.ui.panel.querySelector('#' + id);
      if (el) el.textContent = String(value);
    };
    set('bili-fix-stat-retries', state.stats.retries);
    set('bili-fix-stat-waits', state.stats.waits);
    set('bili-fix-stat-blocked', state.stats.blocked);
  }

  function getVideo() {
    if (state.video && state.video.isConnected) return state.video;
    return pageDocument.querySelector('video');
  }

  function getPlayer() {
    try {
      return pageWindow.player || null;
    } catch (err) {
      return null;
    }
  }

  // B 站播放器对外的 window.player 没有直接暴露内部 store，
  // 但 player.__core() 返回 dash 内核（含 updateSource / isLoadingFragment 等）。
  function getKernel() {
    const player = state.player || getPlayer();
    if (!player || typeof player.__core !== 'function') return null;
    try {
      return player.__core() || null;
    } catch (err) {
      return null;
    }
  }

  function isFiniteNumber(n) {
    return typeof n === 'number' && isFinite(n);
  }

  function isBuffered(video, time, tolerance) {
    const tol = tolerance == null ? 0.05 : tolerance;
    if (!video || !video.buffered) return false;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        const end = video.buffered.end(i);
        if (time >= start - tol && time <= end + tol) return true;
      }
    } catch (err) {
      return false;
    }
    return false;
  }

  function getBufferedEnd(video, time) {
    if (!video || !video.buffered) return time;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        const end = video.buffered.end(i);
        if (time >= start - 0.15 && time <= end + 0.15) return end;
      }
    } catch (err) {
      /* ignore */
    }
    return time;
  }

  function getNextBufferedStart(video, end) {
    if (!video || !video.buffered) return null;
    let best = null;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        if (start > end + 0.25 && (best == null || start < best)) best = start;
      }
    } catch (err) {
      return null;
    }
    return best;
  }

  /* =========================================================================
   * 诊断埋点（diagnostics）
   * -------------------------------------------------------------------------
   * 目标是还原「长时间暂停后重新播放为什么一直重试到超限」：
   *   - 每个分片 XHR 的发送/回调/结果/abort 调用栈都单独记录；
   *   - dash 内核事件、SourceBuffer append、缓冲区间、视频事件全部进同一时间线；
   *   - 周期性健康快照，保证即使没有事件也能看到状态变化；
   *   - 按页面会话分别写 localStorage（刷新后旧会话仍保留），可导出 JSON；
   * 所有埋点都在 try/catch 内，失败绝不影响播放和恢复逻辑本身。
   * URL 只保留 host、文件名和少量过期时间参数，不写完整 query。
   * ======================================================================= */

  const diagState = {
    enabled: config.diagnostics !== false,
    sessionId: '',
    startedAt: Date.now(),
    perfStart: (pageWindow.performance && typeof pageWindow.performance.now === 'function')
      ? pageWindow.performance.now() : 0,
    seq: 0,
    requestSeq: 0,
    events: [],
    dirty: false,
    flushTimer: null,
    quotaWarned: false,
    throttle: Object.create(null),
  };

  function diagNewSessionId() {
    return String(Date.now()) + '-' + Math.random().toString(36).slice(2, 7);
  }
  diagState.sessionId = diagNewSessionId();

  function diagNow() {
    const perf = pageWindow.performance;
    if (perf && typeof perf.now === 'function') {
      const value = perf.now() - diagState.perfStart;
      return isFinite(value) && value >= 0 ? value : 0;
    }
    return Date.now() - diagState.startedAt;
  }

  function diagRound(n) {
    return typeof n === 'number' && isFinite(n) ? Math.round(n * 100) / 100 : null;
  }

  function diagText(value, max) {
    const text = String(value == null ? '' : value);
    const limit = max || 300;
    return text.length > limit ? text.slice(0, limit) + '…' : text;
  }

  function diagVis() {
    try {
      return pageDocument.visibilityState || (pageDocument.hidden ? 'hidden' : 'visible');
    } catch (err) {
      return 'unknown';
    }
  }

  function diagPagePath() {
    try {
      const u = new URL(pageWindow.location.href);
      return u.origin + u.pathname;
    } catch (err) {
      return '';
    }
  }

  // 分片 URL 脱敏：只保留 host、文件名、字节范围相关的少量时间参数。
  function diagUrl(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    try {
      const u = new URL(text, pageWindow.location.href);
      const name = u.pathname.split('/').pop() || u.pathname;
      let out = u.host + '/' + name;
      const keys = ['deadline', 'expires', 'txTime', 'wsTime', 'um_deadline'];
      for (let i = 0; i < keys.length; i++) {
        const value = u.searchParams.get(keys[i]);
        if (value) out += '?' + keys[i] + '=' + diagText(value, 40);
      }
      return out;
    } catch (err) {
      return diagText(text, 160);
    }
  }

  function diagRanges(source, max) {
    const ranges = [];
    try {
      const buffered = source && source.buffered;
      if (!buffered) return ranges;
      const limit = Math.min(buffered.length, max || 6);
      for (let i = 0; i < limit; i++) {
        ranges.push([+buffered.start(i).toFixed(2), +buffered.end(i).toFixed(2)]);
      }
      if (buffered.length > limit) ranges.push('+' + (buffered.length - limit));
    } catch (err) {
      /* ignore */
    }
    return ranges;
  }

  function diagCtx() {
    const ctx = {};
    try {
      const video = getVideo();
      if (video) {
        ctx.ct = diagRound(video.currentTime);
        ctx.rs = video.readyState;
        ctx.paused = video.paused;
      }
      const vis = diagVis();
      if (vis !== 'visible') ctx.vis = vis;
    } catch (err) {
      /* ignore */
    }
    return ctx;
  }

  function diagSanitize(data) {
    const out = {};
    const keys = Object.keys(data);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const value = data[key];
      if (value === undefined || typeof value === 'function') continue;
      if (value === null || typeof value === 'number' || typeof value === 'boolean') {
        out[key] = typeof value === 'number' && !isFinite(value) ? null : value;
      } else if (typeof value === 'string') {
        out[key] = diagText(value, 300);
      } else {
        try {
          const text = JSON.stringify(value);
          out[key] = text && text.length > 1500 ? diagText(text, 1500) : JSON.parse(text);
        } catch (err) {
          out[key] = '[unserializable]';
        }
      }
    }
    return out;
  }

  function diagThrottle(key, ms) {
    const now = Date.now();
    const last = diagState.throttle[key] || 0;
    if (last && now - last < ms) return false;
    diagState.throttle[key] = now;
    return true;
  }

  // high 标记的事件是高频采样（timeupdate/健康快照等），超过容量时优先删它们，
  // 避免重试风暴或长时间播放把「暂停前」「弹窗前」的关键事件挤出缓冲区。
  function diag(cat, ev, data, high) {
    if (!diagState.enabled) return;
    try {
      const entry = { q: ++diagState.seq, t: Math.round(diagNow()), c: cat, e: ev };
      if (data) entry.d = diagSanitize(Object.assign(diagCtx(), data));
      if (high) entry.h = 1;
      diagState.events.push(entry);
      if (diagState.events.length > DIAG_MAX_EVENTS) {
        let drop = 0;
        for (let i = 0; i < diagState.events.length; i++) {
          if (diagState.events[i].h) { drop = i; break; }
        }
        diagState.events.splice(drop, 1);
      }
      diagState.dirty = true;
      if (!diagState.flushTimer) {
        diagState.flushTimer = setTimeout(function () {
          diagState.flushTimer = null;
          diagFlush();
        }, 2000);
      }
    } catch (err) {
      /* 埋点失败不影响主流程 */
    }
  }

  function diagKernelInfo() {
    const kernel = getKernel();
    if (!kernel) return null;
    const info = {};
    try {
      if (typeof kernel.getBufferLength === 'function') {
        info.bufV = diagRound(kernel.getBufferLength('video'));
        info.bufA = diagRound(kernel.getBufferLength('audio'));
      }
      if (typeof kernel.isLoadingFragment === 'function') {
        info.loadV = !!kernel.isLoadingFragment('video');
        info.loadA = !!kernel.isLoadingFragment('audio');
      }
      if (typeof kernel.getCurrentPlayURLFor === 'function') {
        info.urlV = diagUrl(kernel.getCurrentPlayURLFor('video'));
        info.urlA = diagUrl(kernel.getCurrentPlayURLFor('audio'));
      }
      if (kernel.state) {
        info.appending = !!kernel.state.appendingSourceState;
        info.fakeSw = !!kernel.state.fakeSwitching;
        info.updating = !!kernel.state.srcUpdating;
      }
    } catch (err) {
      /* ignore */
    }
    try {
      const core = state.core;
      if (core) {
        const targets = [
          ['stable', 'getStableBufferTime'],
          ['top', 'getBufferTimeAtTopQuality'],
          ['long', 'getBufferTimeAtTopQualityLongForm'],
        ];
        for (const [key, getter] of targets) {
          if (typeof core[getter] !== 'function') continue;
          const value = Number(core[getter]());
          if (isFinite(value)) info[key] = diagRound(value);
        }
      }
    } catch (err) {
      /* ignore */
    }
    return info;
  }

  function isMediaSourceLike(obj) {
    return !!(obj && typeof obj.addSourceBuffer === 'function');
  }

  // B 站播放器通过 URL.createObjectURL(MediaSource) 生成 blob 地址，再赋给 video.src。
  // 记录这层映射，才能在页面同时存在多个 MediaSource（主播放器、预览/预加载等）时
  // 找到当前 video 真正使用的 SourceBuffer。不能按“最后创建”判断：日志里的 sb5
  // 就是另一个视频流的 SourceBuffer，按最后创建覆盖后，等待判断一直看错缓冲。
  function hookMediaSourceUrls() {
    const URL_ = pageWindow.URL;
    if (!URL_ || typeof URL_.createObjectURL !== 'function') return;
    const originalCreate = URL_.createObjectURL;
    if (originalCreate.__biliFixMsUrlHooked) return;
    const wrappedCreate = function (obj) {
      const url = originalCreate.apply(this, arguments);
      try {
        if (isMediaSourceLike(obj)) state.msUrls.set(String(url), obj);
      } catch (err) {}
      return url;
    };
    wrappedCreate.__biliFixMsUrlHooked = true;
    try {
      URL_.createObjectURL = wrappedCreate;
    } catch (err) {}
  }

  function mediaSourceId(ms) {
    if (!ms || typeof ms !== 'object') return '';
    let id = state.msIds.get(ms);
    if (!id) {
      id = 'ms' + (++state.msSeq);
      state.msIds.set(ms, id);
    }
    return id;
  }

  // 按当前 video 的 src/srcObject 解析它所属的 MediaSource。
  // 注意 URL.revokeObjectURL 后 video.src 仍可能是同一个 blob 字符串，所以映射不主动删除。
  function videoMediaSource(video) {
    if (!video) return null;
    try {
      if (isMediaSourceLike(video.srcObject)) return video.srcObject;
    } catch (err) {}
    try {
      const candidates = [video.currentSrc, video.src];
      if (typeof video.getAttribute === 'function') candidates.push(video.getAttribute('src'));
      for (const raw of candidates) {
        if (!raw) continue;
        const key = String(raw);
        if (state.msUrls.has(key)) return state.msUrls.get(key);
        try {
          const abs = new pageWindow.URL(key, pageDocument.baseURI).href;
          if (state.msUrls.has(abs)) return state.msUrls.get(abs);
        } catch (err) {}
      }
    } catch (err) {}
    return null;
  }

  // 只返回当前 video 的 MediaSource 里的 SourceBuffer。能确认归属时，
  // 即使当前 video 的 MediaSource 暂时没有某类 SourceBuffer，也绝不借用其它
  // MediaSource 的缓冲；只有完全解析不到归属时才退回旧的“最新捕获”值。
  function getActiveSourceBuffer(kind, video) {
    const v = video || state.video || getVideo();
    const ms = videoMediaSource(v);
    if (ms) {
      const buffers = state.msBuffers.get(ms);
      return buffers && buffers[kind] ? buffers[kind] : null;
    }
    return kind === 'video' ? state.videoSb : state.audioSb;
  }

  function diagSnapshot() {
    const out = { vis: diagVis() };
    const video = getVideo();
    if (video) {
      out.v = {
        ct: diagRound(video.currentTime),
        paused: video.paused,
        rs: video.readyState,
        ns: video.networkState,
        seeking: video.seeking,
        ended: video.ended,
        dur: diagRound(video.duration),
        rate: video.playbackRate,
        buf: diagRanges(video, 4),
      };
    }
    out.vsb = diagRanges(getActiveSourceBuffer('video', video), 4);
    out.asb = diagRanges(getActiveSourceBuffer('audio', video), 4);
    const info = diagKernelInfo();
    if (info) out.k = info;
    if (state.pendingGap) {
      const gap = state.pendingGap;
      out.gap = {
        from: diagRound(gap.from),
        to: diagRound(gap.to),
        wf: diagRound(gap.watchFrom),
        media: gap.media,
        why: gap.reason,
      };
    }
    out.stats = { r: state.stats.retries, w: state.stats.waits, b: state.stats.blocked };
    return out;
  }

  function diagSample() {
    if (!diagState.enabled) return;
    diag('health', 'sample', diagSnapshot(), true);
  }

  function diagStack() {
    try {
      const stack = (new Error()).stack || '';
      return stack.split('\n').slice(2, 6).map(function (line) {
        return line.trim().replace(/^at\s+/, '');
      }).join(' <- ');
    } catch (err) {
      return '';
    }
  }

  function diagHeader(xhr, name) {
    try {
      return xhr.getResponseHeader(name) || '';
    } catch (err) {
      return '';
    }
  }

  function diagSnapshotLight() {
    const video = getVideo();
    const out = {};
    if (video) {
      out.ct = diagRound(video.currentTime);
      out.rs = video.readyState;
      out.paused = video.paused;
      out.em = diagRanges(video, 3);
    }
    out.vsb = diagRanges(getActiveSourceBuffer('video', video), 3);
    out.asb = diagRanges(getActiveSourceBuffer('audio', video), 3);
    const info = diagKernelInfo();
    if (info) out.k = info;
    return out;
  }

  function diagIndex() {
    try {
      const raw = pageWindow.localStorage.getItem(DIAG_INDEX_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return [];
    }
  }

  function diagBuildSession() {
    return {
      schema: DIAG_SCHEMA,
      id: diagState.sessionId,
      version: SCRIPT_VERSION,
      startedAt: diagState.startedAt,
      page: diagPagePath(),
      ua: diagText((navigator && navigator.userAgent) || '', 200),
      config: {
        maxRetries: config.maxRetries,
        retryInterval: config.retryInterval,
        minBufferAhead: config.minBufferAhead,
        linkExpiryMinutes: config.linkExpiryMinutes,
        segmentCache: config.segmentCache !== false,
        segmentCacheLimitMB: config.segmentCacheLimitMB,
        waitTimeout: config.waitTimeout,
        diagnostics: diagState.enabled,
      },
      events: diagState.events.slice(-DIAG_MAX_EVENTS),
    };
  }

  function diagFlush() {
    if (!diagState.enabled) return;
    if (diagState.flushTimer) {
      clearTimeout(diagState.flushTimer);
      diagState.flushTimer = null;
    }
    if (!diagState.dirty) return;
    diagState.dirty = false;
    try {
      const storage = pageWindow.localStorage;
      const session = diagBuildSession();
      storage.setItem(DIAG_SESSION_PREFIX + diagState.sessionId, JSON.stringify(session));
      const index = diagIndex();
      if (index.indexOf(diagState.sessionId) < 0) index.push(diagState.sessionId);
      while (index.length > DIAG_MAX_SESSIONS) {
        const old = index.shift();
        try { storage.removeItem(DIAG_SESSION_PREFIX + old); } catch (err) {}
      }
      storage.setItem(DIAG_INDEX_KEY, JSON.stringify(index));
    } catch (err) {
      if (!diagState.quotaWarned) {
        diagState.quotaWarned = true;
        warn('诊断日志写入 localStorage 失败（可能空间不足），仍可在控制台导出', err && err.name);
      }
    }
  }

  function diagCollectSessions() {
    const sessions = [];
    try {
      const index = diagIndex();
      for (let i = 0; i < index.length; i++) {
        const id = index[i];
        if (id === diagState.sessionId) continue;
        try {
          const raw = pageWindow.localStorage.getItem(DIAG_SESSION_PREFIX + id);
          if (raw) sessions.push(JSON.parse(raw));
        } catch (err) {}
      }
    } catch (err) {}
    sessions.push(diagBuildSession());
    return sessions;
  }

  function getDiagnosticsJSON() {
    return JSON.stringify({
      schema: DIAG_SCHEMA,
      exportedAt: new Date().toISOString(),
      scriptVersion: SCRIPT_VERSION,
      sessions: diagCollectSessions(),
    });
  }

  function exportDiagnostics() {
    try {
      const text = getDiagnosticsJSON();
      const BlobCtor = pageWindow.Blob || Blob;
      const URLCtor = pageWindow.URL || URL;
      const blob = new BlobCtor([text], { type: 'application/json' });
      const url = URLCtor.createObjectURL(blob);
      const a = pageDocument.createElement('a');
      const d = new Date();
      const pad = function (n) { return String(n).padStart(2, '0'); };
      a.href = url;
      a.download = 'bili-fix-diag-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
        '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.json';
      a.style.display = 'none';
      (pageDocument.body || pageDocument.documentElement).appendChild(a);
      a.click();
      setTimeout(function () {
        a.remove();
        try { URLCtor.revokeObjectURL(url); } catch (err) {}
      }, 2000);
      showStatus('诊断日志已导出（' + Math.max(1, Math.round(text.length / 1024)) + 'KB）', 'ok', 4000);
      return true;
    } catch (err) {
      warn('导出诊断日志失败', err);
      return false;
    }
  }

  function copyDiagnostics() {
    const text = getDiagnosticsJSON();
    try {
      const nav = pageWindow.navigator || navigator;
      if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
        nav.clipboard.writeText(text).then(function () {
          showStatus('诊断日志已复制（' + Math.max(1, Math.round(text.length / 1024)) + 'KB）', 'ok', 4000);
        }, function () {
          showStatus('复制失败，请改用「导出诊断日志」', 'error', 4000);
        });
        return true;
      }
    } catch (err) {}
    showStatus('当前环境不支持剪贴板，请改用「导出诊断日志」', 'warn', 4000);
    return false;
  }

  function clearDiagnostics() {
    try {
      const storage = pageWindow.localStorage;
      const index = diagIndex();
      for (let i = 0; i < index.length; i++) {
        storage.removeItem(DIAG_SESSION_PREFIX + index[i]);
      }
      storage.removeItem(DIAG_INDEX_KEY);
    } catch (err) {}
    diagState.events = [];
    diagState.seq = 0;
    diagState.dirty = false;
    diagState.throttle = Object.create(null);
    diagState.sessionId = diagNewSessionId();
    diagState.startedAt = Date.now();
    diagState.perfStart = (pageWindow.performance && typeof pageWindow.performance.now === 'function')
      ? pageWindow.performance.now() : 0;
    diag('session', 'start', { v: SCRIPT_VERSION, cleared: true, page: diagPagePath() });
    diagFlush();
    showStatus('诊断日志已清空', 'ok', 3000);
  }

  function summarizeDiagnostics() {
    const sessions = diagCollectSessions();
    return sessions.map(function (s) {
      const counts = {};
      const frags = {};
      let retries = 0;
      let effective = 0;
      let dialogs = 0;
      const events = (s && s.events) || [];
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        const key = e.c + '/' + e.e;
        counts[key] = (counts[key] || 0) + 1;
        if (e.c === 'xhr' && e.e === 'sent') {
          const id = e.d && e.d.id;
          if (id) {
            if (!frags[id]) frags[id] = { sent: 0, ok: 0, fail: 0, lastStatus: null };
            frags[id].sent += 1;
          }
        } else if (e.c === 'xhr' && e.e === 'result') {
          const id = e.d && e.d.id;
          if (id) {
            if (!frags[id]) frags[id] = { sent: 0, ok: 0, fail: 0, lastStatus: null };
            if (e.d.ok) frags[id].ok += 1; else frags[id].fail += 1;
            frags[id].lastStatus = e.d.st;
          }
        } else if (e.c === 'retry' && e.e === 'event') {
          retries += 1;
          if (e.d && e.d.eff) effective += 1;
        } else if (e.c === 'dialog' && e.e === 'retry-show') {
          dialogs += 1;
        }
      }
      return {
        id: s && s.id,
        startedAt: s && s.startedAt ? new Date(s.startedAt).toISOString() : null,
        events: events.length,
        counts: counts,
        dialogs: dialogs,
        retryEvents: retries,
        effectiveRetries: effective,
        frags: frags,
      };
    });
  }

  function diagInit() {
    diagState.enabled = config.diagnostics !== false;
    diagState.startedAt = Date.now();
    diagState.perfStart = (pageWindow.performance && typeof pageWindow.performance.now === 'function')
      ? pageWindow.performance.now() : 0;
    diag('session', 'start', {
      v: SCRIPT_VERSION,
      page: diagPagePath(),
      ua: diagText((navigator && navigator.userAgent) || '', 200),
      vis: diagVis(),
      win: [pageWindow.innerWidth, pageWindow.innerHeight],
      cfg: {
        maxRetries: config.maxRetries,
        retryInterval: config.retryInterval,
        minBufferAhead: config.minBufferAhead,
        linkExpiryMinutes: config.linkExpiryMinutes,
        segmentCache: config.segmentCache !== false,
        segmentCacheLimitMB: config.segmentCacheLimitMB,
        waitTimeout: config.waitTimeout,
      },
      stats: [state.stats.retries, state.stats.waits, state.stats.blocked],
    });
    diagFlush();
  }

  function diagFragEvent(event) {
    if (!event || typeof event !== 'object') return {};
    const req = event.request || event;
    const out = {};
    if (req.mediaType) out.mt = req.mediaType;
    if (req.range != null) out.r = diagText(req.range, 40);
    if (req.index != null) out.ix = req.index;
    if (req.type) out.type = req.type;
    if (req.retry != null) out.retry = req.retry;
    if (req.url) out.u = diagUrl(req.url);
    if (event.mediaType) out.mt = event.mediaType;
    if (event.code) out.code = event.code;
    if (event.error) {
      const err = event.error;
      out.err = diagText(typeof err === 'string' ? err : (err.code || err.message || err), 120);
    }
    return out;
  }

  function diagErrorEvent(event) {
    if (!event || typeof event !== 'object') return {};
    const out = {};
    if (event.error) out.error = diagText(event.error, 80);
    if (event.code) out.code = event.code;
    if (event.httpCode) out.http = event.httpCode;
    try {
      const ev = event.event || {};
      if (ev.id) out.id = ev.id;
      if (ev.url) out.u = diagUrl(ev.url);
      if (ev.request && ev.request.mediaType) out.mt = ev.request.mediaType;
    } catch (err) {}
    return out;
  }

  /* =========================================================================
   * UI 样式
   * ======================================================================= */

  function injectStyles() {
    if (pageDocument.getElementById('bili-fix-style')) return;
    const style = pageDocument.createElement('style');
    style.id = 'bili-fix-style';
    style.textContent = `
      #bili-fix-bar {
        position: fixed !important;
        right: 16px !important;
        bottom: 84px !important;
        z-index: 2147483646 !important;
        display: flex !important;
        align-items: center !important;
        gap: 7px !important;
        padding: 6px 12px !important;
        border-radius: 999px !important;
        background: rgba(24, 25, 28, 0.92) !important;
        border: 1px solid rgba(255, 255, 255, 0.08) !important;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28) !important;
        color: #e3e5e7 !important;
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif !important;
        cursor: pointer !important;
        user-select: none !important;
        backdrop-filter: blur(6px) !important;
        transition: opacity .2s ease, transform .2s ease !important;
      }
      #bili-fix-bar:hover { transform: translateY(-1px) !important; }
      #bili-fix-bar .bili-fix-dot {
        width: 8px !important; height: 8px !important; border-radius: 50% !important;
        background: #2ecc71 !important; flex: 0 0 auto !important;
        box-shadow: 0 0 0 2px rgba(46, 204, 113, .15) !important;
      }
      #bili-fix-bar .bili-fix-text { white-space: nowrap !important; }
      #bili-fix-bar .bili-fix-gear {
        opacity: .55 !important; font-size: 13px !important; margin-left: 2px !important;
      }
      #bili-fix-bar:hover .bili-fix-gear { opacity: 1 !important; }

      #bili-fix-panel {
        position: fixed !important;
        right: 16px !important;
        bottom: 124px !important;
        z-index: 2147483646 !important;
        width: 304px !important;
        max-width: calc(100% - 32px) !important;
        /* 底部给状态条留出 124px、顶部至少留 16px；内容放不下时只滚动中间区域 */
        max-height: calc(100% - 140px) !important;
        box-sizing: border-box !important;
        padding: 0 !important;
        border-radius: 12px !important;
        background: #18191c !important;
        border: 1px solid rgba(255, 255, 255, 0.08) !important;
        box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45) !important;
        color: #e3e5e7 !important;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif !important;
        flex-direction: column !important;
        overflow: hidden !important;
      }
      #bili-fix-panel * { box-sizing: border-box !important; }
      #bili-fix-panel .bili-fix-panel-title {
        flex: 0 0 auto !important;
        display: flex !important; align-items: center !important; justify-content: space-between !important;
        margin: 0 !important;
        padding: 14px 16px 10px !important;
        font-size: 14px !important; font-weight: 600 !important;
        border-bottom: 1px solid rgba(255, 255, 255, 0.06) !important;
      }
      #bili-fix-panel .bili-fix-panel-body {
        flex: 1 1 auto !important;
        min-height: 0 !important;
        overflow-y: auto !important;
        overscroll-behavior: contain !important;
        padding: 12px 16px 16px !important;
        scrollbar-width: thin !important;
        scrollbar-color: rgba(255, 255, 255, 0.18) transparent !important;
      }
      #bili-fix-panel .bili-fix-panel-body::-webkit-scrollbar { width: 8px !important; }
      #bili-fix-panel .bili-fix-panel-body::-webkit-scrollbar-thumb {
        background: rgba(255, 255, 255, 0.18) !important;
        border-radius: 4px !important;
      }
      #bili-fix-panel .bili-fix-panel-sub {
        margin: 0 0 12px !important; color: #9499a0 !important; font-size: 11px !important;
      }
      @media (max-height: 480px) {
        #bili-fix-panel {
          bottom: 8px !important;
          max-height: calc(100% - 16px) !important;
        }
      }
      @media (max-width: 360px) {
        #bili-fix-panel { right: 8px !important; max-width: calc(100% - 16px) !important; }
      }
      #bili-fix-panel .bili-fix-row {
        display: flex !important; align-items: center !important; justify-content: space-between !important;
        gap: 12px !important; margin: 9px 0 !important;
      }
      #bili-fix-panel .bili-fix-row label { flex: 1 !important; color: #c9ccd0 !important; }
      #bili-fix-panel input[type="number"] {
        width: 74px !important; padding: 4px 6px !important;
        border-radius: 5px !important; border: 1px solid #3d3f42 !important;
        background: #232528 !important; color: #e3e5e7 !important;
        font: inherit !important; text-align: right !important;
      }
      #bili-fix-panel input[type="checkbox"] {
        width: 15px !important; height: 15px !important; accent-color: #fb7299 !important;
      }
      #bili-fix-panel .bili-fix-actions {
        display: flex !important; gap: 8px !important; margin-top: 14px !important;
      }
      #bili-fix-panel .bili-fix-actions button { flex: 1 !important; }
      #bili-fix-panel .bili-fix-stats {
        margin: 10px 0 12px !important;
        padding: 10px 12px !important;
        border-radius: 8px !important;
        background: #202124 !important;
        border: 1px solid rgba(255,255,255,.05) !important;
      }
      #bili-fix-panel .bili-fix-stats-title {
        margin-bottom: 6px !important;
        color: #9499a0 !important;
        font-size: 11px !important;
        letter-spacing: .04em !important;
      }
      #bili-fix-panel .bili-fix-stat-row {
        display: flex !important;
        justify-content: space-between !important;
        gap: 12px !important;
        margin: 4px 0 !important;
        color: #c9ccd0 !important;
        font-size: 12px !important;
      }
      #bili-fix-panel .bili-fix-stat-row strong {
        color: #fb7299 !important;
        font-weight: 600 !important;
      }
      #bili-fix-panel .bili-fix-reset-stats {
        margin-top: 8px !important;
        width: 100% !important;
      }
      #bili-fix-panel .bili-fix-hint {
        margin-top: 10px !important; padding-top: 10px !important;
        border-top: 1px solid rgba(255,255,255,.06) !important;
        color: #9499a0 !important; font-size: 11px !important;
      }
      #bili-fix-panel .bili-fix-diag {
        display: flex !important; gap: 6px !important; flex-wrap: wrap !important;
        margin-top: 10px !important; padding-top: 10px !important;
        border-top: 1px solid rgba(255,255,255,.06) !important;
      }
      #bili-fix-panel .bili-fix-diag button { flex: 1 1 auto !important; }

      .bili-fix-btn {
        appearance: none !important;
        border: 1px solid rgba(255,255,255,.08) !important;
        border-radius: 6px !important;
        background: #2f3134 !important;
        color: #e3e5e7 !important;
        padding: 7px 14px !important;
        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif !important;
        cursor: pointer !important;
        transition: filter .15s ease !important;
      }
      .bili-fix-btn:hover { filter: brightness(1.15) !important; }
      .bili-fix-btn-primary {
        background: #fb7299 !important;
        border-color: #fb7299 !important;
        color: #fff !important;
      }
      .bili-fix-btn-small { padding: 3px 8px !important; font-size: 12px !important; }

      .bili-fix-overlay {
        position: fixed !important;
        inset: 0 !important;
        z-index: 2147483647 !important;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        padding: 12px !important;
        box-sizing: border-box !important;
        background: rgba(0, 0, 0, 0.55) !important;
        backdrop-filter: blur(2px) !important;
      }
      .bili-fix-dialog {
        width: min(430px, calc(100vw - 40px)) !important;
        max-height: 100% !important;
        box-sizing: border-box !important;
        overflow-y: auto !important;
        overscroll-behavior: contain !important;
        padding: 20px !important;
        border-radius: 12px !important;
        background: #18191c !important;
        border: 1px solid rgba(255,255,255,.08) !important;
        box-shadow: 0 20px 60px rgba(0,0,0,.55) !important;
        color: #e3e5e7 !important;
        font: 13px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif !important;
      }
      .bili-fix-dialog-title {
        margin-bottom: 10px !important;
        font-size: 16px !important;
        font-weight: 600 !important;
        color: #fff !important;
      }
      .bili-fix-dialog-message {
        white-space: pre-wrap !important;
        color: #c9ccd0 !important;
        margin-bottom: 18px !important;
      }
      .bili-fix-dialog-actions {
        display: flex !important;
        justify-content: flex-end !important;
        flex-wrap: wrap !important;
        gap: 8px !important;
      }
    `;
    (pageDocument.head || pageDocument.documentElement).appendChild(style);
  }

  function getFullscreenElement() {
    return pageDocument.fullscreenElement ||
      pageDocument.webkitFullscreenElement ||
      pageDocument.mozFullScreenElement ||
      pageDocument.msFullscreenElement ||
      null;
  }

  function isFullscreen() {
    if (getFullscreenElement()) return true;
    // B 站部分场景使用 CSS 全屏，不触发 Fullscreen API。
    const container = pageDocument.querySelector('.bpx-player-container, #bilibili-player');
    if (container && typeof container.className === 'string') {
      return /(?:^|\s)(?:bpx-player-container-fullscreen|bpx-player-fullscreen|bilibili-player-fullscreen)(?:\s|$)/.test(container.className);
    }
    return false;
  }

  function mountOverlay(el) {
    if (!el) return;
    const fullscreen = getFullscreenElement();
    // 原生 video 全屏时把 UI 挂进 video 内部不可见，继续放在 body 上；
    // B 站自定义全屏时 fullscreenElement 是播放器容器，挂进去才能显示。
    const parent = (fullscreen && fullscreen.tagName !== 'VIDEO')
      ? fullscreen
      : (pageDocument.body || pageDocument.documentElement);
    if (el.parentElement !== parent) parent.appendChild(el);
  }

  /* =========================================================================
   * 状态条与设置面板
   * ======================================================================= */

  function createStatusBar() {
    if (state.ui.bar) return;
    const bar = pageDocument.createElement('div');
    bar.id = 'bili-fix-bar';
    bar.title = '点击打开 Bili 断片守护设置（Alt+B）';
    bar.innerHTML = '<span class="bili-fix-dot"></span><span class="bili-fix-text">断片守护</span><span class="bili-fix-gear">⚙</span>';
    bar.addEventListener('click', toggleSettings);
    mountOverlay(bar);
    state.ui.bar = bar;
    updateBarVisibility();
  }

  function setBarVisible(visible) {
    if (!state.ui.bar) return;
    // CSS 中 display:flex 带 !important，普通 style.display 会被它覆盖，
    // 所以这里必须用 setProperty(..., 'important')。
    state.ui.bar.style.setProperty('display', visible ? 'flex' : 'none', 'important');
  }

  function updateBarVisibility() {
    setBarVisible(!!config.showStatus && !state.fullscreenHidden);
  }

  function createSettingsPanel() {
    if (state.ui.panel) return;
    const panel = pageDocument.createElement('div');
    panel.id = 'bili-fix-panel';
    panel.style.display = 'none';
    panel.innerHTML = `
      <div class="bili-fix-panel-title">
        <span>Bili 断片守护</span>
        <button class="bili-fix-btn bili-fix-btn-small" data-action="close">关闭</button>
      </div>
      <div class="bili-fix-panel-body">
      <div class="bili-fix-panel-sub">只在播放位置真正缺数据时显示等待；禁止播放器跳过未加载片段，不主动暂停视频。</div>
      <div class="bili-fix-stats">
        <div class="bili-fix-stats-title">运行统计</div>
        <div class="bili-fix-stat-row"><span>触发重试</span><strong id="bili-fix-stat-retries">0</strong></div>
        <div class="bili-fix-stat-row"><span>等待加载</span><strong id="bili-fix-stat-waits">0</strong></div>
        <div class="bili-fix-stat-row"><span>拦截跳段</span><strong id="bili-fix-stat-blocked">0</strong></div>
        <button class="bili-fix-btn bili-fix-btn-small bili-fix-reset-stats" data-action="reset-stats">重置计数</button>
      </div>
      <div class="bili-fix-row"><label for="bili-fix-max-retries">最大重试次数</label><input id="bili-fix-max-retries" type="number" min="1" max="100" step="1"></div>
      <div class="bili-fix-row"><label for="bili-fix-retry-interval">重试间隔（毫秒）</label><input id="bili-fix-retry-interval" type="number" min="200" max="10000" step="100"></div>
      <div class="bili-fix-row"><label for="bili-fix-buffer-ahead">提前加载时长（秒）</label><input id="bili-fix-buffer-ahead" type="number" min="10" max="120" step="1"></div>
      <div class="bili-fix-row"><label for="bili-fix-link-expiry">链接过期时间（分钟）</label><input id="bili-fix-link-expiry" type="number" min="5" max="1440" step="5"></div>
      <div class="bili-fix-row"><label for="bili-fix-segment-cache">分片缓存到磁盘（刷新/关闭后清空）</label><input id="bili-fix-segment-cache" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-cache-limit">分片缓存上限（MB）</label><input id="bili-fix-cache-limit" type="number" min="32" max="4096" step="32"></div>
      <div class="bili-fix-row"><label for="bili-fix-wait-timeout">等待超时（秒）</label><input id="bili-fix-wait-timeout" type="number" min="5" max="120" step="1"></div>
      <div class="bili-fix-row"><label for="bili-fix-disable-jump">关闭播放器预判跳段</label><input id="bili-fix-disable-jump" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-auto-pause">启用缺失片段检测与等待</label><input id="bili-fix-auto-pause" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-show-status">显示右下角状态条</label><input id="bili-fix-show-status" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-debug">调试日志</label><input id="bili-fix-debug" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-diagnostics">记录诊断埋点</label><input id="bili-fix-diagnostics" type="checkbox"></div>
      <div class="bili-fix-actions">
        <button class="bili-fix-btn bili-fix-btn-primary" data-action="save">保存</button>
        <button class="bili-fix-btn" data-action="defaults">恢复默认</button>
      </div>
      <div class="bili-fix-diag">
        <button class="bili-fix-btn bili-fix-btn-small" data-action="export-diag">导出诊断日志</button>
        <button class="bili-fix-btn bili-fix-btn-small" data-action="copy-diag">复制诊断日志</button>
        <button class="bili-fix-btn bili-fix-btn-small" data-action="clear-diag">清空诊断日志</button>
        <button class="bili-fix-btn bili-fix-btn-small" data-action="clear-cache">清空本页缓存</button>
      </div>
      <div class="bili-fix-hint">修改最大重试次数后，对之后发起的片段请求生效；弹窗里的「继续重试」只调整当前页面内的重试提示阈值，不修改最大重试次数，刷新后恢复。提前加载时长设置缓冲目标下限（10–120 秒，默认 20 秒），只抬高低于该值的目标，不降低更大的目标。链接过期时间（5–1440 分钟，默认 120 分钟）用于判断页面长时间未播放或地址临近过期；过期后点击播放会先刷新播放地址，再请求分片，实际过期时刻还会取 B 站地址里 deadline 与“最近取得地址时间 + 此设置”中更早的一个。</div>
      <div class="bili-fix-hint">分片缓存保存在当前页面的浏览器磁盘存储里（IndexedDB）：只在本页内回退/拖动时命中，刷新或关闭页面后失效并自动清理，未及清理的残留会在下次打开 B 站页面时清扫；不会保存成普通的视频文件。</div>
      </div>
    `;
    panel.addEventListener('click', (event) => {
      const action = event.target && event.target.getAttribute && event.target.getAttribute('data-action');
      if (action === 'close') closeSettings();
      else if (action === 'save') saveSettingsFromPanel();
      else if (action === 'defaults') resetSettingsToDefaults();
      else if (action === 'reset-stats') resetStats();
      else if (action === 'export-diag') exportDiagnostics();
      else if (action === 'copy-diag') copyDiagnostics();
      else if (action === 'clear-diag') clearDiagnostics();
      else if (action === 'clear-cache') {
        clearSegmentCache('manual').then(function () {
          showStatus('已清空本页缓存', 'ok', 3000);
        });
      }
    });
    mountOverlay(panel);
    state.ui.panel = panel;
    syncPanelFromConfig();
    updateStatsUI();
  }

  function syncPanelFromConfig() {
    if (!state.ui.panel) return;
    const $ = (id) => state.ui.panel.querySelector('#' + id);
    const maxRetries = $('bili-fix-max-retries');
    const retryInterval = $('bili-fix-retry-interval');
    const bufferAhead = $('bili-fix-buffer-ahead');
    const linkExpiry = $('bili-fix-link-expiry');
    const segmentCache = $('bili-fix-segment-cache');
    const cacheLimit = $('bili-fix-cache-limit');
    const waitTimeout = $('bili-fix-wait-timeout');
    const disableJump = $('bili-fix-disable-jump');
    const autoPause = $('bili-fix-auto-pause');
    const showStatus = $('bili-fix-show-status');
    const debug = $('bili-fix-debug');
    const diagnostics = $('bili-fix-diagnostics');
    if (maxRetries) maxRetries.value = config.maxRetries;
    if (retryInterval) retryInterval.value = config.retryInterval;
    if (bufferAhead) bufferAhead.value = config.minBufferAhead;
    if (linkExpiry) linkExpiry.value = config.linkExpiryMinutes;
    if (segmentCache) segmentCache.checked = config.segmentCache !== false;
    if (cacheLimit) cacheLimit.value = config.segmentCacheLimitMB;
    if (waitTimeout) waitTimeout.value = config.waitTimeout;
    if (disableJump) disableJump.checked = !!config.disableJumpGaps;
    if (autoPause) autoPause.checked = !!config.autoPauseOnGap;
    if (showStatus) showStatus.checked = !!config.showStatus;
    if (debug) debug.checked = !!config.debug;
    if (diagnostics) diagnostics.checked = config.diagnostics !== false;
  }

  function saveSettingsFromPanel() {
    if (!state.ui.panel) return;
    const $ = (id) => state.ui.panel.querySelector('#' + id);
    const maxRetries = $('bili-fix-max-retries');
    const retryInterval = $('bili-fix-retry-interval');
    const bufferAhead = $('bili-fix-buffer-ahead');
    const linkExpiry = $('bili-fix-link-expiry');
    const segmentCache = $('bili-fix-segment-cache');
    const cacheLimit = $('bili-fix-cache-limit');
    const waitTimeout = $('bili-fix-wait-timeout');
    config.maxRetries = clamp(parseInt(maxRetries && maxRetries.value, 10) || DEFAULTS.maxRetries, 1, 100);
    config.retryInterval = clamp(parseInt(retryInterval && retryInterval.value, 10) || DEFAULTS.retryInterval, 200, 10000);
    config.minBufferAhead = clamp(parseInt(bufferAhead && bufferAhead.value, 10) || DEFAULTS.minBufferAhead, 10, 120);
    config.linkExpiryMinutes = clamp(parseInt(linkExpiry && linkExpiry.value, 10) || DEFAULTS.linkExpiryMinutes, 5, 1440);
    config.segmentCache = !!($('bili-fix-segment-cache') && $('bili-fix-segment-cache').checked);
    config.segmentCacheLimitMB = clamp(parseInt(cacheLimit && cacheLimit.value, 10) || DEFAULTS.segmentCacheLimitMB, 32, 4096);
    config.waitTimeout = clamp(parseInt(waitTimeout && waitTimeout.value, 10) || DEFAULTS.waitTimeout, 5, 120);
    config.disableJumpGaps = !!($('bili-fix-disable-jump') && $('bili-fix-disable-jump').checked);
    config.autoPauseOnGap = !!($('bili-fix-auto-pause') && $('bili-fix-auto-pause').checked);
    config.showStatus = !!($('bili-fix-show-status') && $('bili-fix-show-status').checked);
    config.debug = !!($('bili-fix-debug') && $('bili-fix-debug').checked);
    config.diagnostics = !!($('bili-fix-diagnostics') && $('bili-fix-diagnostics').checked);
    diagState.enabled = config.diagnostics !== false;
    // 面板保存的是持久化配置；同时把页面内临时上限重置为保存值。
    state.runtimeMaxRetries = config.maxRetries;
    saveConfig();
    applyCoreSettings();
    syncSegmentCacheConfig();
    updateBarVisibility();
    syncPanelFromConfig();
    closeSettings();
    diag('config', 'saved', {
      diagnostics: diagState.enabled,
      maxRetries: config.maxRetries,
      retryInterval: config.retryInterval,
      minBufferAhead: config.minBufferAhead,
      linkExpiryMinutes: config.linkExpiryMinutes,
      segmentCache: config.segmentCache,
      segmentCacheLimitMB: config.segmentCacheLimitMB,
    });
    diagFlush();
    showStatus('设置已保存', 'ok', 3000);
    log('设置已保存', config);
  }

  function resetSettingsToDefaults() {
    Object.assign(config, DEFAULTS);
    state.runtimeMaxRetries = config.maxRetries;
    diagState.enabled = config.diagnostics !== false;
    saveConfig();
    applyCoreSettings();
    syncSegmentCacheConfig();
    updateBarVisibility();
    syncPanelFromConfig();
    showStatus('已恢复默认设置', 'ok', 3000);
  }

  function toggleSettings() {
    if (!state.ui.panel) return;
    if (state.ui.panel.style.display === 'none') openSettings();
    else closeSettings();
  }

  function openSettings() {
    if (!state.ui.panel) return;
    syncPanelFromConfig();
    updateStatsUI();
    state.ui.panel.style.display = 'flex';
    mountOverlay(state.ui.panel);
  }

  function closeSettings() {
    if (state.ui.panel) state.ui.panel.style.display = 'none';
  }

  function showStatus(text, kind, duration) {
    state.lastStatus = text;
    if (state.ui.bar) {
      const textEl = state.ui.bar.querySelector('.bili-fix-text');
      const dot = state.ui.bar.querySelector('.bili-fix-dot');
      if (textEl) textEl.textContent = text;
      if (dot) {
        dot.style.background = kind === 'warn' ? '#f0a020'
          : kind === 'error' ? '#e74c3c'
          : kind === 'info' ? '#3498db'
          : '#2ecc71';
      }
    }
    if (state.statusTimer) {
      clearTimeout(state.statusTimer);
      state.statusTimer = null;
    }
    if (duration && duration > 0) {
      state.statusTimer = setTimeout(() => {
        state.statusTimer = null;
        if (state.ui.bar && !state.pendingGap) {
          const textEl = state.ui.bar.querySelector('.bili-fix-text');
          const dot = state.ui.bar.querySelector('.bili-fix-dot');
          if (textEl) textEl.textContent = defaultStatusText();
          if (dot) dot.style.background = '#2ecc71';
        }
      }, duration);
    }
  }

  /* =========================================================================
   * dash.js 接管
   * ======================================================================= */

  function hookDashjs() {
    let current = null;

    function install(dashjs) {
      if (!dashjs || dashjs.__biliFixPatched) return dashjs;
      try {
        const OriginalMediaPlayer = dashjs.MediaPlayer;
        if (typeof OriginalMediaPlayer !== 'function') return dashjs;

        const WrappedMediaPlayer = function () {
          const factory = OriginalMediaPlayer.apply(this, arguments);
          try {
            if (factory && typeof factory.create === 'function' && !factory.__biliFixCreate) {
              const originalCreate = factory.create;
              factory.create = function () {
                const core = originalCreate.apply(this, arguments);
                try {
                  setupCore(core);
                } catch (err) {
                  warn('接管 dash.js 实例失败', err);
                }
                return core;
              };
              factory.__biliFixCreate = true;
            }
          } catch (err) {
            warn('包装 MediaPlayer().create 失败', err);
          }
          return factory;
        };

        // 保留 MediaPlayer 上的静态属性（Version、FactoryMaker 等）
        for (const key of Object.getOwnPropertyNames(OriginalMediaPlayer)) {
          if (key === 'length' || key === 'name' || key === 'prototype' || key === 'arguments' || key === 'caller') continue;
          try {
            WrappedMediaPlayer[key] = OriginalMediaPlayer[key];
          } catch (err) {
            /* 忽略只读属性 */
          }
        }

        dashjs.MediaPlayer = WrappedMediaPlayer;
        dashjs.__biliFixPatched = true;
        log('已接管 pageWindow.dashjs.MediaPlayer');
      } catch (err) {
        warn('接管 pageWindow.dashjs 失败', err);
      }
      return dashjs;
    }

    try {
      current = pageWindow.dashjs;
      Object.defineProperty(pageWindow, 'dashjs', {
        configurable: true,
        enumerable: true,
        get() {
          return current;
        },
        set(value) {
          current = install(value);
        },
      });
    } catch (err) {
      warn('无法拦截 pageWindow.dashjs 赋值，改用轮询', err);
    }

    if (current) install(current);

    // 某些情况下页面会用 Object.defineProperty 重新定义 pageWindow.dashjs，
    // 或者脚本注入较晚，这里用低频轮询兜底。
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      try {
        if (pageWindow.dashjs && !pageWindow.dashjs.__biliFixPatched) install(pageWindow.dashjs);
      } catch (err) {
        /* ignore */
      }
      if (tries >= 300) clearInterval(timer); // 5 分钟
    }, 1000);
  }

  // dash.js 用「当前缓冲余量 < 缓冲目标」来决定是否继续请求下一片：
  // 视频目标取 stableBufferTime 或 bufferTimeAtTopQuality(LongForm)，音频跟随视频。
  // B 站的动态缓冲、试看限制、切清晰度时的 bufferCap 都可能把目标临时调到下限以下，
  // 导致播放位置快到了才开始补数据。这里给三个缓冲目标加下限，只抬高低于设置值的值，
  // 不改变 B 站设的更大缓冲目标；暂停时是否后台加载仍由播放器自己的 scheduleWhilePaused 决定。
  // 设置值来自 config.minBufferAhead（默认 20 秒，可在设置面板修改，范围 10–120 秒）。
  function effectiveMinBufferAhead() {
    return clamp(Math.round(Number(config.minBufferAhead)) || DEFAULTS.minBufferAhead, 10, 120);
  }

  function enforceMinBufferAhead(core) {
    if (!core) return;
    const targets = [
      ['setStableBufferTime', 'getStableBufferTime'],
      ['setBufferTimeAtTopQuality', 'getBufferTimeAtTopQuality'],
      ['setBufferTimeAtTopQualityLongForm', 'getBufferTimeAtTopQualityLongForm'],
    ];
    for (const [setter, getter] of targets) {
      if (typeof core[setter] !== 'function') continue;
      try {
        if (!core[setter].__biliFixBufferFloor) {
          const original = core[setter];
          const wrapped = function (value) {
            const num = Number(value);
            const min = effectiveMinBufferAhead();
            if (value !== undefined && value !== null && value !== '' &&
                isFinite(num) && num < min) {
              return original.call(this, min);
            }
            return original.apply(this, arguments);
          };
          wrapped.__biliFixBufferFloor = true;
          core[setter] = wrapped;
        }
        if (typeof core[getter] === 'function') {
          const current = core[getter]();
          const min = effectiveMinBufferAhead();
          if (typeof current === 'number' && isFinite(current) && current < min) {
            core[setter](min);
            diag('core', 'buffer-floor', { name: setter, from: diagRound(current), to: min });
          }
        }
      } catch (err) {
        warn('设置最小缓冲目标失败：' + setter, err);
      }
    }
  }

  function setupCore(core) {
    if (!core || core.__biliFixSetup) return;
    core.__biliFixSetup = true;
    state.core = core;

    // 1. 强制关闭 jumpGaps：B 站在初始化时会调用 setJumpGaps(true)，
    //    所以不仅设置初始值，还要包装 setter，防止之后被改回去。
    if (typeof core.setJumpGaps === 'function') {
      try {
        const originalSetJumpGaps = core.setJumpGaps;
        core.setJumpGaps = function (value) {
          return originalSetJumpGaps.call(this, config.disableJumpGaps ? false : value);
        };
        core.setJumpGaps(!config.disableJumpGaps);
      } catch (err) {
        warn('包装 setJumpGaps 失败', err);
      }
    }

    // 2. 强制最小重试次数。B 站可能传入 3，这里统一抬到设置里保存的 config.maxRetries。
    // 注意不用页面内弹窗阈值 runtimeMaxRetries：弹窗里点“继续重试”只影响提示，
    // 不能把播放器内核的重试上限也全局改掉。
    if (typeof core.setFragmentLoaderRetryAttempts === 'function') {
      try {
        const originalSetRetryAttempts = core.setFragmentLoaderRetryAttempts;
        core.setFragmentLoaderRetryAttempts = function (value) {
          const wanted = Math.max(parseInt(value, 10) || 0, config.maxRetries);
          return originalSetRetryAttempts.call(this, wanted);
        };
        core.setFragmentLoaderRetryAttempts(config.maxRetries);
      } catch (err) {
        warn('包装 setFragmentLoaderRetryAttempts 失败', err);
      }
    }

    // 3. 固定重试间隔。
    if (typeof core.setFragmentLoaderRetryInterval === 'function') {
      try {
        const originalSetRetryInterval = core.setFragmentLoaderRetryInterval;
        core.setFragmentLoaderRetryInterval = function () {
          return originalSetRetryInterval.call(this, config.retryInterval);
        };
        core.setFragmentLoaderRetryInterval(config.retryInterval);
      } catch (err) {
        warn('包装 setFragmentLoaderRetryInterval 失败', err);
      }
    }

    // 4. 保证播放器至少按配置值（默认 20 秒）提前加载后续分片，避免缓冲见底才开始补数据。
    enforceMinBufferAhead(core);

    // 5. 监听重试与跳段事件。
    const on = (name, handler) => {
      try {
        if (typeof core.on === 'function') core.on(name, handler);
      } catch (err) {
        warn('监听事件失败：' + name, err);
      }
    };
    on('requestRetryed', onRequestRetryed);
    on('predictSeek', onPredictSeek);
    on('jumpMediaGap', onJumpMediaGap);
    on('bufferStalled', onBufferStalled);
    on('bufferLoaded', onBufferLoaded);
    on('playbackSeeking', onPlaybackSeeking);
    on('playbackSeeked', onPlaybackSeeked);
    on('splitGapAfterAppendChunk', onSplitGapAfterAppendChunk);
    on('paddingFramesSuccess', onPaddingFramesSuccess);
    // 额外诊断事件（dash.js 标准事件名；脚本只负责记录，不改变播放器行为）
    on('fragmentLoadingStarted', (event) => diag('core', 'frag-start', diagFragEvent(event), true));
    on('fragmentLoadingCompleted', (event) => diag('core', 'frag-done', diagFragEvent(event), true));
    on('fragmentLoadingAbandoned', (event) => diag('core', 'frag-abandon', diagFragEvent(event)));
    on('fragmentLoadedError', (event) => diag('core', 'frag-error', diagFragEvent(event)));
    on('streamInitialized', () => diag('core', 'stream-init', {}));
    on('playbackWaiting', () => diag('core', 'playback-waiting', {}, true));
    on('playbackPlaying', () => diag('core', 'playback-playing', {}, true));
    on('playbackPaused', () => diag('core', 'playback-paused', {}, true));
    on('error', (event) => diag('core', 'error', diagErrorEvent(event)));

    log('已接管 dash.js 核心实例', {
      jumpGaps: typeof core.getJumpGaps === 'function' ? core.getJumpGaps() : 'unknown',
    });
    showStatus('断片守护已启用', 'ok', 3000);
  }

  function applyCoreSettings() {
    const core = state.core;
    if (!core) return;
    enforceMinBufferAhead(core);
    try {
      if (typeof core.setFragmentLoaderRetryAttempts === 'function') {
        core.setFragmentLoaderRetryAttempts(config.maxRetries);
      }
      if (typeof core.setFragmentLoaderRetryInterval === 'function') {
        core.setFragmentLoaderRetryInterval(config.retryInterval);
      }
      if (typeof core.setJumpGaps === 'function') {
        core.setJumpGaps(!config.disableJumpGaps);
      }
    } catch (err) {
      warn('应用播放器设置失败', err);
    }
  }

  /* =========================================================================
   * 核心事件处理
   * ======================================================================= */

  // 分片身份：同一分片换 CDN 线路时只有域名/查询串变化，文件名和字节范围不变。
  // 用「文件名|Range」做键，重试节流和计数才能跨线路生效。
  // 注意：XHR 层的 Range 头是 "bytes=0-100"，播放器事件里是 "0-100"，必须归一化。
  function retryIdentity(url, range) {
    const raw = String(url == null ? '' : url).trim();
    if (!raw) return '';
    const noQuery = raw.split('#')[0].split('?')[0];
    const name = noQuery.split('/').pop() || noQuery;
    const normalizedRange = String(range == null ? '' : range)
      .replace(/^bytes\s*=\s*/i, '')
      .trim();
    return name + '|' + normalizedRange;
  }

  // 仅用于脚本自己的弹窗阈值/状态提示，不传给播放器内核，也不落盘。
  function effectiveMaxRetries() {
    return state.runtimeMaxRetries;
  }

  // 把同一分片的下一次发送推迟到「上次请求完成 + 重试间隔」之后。
  // B 站播放器在 4xx/6xx、连接超时等分支会用 0 延迟重发，
  // 只延迟失败回调不够，必须在发送层兜底。
  // 基准用请求完成时刻而不是事件时刻，正常路径（回调已经延迟了 1 秒）
  // 不会叠成 2 秒；绕过回调的路径则由这里补齐 1 秒。
  function holdRetrySend(url, range, delayMs) {
    const identity = retryIdentity(url, range);
    if (!identity) return;
    const now = Date.now();
    const doneAt = state.retryDoneAt.get(identity) || 0;
    const base = doneAt > 0 && doneAt <= now ? doneAt : now;
    const target = Math.max(now, base + clamp(Number(delayMs) || 0, 0, 1500));
    const current = state.retrySendAt.get(identity) || 0;
    if (target > current) state.retrySendAt.set(identity, target);
  }

  function onRequestRetryed(event) {
    const times = Number(event && event.retryTimes) || 0;
    const identity = retryIdentity(event && event.url, event && event.range);
    const now = Date.now();
    if (!identity) {
      log('requestRetryed 缺少可识别的分片 URL', event);
      return;
    }

    // 无论播放器内部怎么安排重试，同一分片的下一次网络请求至少隔 retryInterval。
    holdRetrySend(event && event.url, event && event.range, config.retryInterval);

    // 播放器在 abort/连接超时等路径会在几十毫秒内连发多次事件，但实际请求
    // 已被发送层节流。这里只把「间隔达到阈值」的事件算作一次有效重试，
    // 状态条和弹窗都用有效次数，不再用播放器给的 retryTimes。
    let record = state.retryRecords.get(identity);
    if (!record) {
      record = { count: 0, lastEffectiveAt: 0, autoReloaded: false };
      state.retryRecords.set(identity, record);
    }
    // 同一分片长时间没有重试事件（例如用户暂停很久）后重新开始计数，
    // 阈值放宽到 15 秒，避免慢网络下把正常累计误清零。
    const resetGap = Math.max(config.retryInterval * 10, 15000);
    if (record.count > 0 && now - record.lastEffectiveAt > resetGap) {
      record.count = 0;
    }
    const minGap = Math.max(200, config.retryInterval * 0.6);
    // 换源进行中：旧内核发来的重试事件不计入换源后的次数，也不弹窗。
    const effective = !state.sourceReloadBusy && (!record.lastEffectiveAt || now - record.lastEffectiveAt >= minGap);
    if (effective) {
      record.count += 1;
      record.lastEffectiveAt = now;
    }

    log('requestRetryed', times, { identity, effective, count: record.count }, event);

    // 每条重试事件都把「当时真实状态」带上：播放器是否还在下载、缓冲区间、
    // 哪个地址、什么 status/code。重现「后台已加载成功却一直重试」时对比这些字段。
    const retryData = {
      id: identity,
      u: diagUrl(event && event.url),
      times: times,
      eff: effective,
      cnt: record.count,
      st: event && event.status,
      code: event && event.code,
      mt: event && event.mediaType,
      r: event && event.range,
      rt: event && event.rType,
      to: event && event.timeout,
      dl: event && event.downloadTime,
      lat: event && event.latencyTime,
      ix: event && event.index,
      rep: event && event.representationId,
    };
    diag('retry', 'event', Object.assign(retryData, diagSnapshotLight()));

    if (times > 0 && effective) {
      bumpStat('retries');
      if (!state.pendingGap) {
        showStatus('片段加载失败，正在重试 ' + record.count + '/' + effectiveMaxRetries(), 'warn', 3500);
      }
    }

    if (state.sourceReloadBusy) return;

    // 第一次重试也失败（播放器准备第 2 次重试）后，不弹窗，直接自动换源。
    // 自动换源只刷新播放地址映射、让后续 XHR 改用新签名 URL，不替换播放器清单、
    // 不重建内核；成功后重置全部重试计数，同一分片重新累计到上限才弹窗。
    const autoReloadAfter = Math.min(2, Math.max(1, effectiveMaxRetries()));
    if (effective && !record.autoReloaded && record.count >= autoReloadAfter) {
      // 先标记“自动换源决策已做”，避免轻量换源失败后对同一分片反复发起；
      // 失败后继续累计重试，达到上限再弹重试弹窗。
      record.autoReloaded = true;
      const reloadedRecently = state.sourceReloadAt && now - state.sourceReloadAt < 30000;
      if (!reloadedRecently && triggerLightSourceReload('分片重试失败，自动换源')) {
        record.count = 0;
        record.lastEffectiveAt = 0;
        state.retryRecords.set(identity, record);
        diag('script', 'auto-source-reload', { id: identity, count: autoReloadAfter, reason: 'retry-failed', mode: 'url-rewrite' });
        return;
      }
    }

    // 正常路径必须自动换源决策完成后再达到上限才弹窗；轻量换源不可用或失败时
    // 也会走到这里，避免永远没有提示。
    if (record.autoReloaded && record.count >= effectiveMaxRetries() &&
        !state.retryDialogKeys.has(identity)) {
      state.retryDialogKeys.add(identity);
      showRetryDialog(event, record.count, identity);
    }
  }

  function onPredictSeek(event) {
    const from = Number(event && event.currentTime);
    const to = Number(event && (event.destination != null ? event.destination : event.seekToPosition));
    diag('core', 'predict-seek', { from: diagRound(from), to: diagRound(to), snap: diagSnapshotLight() });
    log('predictSeek', event);
  }

  function onJumpMediaGap(event) {
    const from = Number(event && event.time);
    const to = Number(event && event.seekToPosition);
    diag('core', 'jump-gap', { from: diagRound(from), to: diagRound(to), snap: diagSnapshotLight() });
    log('jumpMediaGap', event);
  }

  function onBufferStalled(event) {
    diag('core', 'buffer-stalled', { snap: diagSnapshotLight() });
    if (state.pendingGap) return;
    log('bufferStalled', event);
    showStatus('缓冲中，等待片段加载…', 'info', 3000);
  }

  function onBufferLoaded(event) {
    diag('core', 'buffer-loaded', { snap: diagSnapshotLight() });
    if (state.pendingGap) return;
    log('bufferLoaded', event);
  }

  function onPlaybackSeeking(event) {
    diag('core', 'playback-seeking', { seekTime: event && event.seekTime });
    log('playbackSeeking', event);
  }

  function onPlaybackSeeked(event) {
    diag('core', 'playback-seeked', { snap: diagSnapshotLight() });
    log('playbackSeeked', event);
  }

  /* =========================================================================
   * currentTime 兜底拦截
   * ======================================================================= */

  function hookCurrentTime() {
    const proto = pageWindow.HTMLMediaElement.prototype;
    if (!proto || proto.__biliFixTimeHooked) return;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'currentTime');
    if (!descriptor || typeof descriptor.set !== 'function') return;

    try {
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        enumerable: descriptor.enumerable,
        get: descriptor.get,
        set(value) {
          if (this instanceof pageWindow.HTMLVideoElement) {
            if (state.allowSeekOnce) {
              state.allowSeekOnce = false;
              return descriptor.set.call(this, value);
            }
            if (shouldBlockGapSeek(this, value)) {
              handleGapSeek(this, value);
              return;
            }
          }
          return descriptor.set.call(this, value);
        },
      });
      proto.__biliFixTimeHooked = true;
    } catch (err) {
      warn('hook HTMLMediaElement.currentTime 失败', err);
      return;
    }

    if (typeof proto.fastSeek === 'function') {
      const originalFastSeek = proto.fastSeek;
      proto.fastSeek = function (time) {
        if (this instanceof pageWindow.HTMLVideoElement && shouldBlockGapSeek(this, time)) {
          handleGapSeek(this, time);
          return;
        }
        return originalFastSeek.call(this, time);
      };
    }
  }

  /* =========================================================================
   * 本页分片缓存（IndexedDB）
   * -------------------------------------------------------------------------
   * 已下载的 .m4s 成功响应在本页内额外复制一份到 IndexedDB。播放器后退或
   * 拖动时再次请求同一分片（CDN 域名/签名变化不影响），就把缓存的响应
   * 交回 XHR，避免重新下载。缓存只在当前页面会话有效：刷新、关闭时清理，
   * 残留或崩溃留下的数据由下次 B 站页面初始化时按会话清扫。
   * 这里存的是浏览器管理的磁盘数据，不是 MSE 的内存 SourceBuffer；回退后
   * 播放器仍要 appendBuffer，只是省掉了网络等待。
   * ======================================================================= */

  function segmentCacheLimitBytes() {
    return clamp(parseInt(config.segmentCacheLimitMB, 10) || DEFAULTS.segmentCacheLimitMB, 32, 4096) * 1024 * 1024;
  }

  function makeSegmentCacheSessionId() {
    try {
      const buf = new Uint32Array(2);
      pageWindow.crypto.getRandomValues(buf);
      return 's' + Date.now().toString(36) + '-' + buf[0].toString(36) + buf[1].toString(36);
    } catch (err) {
      return 's' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }
  }

  function getCacheScope() {
    let bvid = '';
    try {
      const player = getPlayer();
      const manifest = player && typeof player.getManifest === 'function' ? player.getManifest() : null;
      if (manifest && manifest.bvid) bvid = String(manifest.bvid);
    } catch (err) {}
    if (!bvid) {
      const m = /\/video\/(BV[0-9A-Za-z]+)/i.exec(String(pageWindow.location.pathname || ''));
      if (m) bvid = m[1];
    }
    let part = '';
    try {
      part = new pageWindow.URLSearchParams(pageWindow.location.search).get('p') || '';
    } catch (err) {}
    const base = bvid || String(pageWindow.location.pathname || '');
    return part ? base + '#' + part : base;
  }

  function segmentCacheIsActive() {
    return config.segmentCache !== false && segmentCacheState.enabled && !!segmentCacheState.sessionId && !!segmentCacheState.db;
  }

  function segmentCacheKeyFor(identity) {
    if (!identity || !segmentCacheState.sessionId) return '';
    return segmentCacheState.sessionId + '|' + identity;
  }

  function segmentCacheRequest(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('IndexedDB 请求失败')); };
    });
  }

  function segmentCacheTxDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('IndexedDB 事务失败')); };
      tx.onabort = function () { reject(tx.error || new Error('IndexedDB 事务中止')); };
    });
  }

  function openSegmentCacheDb() {
    return new Promise(function (resolve, reject) {
      let req;
      try {
        req = pageWindow.indexedDB.open(SEGMENT_CACHE_DB_NAME, SEGMENT_CACHE_DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(SEGMENT_CACHE_STORE)) {
          const store = db.createObjectStore(SEGMENT_CACHE_STORE, { keyPath: 'key' });
          store.createIndex('sessionId', 'sessionId', { unique: false });
          store.createIndex('scope', 'scope', { unique: false });
        }
        if (!db.objectStoreNames.contains(SEGMENT_CACHE_SESSIONS_STORE)) {
          db.createObjectStore(SEGMENT_CACHE_SESSIONS_STORE, { keyPath: 'sessionId' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('打开 IndexedDB 失败')); };
      req.onblocked = function () { reject(new Error('打开 IndexedDB 被阻塞')); };
    });
  }

  function putSegmentCacheSessionMeta() {
    if (!segmentCacheState.db || !segmentCacheState.sessionId) return Promise.resolve();
    const tx = segmentCacheState.db.transaction(SEGMENT_CACHE_SESSIONS_STORE, 'readwrite');
    tx.objectStore(SEGMENT_CACHE_SESSIONS_STORE).put({
      sessionId: segmentCacheState.sessionId,
      ts: Date.now(),
      scope: segmentCacheState.scope || getCacheScope(),
    });
    return segmentCacheTxDone(tx);
  }

  function getAllSegmentCacheSessionMetas() {
    if (!segmentCacheState.db) return Promise.resolve([]);
    const tx = segmentCacheState.db.transaction(SEGMENT_CACHE_SESSIONS_STORE, 'readonly');
    return segmentCacheRequest(tx.objectStore(SEGMENT_CACHE_SESSIONS_STORE).getAll());
  }

  function deleteSegmentCacheRecords(sessionId, deleteMeta) {
    if (!segmentCacheState.db || !sessionId) return Promise.resolve();
    return new Promise(function (resolve) {
      try {
        const names = [SEGMENT_CACHE_STORE, SEGMENT_CACHE_SESSIONS_STORE];
        const tx = segmentCacheState.db.transaction(names, 'readwrite');
        const store = tx.objectStore(SEGMENT_CACHE_STORE);
        const index = store.index('sessionId');
        const cursorReq = index.openCursor(pageWindow.IDBKeyRange.only(sessionId));
        cursorReq.onsuccess = function () {
          const cursor = cursorReq.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
        if (deleteMeta) tx.objectStore(SEGMENT_CACHE_SESSIONS_STORE).delete(sessionId);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
        tx.onabort = function () { resolve(); };
      } catch (err) {
        resolve();
      }
    });
  }

  function deleteSegmentCacheSession(sessionId) {
    return deleteSegmentCacheRecords(sessionId, true);
  }

  function deleteSegmentCacheSegments(sessionId) {
    return deleteSegmentCacheRecords(sessionId, false);
  }

  function segmentCacheGetRecord(key) {
    if (!segmentCacheState.db) return Promise.resolve(null);
    return new Promise(function (resolve, reject) {
      try {
        const tx = segmentCacheState.db.transaction(SEGMENT_CACHE_STORE, 'readonly');
        const req = tx.objectStore(SEGMENT_CACHE_STORE).get(key);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error || new Error('读取缓存失败')); };
      } catch (err) {
        reject(err);
      }
    });
  }

  function segmentCachePutRecord(record) {
    return new Promise(function (resolve, reject) {
      try {
        const tx = segmentCacheState.db.transaction(SEGMENT_CACHE_STORE, 'readwrite');
        tx.objectStore(SEGMENT_CACHE_STORE).put(record);
        const done = segmentCacheTxDone(tx);
        done.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function segmentCacheDeleteKeys(keys) {
    if (!segmentCacheState.db || !keys || !keys.length) return Promise.resolve();
    return new Promise(function (resolve) {
      try {
        const tx = segmentCacheState.db.transaction(SEGMENT_CACHE_STORE, 'readwrite');
        const store = tx.objectStore(SEGMENT_CACHE_STORE);
        for (let i = 0; i < keys.length; i++) store.delete(keys[i]);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
        tx.onabort = function () { resolve(); };
      } catch (err) {
        resolve();
      }
    });
  }

  function holdSegmentCacheLock(sessionId) {
    try {
      const locks = pageWindow.navigator && pageWindow.navigator.locks;
      if (!locks || typeof locks.request !== 'function') return;
      locks.request(SEGMENT_CACHE_LOCK_PREFIX + sessionId, { mode: 'exclusive' }, function () {
        // 返回一个永不结束的 Promise：页面关闭时浏览器会自动释放锁。
        return new Promise(function () {});
      }).catch(function () {});
    } catch (err) {}
  }

  async function activeSegmentCacheSessions() {
    const active = new Set([segmentCacheState.sessionId]);
    try {
      const locks = pageWindow.navigator && pageWindow.navigator.locks;
      if (locks && typeof locks.query === 'function') {
        const snapshot = await locks.query();
        const lists = [snapshot.held || [], snapshot.pending || []];
        for (let i = 0; i < lists.length; i++) {
          for (let j = 0; j < lists[i].length; j++) {
            const name = String(lists[i][j] && lists[i][j].name || '');
            if (name.indexOf(SEGMENT_CACHE_LOCK_PREFIX) === 0) {
              active.add(name.slice(SEGMENT_CACHE_LOCK_PREFIX.length));
            }
          }
        }
      }
    } catch (err) {}
    return active;
  }

  async function sweepInactiveSegmentCaches() {
    if (!segmentCacheState.db) return;
    let metas = [];
    try { metas = await getAllSegmentCacheSessionMetas(); } catch (err) { return; }
    if (!metas || !metas.length) return;
    const active = await activeSegmentCacheSessions();
    let removed = 0;
    for (let i = 0; i < metas.length; i++) {
      const meta = metas[i];
      if (!meta || !meta.sessionId) continue;
      if (active.has(meta.sessionId)) continue;
      await deleteSegmentCacheSession(meta.sessionId);
      removed += 1;
    }
    if (removed > 0) diag('cache', 'sweep', { sessions: removed });
  }

  function clearSegmentCacheMemory() {
    segmentCacheState.index.clear();
    segmentCacheState.totalBytes = 0;
  }

  async function startSegmentCache() {
    if (segmentCacheState.enabled || segmentCacheState.starting) return;
    if (config.segmentCache === false) return;
    if (!pageWindow.indexedDB || !pageWindow.IDBKeyRange) {
      segmentCacheState.supported = false;
      return;
    }
    segmentCacheState.starting = true;
    const gen = segmentCacheState.generation;
    try {
      if (!segmentCacheState.sessionId) {
        let prev = '';
        try { prev = pageWindow.sessionStorage.getItem(SEGMENT_CACHE_SESSION_STORAGE_KEY) || ''; } catch (err) {}
        segmentCacheState.sessionId = makeSegmentCacheSessionId();
        segmentCacheState.previousSessionId = prev && prev !== segmentCacheState.sessionId ? prev : '';
        try { pageWindow.sessionStorage.setItem(SEGMENT_CACHE_SESSION_STORAGE_KEY, segmentCacheState.sessionId); } catch (err) {}
        holdSegmentCacheLock(segmentCacheState.sessionId);
      }
      if (!segmentCacheState.db) segmentCacheState.db = await openSegmentCacheDb();
      if (gen !== segmentCacheState.generation || config.segmentCache === false) {
        segmentCacheState.starting = false;
        return;
      }
      segmentCacheState.supported = true;
      segmentCacheState.scope = getCacheScope();
      await putSegmentCacheSessionMeta();
      if (gen !== segmentCacheState.generation || config.segmentCache === false) {
        segmentCacheState.starting = false;
        return;
      }
      if (segmentCacheState.previousSessionId) {
        const old = segmentCacheState.previousSessionId;
        segmentCacheState.previousSessionId = '';
        // sessionStorage 在同源 window.open 新标签时可能被复制，如果旧会话还持有
        // 活跃锁（另一个标签仍开着），不能把别人的缓存删掉，交给下面的清扫判断。
        const activeNow = await activeSegmentCacheSessions();
        if (!activeNow.has(old)) await deleteSegmentCacheSession(old);
      }
      await sweepInactiveSegmentCaches();
      if (gen !== segmentCacheState.generation || config.segmentCache === false) {
        segmentCacheState.starting = false;
        return;
      }
      segmentCacheState.starting = false;
      segmentCacheState.enabled = true;
      diag('cache', 'ready', {
        scope: segmentCacheState.scope,
        limitMB: Math.round(segmentCacheLimitBytes() / 1048576),
      });
    } catch (err) {
      if (gen === segmentCacheState.generation) {
        segmentCacheState.starting = false;
        segmentCacheState.enabled = false;
        segmentCacheState.lastError = diagText(err && err.message || err, 160);
        diag('cache', 'error', { phase: 'init', err: segmentCacheState.lastError });
      }
    }
  }

  function initSegmentCache() {
    if (segmentCacheState.initialized) return;
    segmentCacheState.initialized = true;
    if (config.segmentCache !== false) startSegmentCache();
  }

  function stopSegmentCache(reason) {
    const count = segmentCacheState.index.size;
    const sessionId = segmentCacheState.sessionId;
    segmentCacheState.enabled = false;
    segmentCacheState.starting = false;
    segmentCacheState.generation += 1;
    clearSegmentCacheMemory();
    if (segmentCacheState.db && sessionId) deleteSegmentCacheSession(sessionId);
    diag('cache', 'clear', { reason: reason || 'stop', count: count });
  }

  async function clearSegmentCache(reason) {
    const count = segmentCacheState.index.size;
    segmentCacheState.generation += 1;
    clearSegmentCacheMemory();
    if (segmentCacheState.db && segmentCacheState.sessionId) {
      await deleteSegmentCacheSegments(segmentCacheState.sessionId);
      if (segmentCacheState.enabled && config.segmentCache !== false) {
        putSegmentCacheSessionMeta().catch(function () {});
      }
    }
    diag('cache', 'clear', { reason: reason || 'manual', count: count });
  }

  function cleanupSegmentCacheOnUnload() {
    const sessionId = segmentCacheState.sessionId;
    if (!sessionId) return;
    const count = segmentCacheState.index.size;
    segmentCacheState.enabled = false;
    segmentCacheState.starting = false;
    segmentCacheState.generation += 1;
    clearSegmentCacheMemory();
    diag('cache', 'clear', { reason: 'pagehide', count: count });
    if (segmentCacheState.db) deleteSegmentCacheSession(sessionId);
    try {
      if (pageWindow.sessionStorage.getItem(SEGMENT_CACHE_SESSION_STORAGE_KEY) === sessionId) {
        pageWindow.sessionStorage.removeItem(SEGMENT_CACHE_SESSION_STORAGE_KEY);
      }
    } catch (err) {}
  }

  function syncSegmentCacheConfig() {
    if (config.segmentCache !== false) {
      if (!segmentCacheState.enabled && !segmentCacheState.starting) {
        startSegmentCache();
      } else if (segmentCacheState.enabled) {
        enforceSegmentCacheLimit();
      }
    } else if (segmentCacheState.enabled || segmentCacheState.starting) {
      stopSegmentCache('config');
    }
  }

  async function evictSegmentCacheUntil(limitBytes) {
    if (!segmentCacheState.db) return;
    let guard = 0;
    while (segmentCacheState.totalBytes > limitBytes && guard < 1000) {
      guard += 1;
      let oldestKey = null;
      let oldestTs = Infinity;
      let victim = null;
      for (const [key, entry] of segmentCacheState.index) {
        if (entry.pending || !entry.size) continue;
        if (entry.ts < oldestTs) {
          oldestTs = entry.ts;
          oldestKey = key;
          victim = entry;
        }
      }
      if (!oldestKey) break;
      segmentCacheState.index.delete(oldestKey);
      segmentCacheState.totalBytes = Math.max(0, segmentCacheState.totalBytes - victim.size);
      await segmentCacheDeleteKeys([oldestKey]);
      diag('cache', 'evict', {
        bytes: victim.size,
        totalBytes: segmentCacheState.totalBytes,
        count: segmentCacheState.index.size,
      });
    }
  }

  async function enforceSegmentCacheLimit() {
    if (!segmentCacheState.enabled) return;
    await evictSegmentCacheUntil(segmentCacheLimitBytes());
  }

  function checkSegmentCacheScope() {
    if (!segmentCacheState.enabled || !segmentCacheState.initialized) return;
    const scope = getCacheScope();
    if (!scope) return;
    if (!segmentCacheState.scope) {
      segmentCacheState.scope = scope;
      return;
    }
    if (scope !== segmentCacheState.scope) {
      const old = segmentCacheState.scope;
      segmentCacheState.scope = scope;
      diag('cache', 'scope-change', { from: old, to: scope });
      clearSegmentCache('scope-change').then(function () {
        if (segmentCacheState.enabled && config.segmentCache !== false) {
          putSegmentCacheSessionMeta().catch(function () {});
        }
      });
    }
  }

  function queueSegmentCacheStore(key, identity, bytes, meta) {
    if (!segmentCacheIsActive() || !key || !bytes || !bytes.byteLength) return;
    if (segmentCacheState.index.has(key)) return;
    const size = bytes.byteLength;
    if (size > segmentCacheLimitBytes()) return;
    const gen = segmentCacheState.generation;
    const sessionId = segmentCacheState.sessionId;
    const scope = segmentCacheState.scope || getCacheScope();
    const record = {
      key: key,
      sessionId: sessionId,
      scope: scope,
      identity: identity || '',
      status: Number(meta && meta.status) || 206,
      statusText: (meta && meta.statusText) || '',
      headers: (meta && meta.headers) || {},
      bytes: bytes,
      size: size,
      ts: Date.now(),
    };
    const entry = { size: size, ts: Date.now(), scope: scope, pending: true };
    segmentCacheState.index.set(key, entry);
    segmentCacheState.totalBytes += size;
    const pending = (async function () {
      try {
        await evictSegmentCacheUntil(segmentCacheLimitBytes());
        if (gen !== segmentCacheState.generation || !segmentCacheIsActive() || sessionId !== segmentCacheState.sessionId) {
          throw new Error('缓存会话已变化');
        }
        await segmentCachePutRecord(record);
        if (gen !== segmentCacheState.generation || !segmentCacheIsActive() || sessionId !== segmentCacheState.sessionId) {
          await segmentCacheDeleteKeys([key]);
          return;
        }
        entry.pending = null;
        entry.ts = Date.now();
        await evictSegmentCacheUntil(segmentCacheLimitBytes());
        if (segmentCacheState.index.get(key) === entry) {
          diag('cache', 'store', {
            id: identity || '',
            bytes: size,
            totalBytes: segmentCacheState.totalBytes,
            count: segmentCacheState.index.size,
          });
        }
      } catch (err) {
        if (segmentCacheState.index.get(key) === entry) {
          segmentCacheState.index.delete(key);
          segmentCacheState.totalBytes = Math.max(0, segmentCacheState.totalBytes - size);
        }
        if (gen === segmentCacheState.generation) {
          diag('cache', 'error', { phase: 'store', err: diagText(err && err.message || err, 120) });
        }
      }
    })();
    entry.pending = pending;
  }

  function maybeStoreFragmentInCache(xhr, st) {
    if (!segmentCacheIsActive() || !st || st.cacheHit || !st.cacheKey) return;
    if (String(st.method || 'GET').toUpperCase() !== 'GET') return;
    const status = Number(xhr.status);
    if (status !== 200 && status !== 206) return;
    try {
      if (xhr.responseType !== 'arraybuffer') return;
      const resp = xhr.response;
      if (!resp || typeof resp.byteLength !== 'number' || typeof resp.slice !== 'function') return;
      const bytes = resp.slice(0);
      if (!bytes.byteLength) return;
      const headers = {};
      const names = ['content-type', 'content-range', 'content-length', 'accept-ranges'];
      for (let i = 0; i < names.length; i++) {
        try {
          const value = xhr.getResponseHeader(names[i]);
          if (value != null && value !== '') headers[names[i]] = String(value);
        } catch (err) {}
      }
      queueSegmentCacheStore(st.cacheKey, st.identity, bytes, {
        status: status,
        statusText: xhr.statusText || '',
        headers: headers,
      });
    } catch (err) {
      diag('cache', 'error', { phase: 'capture', err: diagText(err && err.message || err, 120) });
    }
  }

  function recordSyntheticXhrProp(xhr, name) {
    try {
      if (!xhr.__biliFixSyntheticProps) xhr.__biliFixSyntheticProps = [];
      if (xhr.__biliFixSyntheticProps.indexOf(name) < 0) xhr.__biliFixSyntheticProps.push(name);
    } catch (err) {}
  }

  function restoreSyntheticXhr(xhr) {
    const props = xhr && xhr.__biliFixSyntheticProps;
    if (!props) return;
    for (let i = 0; i < props.length; i++) {
      try { delete xhr[props[i]]; } catch (err) {}
    }
    try { xhr.__biliFixSyntheticProps = null; } catch (err) {}
  }

  function defineSyntheticXhrGetter(xhr, name, getter) {
    try {
      Object.defineProperty(xhr, name, { configurable: true, get: getter });
      recordSyntheticXhrProp(xhr, name);
      return true;
    } catch (err) {
      return false;
    }
  }

  function defineSyntheticXhrValue(xhr, name, value) {
    try {
      Object.defineProperty(xhr, name, { configurable: true, writable: true, value: value });
      recordSyntheticXhrProp(xhr, name);
      return true;
    } catch (err) {
      return false;
    }
  }

  function applyCachedSegmentResponse(xhr, st, requestUrl, record, now, beforeEvents) {
    const bytes = record && record.bytes;
    if (!bytes || !bytes.byteLength) throw new Error('缓存内容为空');
    const headers = {};
    const source = record.headers || {};
    for (const name of Object.keys(source)) {
      headers[String(name).toLowerCase()] = String(source[name] == null ? '' : source[name]);
    }
    if (!headers['content-type']) headers['content-type'] = 'application/octet-stream';
    if (!headers['content-length']) headers['content-length'] = String(bytes.byteLength);
    const status = Number(record.status) || 206;
    let absoluteUrl = String(requestUrl || '');
    try { absoluteUrl = new pageWindow.URL(absoluteUrl, pageDocument.baseURI).href; } catch (err) {}
    const ok = defineSyntheticXhrGetter(xhr, 'readyState', function () { return 4; }) &&
      defineSyntheticXhrGetter(xhr, 'status', function () { return status; }) &&
      defineSyntheticXhrGetter(xhr, 'statusText', function () { return record.statusText || 'Partial Content'; }) &&
      defineSyntheticXhrGetter(xhr, 'responseURL', function () { return absoluteUrl; }) &&
      defineSyntheticXhrGetter(xhr, 'response', function () { return bytes; });
    if (!ok) throw new Error('无法模拟缓存响应属性');
    const getHeader = function (name) {
      const key = String(name == null ? '' : name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(headers, key) ? headers[key] : null;
    };
    const getAll = function () {
      return Object.keys(headers).map(function (name) { return name + ': ' + headers[name]; }).join('\r\n') + '\r\n';
    };
    if (!defineSyntheticXhrValue(xhr, 'getResponseHeader', getHeader) ||
        !defineSyntheticXhrValue(xhr, 'getAllResponseHeaders', getAll)) {
      throw new Error('无法模拟缓存响应头');
    }
    st.cacheHit = true;
    st.sentAt = now || Date.now();
    // 在派发事件前清理“正在回放缓存”的标记：播放器可能在 load 回调里立刻复用 XHR。
    if (typeof beforeEvents === 'function') {
      try { beforeEvents(); } catch (err) {}
    }
    let total = 0;
    const rangeMatch = /\/(\d+)\s*$/.exec(headers['content-range'] || '');
    if (rangeMatch) total = parseInt(rangeMatch[1], 10) || 0;
    const EventCtor = pageWindow.ProgressEvent || pageWindow.Event;
    const fire = function (type) {
      let ev = null;
      if (type === 'readystatechange') {
        try { ev = new pageWindow.Event(type); } catch (err) {}
      } else {
        try {
          ev = new EventCtor(type, { lengthComputable: total > 0, loaded: bytes.byteLength, total: total });
        } catch (err) {
          try { ev = new pageWindow.Event(type); } catch (err2) {}
        }
      }
      if (ev) {
        try { xhr.dispatchEvent(ev); } catch (err) {}
      }
    };
    fire('readystatechange');
    fire('load');
    fire('loadend');
  }

  /* =========================================================================
   * XHR 分片重试间隔
   * -------------------------------------------------------------------------
   * dash.js 的 HTTPLoader 在部分错误分支（4xx/6xx、连接快速失败）里会把
   * 重试延迟算成 0，setFragmentLoaderRetryInterval 覆盖不到，结果是重试
   * 次数在几十毫秒内直接耗尽。这里 hook 分片 XHR：失败后记录下一次允许
   * 发送的时间，dash.js 的下一次重试 send() 会被强制延迟到该时间之后。
   * ======================================================================= */

  function hookXhrRetry() {
    const XHR = pageWindow.XMLHttpRequest;
    if (!XHR || !XHR.prototype || XHR.prototype.__biliFixRetryHooked) return;
    const proto = XHR.prototype;
    proto.__biliFixRetryHooked = true;

    const originalOpen = proto.open;
    const originalSetRequestHeader = proto.setRequestHeader;
    const originalSend = proto.send;
    const originalAbort = proto.abort;

    function retryDelay() {
      // dash.js 的连接超时最小约 2 秒；延迟超过 1.5 秒可能被它 abort。
      return Math.min(config.retryInterval, 1500);
    }

    function isSuccessStatus(status) {
      return (status >= 200 && status < 300) || status === 304;
    }

    function markFragmentResult(xhr, kind) {
      const st = xhr.__biliFixReq;
      if (!st || !st.isFragment || st.aborted) return;
      const ok = kind === 'load' && isSuccessStatus(xhr.status);
      diag('xhr', 'result', {
        rid: st.rid,
        id: st.identity,
        kind: kind,
        ok: ok,
        st: xhr.status,
        dt: st.sentAt ? Date.now() - st.sentAt : -1,
        bytes: xhr.response ? (xhr.response.byteLength || xhr.response.length || 0) : 0,
        cr: diagHeader(xhr, 'Content-Range'),
        cl: diagHeader(xhr, 'Content-Length'),
        mime: diagText(diagHeader(xhr, 'Content-Type'), 60),
        host: diagUrl(xhr.responseURL || ''),
      });
      if (ok) {
        // 请求成功：清掉节流与有效重试计数，下一次失败从 0 开始。
        state.retrySendAt.delete(st.identity);
        state.retryDoneAt.delete(st.identity);
        state.retryDialogKeys.delete(st.identity);
        if (st.identity) {
          state.retryRecords.delete(st.identity);
          // 弹窗还开着时片段已经（由重试或官方自动换源）加载成功：立即收起旧提示。
          cancelRetryDialog(st.identity, 'fragment-loaded');
        }
      } else if (xhr.status === 403 || xhr.status === 404) {
        // 403/404 通常意味着分片地址已过期（deadline 过了），重试同一个地址不会成功。
        state.lastUrlExpiredAt = Date.now();
      }
      // 失败时不在回调里设置发送冷却，统一由 readystatechange 记录完成时间，
      // 避免「回调延迟 1 秒 + 发送延迟 1 秒」叠加成 2 秒。
    }

    // 记录每个分片请求的完成时刻（不论成功、失败、abort、超时）。
    // requestRetryed 事件用它计算「下一次发送最早时间」：完成时刻 + 重试间隔。
    function watchFragmentDone(xhr) {
      const st = xhr.__biliFixReq;
      if (!st || st.doneHooked) return;
      st.doneHooked = true;
      xhr.addEventListener('readystatechange', function () {
        if (xhr.readyState !== 4 || !st.isFragment) return;
        diag('xhr', 'done', {
          rid: st.rid,
          id: st.identity,
          st: xhr.status,
          ok: isSuccessStatus(xhr.status),
          dt: st.sentAt ? Date.now() - st.sentAt : -1,
          ab: !!st.aborted,
          bytes: xhr.response ? (xhr.response.byteLength || xhr.response.length || 0) : 0,
        });
        if (isSuccessStatus(xhr.status)) {
          state.retryDoneAt.delete(st.identity);
          state.retrySendAt.delete(st.identity);
          state.retryDialogKeys.delete(st.identity);
          if (st.identity) state.retryRecords.delete(st.identity);
          maybeStoreFragmentInCache(xhr, st);
          return;
        }
        if (xhr.status === 403 || xhr.status === 404) {
          state.lastUrlExpiredAt = Date.now();
        }
        if (st.identity) state.retryDoneAt.set(st.identity, Date.now());
      });
    }

    function clearDelay(xhr) {
      const st = xhr.__biliFixReq;
      if (!st) return;
      if (st.retryTimer) {
        clearTimeout(st.retryTimer);
        st.retryTimer = null;
      }
      st.delayPending = false;
      st.delayOriginal = null;
      st.delayEvent = null;
      st.pendingLoadEnd = null;
    }

    function wrapMainCallback(xhr, prop, kind) {
      const current = xhr[prop];
      if (current && current.__biliFixWrapped) return;
      const original = current;
      const wrapped = function (event) {
        const st = xhr.__biliFixReq;
        if (!st || !st.isFragment || st.aborted) {
          if (typeof original === 'function') return original.call(xhr, event);
          return;
        }

        const failed = kind !== 'load' || !isSuccessStatus(xhr.status);
        markFragmentResult(xhr, kind);

        if (!failed) {
          diag('xhr', 'callback', { rid: st.rid, id: st.identity, kind: kind, delayed: 0 });
          if (typeof original === 'function') original.call(xhr, event);
          return;
        }

        // 方案 A：失败时不立即回调 dash.js，而是延迟 retryDelay 后再执行
        // 原始 onload/onerror/ontimeout。这样 requestRetryed、重试计数、
        // 下一次 send 都会一起变慢，而不是只在 send 层被延迟。
        if (st.retryTimer) clearTimeout(st.retryTimer);
        st.delayPending = true;
        st.delayOriginal = original;
        st.delayEvent = event;
        st.cbScheduledAt = Date.now();
        diag('xhr', 'callback', { rid: st.rid, id: st.identity, kind: kind, delayed: retryDelay() });
        st.retryTimer = setTimeout(function () {
          const currentState = xhr.__biliFixReq;
          if (currentState !== st || st.aborted) return;
          st.retryTimer = null;
          st.delayPending = false;
          diag('xhr', 'cb-run', {
            rid: st.rid,
            id: st.identity,
            kind: kind,
            after: st.cbScheduledAt ? Date.now() - st.cbScheduledAt : -1,
          });
          const fn = st.delayOriginal;
          const ev = st.delayEvent;
          st.delayOriginal = null;
          st.delayEvent = null;
          if (typeof fn === 'function') fn.call(xhr, ev);
          const endFn = st.pendingLoadEnd;
          st.pendingLoadEnd = null;
          if (typeof endFn === 'function') endFn.call(xhr, ev);
        }, retryDelay());
      };
      wrapped.__biliFixWrapped = true;
      xhr[prop] = wrapped;
    }

    function wrapLoadEnd(xhr) {
      const current = xhr.onloadend;
      if (current && current.__biliFixWrappedEnd) return;
      const original = current;
      const wrappedEnd = function (event) {
        const st = xhr.__biliFixReq;
        if (!st || !st.isFragment) {
          if (typeof original === 'function') return original.call(xhr, event);
          return;
        }
        if (st.delayPending) {
          // 主回调被延迟，等延迟定时器执行完主回调后再调用原始 onloadend。
          st.pendingLoadEnd = original;
          return;
        }
        // abort 或连接超时收尾时不会走 onload/onerror，这里同样要把失败
        // 通知（dash.js 的 onend）推迟到重试间隔之后，否则播放器会立即重发。
        if (xhr.readyState === 4 && !isSuccessStatus(xhr.status)) {
          st.delayPending = true;
          if (st.retryTimer) clearTimeout(st.retryTimer);
          diag('xhr', 'end-delay', { rid: st.rid, id: st.identity, st: xhr.status, ms: retryDelay() });
          st.retryTimer = setTimeout(function () {
            const currentState = xhr.__biliFixReq;
            if (currentState !== st) return;
            st.retryTimer = null;
            st.delayPending = false;
            if (typeof original === 'function') original.call(xhr, event);
          }, retryDelay());
          return;
        }
        if (typeof original === 'function') return original.call(xhr, event);
      };
      wrappedEnd.__biliFixWrappedEnd = true;
      xhr.onloadend = wrappedEnd;
    }

    function kickNetworkSend(xhr, st, body, now) {
      const nextAllowed = state.retrySendAt.get(st.identity) || 0;
      diag('xhr', 'send', {
        rid: st.rid,
        id: st.identity,
        u: diagUrl(st.url),
        r: st.range,
        wait: nextAllowed > now ? Math.round(nextAllowed - now) : 0,
        rw: st.rewrittenUrl ? 1 : 0,
      });
      if (now < nextAllowed) {
        if (st.delayTimer) clearTimeout(st.delayTimer);
        st.delayTimer = setTimeout(function () {
          st.delayTimer = null;
          if (st.aborted) return;
          try {
            st.sentAt = Date.now();
            diag('xhr', 'sent', { rid: st.rid, id: st.identity, waited: st.sentAt - now });
            originalSend.call(xhr, body);
          } catch (err) {
            warn('延迟重试发送失败', err);
          }
        }, nextAllowed - now);
        return;
      }
      st.sentAt = Date.now();
      diag('xhr', 'sent', { rid: st.rid, id: st.identity, waited: 0 });
      return originalSend.call(xhr, body);
    }

    function deliverCachedFragment(xhr, st, url, body, now, entry, onFail) {
      const rid = st.rid;
      (async function () {
        try {
          if (entry.pending) await entry.pending;
          if (st.aborted || st.rid !== rid || xhr.__biliFixReq !== st) {
            st.cacheReplayInFlight = false;
            return;
          }
          if (!segmentCacheIsActive()) throw new Error('缓存已停用');
          const record = await segmentCacheGetRecord(st.cacheKey);
          if (st.aborted || st.rid !== rid || xhr.__biliFixReq !== st) {
            st.cacheReplayInFlight = false;
            return;
          }
          if (!record || !record.bytes) throw new Error('缓存记录不存在');
          entry.ts = Date.now();
          diag('cache', 'hit', {
            rid: rid,
            id: st.identity,
            bytes: record.bytes.byteLength || 0,
            totalBytes: segmentCacheState.totalBytes,
            count: segmentCacheState.index.size,
          });
          applyCachedSegmentResponse(xhr, st, url, record, now, function () {
            st.cacheReplayInFlight = false;
            st.pendingSend = null;
            if (st.gateWaiter) removeGateWaiter(xhr, st);
          });
        } catch (err) {
          st.cacheReplayInFlight = false;
          if (st.aborted || st.rid !== rid || xhr.__biliFixReq !== st) return;
          restoreSyntheticXhr(xhr);
          st.pendingSend = null;
          st.cacheHit = false;
          diag('cache', 'replay-fail', {
            rid: rid,
            id: st.identity,
            err: diagText(err && err.message || err, 120),
          });
          if (typeof onFail === 'function') {
            onFail(err);
            return;
          }
          kickNetworkSend(xhr, st, body, Date.now());
        }
      })();
    }

    function captureXhrProps(xhr) {
      const props = { responseType: '', timeout: 0, withCredentials: false };
      try { props.responseType = xhr.responseType || ''; } catch (err) {}
      try {
        const timeout = Number(xhr.timeout);
        if (isFinite(timeout)) props.timeout = timeout;
      } catch (err) {}
      try { props.withCredentials = !!xhr.withCredentials; } catch (err) {}
      return props;
    }

    function restoreXhrProps(xhr, props) {
      if (!props) return;
      try { if (props.responseType) xhr.responseType = props.responseType; } catch (err) {}
      try { xhr.timeout = props.timeout; } catch (err) {}
      try { xhr.withCredentials = props.withCredentials; } catch (err) {}
    }

    function addGateWaiter(xhr, st) {
      const gate = sourceLinks.gate;
      if (!gate || !gate.active || !st) return;
      st.gateWaiter = true;
      if (gate.waiters.indexOf(xhr) < 0) gate.waiters.push(xhr);
    }

    function removeGateWaiter(xhr, st) {
      if (st) st.gateWaiter = false;
      const gate = sourceLinks.gate;
      if (!gate) return;
      const index = gate.waiters.indexOf(xhr);
      if (index >= 0) gate.waiters.splice(index, 1);
      // 播放器主动放弃了最后一个等待请求：如果刷新已失败，就退出闸门，
      // 后续新的播放操作/媒体请求可以重新触发一次刷新。
      if (gate.active && gate.failed && gate.waiters.length === 0 &&
          !gate.retryTimer && !sourceLinks.pendingRefresh) {
        gate.active = false;
        gate.failed = false;
        gate.attempts = 0;
        gate.reason = '';
        gate.err = '';
        diag('script', 'link-gate', { phase: 'abandoned' });
      }
    }

    function releaseGateWaiters(waiters) {
      const list = Array.isArray(waiters) ? waiters : [];
      for (let i = 0; i < list.length; i++) {
        const xhr = list[i];
        const st = xhr && xhr.__biliFixReq;
        if (!st) continue;
        st.gateWaiter = false;
        if (st.aborted) {
          st.pendingSend = null;
          st.deferredOpen = false;
          st.reopenOnRelease = false;
          continue;
        }
        if (st.cacheReplayInFlight) {
          // 这个请求正在直接回放本地缓存，不能再同时用网络发一次；
          // 缓存失败时它自己会根据闸门状态决定继续等待还是用新地址发送。
          diag('xhr', 'gate-release-cache-pending', { rid: st.rid, id: st.identity });
          continue;
        }
        openHeldRequest(xhr, st);
      }
    }

    function openHeldNetworkRequest(xhr, st, body, sendNow) {
      const finalUrl = rewriteMediaRequestUrl(st.url);
      if (!finalUrl || finalUrl === st.url) {
        // 刷新后的新清单没有覆盖这个文件：绝不能退回旧有效期链接。
        // 打开但不发送，然后派发 error 让 dash.js 走自己的失败重试。
        diag('script', 'link-gate-unmapped', {
          rid: st.rid,
          id: st.identity,
          u: diagUrl(st.url),
          r: st.range,
        });
        const args = (st.openArgs || [st.method, st.url]).slice();
        args[1] = st.url;
        st.deferredOpen = false;
        st.reopenOnRelease = false;
        st.nativeOpened = true;
        st.pendingSend = null;
        try {
          originalOpen.apply(xhr, args);
          restoreXhrProps(xhr, st.preOpenProps || { responseType: '', timeout: 0, withCredentials: false });
          try {
            xhr.dispatchEvent(new pageWindow.ProgressEvent('error', { lengthComputable: false, loaded: 0, total: 0 }));
          } catch (err) {
            try { xhr.dispatchEvent(new pageWindow.Event('error')); } catch (err2) {}
          }
        } catch (err) {
          warn('放行未映射分片失败', err);
        }
        return;
      }
      const props = captureXhrProps(xhr);
      const args = (st.openArgs || [st.method, st.url]).slice();
      args[1] = finalUrl;
      st.deferredOpen = false;
      st.reopenOnRelease = false;
      st.nativeOpened = true;
      try {
        originalOpen.apply(xhr, args);
        restoreXhrProps(xhr, props);
        const headers = st.headerList || [];
        for (let i = 0; i < headers.length; i++) {
          try {
            originalSetRequestHeader.call(xhr, headers[i][0], headers[i][1]);
          } catch (err) {}
        }
        st.rewrittenUrl = finalUrl !== st.url ? finalUrl : '';
        diag('xhr', 'gate-open', {
          rid: st.rid,
          id: st.identity,
          rw: st.rewrittenUrl ? 1 : 0,
          holdMs: st.gateStartedAt ? Date.now() - st.gateStartedAt : -1,
        });
        st.pendingSend = null;
        if (sendNow) kickNetworkSend(xhr, st, body, Date.now());
      } catch (err) {
        warn('放行被拦截分片失败', err);
        st.pendingSend = null;
      }
    }

    function openHeldRequest(xhr, st) {
      if (!st || st.aborted) return;
      const sendNow = !!st.pendingSend;
      const body = sendNow ? st.pendingSend.body : undefined;
      // 闸门放行后同样先查本页缓存：本地缓存不依赖旧链接，能在新地址还没覆盖
      // 该文件或网络较慢时直接给播放器返回数据，也不能跳过缓存写入。
      if (sendNow && st.cacheKey && segmentCacheIsActive()) {
        const entry = segmentCacheState.index.get(st.cacheKey);
        if (entry) {
          st.pendingSend = null;
          st.deferredOpen = false;
          st.reopenOnRelease = false;
          diag('xhr', 'send', {
            rid: st.rid,
            id: st.identity,
            u: diagUrl(st.url),
            r: st.range,
            wait: 0,
            cache: true,
            rw: st.rewrittenUrl ? 1 : 0,
          });
          deliverCachedFragment(xhr, st, st.url, body, Date.now(), entry, function () {
            if (!st || st.aborted) return;
            // 此时 XHR 还没有执行过原生 open()，不能直接 kickNetworkSend
            // 调原生 send()（会抛 InvalidStateError）；回到正常放行流程，
            // 用最终的新地址打开并重放请求头后再发送。
            openHeldNetworkRequest(xhr, st, body, true);
          });
          return;
        }
      }
      openHeldNetworkRequest(xhr, st, body, sendNow);
    }

    proto.open = function (method, url) {
      const xhr = this;
      restoreSyntheticXhr(xhr);
      const st = xhr.__biliFixReq || (xhr.__biliFixReq = {});
      if (st.gateWaiter) removeGateWaiter(xhr, st);
      clearDelay(xhr);

      const originalUrl = String(url == null ? '' : url);
      const openArgs = Array.prototype.slice.call(arguments);
      openArgs[1] = originalUrl;
      const media = isMediaRequestUrl(originalUrl);
      // 过期链接的页面在点击播放或发起媒体请求时，先进入地址闸门：
      // 媒体请求会延迟到新地址映射就绪后再真正 open/send，绝不尝试旧链接。
      if (media) maybeStartStaleGateForMedia(originalUrl);
      const gateActive = !!(sourceLinks.gate && sourceLinks.gate.active);
      const rewritten = media ? rewriteMediaRequestUrl(originalUrl) : originalUrl;

      st.method = method;
      st.url = originalUrl;
      st.openArgs = openArgs;
      st.rewrittenUrl = rewritten !== originalUrl ? rewritten : '';
      st.headers = {};
      st.headerList = [];
      st.range = '';
      st.aborted = false;
      st.isFragment = false;
      st.identity = '';
      st.cacheKey = '';
      st.cacheHit = false;
      st.cacheReplayInFlight = false;
      st.deferredOpen = false;
      st.reopenOnRelease = false;
      st.nativeOpened = false;
      st.pendingSend = null;
      st.gateWaiter = false;
      st.rid = 0;
      st.sentAt = 0;
      st.gateStartedAt = 0;

      if (gateActive && media) {
        st.deferredOpen = true;
        st.gateStartedAt = Date.now();
        addGateWaiter(xhr, st);
        diag('xhr', 'gate-defer', { u: diagUrl(originalUrl), r: st.range });
        return;
      }

      if (rewritten !== originalUrl) {
        const args = openArgs.slice();
        args[1] = rewritten;
        const ret = originalOpen.apply(xhr, args);
        st.nativeOpened = true;
        return ret;
      }
      const ret = originalOpen.apply(xhr, openArgs);
      st.nativeOpened = true;
      return ret;
    };

    proto.setRequestHeader = function (name, value) {
      const xhr = this;
      const st = xhr.__biliFixReq;
      if (st) {
        const lower = String(name).toLowerCase();
        const valueText = String(value);
        st.headers[lower] = valueText;
        if (lower === 'range') st.range = valueText;
        if (!st.headerList) st.headerList = [];
        st.headerList.push([String(name), valueText]);
        if (st.deferredOpen || !st.nativeOpened) return;
      }
      return originalSetRequestHeader.apply(xhr, arguments);
    };

    proto.send = function (body) {
      const xhr = this;
      const st = xhr.__biliFixReq;
      if (!st) return originalSend.apply(xhr, arguments);

      const url = st.url || '';
      // 只看 URL 路径，不能匹配查询串。B 站埋点会访问
      // data.bilibili.com/web?... 且参数里带分片地址，原来会把这类请求误当分片。
      const path = url.split('#')[0].split('?')[0];
      st.isFragment = /\.m4s$/i.test(path) || /upgcxcode/i.test(path);
      st.identity = retryIdentity(url, st.range);
      if (!st.isFragment) return originalSend.apply(xhr, arguments);

      // 必须在 dash.js 的 onload/onerror 回调执行前包装。
      wrapMainCallback(xhr, 'onload', 'load');
      wrapMainCallback(xhr, 'onerror', 'error');
      wrapMainCallback(xhr, 'ontimeout', 'timeout');
      wrapLoadEnd(xhr);
      watchFragmentDone(xhr);

      const now = Date.now();
      st.rid = ++diagState.requestSeq;
      st.sentAt = 0;
      st.cacheHit = false;
      st.cacheKey = '';
      // 缓存键必须在闸门分支之前算好：被闸门延迟的请求放行后也要走缓存命中
      // 判断，并在网络响应成功后写入缓存。
      if (segmentCacheIsActive() && String(st.method || 'GET').toUpperCase() === 'GET') {
        st.cacheKey = segmentCacheKeyFor(st.identity);
      }

      const gate = sourceLinks.gate;
      if (gate && gate.active) {
        // 分片请求已在闸门内：保存 body，等新地址就绪后统一 open + send。
        st.pendingSend = { body: body };
        if (!st.deferredOpen && st.nativeOpened) st.reopenOnRelease = true;
        addGateWaiter(xhr, st);
        // 本地缓存不依赖旧链接，没必要等新地址刷新：命中就直接回放。
        if (st.cacheKey && segmentCacheIsActive()) {
          const cachedEntry = segmentCacheState.index.get(st.cacheKey);
          if (cachedEntry) {
            st.cacheReplayInFlight = true;
            diag('cache', 'gate-hit', {
              rid: st.rid,
              id: st.identity,
              bytes: cachedEntry.size || 0,
            });
            deliverCachedFragment(xhr, st, url, body, Date.now(), cachedEntry, function () {
              if (!st || st.aborted) return;
              st.cacheReplayInFlight = false;
              st.pendingSend = st.pendingSend || { body: body };
              const g = sourceLinks.gate;
              if (g && g.active) {
                // 缓存回放失败且闸门还没完成：重新登记等待，后续放行再发。
                addGateWaiter(xhr, st);
                return;
              }
              // 闸门已成功放行（或已关闭）：用当前映射直接完成这次网络请求。
              openHeldNetworkRequest(xhr, st, body, true);
            });
            return;
          }
        }
        diag('xhr', 'gate-hold', {
          rid: st.rid,
          id: st.identity,
          u: diagUrl(url),
          r: st.range,
          reopen: st.reopenOnRelease ? 1 : 0,
        });
        return;
      }

      if (st.deferredOpen) {
        // 正常不会出现“已延迟 open 但闸门不活跃”，兜底立即用当前映射放行。
        st.pendingSend = { body: body };
        openHeldRequest(xhr, st);
        return;
      }

      if (st.cacheKey) {
        const entry = segmentCacheState.index.get(st.cacheKey);
        if (entry) {
          diag('xhr', 'send', {
            rid: st.rid,
            id: st.identity,
            u: diagUrl(url),
            r: st.range,
            wait: 0,
            cache: true,
            rw: st.rewrittenUrl ? 1 : 0,
          });
          deliverCachedFragment(xhr, st, url, body, now, entry);
          return;
        }
      }
      return kickNetworkSend(xhr, st, body, now);
    };

    proto.abort = function () {
      const xhr = this;
      const st = xhr.__biliFixReq;
      if (st) {
        if (st.isFragment) {
          let status = -1;
          try { status = xhr.status; } catch (err) {}
          diag('xhr', 'abort', {
            rid: st.rid,
            id: st.identity,
            st: status,
            sent: !!st.sentAt,
            stack: diagStack(),
          });
        }
        // abort 的 readystatechange 可能晚于播放器的重试事件到达，
        // 这里同步记录完成时刻，保证重试节流以本次 abort 为基准。
        if (st.isFragment && st.identity) {
          state.retryDoneAt.set(st.identity, Date.now());
        }
        if (st.gateWaiter) removeGateWaiter(xhr, st);
        st.aborted = true;
        st.cacheReplayInFlight = false;
        st.pendingSend = null;
        st.deferredOpen = false;
        st.reopenOnRelease = false;
        if (st.delayTimer) {
          clearTimeout(st.delayTimer);
          st.delayTimer = null;
        }
        clearDelay(xhr);
      }
      return originalAbort.apply(xhr, arguments);
    };

    sourceLinks.gate.releaseWaiters = releaseGateWaiters;
    log('已启用 XHR 分片重试间隔控制（延迟失败回调）');
  }


  /* =========================================================================
   * SourceBuffer 监控（音频 + 视频）
   * -------------------------------------------------------------------------
   * 音频和视频是独立的 SourceBuffer，而 video.buffered 只反映各 SourceBuffer
   * 的共同覆盖区间（交集）：既看不出是哪一路缺数据，也不知道每路各自缓冲到哪。
   * 所以这里同时捕获音频和视频 SourceBuffer，分别判断数据是否真的落地；
   * 并且要按当前 video 所属的 MediaSource 选择，避免拿到预览/预加载等其它流。
   * 音频 gap 通过 updateend / B 站 gap 事件 / 250ms 轮询三层触发。
   * ======================================================================= */

  function wrapSourceBufferDiag(sb, kind) {
    if (!sb || sb.__biliFixSbDiag) return;
    sb.__biliFixSbDiag = true;
    const sid = sb.__biliFixSbId || '';
    try {
      sb.addEventListener('updateend', function () {
        const last = sb.__biliFixLastAppend;
        const data = { k: kind, sid: sid, buf: diagRanges(sb, 5) };
        if (last) {
          data.bytes = last.bytes;
          data.ms = Date.now() - last.at;
          sb.__biliFixLastAppend = null;
        }
        diag('sb', 'updateend', data);
      });
    } catch (err) {}
    try {
      sb.addEventListener('error', function () {
        diag('sb', 'error', { k: kind, sid: sid, buf: diagRanges(sb, 5) });
      });
    } catch (err) {}
    try {
      const originalAppend = sb.appendBuffer;
      if (typeof originalAppend === 'function') {
        sb.appendBuffer = function (data) {
          const bytes = data && (data.byteLength || data.length) ? (data.byteLength || data.length) : 0;
          sb.__biliFixLastAppend = { bytes: bytes, at: Date.now() };
          diag('sb', 'append', { k: kind, sid: sid, bytes: bytes });
          try {
            return originalAppend.apply(this, arguments);
          } catch (err) {
            diag('sb', 'append-fail', {
              k: kind,
              sid: sid,
              bytes: bytes,
              err: diagText(err && err.name || err, 60),
              msg: diagText(err && err.message || '', 120),
            });
            throw err;
          }
        };
      }
    } catch (err) {}
    try {
      const originalRemove = sb.remove;
      if (typeof originalRemove === 'function') {
        sb.remove = function (start, end) {
          diag('sb', 'remove', { k: kind, sid: sid, from: diagRound(start), to: diagRound(end), buf: diagRanges(sb, 4) });
          return originalRemove.apply(this, arguments);
        };
      }
    } catch (err) {}
    try {
      const originalAbort = sb.abort;
      if (typeof originalAbort === 'function') {
        sb.abort = function () {
          diag('sb', 'abort', { k: kind, sid: sid, buf: diagRanges(sb, 4), stack: diagStack() });
          return originalAbort.apply(this, arguments);
        };
      }
    } catch (err) {}
  }

  function hookSourceBuffers() {
    const MS = pageWindow.MediaSource;
    if (!MS || !MS.prototype || MS.prototype.__biliFixSbHooked) return;
    const proto = MS.prototype;
    proto.__biliFixSbHooked = true;
    const originalAdd = proto.addSourceBuffer;

    proto.addSourceBuffer = function (mime) {
      const ms = this;
      const sb = originalAdd.apply(this, arguments);
      try {
        const type = String(mime || '');
        const kind = /^video\//i.test(type) ? 'video' : (/^audio\//i.test(type) ? 'audio' : 'other');
        if (sb) {
          sb.__biliFixSbId = 'sb' + (diagState.sbSeq = (diagState.sbSeq || 0) + 1);
          sb.__biliFixMsId = mediaSourceId(ms);
        }
        diag('sb', 'add', { mime: type, k: kind, sid: sb && sb.__biliFixSbId, ms: sb && sb.__biliFixMsId });
        if (kind === 'video' || kind === 'audio') {
          if (sb) {
            try {
              sb.__biliFixMs = ms;
              let buffers = state.msBuffers.get(ms);
              if (!buffers) {
                buffers = {};
                state.msBuffers.set(ms, buffers);
              }
              buffers[kind] = sb;
            } catch (err) {}
          }
        }
        if (kind === 'video') {
          // 只作为无法解析 MediaSource 归属时的兜底保留“最新视频 SB”；
          // 正常判断全部通过 getActiveSourceBuffer()，不会被其它 MediaSource 覆盖。
          state.videoSb = sb;
          state.videoSbMime = type;
          wrapSourceBufferDiag(sb, kind);
          log('捕获视频 SourceBuffer', type);
        } else if (kind === 'audio') {
          state.audioSb = sb;
          state.audioSbMime = type;
          state.audioSbReady = false;
          if (!state.video || videoMediaSource(state.video) === ms) state.audioGapCandidate = null;
          try { sb.addEventListener('updateend', function () { onAudioSourceUpdateEnd(sb); }); } catch (err) {}
          try { sb.addEventListener('error', onAudioSourceError); } catch (err) {}
          wrapSourceBufferDiag(sb, kind);
          log('捕获音频 SourceBuffer', type);
        } else {
          wrapSourceBufferDiag(sb, kind);
        }
      } catch (err) {
        warn('捕获 SourceBuffer 失败', err);
      }
      return sb;
    };
  }

  function onAudioSourceUpdateEnd(sb) {
    sb = sb || state.audioSb;
    if (!sb || !sb.buffered) return;
    try {
      if (sb.buffered.length > 0) {
        sb.__biliFixAudioReady = true;
        if (state.audioSb === sb) state.audioSbReady = true;
      }
    } catch (err) {}
    // 其它 MediaSource（预览/预加载）的 audio SB 也会触发 updateend，不能让它驱动主播放器的 gap 检查。
    const video = getVideo();
    const ms = videoMediaSource(video);
    const active = getActiveSourceBuffer('audio', video);
    if (ms ? active !== sb : state.audioSb !== sb) return;
    if (state.audioUpdateTimer) clearTimeout(state.audioUpdateTimer);
    state.audioUpdateTimer = setTimeout(function () {
      state.audioUpdateTimer = null;
      checkCurrentPlaybackGap();
    }, 80);
  }

  function onAudioSourceError(event) {
    warn('音频 SourceBuffer 错误', event);
    showStatus('音频缓冲出现错误，等待恢复…', 'warn', 4000);
  }

  function getRangeInfo(source, time) {
    if (!source || !source.buffered) return null;
    try {
      for (let i = 0; i < source.buffered.length; i++) {
        const start = source.buffered.start(i);
        const end = source.buffered.end(i);
        if (time >= start - 0.1 && time <= end + 0.1) return { start, end, index: i };
      }
    } catch (err) {}
    return null;
  }

  function getMaxBufferedEnd(source) {
    if (!source || !source.buffered) return 0;
    let max = 0;
    try {
      for (let i = 0; i < source.buffered.length; i++) {
        const end = source.buffered.end(i);
        if (end > max) max = end;
      }
    } catch (err) {}
    return max;
  }

  // 只有播放位置真正落在缺失数据上（视频卡在当前帧，或音频缓冲区已不覆盖
  // 当前时间）才进入等待。不再检查前方空洞，也不提前拦截/提前等待。
  // 连续两次检查命中才确认，避免正常 append 的瞬时窗口误判。
  function checkCurrentPlaybackGap() {
    if (!config.autoPauseOnGap) return;
    const video = getVideo();
    if (!video) return;
    if (video.paused || video.ended || video.seeking) {
      state.audioGapCandidate = null;
      return;
    }
    if (state.pendingGap) return;
    if (Date.now() < state.userSeekUntil) return;
    if (video.currentTime < 0.5) return;

    const videoSb = getActiveSourceBuffer('video', video);
    const audioSb = getActiveSourceBuffer('audio', video);
    const hasVideo = hasBufferedRanges(videoSb);
    const hasAudio = hasBufferedRanges(audioSb);
    const buffered = video.buffered;
    if (!hasVideo && !hasAudio && !(buffered && buffered.length > 0)) return;

    const current = video.currentTime;
    // 只要当前视频所属 MediaSource 有音频 SourceBuffer，就算音频轨存在；
    // 音频缓冲完全为空同样属于缺失（不能因为 hasAudio 为 false 就跳过判断）。
    const audioMissing = !!audioSb && !getRangeInfo(audioSb, current);
    const videoMissing = video.readyState < 3;
    if (!audioMissing && !videoMissing) {
      state.audioGapCandidate = null;
      return;
    }
    const kind = audioMissing ? 'audio' : 'video';
    const candidate = state.audioGapCandidate;
    if (candidate && candidate.type === 'actual' && candidate.kind === kind &&
        Math.abs(candidate.current - current) < 1.0) {
      state.audioGapCandidate = null;
      if (kind === 'audio') {
        pauseForGap(video, '音频片段缺失，等待加载', current, 'audio', current);
      } else {
        pauseForGap(video, '当前片段未加载，等待加载', null, 'video', current);
      }
    } else {
      state.audioGapCandidate = { type: 'actual', kind: kind, current: current, at: Date.now() };
    }
  }

  function onSplitGapAfterAppendChunk(event) {
    if (!config.autoPauseOnGap || !event) return;
    if (event.mediaType !== 'audio') return;
    const from = Number(event.from);
    const to = Number(event.to);
    if (!isFiniteNumber(from) || !isFiniteNumber(to)) return;
    if (to - from < 0.15) return; // 过滤 append 过程中的微小间隙
    diag('core', 'split-gap', { from: diagRound(from), to: diagRound(to), mediaType: event.mediaType }, true);
  }

  function onPaddingFramesSuccess(event) {
    if (!event || event.mediaType !== 'audio') return;
    const start = Number(event.start);
    const end = Number(event.end);
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || end - start < 0.15) return;
    if (diagThrottle('padding-frames', 500)) {
      diag('core', 'padding-frames', { start: diagRound(start), end: diagRound(end), mediaType: event.mediaType });
    }
    // B 站只在缺口位于播放位置至少 3 秒之后时才自动静音填充（最多 5 秒）；
    // 填充完成时播放位置还没到缺口，不能拿它当“当前缺口已恢复”或弹窗打扰。
    // 这里只记录诊断；真正播放到缺口时由缓冲是否连续决定是否等待/恢复。
    log('音频缺口已被静音填充', { start, end });
  }

  function shouldBlockGapSeek(video, target) {
    if (!config.autoPauseOnGap) return false;
    if (!state.video || video !== state.video) return false;
    if (!isFiniteNumber(target)) return false;
    if (video.ended || video.readyState < 2) return false;
    if (Date.now() < state.userSeekUntil) return false;

    // 只在已经到达缺口、进入等待状态后，拦下播放器为了跳过缺口而补发的 seek。
    // 播放位置还没到缺口时不做任何提前拦截/提前等待，交由 setJumpGaps(false) 阻止跳段。
    if (!state.pendingGap) return false;
    const to = state.pendingGap.to;
    if (isFiniteNumber(to) && Math.abs(target - to) < 1.0) return true;
    if (target > video.currentTime + 1.0) return true;
    return false;
  }

  function handleGapSeek(video, target) {
    bumpStat('blocked');
    diag('script', 'block-seek', { target: diagRound(target), snap: diagSnapshotLight() });
    log('拦截跳段', video.currentTime, '->', target);
    // 已经在等待状态中，不重复刷新等待计时；保持当前缺口的恢复条件。
    if (state.pendingGap && isFiniteNumber(target) && !isFiniteNumber(state.pendingGap.to)) {
      state.pendingGap.to = target;
    }
  }

  // 进入等待状态：只在播放位置真正缺数据时调用（见 checkCurrentPlaybackGap）。
  // 加载等待期间不暂停视频（历史函数名和诊断事件名 script/pause-gap 沿用旧名）；
  // 视频由浏览器自然缓冲，只有已经处于等待时 currentTime hook 才拦下跳段 seek。
  // 只有用户手动选择“暂停等待”或执行重入口换源时，才会主动暂停视频。
  function pauseForGap(video, reason, target, media, watchFrom, pausedByScript) {
    if (!video) return;
    const now = Date.now();
    if (state.pendingGap && now - state.pendingGap.at < 1500) {
      // 短时间内重复触发，只补充目标位置
      if (isFiniteNumber(target) && !isFiniteNumber(state.pendingGap.to)) {
        state.pendingGap.to = target;
      }
      if (pausedByScript) {
        // 已经在等待时用户又明确选择“暂停等待”：记录为脚本主动暂停，
        // 恢复时只对这种等待负责自动播放。
        state.gapPausedByScript = true;
        state.wasPlaying = !video.paused;
      }
      return;
    }

    state.pendingGap = {
      from: video.currentTime,
      to: isFiniteNumber(target) ? target : null,
      at: now,
      reason: reason || '检测到未加载片段',
      media: media || 'video',
      watchFrom: isFiniteNumber(watchFrom) ? watchFrom : video.currentTime,
    };
    // 每次新的等待都允许重新提示一次「正在等换源」。
    state.expiredHintAt = 0;
    state.wasPlaying = !video.paused;
    // 自然等待不主动暂停，恢复时不能调用 play()，否则会覆盖用户手动暂停。
    // 只有“暂停等待”这条手动路径才需要脚本在补齐后主动恢复播放。
    state.gapPausedByScript = !!pausedByScript;
    bumpStat('waits');
    diag('script', 'pause-gap', Object.assign({
      why: state.pendingGap.reason,
      target: diagRound(state.pendingGap.to),
      media: state.pendingGap.media,
      wf: diagRound(state.pendingGap.watchFrom),
      wasPlaying: state.wasPlaying,
    }, diagSnapshot()));

    showStatus(reason || '检测到未加载片段，等待加载', 'warn', 5000);
    nudgeReload(video);
    startWatchdog(video);
  }

  function resumeGapPlayback(video) {
    const shouldPlay = state.gapPausedByScript && state.wasPlaying;
    state.gapPausedByScript = false;
    state.wasPlaying = false;
    // 只有脚本主动暂停的等待才由脚本恢复播放；自然等待期间用户自己按的暂停
    // 必须保持暂停。此时视频若已在播放，也无需再调用 play()。
    if (shouldPlay && video && video.paused) {
      video.play().catch(() => {});
    }
  }

  function nudgeReload(video) {
    // 不能用反复 seek「催」加载：seek 会让 dash.js 重新调度并打断正在下载/
    // 追加的分片，数据永远进不了 buffer，回退重播时仍是空洞。
    // 这里改成：只在确认播放器确实没有在加载时才兜底触发一次，且间隔 ≥ 5 秒。
    if (state.nudgeTimer) clearTimeout(state.nudgeTimer);
    state.nudgeTimer = setTimeout(() => {
      state.nudgeTimer = null;
      if (!state.pendingGap || !video || !video.isConnected) return;
      const kernel = getKernel();
      // 拿不到内核时无法判断是否正在下载，宁可不动，避免打断 append。
      if (!kernel || typeof kernel.isLoadingFragment !== 'function') {
        diag('script', 'nudge', { why: 'no-kernel' });
        log('无法确认加载状态，保持等待');
        return;
      }
      try {
        if (kernel.isLoadingFragment('video') || kernel.isLoadingFragment('audio')) {
          diag('script', 'nudge', Object.assign({ why: 'loading' }, diagSnapshotLight()));
          log('播放器仍在加载分片，保持等待，不打断');
          return;
        }
      } catch (err) {
        diag('script', 'nudge', { why: 'check-fail', err: diagText(err && err.message || err, 100) });
        return;
      }
      const now = Date.now();
      if (now - state.lastNudgeAt < 5000) {
        diag('script', 'nudge', { why: 'too-soon', since: now - state.lastNudgeAt });
        return;
      }
      state.lastNudgeAt = now;
      const target = Math.max(0, video.currentTime - 0.15);
      diag('script', 'nudge', Object.assign({ why: 'seek', target: diagRound(target) }, diagSnapshotLight()));
      try {
        if (state.core && typeof state.core.seek === 'function') {
          state.core.seek(target);
        } else if (state.player && typeof state.player.seek === 'function') {
          state.player.seek(target);
        } else {
          state.allowSeekOnce = true;
          video.currentTime = target;
        }
        log('兜底触发当前片段加载', target);
      } catch (err) {
        warn('重新触发加载失败', err);
      }
    }, 900);
  }

  function retryCurrentFragment() {
    const video = getVideo();
    if (!video) return;
    const target = video.currentTime;
    diag('script', 'retry-current', { target: diagRound(target), snap: diagSnapshotLight() });
    try {
      if (state.core && typeof state.core.seek === 'function') {
        state.core.seek(target);
      } else if (state.player && typeof state.player.seek === 'function') {
        state.player.seek(target);
      } else {
        state.allowSeekOnce = true;
        video.currentTime = target;
      }
    } catch (err) {
      warn('重新请求当前片段失败', err);
    }
  }

  // 轻量换源只对普通视频页启用：重新请求 playurl 获取新签名地址，然后通过
  // XHR 地址改写把后续分片请求无缝切到新地址。它不调用 core.updateSource()，
  // 不替换播放器清单、不清已有缓冲、不重置播放时间，也不改变当前清晰度。
  function isLightReloadSupported() {
    try {
      if (String(pageWindow.location.pathname || '').indexOf('/video/') !== 0) return false;
    } catch (err) {
      return false;
    }
    const player = getPlayer();
    return !!(player && typeof player.getManifest === 'function');
  }

  function getQualitySnapshot() {
    const out = { newQ: null, nowQ: null, realQ: null, oldQ: null };
    try {
      const player = getPlayer();
      if (player && typeof player.getQuality === 'function') {
        const q = player.getQuality();
        if (typeof q === 'number' && isFinite(q)) {
          out.newQ = q;
          out.nowQ = q;
          out.realQ = q;
        } else if (q && typeof q === 'object') {
          const keys = ['newQ', 'nowQ', 'realQ', 'oldQ'];
          for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (q[key] === undefined || q[key] === null) continue;
            const value = Number(q[key]);
            if (isFinite(value)) out[key] = value;
          }
        }
      }
    } catch (err) {}
    return out;
  }

  // 官方请求用 qualityStore.requestQ：自动清晰度时是 0，固定清晰度时是目标档位。
  // getQuality() 里的 newQ 对应这个目标；不能优先拿 realQ，否则会把“当前实际
  // 清晰度”当成请求档位，换源后容易落到低档。注意 0 是有效值（自动），不能跳过。
  function getRequestedQuality(snap) {
    const s = snap || getQualitySnapshot();
    if (isFiniteNumber(s.newQ)) return s.newQ;
    if (isFiniteNumber(s.nowQ)) return s.nowQ;
    if (isFiniteNumber(s.realQ)) return s.realQ;
    return 0;
  }

  function sourceFileKeyFromUrl(url) {
    const raw = String(url == null ? '' : url).trim();
    if (!raw) return '';
    const noHash = raw.split('#')[0];
    const noQuery = noHash.split('?')[0];
    return noQuery.split('/').pop() || '';
  }

  function getCurrentMediaFileKeys() {
    const out = { video: '', audio: '' };
    const kernel = getKernel();
    if (!kernel || typeof kernel.getCurrentPlayURLFor !== 'function') return out;
    try { out.video = sourceFileKeyFromUrl(kernel.getCurrentPlayURLFor('video')); } catch (err) {}
    try { out.audio = sourceFileKeyFromUrl(kernel.getCurrentPlayURLFor('audio')); } catch (err) {}
    return out;
  }

  function getLightReloadInfo() {
    const player = getPlayer();
    if (!player || typeof player.getManifest !== 'function') return null;
    let manifest = null;
    try { manifest = player.getManifest(); } catch (err) {}
    if (!manifest) return null;
    const bvid = String(manifest.bvid || '');
    const cid = Number(manifest.cid) || 0;
    if (!bvid || !cid) return null;
    const quality = getQualitySnapshot();
    const qn = getRequestedQuality(quality);
    return { bvid: bvid, cid: cid, qn: qn, quality: quality };
  }

  function fetchJsonWithTimeout(url, timeoutMs) {
    const fetchFn = pageWindow.fetch || fetch;
    if (typeof fetchFn !== 'function') return Promise.reject(new Error('当前页面不支持 fetch'));
    const options = { credentials: 'include', method: 'GET' };
    let timer = null;
    try {
      if (pageWindow.AbortController) {
        const controller = new pageWindow.AbortController();
        options.signal = controller.signal;
        timer = setTimeout(function () {
          try { controller.abort(); } catch (err) {}
        }, timeoutMs || 7000);
      }
    } catch (err) {}
    let request;
    try {
      request = fetchFn.call(pageWindow, url, options);
    } catch (err) {
      if (timer) clearTimeout(timer);
      return Promise.reject(err);
    }
    return Promise.resolve(request).then(function (res) {
      if (!res || !res.ok) {
        const status = res && res.status ? res.status : '';
        throw new Error('HTTP ' + (status || '请求失败'));
      }
      return res.json();
    }).then(function (json) {
      if (timer) clearTimeout(timer);
      return json;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  async function getWbiMixinKey() {
    const now = Date.now();
    if (wbiState.mixinKey && now - wbiState.fetchedAt < 6 * 3600 * 1000) return wbiState.mixinKey;
    if (wbiState.pending) return wbiState.pending;
    const pending = (async function () {
      try {
        const nav = await fetchJsonWithTimeout('https://api.bilibili.com/x/web-interface/nav', 5000);
        const wbi = nav && nav.data && nav.data.wbi_img;
        if (!wbi || !wbi.img_url || !wbi.sub_url) throw new Error('WBI 密钥数据缺失');
        const imgKey = String(wbi.img_url).split('/').pop().split('.')[0];
        const subKey = String(wbi.sub_url).split('/').pop().split('.')[0];
        const raw = imgKey + subKey;
        let key = '';
        for (let i = 0; i < WBI_MIXIN_TAB.length; i++) key += raw.charAt(WBI_MIXIN_TAB[i]);
        if (key.length < 32) throw new Error('WBI 密钥格式异常');
        wbiState.mixinKey = key.slice(0, 32);
        wbiState.fetchedAt = Date.now();
        return wbiState.mixinKey;
      } catch (err) {
        throw new Error('WBI 密钥获取失败：' + diagText(err && err.message || err, 120));
      } finally {
        if (wbiState.pending === pending) wbiState.pending = null;
      }
    })();
    wbiState.pending = pending;
    return pending;
  }

  function invalidateWbiMixinKey() {
    wbiState.mixinKey = '';
    wbiState.fetchedAt = 0;
  }

  function encodeWbiParams(params, mixinKey) {
    const all = Object.assign({}, params, { wts: Math.round(Date.now() / 1000) });
    const query = Object.keys(all).sort().map(function (key) {
      const value = String(all[key] == null ? '' : all[key]).replace(/[!'()*]/g, '');
      return encodeURIComponent(key) + '=' + encodeURIComponent(value);
    }).join('&');
    return { query: query, wts: all.wts, w_rid: md5Hex(query + mixinKey) };
  }

  function buildPlayurlUrl(info, mixinKey) {
    const params = {
      bvid: info.bvid,
      cid: info.cid,
      qn: info.qn,
      fnver: 0,
      fnval: 4048,
      fourk: 1,
      from_client: 'BROWSER',
      is_main_page: 'true',
      need_fragment: 'false',
    };
    const signed = encodeWbiParams(params, mixinKey);
    return 'https://api.bilibili.com/x/player/wbi/playurl?' + signed.query + '&w_rid=' + signed.w_rid;
  }

  function sourceDeadlineFromUrl(url) {
    try {
      const u = new pageWindow.URL(String(url), pageWindow.location.href);
      const deadline = Number(u.searchParams.get('deadline'));
      if (isFinite(deadline) && deadline > 0) return deadline * 1000;
    } catch (err) {}
    return 0;
  }

  function buildSourceUrlMap(dash) {
    const map = new Map();
    let deadlineAt = 0;
    const lists = [
      { kind: 'video', list: dash && dash.video },
      { kind: 'audio', list: dash && dash.audio },
    ];
    for (let k = 0; k < lists.length; k++) {
      const kind = lists[k].kind;
      const list = lists[k].list;
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item) continue;
        const main = String(item.baseUrl || item.base_url || '');
        const backups = Array.isArray(item.backupUrl) ? item.backupUrl
          : (Array.isArray(item.backup_url) ? item.backup_url : []);
        const candidates = [main].concat(backups.map(function (v) { return String(v || ''); }));
        const allUrls = candidates.filter(Boolean);
        for (let j = 0; j < allUrls.length; j++) {
          const url = allUrls[j];
          const key = sourceFileKeyFromUrl(url);
          if (!key) continue;
          if (!map.has(key)) {
            map.set(key, {
              url: main || url,
              backups: allUrls,
              kind: kind,
              quality: Number(item.id) || 0,
            });
          }
          const deadline = sourceDeadlineFromUrl(url);
          if (deadline && (!deadlineAt || deadline < deadlineAt)) deadlineAt = deadline;
        }
      }
    }
    return { map: map, deadlineAt: deadlineAt };
  }

  // 安装新地址前必须确认新清单仍覆盖当前正在播放的视频和音频流；
  // 如果 B 站返回的清单缺了当前清晰度或当前编码，宁可保留旧地址也不切换，
  // 避免换源后画质下降或音轨失效。
  function validateFreshSourceData(info, data) {
    const dash = data && data.dash;
    if (!dash || !Array.isArray(dash.video) || !dash.video.length ||
        !Array.isArray(dash.audio) || !dash.audio.length) {
      throw new Error('playurl 没有返回可用的 dash 数据');
    }
    if (data.cid != null && Number(data.cid) !== Number(info.cid)) {
      throw new Error('playurl 返回的 cid 不一致');
    }
    if (data.bvid && String(data.bvid) !== String(info.bvid)) {
      throw new Error('playurl 返回的 bvid 不一致');
    }
    const built = buildSourceUrlMap(dash);
    if (!built.map.size) throw new Error('playurl 未返回可用的分片地址');
    const currentKeys = getCurrentMediaFileKeys();
    if (currentKeys.video && !built.map.has(currentKeys.video)) {
      throw new Error('新地址不包含当前视频流：' + diagText(currentKeys.video, 80));
    }
    if (currentKeys.audio && !built.map.has(currentKeys.audio)) {
      throw new Error('新地址不包含当前音频流：' + diagText(currentKeys.audio, 80));
    }
    if (!currentKeys.video) {
      const quality = getQualitySnapshot();
      const realQ = quality.realQ;
      if (isFiniteNumber(realQ) && realQ > 0) {
        const hasQuality = dash.video.some(function (item) {
          return item && Number(item.id) === realQ;
        });
        if (!hasQuality) throw new Error('新地址不包含当前清晰度：' + realQ);
      }
    }
    return built;
  }

  function rewriteMediaRequestUrl(url) {
    if (!sourceLinks.map.size || !url) return url;
    const raw = String(url);
    const key = sourceFileKeyFromUrl(raw);
    if (!key) return raw;
    const entry = sourceLinks.map.get(key);
    if (!entry || !entry.url || entry.url === raw) return raw;
    return entry.url;
  }

  function getLinkExpiryMs() {
    const minutes = clamp(parseInt(config.linkExpiryMinutes, 10) || DEFAULTS.linkExpiryMinutes, 5, 1440);
    return minutes * 60 * 1000;
  }

  function isMediaRequestUrl(url) {
    const raw = String(url == null ? '' : url);
    const path = raw.split('#')[0].split('?')[0];
    return /\.m4s$/i.test(path) || /upgcxcode/i.test(path);
  }

  // 跟踪当前视频。切换视频（bvid/cid 变化）后旧地址映射必须作废，
  // 否则会把上一个视频的文件名映射或过期时间带到新视频。
  function syncSourceVideoForCurrent() {
    const player = getPlayer();
    if (!player || typeof player.getManifest !== 'function') return;
    let manifest = null;
    try { manifest = player.getManifest(); } catch (err) {}
    if (!manifest) return;
    const bvid = String(manifest.bvid || '');
    const cid = Number(manifest.cid) || 0;
    if (!bvid || !cid) return;
    if (sourceLinks.bvid && (sourceLinks.bvid !== bvid || Number(sourceLinks.cid) !== cid)) {
      sourceLinks.map = new Map();
      sourceLinks.acquiredAt = 0;
      sourceLinks.deadlineAt = 0;
      sourceLinks.desiredQn = 0;
      sourceLinks.realQ = 0;
      sourceLinks.lastError = '';
      sourceLinks.lastPlaybackAt = 0;
      sourceLinks.observedAt = Date.now();
      const gate = sourceLinks.gate;
      if (gate.retryTimer) {
        clearTimeout(gate.retryTimer);
        gate.retryTimer = null;
      }
      const oldWaiters = gate.waiters.slice();
      gate.active = false;
      gate.failed = false;
      gate.attempts = 0;
      gate.reason = '';
      gate.err = '';
      gate.waiters = [];
      for (let i = 0; i < oldWaiters.length; i++) {
        try { oldWaiters[i].abort(); } catch (err) {}
      }
      diag('script', 'source-scope-reset', { bvid: bvid, cid: cid });
    }
    sourceLinks.bvid = bvid;
    sourceLinks.cid = cid;
  }

  // 首次使用官方页面自带的地址时，从当前内核拿到的 URL 里读取 deadline；
  // 已有我们的地址映射时不要用内核旧清单覆盖映射里的新 deadline。
  function harvestObservedSourceMeta() {
    if (sourceLinks.map.size) return;
    const kernel = getKernel();
    if (!kernel || typeof kernel.getCurrentPlayURLFor !== 'function') return;
    const urls = [];
    try {
      const videoUrl = kernel.getCurrentPlayURLFor('video');
      if (videoUrl) urls.push(String(videoUrl));
    } catch (err) {}
    try {
      const audioUrl = kernel.getCurrentPlayURLFor('audio');
      if (audioUrl) urls.push(String(audioUrl));
    } catch (err) {}
    let deadlineAt = 0;
    for (let i = 0; i < urls.length; i++) {
      const deadline = sourceDeadlineFromUrl(urls[i]);
      if (deadline && (!deadlineAt || deadline < deadlineAt)) deadlineAt = deadline;
    }
    if (deadlineAt) sourceLinks.deadlineAt = deadlineAt;
    if (!sourceLinks.observedAt) sourceLinks.observedAt = Date.now();
  }

  // 过期判定同时考虑三个时间：最近实际播放、最近一次地址刷新、页面首次观察到链接；
  // 有效期限取「URL 里的 deadline」和「最近活动时间 + 用户配置」中更早的一个。
  function getSourceLinkStaleness(now) {
    const current = now || Date.now();
    syncSourceVideoForCurrent();
    if (!sourceLinks.observedAt) sourceLinks.observedAt = current;
    if (!sourceLinks.map.size) harvestObservedSourceMeta();
    const idleLimit = getLinkExpiryMs();
    const lastActive = Math.max(sourceLinks.lastPlaybackAt || 0, sourceLinks.acquiredAt || 0, sourceLinks.observedAt || 0);
    const idleMs = lastActive ? Math.max(0, current - lastActive) : 0;
    const deadlineAt = sourceLinks.deadlineAt || 0;
    const idleExpired = lastActive > 0 && idleMs >= idleLimit;
    const deadlineExpired = deadlineAt > 0 && current >= deadlineAt;
    return {
      stale: idleExpired || deadlineExpired,
      idleExpired: idleExpired,
      deadlineExpired: deadlineExpired,
      idleMs: idleMs,
      idleLimit: idleLimit,
      lastActive: lastActive,
      deadlineAt: deadlineAt,
    };
  }

  function startStaleGate(reason, meta) {
    const gate = sourceLinks.gate;
    if (gate.active) return false;
    if (!isLightReloadSupported()) return false;
    if (gate.retryTimer) {
      clearTimeout(gate.retryTimer);
      gate.retryTimer = null;
    }
    gate.active = true;
    gate.failed = false;
    gate.attempts = 0;
    gate.reason = reason || '播放地址已过期，先刷新播放地址';
    gate.err = '';
    gate.startedAt = Date.now();
    gate.waiters = [];
    diag('script', 'link-gate', {
      phase: 'start',
      reason: gate.reason,
      idleMs: meta ? meta.idleMs : null,
      idleLimit: meta ? meta.idleLimit : null,
      deadlineAt: meta ? meta.deadlineAt : 0,
      ce: !!(meta && meta.deadlineExpired),
      ie: !!(meta && meta.idleExpired),
    });
    if (!sourceLinks.pendingRefresh) attemptStaleGateRefresh(gate.reason);
    return true;
  }

  function attemptStaleGateRefresh(reason) {
    const gate = sourceLinks.gate;
    if (!gate.active) return;
    if (sourceLinks.pendingRefresh) return;
    if (gate.retryTimer) {
      clearTimeout(gate.retryTimer);
      gate.retryTimer = null;
    }
    gate.attempts += 1;
    const started = triggerLightSourceReload(reason || gate.reason || '播放地址已过期，刷新播放地址', { force: true });
    if (!started && !sourceLinks.pendingRefresh) {
      settleStaleGateFromRefresh(false, '无法开始刷新播放地址');
    }
  }

  function settleStaleGateFromRefresh(success, err) {
    const gate = sourceLinks.gate;
    if (!gate || !gate.active) return;
    if (gate.retryTimer) {
      clearTimeout(gate.retryTimer);
      gate.retryTimer = null;
    }
    if (success) {
      gate.active = false;
      gate.failed = false;
      gate.err = '';
      const waiters = gate.waiters.slice();
      gate.waiters = [];
      const count = waiters.length;
      const attempts = gate.attempts;
      gate.attempts = 0;
      diag('script', 'link-gate', { phase: 'released', reason: gate.reason, waiters: count, attempts: attempts });
      gate.reason = '';
      if (typeof gate.releaseWaiters === 'function') gate.releaseWaiters(waiters);
      return;
    }
    gate.failed = true;
    gate.err = err || '刷新播放地址失败';
    diag('script', 'link-gate', {
      phase: 'fail',
      reason: gate.reason,
      err: diagText(gate.err, 160),
      attempts: gate.attempts,
      waiters: gate.waiters.length,
    });
    if (gate.attempts < 2 && gate.waiters.length > 0) {
      showStatus('刷新播放地址失败，1.5 秒后重试…', 'warn', 2500);
      gate.retryTimer = setTimeout(function () {
        gate.retryTimer = null;
        if (gate.active && !sourceLinks.pendingRefresh) {
          gate.failed = false;
          attemptStaleGateRefresh('刷新播放地址失败，自动重试');
        }
      }, 1500);
    } else if (gate.waiters.length === 0) {
      gate.active = false;
      gate.failed = false;
      gate.attempts = 0;
      gate.reason = '';
    } else {
      showStatus('刷新播放地址失败，请重新点击播放', 'error', 5000);
    }
  }

  function maybeRefreshStaleLinksOnPlay() {
    if (!isLightReloadSupported()) return false;
    const meta = getSourceLinkStaleness(Date.now());
    if (!meta.stale) return false;
    const gate = sourceLinks.gate;
    if (gate.active) {
      if (gate.failed && !sourceLinks.pendingRefresh && !gate.retryTimer) {
        gate.failed = false;
        gate.attempts = 0;
        attemptStaleGateRefresh('再次点击播放，重新刷新播放地址');
      }
      return true;
    }
    startStaleGate('长时间未播放或播放地址已过期，先刷新播放地址', meta);
    return true;
  }

  function maybeStartStaleGateForMedia(url) {
    if (sourceLinks.gate.active) return false;
    if (!isMediaRequestUrl(url) || !isLightReloadSupported()) return false;
    const meta = getSourceLinkStaleness(Date.now());
    if (!meta.stale) return false;
    startStaleGate('播放地址已过期，先刷新播放地址', meta);
    return true;
  }

  async function performSourceLinkRefresh(info, reason) {
    const latest = getLightReloadInfo();
    if (!latest || latest.bvid !== info.bvid || Number(latest.cid) !== Number(info.cid)) {
      throw new Error('当前视频已切换，取消换源');
    }
    async function requestPlayurl() {
      const mixinKey = await getWbiMixinKey();
      const apiUrl = buildPlayurlUrl(info, mixinKey);
      try {
        return await fetchJsonWithTimeout(apiUrl, 8000);
      } catch (err) {
        throw new Error('playurl 请求失败：' + diagText(err && err.message || err, 120));
      }
    }
    let json = await requestPlayurl();
    if (!json || json.code !== 0) {
      // WBI 密钥可能已轮换（B 站接口错误时不会自动换新密钥）；
      // 清掉内存缓存，重新取密钥后只重试一次，仍失败再按原逻辑报错。
      const firstCode = json && json.code != null ? json.code : 0;
      invalidateWbiMixinKey();
      diag('script', 'wbi-key-retry', { code: firstCode });
      json = await requestPlayurl();
    }
    if (!json || json.code !== 0) {
      throw new Error('playurl 返回错误' + (json && json.code != null ? '（code ' + json.code + '）' : ''));
    }
    const current = getLightReloadInfo();
    if (!current || current.bvid !== info.bvid || Number(current.cid) !== Number(info.cid)) {
      throw new Error('当前视频已切换，取消换源');
    }
    const data = json.data || {};
    const built = validateFreshSourceData(info, data);
    sourceLinks.map = built.map;
    sourceLinks.bvid = info.bvid;
    sourceLinks.cid = Number(info.cid);
    sourceLinks.acquiredAt = Date.now();
    sourceLinks.deadlineAt = built.deadlineAt;
    sourceLinks.desiredQn = info.qn;
    sourceLinks.realQ = isFiniteNumber(info.quality && info.quality.realQ) ? info.quality.realQ : 0;
    sourceLinks.refreshCount += 1;
    sourceLinks.lastError = '';
    return { mapped: built.map.size, deadlineAt: built.deadlineAt, quality: Number(data.quality) || 0 };
  }

  function triggerLightSourceReload(reason, options) {
    options = options || {};
    if (sourceLinks.pendingRefresh || state.sourceReloadBusy) return false;
    const now = Date.now();
    if (!options.force && state.sourceReloadAt && now - state.sourceReloadAt < 30000) return false;
    if (!isLightReloadSupported()) return false;
    const video = getVideo();
    const info = getLightReloadInfo();
    if (!video || !info) return false;
    state.sourceReloadAt = now;
    state.sourceReloadBusy = true;
    diag('script', 'light-source-reload', {
      phase: 'start',
      mode: 'url-rewrite',
      reason: reason || '',
      bvid: info.bvid,
      cid: info.cid,
      qn: info.qn,
      q: info.quality,
      ct: diagRound(video.currentTime),
      paused: !!video.paused,
    });
    showStatus((reason || '分片加载失败') + '，正在刷新播放地址…', 'warn', 0);
    const pending = (async function () {
      const startedAt = Date.now();
      try {
        const result = await performSourceLinkRefresh(info, reason);
        state.sourceReloadAt = Date.now();
        state.retrySendAt.clear();
        state.retryDoneAt.clear();
        state.retryRecords.clear();
        state.retryDialogKeys.clear();
        state.lastUrlExpiredAt = 0;
        state.expiredHintAt = 0;
        diag('script', 'light-source-reload', {
          phase: 'done',
          mode: 'url-rewrite',
          reason: reason || '',
          bvid: info.bvid,
          cid: info.cid,
          qn: info.qn,
          mapped: result.mapped,
          deadlineAt: result.deadlineAt,
          dt: Date.now() - startedAt,
          ct: diagRound(video.currentTime),
          paused: !!video.paused,
        });
        if (sourceLinks.gate.active) settleStaleGateFromRefresh(true, '');
        if (!options.silentStatus) showStatus('已无缝换源，继续播放', 'ok', 3000);
        return { ok: true, mapped: result.mapped, deadlineAt: result.deadlineAt };
      } catch (err) {
        state.sourceReloadAt = 0;
        const errText = diagText(err && (err.message || err.msg) || err, 160);
        sourceLinks.lastError = errText;
        warn('无缝换源失败', err);
        diag('script', 'light-source-reload', {
          phase: 'fail',
          mode: 'url-rewrite',
          reason: reason || '',
          bvid: info.bvid,
          cid: info.cid,
          qn: info.qn,
          err: errText,
        });
        if (sourceLinks.gate.active) settleStaleGateFromRefresh(false, errText);
        else showStatus('自动换源失败，继续等待重试', 'error', 5000);
        return { ok: false, err: errText };
      } finally {
        state.sourceReloadBusy = false;
        if (sourceLinks.pendingRefresh === pending) sourceLinks.pendingRefresh = null;
      }
    })();
    sourceLinks.pendingRefresh = pending;
    return true;
  }

  async function awaitSourceLinkRefresh(reason, options) {
    if (sourceLinks.pendingRefresh) return sourceLinks.pendingRefresh;
    if (!triggerLightSourceReload(reason, options)) return { ok: false, skipped: true };
    return sourceLinks.pendingRefresh;
  }

  // 手动换源仍走 B 站自己的重入口：player.reloadAccess() 内部是
  // userStore.reloadAccess → mpdStore.reloadPlayUrl(Reload_Access)，
  // 会重新请求播放地址（拿到新 CDN 链接）。换源会重建内核并清空 buffer，
  // 所以换完必须回到原位置再播，数据才会重新按正常路径进 buffer。
  function triggerSourceReload(reason, force) {
    const player = getPlayer();
    if (!player || typeof player.reloadAccess !== 'function') return false;
    if (state.sourceReloadBusy) return false;
    const now = Date.now();
    // 换源代价大（重建内核），至少间隔 30 秒，避免反复触发。
    if (!force && now - state.sourceReloadAt < 30000) return false;
    const video = getVideo();
    if (!video) return false;
    state.sourceReloadAt = now;
    state.sourceReloadBusy = true;
    // 换源后是新的内核/新地址，旧 URL 的重试冷却、计数和待处理弹窗标记全部作废。
    state.retrySendAt.clear();
    state.retryDoneAt.clear();
    state.retryRecords.clear();
    state.retryDialogKeys.clear();
    const resumeAt = video.currentTime;
    const wasPlaying = !video.paused;
    // 换源与回位期间不要拦 seek，否则会把播放器自己的动作当成跳段。
    state.userSeekUntil = now + 25000;
    try {
      video.pause();
    } catch (err) {
      /* ignore */
    }
    state.pendingGap = null;
    state.wasPlaying = false;
    state.gapPausedByScript = false;
    stopWatchdog();
    showStatus((reason || '分片地址可能已失效') + '，正在换源重新加载…', 'warn', 0);
    diag('script', 'source-reload', { phase: 'start', reason: reason || '', force: !!force, resumeAt: diagRound(resumeAt), wasPlaying: wasPlaying });
    log('触发官方换源，恢复位置', resumeAt);

    const finish = () => {
      state.sourceReloadTimer = null;
      const v = getVideo();
      if (!v) return;
      state.allowSeekOnce = true;
      try {
        v.currentTime = resumeAt;
      } catch (err) {
        state.allowSeekOnce = false;
      }
      setTimeout(() => {
        state.allowSeekOnce = false;
      }, 1500);
      if (wasPlaying) v.play().catch(() => {});
      showStatus('已换源，从 ' + fmtTime(resumeAt) + ' 继续播放', 'ok', 4000);
      diag('script', 'source-reload', { phase: 'resumed', resumeAt: diagRound(resumeAt), snap: diagSnapshotLight() });
      // 换源后原位置如果还要等数据，继续按等待流程守着，避免无声卡住。
      if (wasPlaying) {
        state.pendingGap = {
          from: resumeAt,
          to: null,
          at: Date.now(),
          reason: '换源后等待当前位置加载',
          media: 'video',
          watchFrom: resumeAt,
        };
        state.wasPlaying = true;
        state.gapPausedByScript = false;
        startWatchdog(v);
      }
    };

    Promise.resolve()
      .then(() => player.reloadAccess())
      .then(() => {
        state.sourceReloadBusy = false;
        // reloadAccess 成功时新内核刚建好，等它稳定再 seek 回去。
        if (state.sourceReloadTimer) clearTimeout(state.sourceReloadTimer);
        state.sourceReloadTimer = setTimeout(finish, 2500);
      })
      .catch((err) => {
        state.sourceReloadBusy = false;
        warn('换源失败', err);
        diag('script', 'source-reload', { phase: 'fail', err: diagText(err && (err.message || err.msg) || err, 160) });
        state.userSeekUntil = 0;
        state.sourceReloadAt = 0;
        showStatus('换源失败，保持暂停等待', 'error', 5000);
      });
    return true;
  }

  function startWatchdog(video) {
    stopWatchdog();
    const startedAt = Date.now();
    // 用户手动暂停期间冻结超时计时；只有脚本选择“暂停等待”时才继续计时。
    let waitedMs = 0;
    let lastTickAt = startedAt;
    state.watchdog = setInterval(() => {
      const now = Date.now();
      const tickDelta = now - lastTickAt;
      lastTickAt = now;
      if (!state.pendingGap) {
        stopWatchdog();
        return;
      }
      const currentVideo = state.video || video;
      if (!currentVideo) {
        stopWatchdog();
        return;
      }
      const gap = state.pendingGap;
      const watchFrom = isFiniteNumber(gap.watchFrom) ? gap.watchFrom : gap.from;
      const pausedByUser = !!currentVideo.paused && !state.gapPausedByScript;
      if (!pausedByUser) waitedMs += Math.max(0, tickDelta);
      if (diagState.enabled && diagThrottle('watchdog', 1500)) {
        diag('script', 'watchdog', Object.assign({
          why: 'wait',
          startedAgo: Date.now() - startedAt,
          waitedMs: Math.round(waitedMs),
          paused: pausedByUser,
          wf: diagRound(watchFrom),
        }, diagSnapshot()), true);
      }
      if (isPendingGapBuffered(currentVideo)) {
        stopWatchdog();
        state.pendingGap = null;
        diag('script', 'watchdog', { why: 'recovered', startedAgo: Date.now() - startedAt, wf: diagRound(watchFrom) });
        showStatus('片段已加载，继续播放', 'ok', 3000);
        resumeGapPlayback(currentVideo);
        return;
      }
      // 分片返回 403/404 说明地址已失效。官方的软恢复（recoveryAtom.resume）
      // 会立刻 prefetchPlayUrl 换新地址，再用 updateSource 轻量换源并保留缓冲；
      // 这里不主动调 reloadAccess（它会重建内核、把进度归零），只提示正在等换源。
      const expiredRecently = state.lastUrlExpiredAt && Date.now() - state.lastUrlExpiredAt < 8000;
      if (!pausedByUser && expiredRecently && Date.now() - startedAt > 4000 && !state.expiredHintAt) {
        state.expiredHintAt = Date.now();
        showStatus('分片地址已失效，等待播放器自动换源…', 'warn', 5000);
      }
      if (!pausedByUser && waitedMs > config.waitTimeout * 1000) {
        stopWatchdog();
        diag('script', 'watchdog', {
          why: 'timeout',
          startedAgo: Date.now() - startedAt,
          waitedMs: Math.round(waitedMs),
          wf: diagRound(watchFrom),
          snap: diagSnapshotLight(),
        });
        showWaitTimeoutDialog(currentVideo);
      }
    }, 500);
  }

  function stopWatchdog() {
    if (state.watchdog) {
      clearInterval(state.watchdog);
      state.watchdog = null;
    }
  }

  function isPendingGapBuffered(video) {
    const gap = state.pendingGap;
    if (!gap) return false;
    const watchFrom = isFiniteNumber(gap.watchFrom) ? gap.watchFrom : gap.from;
    if (isGapRangeReady(video, watchFrom)) return true;
    // 自然等待不主动暂停，播放位置可能已经越过原缺口、进入后面的缓冲区间。
    // 此时当前播放位置已经连续有音视频数据，不应继续盯着旧缺口等待到超时。
    const current = video && video.currentTime;
    return isFiniteNumber(current) && current > watchFrom + 0.2 &&
      isGapRangeReady(video, current);
  }

  // 恢复要求从缺口起点开始连续有数据，不能只看带大容差的单点：
  // 否则缺口前的旧区间或缺口后的下一段都会被当成“已补上”。
  function isContinuouslyBuffered(sb, from, ahead) {
    if (!sb || !sb.buffered) return false;
    try {
      for (let i = 0; i < sb.buffered.length; i++) {
        const start = sb.buffered.start(i);
        const end = sb.buffered.end(i);
        if (start <= from + 0.05 && end >= from + ahead) return true;
      }
    } catch (err) {}
    return false;
  }

  function hasBufferedRanges(sb) {
    try {
      return !!(sb && sb.buffered && sb.buffered.length > 0);
    } catch (err) {
      return false;
    }
  }

  // 恢复判断必须同时看视频和音频的数据，否则会出现「音频好了、视频没数据」，
  // 这时 play() 会让浏览器直接跳过没有画面的那一段。
  // 注意 video.buffered 只是音视频交集，不能分别反映两路各自的缓冲。
  // 所以恢复判断要分别检查当前视频所属 MediaSource 的视频和音频 SourceBuffer。
  function isGapRangeReady(video, watchFrom) {
    if (!video) return false;
    const ahead = 0.4;
    const videoSb = getActiveSourceBuffer('video', video);
    if (hasBufferedRanges(videoSb)) {
      if (!isContinuouslyBuffered(videoSb, watchFrom, ahead)) return false;
    } else if (!isContinuouslyBuffered(video, watchFrom, ahead)) {
      return false;
    }
    const audioSb = getActiveSourceBuffer('audio', video);
    // 只要当前 MediaSource 有音频 SourceBuffer 就要求音频连续覆盖；
    // 空音频缓冲是“缺失”，不能在恢复检查里被当成没有音频轨而跳过。
    if (audioSb) {
      if (!isContinuouslyBuffered(audioSb, watchFrom, ahead)) return false;
    }
    return true;
  }

  function resetGapState() {
    if (state.pendingGap || state.watchdog) {
      diag('script', 'reset-gap', { hadPending: !!state.pendingGap, hadWatchdog: !!state.watchdog });
    }
    stopWatchdog();
    state.pendingGap = null;
    state.wasPlaying = false;
    state.gapPausedByScript = false;
    state.allowSeekOnce = false;
  }

  function skipGap(video) {
    if (!video) return;
    const gap = state.pendingGap;
    // 视频 gap 用视频 SourceBuffer 找下一个有数据的位置：
    // video.buffered 只是音视频交集，不能代表某一路自己的缓冲；
    // 这里按当前视频所属 MediaSource 的视频/音频 SourceBuffer 找下一段有数据的位置。
    let source = video;
    if (gap && gap.media === 'audio') {
      const audioSb = getActiveSourceBuffer('audio', video);
      if (audioSb) source = audioSb;
    } else {
      const videoSb = getActiveSourceBuffer('video', video);
      if (hasBufferedRanges(videoSb)) source = videoSb;
    }
    const current = video.currentTime;
    const end = getBufferedEnd(source, current);
    const duration = isFinite(video.duration) && video.duration > 0 ? video.duration : current + 10;
    let target = getNextBufferedStart(source, end);
    if (target == null) target = Math.min(duration, current + 10);
    target = Math.max(0, Math.min(target + 0.05, duration - 0.1));
    diag('script', 'skip-gap', { from: diagRound(current), to: diagRound(target), media: gap && gap.media });
    state.pendingGap = null;
    state.wasPlaying = false;
    state.gapPausedByScript = false;
    state.allowSeekOnce = true;
    stopWatchdog();
    try {
      video.currentTime = target;
    } catch (err) {
      state.allowSeekOnce = false;
      warn('跳过片段失败', err);
    }
    setTimeout(() => {
      state.allowSeekOnce = false;
    }, 1000);
    video.play().catch(() => {});
    showStatus('已跳过缺失片段（' + fmtTime(current) + ' → ' + fmtTime(target) + '）', 'warn', 5000);
  }

  /* =========================================================================
   * 弹窗
   * ======================================================================= */

  function enqueueDialog(options) {
    return new Promise((resolve) => {
      state.dialogQueue.push({ options, resolve });
      processDialogQueue();
    });
  }

  function processDialogQueue() {
    if (state.dialogActive) return;
    const item = state.dialogQueue.shift();
    if (!item) return;
    state.dialogActive = true;
    const ctx = { options: item.options, close: null };
    state.dialogCurrent = ctx;
    renderDialog(item.options, (value) => {
      if (state.dialogCurrent === ctx) state.dialogCurrent = null;
      state.dialogActive = false;
      item.resolve(value);
      processDialogQueue();
    }, ctx);
  }

  // 分片在用户点按钮前已经加载成功（例如官方软恢复拿到新地址）时，
  // 自动关闭对应的重试弹窗，避免用户再按过期提示选择“暂停等待”。
  function cancelRetryDialog(key, why) {
    let dismissed = false;
    for (let i = state.dialogQueue.length - 1; i >= 0; i--) {
      const queued = state.dialogQueue[i];
      const opt = queued && queued.options;
      if (opt && opt.dialogType === 'retry' && opt.dialogKey === key) {
        state.dialogQueue.splice(i, 1);
        diag('dialog', 'auto-dismiss', { id: key, why: why || 'fragment-loaded', queued: true });
        queued.resolve('recovered');
        dismissed = true;
      }
    }
    const current = state.dialogCurrent;
    if (current && current.options && current.options.dialogType === 'retry' &&
        current.options.dialogKey === key && typeof current.close === 'function') {
      diag('dialog', 'auto-dismiss', { id: key, why: why || 'fragment-loaded' });
      current.close('recovered');
      dismissed = true;
    }
    return dismissed;
  }

  function renderDialog(options, done, ctx) {
    const overlay = pageDocument.createElement('div');
    overlay.className = 'bili-fix-overlay';

    const card = pageDocument.createElement('div');
    card.className = 'bili-fix-dialog';

    const title = pageDocument.createElement('div');
    title.className = 'bili-fix-dialog-title';
    title.textContent = options.title || '提示';

    const message = pageDocument.createElement('div');
    message.className = 'bili-fix-dialog-message';
    message.textContent = options.message || '';

    const actions = pageDocument.createElement('div');
    actions.className = 'bili-fix-dialog-actions';

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      pageDocument.removeEventListener('keydown', onKey, true);
      overlay.remove();
      if (state.ui.dialog === overlay) state.ui.dialog = null;
      done(value);
    };
    if (ctx) ctx.close = finish;
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish('cancel');
      }
    };
    pageDocument.addEventListener('keydown', onKey, true);

    const buttons = options.buttons || [{ text: '知道了', value: 'ok', primary: true }];
    for (const item of buttons) {
      const button = pageDocument.createElement('button');
      button.className = 'bili-fix-btn' + (item.primary ? ' bili-fix-btn-primary' : '');
      button.textContent = item.text;
      button.addEventListener('click', () => finish(item.value));
      actions.appendChild(button);
    }

    card.appendChild(title);
    card.appendChild(message);
    card.appendChild(actions);
    overlay.appendChild(card);
    state.ui.dialog = overlay;
    mountOverlay(overlay);
    const first = actions.querySelector('button');
    if (first) setTimeout(() => first.focus(), 0);
  }

  function showRetryDialog(event, times, key) {
    const mediaType = event && event.mediaType === 'audio' ? '音频' : '视频';
    const range = event && event.range ? '\n字节范围：' + event.range : '';
    diag('dialog', 'retry-show', Object.assign({
      id: key,
      times: times,
      mediaType: mediaType,
      range: event && event.range,
    }, diagSnapshot()));
    diagFlush();
    enqueueDialog({
      title: '片段加载持续失败',
      dialogType: 'retry',
      dialogKey: key,
      message: mediaType + '片段已连续重试 ' + times + ' 次仍未成功。' + range +
        '\n\n继续重试只调整当前页面内的重试提示阈值，不会修改设置里的最大重试次数，也不保存（刷新后恢复）；随后重新请求当前片段，如果地址已失效，会改为换源重新加载。跳过则会放弃缺失片段，声音和画面可能出现不连续。',
      buttons: [
        { text: '继续重试', value: 'retry', primary: true },
        { text: '跳过这一段', value: 'skip' },
        { text: '暂停等待', value: 'pause' },
      ],
    }).then((choice) => {
      state.retryDialogKeys.delete(key);
      if (choice === 'recovered') {
        diag('dialog', 'retry-choice', { id: key, choice: choice, runtimeMaxRetries: state.runtimeMaxRetries });
        showStatus('片段已加载成功，已取消重试提示', 'ok', 3000);
        return;
      }
      if (choice === 'retry') {
        // 只提高页面内弹窗阈值：不改 config.maxRetries、不改播放器内核上限，
        // 也不写 localStorage；刷新后从持久化配置恢复。
        state.runtimeMaxRetries = clamp(state.runtimeMaxRetries + 10, 1, 100);
        // 地址已失效时重试同一个 URL 不会成功，直接走官方换源。
        const expired = state.lastUrlExpiredAt && Date.now() - state.lastUrlExpiredAt < 30000;
        if (expired && triggerSourceReload('分片地址已失效', true)) {
          diag('dialog', 'retry-action', { id: key, action: 'source-reload' });
          showStatus('地址已失效，正在换源重新加载', 'warn', 5000);
        } else {
          diag('dialog', 'retry-action', { id: key, action: 'retry-current' });
          retryCurrentFragment();
          showStatus('页面内重试提示阈值已提高到 ' + state.runtimeMaxRetries + ' 次（不保存，刷新后恢复）', 'ok', 4000);
        }
      } else if (choice === 'skip') {
        skipGap(getVideo());
      } else {
        const v = getVideo();
        if (v) {
          // 自动等待不再暂停视频；这里用户明确选择了“暂停等待”，才真正暂停。
          // 先登记等待状态并标记为“脚本主动暂停”（此时视频还在播放，wasPlaying=true），
          // 再暂停；片段加载完成后 watchdog 会恢复播放。自然等待不会设置该标记。
          pauseForGap(v, '已暂停，等待片段加载', null, null, null, true);
          try { v.pause(); } catch (err) {}
        }
      }
      diag('dialog', 'retry-choice', { id: key, choice: choice, runtimeMaxRetries: state.runtimeMaxRetries });
    });
  }

  function showWaitTimeoutDialog(video) {
    const expired = state.lastUrlExpiredAt && Date.now() - state.lastUrlExpiredAt < 30000;
    diag('dialog', 'timeout-show', Object.assign({ expired: expired }, diagSnapshot()));
    diagFlush();
    enqueueDialog({
      title: '片段加载超时',
      message: '已等待 ' + config.waitTimeout + ' 秒，缺失片段仍未加载成功。' +
        (expired ? '\n\n分片地址返回了 403/404，可能已经过期。换源重载会重新获取播放地址，从当前位置继续。' : '') +
        '\n你可以继续等待，或跳过这一段。',
      buttons: [
        { text: '继续等待', value: 'wait', primary: true },
        { text: '换源重载', value: 'resync' },
        { text: '跳过这一段', value: 'skip' },
        { text: '刷新页面', value: 'reload' },
      ],
    }).then((choice) => {
      diag('dialog', 'timeout-choice', { choice: choice });
      if (choice === 'wait') {
        nudgeReload(video);
        startWatchdog(video);
        showStatus('继续等待片段加载…', 'warn', 3000);
      } else if (choice === 'resync') {
        if (!triggerSourceReload('手动换源', true)) {
          showStatus('当前播放器不支持换源，请刷新页面', 'error', 5000);
        }
      } else if (choice === 'skip') {
        skipGap(video);
      } else if (choice === 'reload') {
        pageWindow.location.reload();
      } else {
        // Esc 或取消：只关闭弹窗，不改变视频的播放/暂停状态。
        showStatus('等待片段加载', 'warn', 0);
      }
    });
  }

  /* =========================================================================
   * video 事件
   * ======================================================================= */

  function diagVideoData(video) {
    return {
      ct: diagRound(video.currentTime),
      rs: video.readyState,
      ns: video.networkState,
      paused: video.paused,
      seeking: video.seeking,
      dur: diagRound(video.duration),
      rate: video.playbackRate,
    };
  }

  // 诊断监听器与脚本业务监听器分开注册：只记录事件与状态，不改变原有行为。
  function bindDiagVideoEvents(video) {
    const names = ['play', 'playing', 'pause', 'waiting', 'stalled', 'canplay', 'canplaythrough',
      'seeking', 'seeked', 'ended', 'loadstart', 'emptied', 'loadedmetadata', 'durationchange',
      'ratechange', 'suspend', 'abort', 'error'];
    for (let i = 0; i < names.length; i++) {
      (function (name) {
        video.addEventListener(name, function () {
          const data = diagVideoData(video);
          if (name === 'error' && video.error) {
            data.code = video.error.code;
            data.msg = diagText(video.error.message || '', 100);
          }
          diag('video', name, data);
        });
      })(names[i]);
    }
    video.addEventListener('timeupdate', function () {
      const wait = state.pendingGap ? 500 : 1500;
      if (!diagThrottle('video-timeupdate', wait)) return;
      diag('video', 'timeupdate', diagVideoData(video), true);
    });
    video.addEventListener('progress', function () {
      if (!diagThrottle('video-progress', 1500)) return;
      diag('video', 'progress', diagVideoData(video), true);
    });
    video.addEventListener('volumechange', function () {
      if (!diagThrottle('video-volume', 1000)) return;
      diag('video', 'volumechange', { muted: video.muted, volume: diagRound(video.volume) }, true);
    });
  }

  function bindVideo(video) {
    if (!video) return;
    state.video = video;
    if (video.__biliFixBound) return;
    video.__biliFixBound = true;

    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('play', onPlay);
    video.addEventListener('progress', onProgress);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('emptied', resetGapState);
    video.addEventListener('loadstart', onLoadStart);
    video.addEventListener('error', onVideoError);
    bindDiagVideoEvents(video);

    log('video 已绑定');
  }

  function onTimeUpdate() {
    const video = state.video;
    if (!video) return;
    if (!video.paused && !video.ended && !video.seeking) {
      sourceLinks.lastPlaybackAt = Date.now();
    }
    if (state.pendingGap) {
      if (isPendingGapBuffered(video)) {
        stopWatchdog();
        state.pendingGap = null;
        showStatus('片段已加载，继续播放', 'ok', 3000);
        resumeGapPlayback(video);
      }
      return;
    }
  }

  function onWaiting() {
    if (state.pendingGap) return;
    showStatus('缓冲中，等待片段加载…', 'info', 0);
  }

  function onPlaying() {
    sourceLinks.lastPlaybackAt = Date.now();
    if (state.pendingGap) return;
    showStatus(defaultStatusText(), 'ok', 0);
  }

  function onPlay() {
    const video = state.video;
    if (!video) return;
    // 长时间暂停后点击播放：先刷新播放地址，媒体请求在闸门里等新地址，
    // 不会使用旧的有效期链接。正常播放/用户拖动不会触发这条路径。
    maybeRefreshStaleLinksOnPlay();
    if (state.pendingGap) {
      // 等待加载不会暂停视频；如果播放器再次尝试跳过缺失片段，
      // currentTime setter 会继续拦截。
      showStatus('等待缺失片段加载…', 'warn', 3000);
      return;
    }
  }

  function onProgress() {
    const video = state.video;
    if (!video || !state.pendingGap) return;
    if (isPendingGapBuffered(video)) {
      stopWatchdog();
      state.pendingGap = null;
      showStatus('片段已加载，继续播放', 'ok', 3000);
      resumeGapPlayback(video);
    }
  }

  function onSeeked() {
    const video = state.video;
    if (!video || !state.pendingGap) return;

    // 用户主动 seek 到了别的位置：放弃旧的 gap 等待，避免继续弹超时窗。
    if (Date.now() < state.userSeekUntil &&
        Math.abs(video.currentTime - state.pendingGap.from) > 1) {
      log('用户 seek 到其他位置，取消 gap 等待');
      resetGapState();
      return;
    }

    if (isPendingGapBuffered(video)) {
      stopWatchdog();
      state.pendingGap = null;
      showStatus('片段已加载，继续播放', 'ok', 3000);
      resumeGapPlayback(video);
    }
  }

  function onLoadStart() {
    resetGapState();
  }

  function onVideoError() {
    const video = state.video;
    const error = video && video.error;
    if (!error) return;
    showStatus('视频错误（代码 ' + error.code + '）', 'error', 6000);
    warn('video error', error.code, error.message);
  }

  /* =========================================================================
   * 用户主动 seek 判定
   * ======================================================================= */

  function markUserSeek() {
    state.userSeekUntil = Date.now() + 2000;
  }

  function bindGlobalEvents() {
    const seekSelector = [
      '.bpx-player-progress',
      '.bpx-player-control-bottom',
      '.bpx-player-control-wrap',
      '.bilibili-player-video-progress',
      '.bilibili-player-video-control',
    ].join(',');

    const onPointerDown = (event) => {
      const target = event.target;
      const hit = target && typeof target.closest === 'function' ? target.closest(seekSelector) : null;
      if (hit) {
        markUserSeek();
        diag('user', 'seek-click', {
          cls: diagText(typeof target.className === 'string' ? target.className : '', 80),
          ev: event.type,
          x: event.clientX == null ? null : Math.round(event.clientX),
          y: event.clientY == null ? null : Math.round(event.clientY),
        });
      }
    };
    pageWindow.addEventListener('pointerdown', onPointerDown, true);
    pageWindow.addEventListener('mousedown', onPointerDown, true);
    pageWindow.addEventListener('touchstart', onPointerDown, true);

    pageWindow.addEventListener('keydown', (event) => {
      if (event.altKey && (event.key === 'b' || event.key === 'B')) {
        event.preventDefault();
        event.stopPropagation();
        toggleSettings();
        return;
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].indexOf(event.key) >= 0) {
        diag('user', 'key', { key: event.key });
        markUserSeek();
      }
    }, true);

    pageDocument.addEventListener('visibilitychange', function () {
      diag('page', 'visibilitychange', { state: diagVis(), hidden: !!pageDocument.hidden });
      diagSample();
    });
    pageWindow.addEventListener('pageshow', function (event) {
      diag('page', 'pageshow', { persisted: !!(event && event.persisted) });
    });
    pageWindow.addEventListener('pagehide', function (event) {
      diag('page', 'pagehide', { persisted: !!(event && event.persisted) });
      diagFlush();
    });
    pageDocument.addEventListener('freeze', function () {
      diag('page', 'freeze', {});
      diagFlush();
    });
    pageDocument.addEventListener('resume', function () {
      diag('page', 'resume', {});
    });
    pageWindow.addEventListener('focus', function () {
      diag('page', 'focus', {});
    });
    pageWindow.addEventListener('blur', function () {
      diag('page', 'blur', {});
    });

    pageDocument.addEventListener('fullscreenchange', onFullscreenChange);
    pageDocument.addEventListener('webkitfullscreenchange', onFullscreenChange);
    // B 站部分 CSS 全屏场景不触发 fullscreenchange，用 resize 兜底。
    pageWindow.addEventListener('resize', onFullscreenChange);
    const onPageHideCleanup = function (event) {
      if (event && event.persisted) {
        // 页面只是进入前进/后退缓存被冻结，返回时不会重新执行脚本；
        // 这里做永久清理会让恢复后的缺口检测、watchdog 和缓存全部失效。
        diag('page', 'pagehide-persisted', { cleanup: 'skipped' });
        diagFlush();
        return;
      }
      pageWindow.removeEventListener('pagehide', onPageHideCleanup);
      cleanup();
    };
    pageWindow.addEventListener('pagehide', onPageHideCleanup);
  }

  function onFullscreenChange() {
    const fullscreen = isFullscreen();
    if (state.lastFullscreenState === fullscreen) {
      if (state.ui.dialog) mountOverlay(state.ui.dialog);
      return;
    }
    state.lastFullscreenState = fullscreen;
    state.fullscreenHidden = fullscreen;
    updateBarVisibility();
    if (fullscreen) closeSettings();
    if (state.ui.bar) mountOverlay(state.ui.bar);
    if (state.ui.panel) mountOverlay(state.ui.panel);
    if (state.ui.dialog) mountOverlay(state.ui.dialog);
  }

  function setPageUIEnabled(enabled) {
    config.showStatus = !!enabled;
    saveConfig();
    syncPanelFromConfig();
    updateBarVisibility();
    if (!enabled) {
      closeSettings();
    } else {
      showStatus(defaultStatusText(), 'ok', 0);
    }
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    try {
      GM_registerMenuCommand('显示 Bili 断片守护 UI', () => setPageUIEnabled(true));
      GM_registerMenuCommand('隐藏 Bili 断片守护 UI', () => setPageUIEnabled(false));
      GM_registerMenuCommand('重置断片统计', () => resetStats());
      GM_registerMenuCommand('导出 Bili 诊断日志', () => exportDiagnostics());
      GM_registerMenuCommand('清空 Bili 诊断日志', () => clearDiagnostics());
    } catch (err) {
      warn('注册油猴菜单失败', err);
    }
  }

  function cleanup() {
    diag('page', 'cleanup', {});
    cleanupSegmentCacheOnUnload();
    diagFlush();
    stopWatchdog();
    if (state.diagTimer) {
      clearInterval(state.diagTimer);
      state.diagTimer = null;
    }
    if (state.sourceReloadTimer) {
      clearTimeout(state.sourceReloadTimer);
      state.sourceReloadTimer = null;
    }
    if (state.nudgeTimer) {
      clearTimeout(state.nudgeTimer);
      state.nudgeTimer = null;
    }
    if (state.audioGapTimer) {
      clearInterval(state.audioGapTimer);
      state.audioGapTimer = null;
    }
    if (state.audioUpdateTimer) {
      clearTimeout(state.audioUpdateTimer);
      state.audioUpdateTimer = null;
    }
  }

  /* =========================================================================
   * 初始化
   * ======================================================================= */

  function initUI() {
    injectStyles();
    createStatusBar();
    createSettingsPanel();
    bindGlobalEvents();
    onFullscreenChange();
    if (state.core) {
      showStatus('断片守护已启用', 'ok', 3000);
    } else {
      showStatus(defaultStatusText(), 'ok', 0);
    }
  }

  function init() {
    if (pageWindow.__biliLoaderFixInjected) return;
    pageWindow.__biliLoaderFixInjected = true;

    sourceLinks.observedAt = Date.now();
    diagInit();
    initSegmentCache();
    registerMenuCommands();
    state.player = getPlayer();
    hookXhrRetry();
    hookMediaSourceUrls();
    hookSourceBuffers();
    hookDashjs();
    hookCurrentTime();

    // 250ms 兜底轮询；音频 SourceBuffer 的 updateend 和 B 站 gap 事件
    // 是主触发路径，轮询只用于防止漏绑/短暂事件窗口。
    state.audioGapTimer = setInterval(checkCurrentPlaybackGap, 250);
    state.diagTimer = setInterval(diagSample, DIAG_SAMPLE_INTERVAL);

    if (pageDocument.readyState === 'loading') {
      pageDocument.addEventListener('DOMContentLoaded', initUI, { once: true });
    } else {
      initUI();
    }

    // 轮询 video：SPA 切分 P、切换清晰度时 video 元素可能被替换。
    const videoTimer = setInterval(() => {
      state.player = getPlayer();
      const video = pageDocument.querySelector('video');
      if (video && video !== state.video) bindVideo(video);
      checkSegmentCacheScope();
    }, 1000);

    const stopVideoTimer = function (event) {
      if (event && event.persisted) return;
      clearInterval(videoTimer);
      pageWindow.removeEventListener('pagehide', stopVideoTimer);
    };
    pageWindow.addEventListener('pagehide', stopVideoTimer);

    // 方便高级用户在控制台调试。
    pageWindow.__biliFix = {
      config,
      state,
      getVideo,
      showStatus,
      showRetryDialog,
      showWaitTimeoutDialog,
      skipGap: () => skipGap(getVideo()),
      retryCurrentFragment,
      triggerSourceReload,
      triggerLightSourceReload,
      awaitSourceLinkRefresh,
      isLightReloadSupported,
      getLightReloadInfo,
      sourceLinks,
      rewriteMediaRequestUrl,
      getSourceLinkStaleness,
      getLinkExpiryMs,
      getKernel,
      applyCoreSettings,
      segmentCacheState,
      clearSegmentCache,
      syncSegmentCacheConfig,
      effectiveMaxRetries,
      holdRetrySend,
      retryIdentity,
      getActiveSourceBuffer,
      videoMediaSource,
      isGapRangeReady,
      diag,
      diagState,
      diagEvent: diag,
      diagFlush,
      diagSample,
      diagSnapshot,
      diagKernelInfo,
      getDiagnosticsJSON,
      exportDiagnostics,
      copyDiagnostics,
      clearDiagnostics,
      summarizeDiagnostics,
      saveConfig,
      openSettings,
      closeSettings,
      setPageUIEnabled,
      updateBarVisibility,
      registerMenuCommands,
      resetStats,
      bumpStat,
      updateStatsUI,
      defaultStatusText,
      checkCurrentPlaybackGap,
      hookSourceBuffers,
    };
  }

  init();
})();
