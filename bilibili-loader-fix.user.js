// ==UserScript==
// @name         Bilibili 断片修复 · 暂停等待加载
// @namespace    https://github.com/zhilincom/bilibili-loader-fix
// @version      1.3.0
// @description  阻止 B 站播放器跳过未加载的视频片段，改为暂停等待；分片加载失败自动重试，超过 10 次弹窗询问是否继续；支持全屏自动隐藏、运行统计和油猴菜单控制。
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
   * 本脚本做三件事：
   *   1. 接管 pageWindow.dashjs.MediaPlayer 创建的实例，强制关闭 jumpGaps，
   *      从源头阻止“预判跳段”。
   *   2. 把分片重试次数提高到 10 次（可配置），并监听 requestRetryed；
   *      达到上限后弹窗询问是否继续重试。
   *   3. 在 pageWindow.HTMLMediaElement.currentTime 上做兜底拦截：如果播放器仍然
   *      试图跳过未加载区间，就暂停并等待，而不是让它跳过去。
   * ======================================================================= */

  const STORAGE_KEY = 'bili_loader_fix_config_v1';
  const STATS_KEY = 'bili_loader_fix_stats_v1';
  const LOG_PREFIX = '[BiliFix]';

  const DEFAULTS = Object.freeze({
    maxRetries: 10,          // 分片最大重试次数
    retryInterval: 1000,     // 重试基础间隔（毫秒）
    disableJumpGaps: true,   // 关闭 dash.js 的 jumpGaps（预判跳段）
    autoPauseOnGap: true,    // 检测到跳段时自动暂停等待
    waitTimeout: 15,         // 等待加载超时（秒）
    showStatus: true,        // 显示右下角状态条
    debug: false,            // 控制台调试日志
  });

  const config = loadConfig();

  const state = {
    core: null,                 // dash.js 核心实例
    video: null,                // 当前 video 元素
    player: null,               // pageWindow.player
    pendingGap: null,           // { from, to, at, reason }
    wasPlaying: false,
    watchdog: null,
    nudgeTimer: null,
    lastNudgeAt: 0,
    userSeekUntil: 0,
    allowSeekOnce: false,
    retryDialogKeys: new Set(),
    dialogQueue: [],
    dialogActive: false,
    statusTimer: null,
    lastGapCheck: 0,
    lastStatus: '',
    stats: loadStats(),
    retrySendAt: new Map(),
    retryDoneAt: new Map(),     // 分片身份 -> 上一次请求完成时刻
    retryRecords: new Map(),    // 分片身份 -> { count, lastEffectiveAt }
    runtimeMaxRetries: config.maxRetries, // 页面内临时上限，不写 localStorage
    lastUrlExpiredAt: 0,        // 最近一次分片 403/404（链接失效）时刻
    expiredHintAt: 0,           // 最近一次提示「等待换源」的时刻
    sourceReloadAt: 0,          // 最近一次触发官方换源的时刻
    sourceReloadTimer: null,
    audioSb: null,
    audioSbMime: '',
    audioSbReady: false,
    videoSb: null,
    videoSbMime: '',
    audioUpdateTimer: null,
    audioGapTimer: null,
    audioGapCandidate: null,
    paddingDialogAt: 0,
    fullscreenHidden: false,
    lastFullscreenState: null,
    ui: { bar: null, panel: null, dialog: null },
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
    // 状态条只展示重试次数；暂停等待等统计保留在设置面板中。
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
        box-sizing: border-box !important;
        padding: 16px !important;
        border-radius: 12px !important;
        background: #18191c !important;
        border: 1px solid rgba(255, 255, 255, 0.08) !important;
        box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45) !important;
        color: #e3e5e7 !important;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif !important;
      }
      #bili-fix-panel * { box-sizing: border-box !important; }
      #bili-fix-panel .bili-fix-panel-title {
        display: flex !important; align-items: center !important; justify-content: space-between !important;
        margin-bottom: 12px !important; font-size: 14px !important; font-weight: 600 !important;
      }
      #bili-fix-panel .bili-fix-panel-sub {
        margin: -6px 0 12px !important; color: #9499a0 !important; font-size: 11px !important;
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
        background: rgba(0, 0, 0, 0.55) !important;
        backdrop-filter: blur(2px) !important;
      }
      .bili-fix-dialog {
        width: min(430px, calc(100vw - 40px)) !important;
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
      <div class="bili-fix-panel-sub">播放器尝试跳过未加载片段时，暂停并等待。</div>
      <div class="bili-fix-stats">
        <div class="bili-fix-stats-title">运行统计</div>
        <div class="bili-fix-stat-row"><span>触发重试</span><strong id="bili-fix-stat-retries">0</strong></div>
        <div class="bili-fix-stat-row"><span>暂停等待</span><strong id="bili-fix-stat-waits">0</strong></div>
        <div class="bili-fix-stat-row"><span>拦截跳段</span><strong id="bili-fix-stat-blocked">0</strong></div>
        <button class="bili-fix-btn bili-fix-btn-small bili-fix-reset-stats" data-action="reset-stats">重置计数</button>
      </div>
      <div class="bili-fix-row"><label for="bili-fix-max-retries">最大重试次数</label><input id="bili-fix-max-retries" type="number" min="1" max="100" step="1"></div>
      <div class="bili-fix-row"><label for="bili-fix-retry-interval">重试间隔（毫秒）</label><input id="bili-fix-retry-interval" type="number" min="200" max="10000" step="100"></div>
      <div class="bili-fix-row"><label for="bili-fix-wait-timeout">等待超时（秒）</label><input id="bili-fix-wait-timeout" type="number" min="5" max="120" step="1"></div>
      <div class="bili-fix-row"><label for="bili-fix-disable-jump">关闭播放器预判跳段</label><input id="bili-fix-disable-jump" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-auto-pause">检测到跳段时自动暂停</label><input id="bili-fix-auto-pause" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-show-status">显示右下角状态条</label><input id="bili-fix-show-status" type="checkbox"></div>
      <div class="bili-fix-row"><label for="bili-fix-debug">调试日志</label><input id="bili-fix-debug" type="checkbox"></div>
      <div class="bili-fix-actions">
        <button class="bili-fix-btn bili-fix-btn-primary" data-action="save">保存</button>
        <button class="bili-fix-btn" data-action="defaults">恢复默认</button>
      </div>
      <div class="bili-fix-hint">修改重试次数后，对之后发起的片段请求生效；弹窗里的「继续重试」只提高当前页面的上限，刷新后恢复。</div>
    `;
    panel.addEventListener('click', (event) => {
      const action = event.target && event.target.getAttribute && event.target.getAttribute('data-action');
      if (action === 'close') closeSettings();
      else if (action === 'save') saveSettingsFromPanel();
      else if (action === 'defaults') resetSettingsToDefaults();
      else if (action === 'reset-stats') resetStats();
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
    const waitTimeout = $('bili-fix-wait-timeout');
    const disableJump = $('bili-fix-disable-jump');
    const autoPause = $('bili-fix-auto-pause');
    const showStatus = $('bili-fix-show-status');
    const debug = $('bili-fix-debug');
    if (maxRetries) maxRetries.value = config.maxRetries;
    if (retryInterval) retryInterval.value = config.retryInterval;
    if (waitTimeout) waitTimeout.value = config.waitTimeout;
    if (disableJump) disableJump.checked = !!config.disableJumpGaps;
    if (autoPause) autoPause.checked = !!config.autoPauseOnGap;
    if (showStatus) showStatus.checked = !!config.showStatus;
    if (debug) debug.checked = !!config.debug;
  }

  function saveSettingsFromPanel() {
    if (!state.ui.panel) return;
    const $ = (id) => state.ui.panel.querySelector('#' + id);
    const maxRetries = $('bili-fix-max-retries');
    const retryInterval = $('bili-fix-retry-interval');
    const waitTimeout = $('bili-fix-wait-timeout');
    config.maxRetries = clamp(parseInt(maxRetries && maxRetries.value, 10) || DEFAULTS.maxRetries, 1, 100);
    config.retryInterval = clamp(parseInt(retryInterval && retryInterval.value, 10) || DEFAULTS.retryInterval, 200, 10000);
    config.waitTimeout = clamp(parseInt(waitTimeout && waitTimeout.value, 10) || DEFAULTS.waitTimeout, 5, 120);
    config.disableJumpGaps = !!($('bili-fix-disable-jump') && $('bili-fix-disable-jump').checked);
    config.autoPauseOnGap = !!($('bili-fix-auto-pause') && $('bili-fix-auto-pause').checked);
    config.showStatus = !!($('bili-fix-show-status') && $('bili-fix-show-status').checked);
    config.debug = !!($('bili-fix-debug') && $('bili-fix-debug').checked);
    // 面板保存的是持久化配置；同时把页面内临时上限重置为保存值。
    state.runtimeMaxRetries = config.maxRetries;
    saveConfig();
    applyCoreSettings();
    updateBarVisibility();
    syncPanelFromConfig();
    closeSettings();
    showStatus('设置已保存', 'ok', 3000);
    log('设置已保存', config);
  }

  function resetSettingsToDefaults() {
    Object.assign(config, DEFAULTS);
    state.runtimeMaxRetries = config.maxRetries;
    saveConfig();
    applyCoreSettings();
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
    state.ui.panel.style.display = 'block';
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

    // 2. 强制最小重试次数。B 站可能传入 3，这里统一抬到用户配置值。
    if (typeof core.setFragmentLoaderRetryAttempts === 'function') {
      try {
        const originalSetRetryAttempts = core.setFragmentLoaderRetryAttempts;
        core.setFragmentLoaderRetryAttempts = function (value) {
          // 动态读取运行时上限，弹窗提高上限后下一次调用也能生效。
          const wanted = Math.max(parseInt(value, 10) || 0, effectiveMaxRetries());
          return originalSetRetryAttempts.call(this, wanted);
        };
        core.setFragmentLoaderRetryAttempts(effectiveMaxRetries());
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

    // 4. 监听重试与跳段事件。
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

    log('已接管 dash.js 核心实例', {
      jumpGaps: typeof core.getJumpGaps === 'function' ? core.getJumpGaps() : 'unknown',
    });
    showStatus('断片守护已启用', 'ok', 3000);
  }

  function applyCoreSettings() {
    const core = state.core;
    if (!core) return;
    try {
      if (typeof core.setFragmentLoaderRetryAttempts === 'function') {
        core.setFragmentLoaderRetryAttempts(effectiveMaxRetries());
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
      record = { count: 0, lastEffectiveAt: 0 };
      state.retryRecords.set(identity, record);
    }
    // 同一分片长时间没有重试事件（例如用户暂停很久）后重新开始计数，
    // 阈值放宽到 15 秒，避免慢网络下把正常累计误清零。
    const resetGap = Math.max(config.retryInterval * 10, 15000);
    if (record.count > 0 && now - record.lastEffectiveAt > resetGap) {
      record.count = 0;
    }
    const minGap = Math.max(200, config.retryInterval * 0.6);
    const effective = !record.lastEffectiveAt || now - record.lastEffectiveAt >= minGap;
    if (effective) {
      record.count += 1;
      record.lastEffectiveAt = now;
    }

    log('requestRetryed', times, { identity, effective, count: record.count }, event);

    if (times > 0 && effective) {
      bumpStat('retries');
      if (!state.pendingGap) {
        showStatus('片段加载失败，正在重试 ' + record.count + '/' + effectiveMaxRetries(), 'warn', 3500);
      }
    }

    if (record.count >= effectiveMaxRetries() && !state.retryDialogKeys.has(identity)) {
      state.retryDialogKeys.add(identity);
      showRetryDialog(event, record.count, identity);
    }
  }

  function onPredictSeek(event) {
    if (!config.autoPauseOnGap) return;
    const video = getVideo();
    if (!video) return;
    const from = Number(event && event.currentTime);
    const to = Number(event && (event.destination != null ? event.destination : event.seekToPosition));
    log('predictSeek', event);
    pauseForGap(video, '播放器准备跳过未加载片段，已暂停等待', isFiniteNumber(to) ? to : (isFiniteNumber(from) ? from + 1 : null));
  }

  function onJumpMediaGap(event) {
    if (!config.autoPauseOnGap) return;
    if (event && event.toEnd) return; // 跳到流结尾不拦
    const video = getVideo();
    if (!video) return;
    const from = Number(event && event.time);
    const to = Number(event && event.seekToPosition);
    log('jumpMediaGap', event);
    pauseForGap(video, '播放器跳过了未加载片段，已暂停等待', isFiniteNumber(to) ? to : null);
  }

  function onBufferStalled(event) {
    if (state.pendingGap) return;
    log('bufferStalled', event);
    showStatus('缓冲中，等待片段加载…', 'info', 3000);
  }

  function onBufferLoaded(event) {
    if (state.pendingGap) return;
    log('bufferLoaded', event);
  }

  function onPlaybackSeeking(event) {
    log('playbackSeeking', event);
  }

  function onPlaybackSeeked(event) {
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
      if (kind === 'load' && isSuccessStatus(xhr.status)) {
        // 请求成功：清掉节流与有效重试计数，下一次失败从 0 开始。
        state.retrySendAt.delete(st.identity);
        state.retryDoneAt.delete(st.identity);
        state.retryDialogKeys.delete(st.identity);
        if (st.identity) state.retryRecords.delete(st.identity);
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
        if (isSuccessStatus(xhr.status)) {
          state.retryDoneAt.delete(st.identity);
          state.retrySendAt.delete(st.identity);
          state.retryDialogKeys.delete(st.identity);
          if (st.identity) state.retryRecords.delete(st.identity);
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
        st.retryTimer = setTimeout(function () {
          const currentState = xhr.__biliFixReq;
          if (currentState !== st || st.aborted) return;
          st.retryTimer = null;
          st.delayPending = false;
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

    proto.open = function (method, url) {
      const st = this.__biliFixReq || (this.__biliFixReq = {});
      clearDelay(this);
      st.method = method;
      st.url = String(url == null ? '' : url);
      st.headers = {};
      st.range = '';
      st.aborted = false;
      st.isFragment = false;
      st.identity = '';
      return originalOpen.apply(this, arguments);
    };

    proto.setRequestHeader = function (name, value) {
      const st = this.__biliFixReq;
      if (st) {
        const lower = String(name).toLowerCase();
        st.headers[lower] = String(value);
        if (lower === 'range') st.range = String(value);
      }
      return originalSetRequestHeader.apply(this, arguments);
    };

    proto.send = function (body) {
      const xhr = this;
      const st = xhr.__biliFixReq;
      if (!st) return originalSend.apply(xhr, arguments);

      const url = st.url || '';
      st.isFragment = /\.m4s(?:$|[?#])/i.test(url) || /upgcxcode/i.test(url);
      st.identity = retryIdentity(url, st.range);
      if (!st.isFragment) return originalSend.apply(xhr, arguments);

      // 必须在 dash.js 的 onload/onerror 回调执行前包装。
      wrapMainCallback(xhr, 'onload', 'load');
      wrapMainCallback(xhr, 'onerror', 'error');
      wrapMainCallback(xhr, 'ontimeout', 'timeout');
      wrapLoadEnd(xhr);
      watchFragmentDone(xhr);

      const now = Date.now();
      const nextAllowed = state.retrySendAt.get(st.identity) || 0;
      if (now < nextAllowed) {
        if (st.delayTimer) clearTimeout(st.delayTimer);
        st.delayTimer = setTimeout(function () {
          st.delayTimer = null;
          if (st.aborted) return;
          try {
            originalSend.call(xhr, body);
          } catch (err) {
            warn('延迟重试发送失败', err);
          }
        }, nextAllowed - now);
        return;
      }

      return originalSend.apply(xhr, arguments);
    };

    proto.abort = function () {
      const st = this.__biliFixReq;
      if (st) {
        // abort 的 readystatechange 可能晚于播放器的重试事件到达，
        // 这里同步记录完成时刻，保证重试节流以本次 abort 为基准。
        if (st.isFragment && st.identity) {
          state.retryDoneAt.set(st.identity, Date.now());
        }
        st.aborted = true;
        if (st.delayTimer) {
          clearTimeout(st.delayTimer);
          st.delayTimer = null;
        }
        clearDelay(this);
      }
      return originalAbort.apply(this, arguments);
    };

    log('已启用 XHR 分片重试间隔控制（延迟失败回调）');
  }

  /* =========================================================================
   * SourceBuffer 监控（音频 + 视频）
   * -------------------------------------------------------------------------
   * 音频和视频是独立的 SourceBuffer，而 video.buffered 是两者并集：
   * 音频有数据时 video.buffered 看起来正常，会掩盖视频空洞。
   * 所以这里同时捕获音频和视频 SourceBuffer，分别判断数据是否真的落地。
   * 音频 gap 通过 updateend / B 站 gap 事件 / 250ms 轮询三层触发。
   * ======================================================================= */

  function hookSourceBuffers() {
    const MS = pageWindow.MediaSource;
    if (!MS || !MS.prototype || MS.prototype.__biliFixSbHooked) return;
    const proto = MS.prototype;
    proto.__biliFixSbHooked = true;
    const originalAdd = proto.addSourceBuffer;

    proto.addSourceBuffer = function (mime) {
      const sb = originalAdd.apply(this, arguments);
      try {
        const type = String(mime || '');
        if (/^video\//i.test(type)) {
          // 视频可能同时存在主视频和补充帧 SB，保留最新的主视频 SB。
          state.videoSb = sb;
          state.videoSbMime = type;
          log('捕获视频 SourceBuffer', type);
        } else if (/^audio\//i.test(type)) {
          state.audioSb = sb;
          state.audioSbMime = type;
          state.audioSbReady = false;
          state.audioGapCandidate = null;
          try { sb.addEventListener('updateend', onAudioSourceUpdateEnd); } catch (err) {}
          try { sb.addEventListener('error', onAudioSourceError); } catch (err) {}
          log('捕获音频 SourceBuffer', type);
        }
      } catch (err) {
        warn('捕获 SourceBuffer 失败', err);
      }
      return sb;
    };
  }

  function onAudioSourceUpdateEnd() {
    const sb = state.audioSb;
    if (!sb || !sb.buffered) return;
    try {
      if (!state.audioSbReady && sb.buffered.length > 0) state.audioSbReady = true;
    } catch (err) {}
    if (state.audioUpdateTimer) clearTimeout(state.audioUpdateTimer);
    state.audioUpdateTimer = setTimeout(function () {
      state.audioUpdateTimer = null;
      checkAudioGap();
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

  function checkAudioGap() {
    if (!config.autoPauseOnGap) return;
    const video = getVideo();
    const sb = state.audioSb;
    if (!video || !sb || !state.audioSbReady) return;
    if (video.paused || video.ended || video.readyState < 2) return;
    if (state.pendingGap) return;
    if (Date.now() < state.userSeekUntil) return;
    if (video.currentTime < 0.5) return;

    let buffered;
    try { buffered = sb.buffered; } catch (err) { return; }
    if (!buffered || buffered.length === 0) return;

    const current = video.currentTime;
    const info = getRangeInfo(sb, current);

    if (!info) {
      // 当前时间不在音频缓冲区内。等下一次检查确认，避免正常 append 瞬时间隙。
      if (state.audioGapCandidate && state.audioGapCandidate.type === 'missing' &&
          Math.abs(state.audioGapCandidate.current - current) < 1.5) {
        state.audioGapCandidate = null;
        pauseForGap(video, '音频片段缺失，已暂停等待加载', current, 'audio', current);
      } else {
        state.audioGapCandidate = { type: 'missing', current, at: Date.now() };
      }
      return;
    }

    const nextStart = getNextBufferedStart(sb, info.end);
    const gap = nextStart != null ? nextStart - info.end : 0;
    const remaining = info.end - current;

    if (remaining < 1.2 && gap > 0.15 && nextStart - current < 8) {
      if (state.audioGapCandidate && state.audioGapCandidate.type === 'ahead' &&
          Math.abs(state.audioGapCandidate.end - info.end) < 0.5) {
        state.audioGapCandidate = null;
        pauseForGap(video, '前方音频片段缺失，已暂停等待加载', nextStart, 'audio', info.end);
      } else {
        state.audioGapCandidate = { type: 'ahead', end: info.end, nextStart, at: Date.now() };
      }
      return;
    }

    state.audioGapCandidate = null;

    // 音频缓冲明显落后视频，且当前音频快耗尽时暂停等待。
    const audioEnd = getMaxBufferedEnd(sb);
    const videoEnd = getMaxBufferedEnd(video);
    if (videoEnd - audioEnd > 2 && remaining < 1.2) {
      pauseForGap(video, '音频缓冲落后于视频，已暂停等待加载', audioEnd, 'audio', audioEnd);
    }
  }

  function onSplitGapAfterAppendChunk(event) {
    if (!config.autoPauseOnGap || !event) return;
    if (event.mediaType !== 'audio') return;
    const from = Number(event.from);
    const to = Number(event.to);
    if (!isFiniteNumber(from) || !isFiniteNumber(to)) return;
    if (to - from < 0.15) return; // 过滤 append 过程中的微小间隙
    const video = getVideo();
    if (!video || video.paused || state.pendingGap) return;
    const current = video.currentTime;
    if (from > current + 8 || to < current - 1) return;
    pauseForGap(video, '检测到音频缓冲空洞，已暂停等待加载', to, 'audio', from);
  }

  function onPaddingFramesSuccess(event) {
    if (!event || event.mediaType !== 'audio') return;
    const start = Number(event.start);
    const end = Number(event.end);
    if (!isFiniteNumber(start) || !isFiniteNumber(end) || end - start < 0.15) return;
    const video = getVideo();
    if (!video || state.pendingGap) return;
    if (video.currentTime < start - 1 || video.currentTime > end + 1) return;
    if (Date.now() - state.paddingDialogAt < 10000) return;
    state.paddingDialogAt = Date.now();
    try { video.pause(); } catch (err) {}
    showStatus('音频空洞已被静音填充，已暂停', 'warn', 0);
    enqueueDialog({
      title: '音频中断已被填充',
      message: '播放器用静音填充了一段缺失的音频（' + fmtTime(start) + ' - ' + fmtTime(end) + '）。\n可以继续播放，或跳过这一段。',
      buttons: [
        { text: '继续播放', value: 'play', primary: true },
        { text: '跳过这一段', value: 'skip' },
      ],
    }).then(function (choice) {
      if (choice === 'skip') skipGap(video);
      else if (choice === 'play') video.play().catch(function () {});
    });
  }

  function shouldBlockGapSeek(video, target) {
    if (!config.autoPauseOnGap) return false;
    if (!state.video || video !== state.video) return false;
    if (!isFiniteNumber(target)) return false;
    if (video.ended || video.readyState < 2) return false;
    if (Date.now() < state.userSeekUntil) return false;

    // 已经因为 gap 暂停过：拦下播放器随后补发的 seek。
    if (state.pendingGap) {
      const to = state.pendingGap.to;
      if (isFiniteNumber(to) && Math.abs(target - to) < 1.0) return true;
      if (target > video.currentTime + 1.0) return true;
      return false;
    }

    if (video.paused) return false;

    const current = video.currentTime;
    if (!(target > current + 1.2)) return false;

    // 当前缓冲还有较多余量时，可能是正常 seek 或切换，不拦。
    // 用视频 SourceBuffer 量余量：video.buffered 是音视频并集，音频有数据
    // 时会显得「还有缓冲」，从而漏拦视频跳段。
    const end = getBufferedEnd(hasBufferedRanges(state.videoSb) ? state.videoSb : video, current);
    if (end - current > 1.5) return false;

    // 目标仍在当前缓冲区内，不需要拦。
    if (target <= end + 0.1) return false;

    return true;
  }

  function handleGapSeek(video, target) {
    bumpStat('blocked');
    log('拦截跳段', video.currentTime, '->', target);
    pauseForGap(video, '已拦截播放器跳过未加载片段，暂停等待加载', target);
  }

  function pauseForGap(video, reason, target, media, watchFrom) {
    if (!video) return;
    const now = Date.now();
    if (state.pendingGap && now - state.pendingGap.at < 1500) {
      // 短时间内重复触发，只补充目标位置
      if (isFiniteNumber(target) && !isFiniteNumber(state.pendingGap.to)) {
        state.pendingGap.to = target;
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
    bumpStat('waits');

    try {
      video.pause();
    } catch (err) {
      /* ignore */
    }

    showStatus(reason || '检测到未加载片段，已暂停等待', 'warn', 5000);
    nudgeReload(video);
    startWatchdog(video);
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
        log('无法确认加载状态，保持等待');
        return;
      }
      try {
        if (kernel.isLoadingFragment('video') || kernel.isLoadingFragment('audio')) {
          log('播放器仍在加载分片，保持等待，不打断');
          return;
        }
      } catch (err) {
        return;
      }
      const now = Date.now();
      if (now - state.lastNudgeAt < 5000) return;
      state.lastNudgeAt = now;
      const target = Math.max(0, video.currentTime - 0.15);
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

  // 按 B 站自己的换源逻辑恢复：player.reloadAccess() 内部是
  // userStore.reloadAccess → mpdStore.reloadPlayUrl(Reload_Access)，
  // 会重新请求播放地址（拿到新 CDN 链接）。换源会重建内核并清空 buffer，
  // 所以换完必须回到原位置再播，数据才会重新按正常路径进 buffer。
  function triggerSourceReload(reason, force) {
    const player = getPlayer();
    if (!player || typeof player.reloadAccess !== 'function') return false;
    const now = Date.now();
    // 换源代价大（重建内核），至少间隔 30 秒，避免反复触发。
    if (!force && now - state.sourceReloadAt < 30000) return false;
    const video = getVideo();
    if (!video) return false;
    state.sourceReloadAt = now;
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
    stopWatchdog();
    showStatus((reason || '分片地址可能已失效') + '，正在换源重新加载…', 'warn', 0);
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
        startWatchdog(v);
      }
    };

    Promise.resolve()
      .then(() => player.reloadAccess())
      .then(() => {
        // reloadAccess 成功时新内核刚建好，等它稳定再 seek 回去。
        if (state.sourceReloadTimer) clearTimeout(state.sourceReloadTimer);
        state.sourceReloadTimer = setTimeout(finish, 2500);
      })
      .catch((err) => {
        warn('换源失败', err);
        state.userSeekUntil = 0;
        state.sourceReloadAt = 0;
        showStatus('换源失败，保持暂停等待', 'error', 5000);
      });
    return true;
  }

  function startWatchdog(video) {
    stopWatchdog();
    const startedAt = Date.now();
    state.watchdog = setInterval(() => {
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
      if (isGapRangeReady(currentVideo, watchFrom)) {
        stopWatchdog();
        state.pendingGap = null;
        showStatus('片段已加载，继续播放', 'ok', 3000);
        if (state.wasPlaying) {
          currentVideo.play().catch(() => {});
        }
        return;
      }
      // 分片返回 403/404 说明地址已失效。官方的软恢复（recoveryAtom.resume）
      // 会立刻 prefetchPlayUrl 换新地址，再用 updateSource 轻量换源并保留缓冲；
      // 这里不主动调 reloadAccess（它会重建内核、把进度归零），只提示正在等换源。
      const expiredRecently = state.lastUrlExpiredAt && Date.now() - state.lastUrlExpiredAt < 8000;
      if (expiredRecently && Date.now() - startedAt > 4000 && !state.expiredHintAt) {
        state.expiredHintAt = Date.now();
        showStatus('分片地址已失效，等待播放器自动换源…', 'warn', 5000);
      }
      if (Date.now() - startedAt > config.waitTimeout * 1000) {
        stopWatchdog();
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
    return isGapRangeReady(video, watchFrom);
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
  // 注意 video.buffered 是音视频并集：音频有数据就会让它看起来有缓冲，
  // 掩盖视频空洞。所以视频优先用视频 SourceBuffer 判断。
  function isGapRangeReady(video, watchFrom) {
    if (!video) return false;
    const at = watchFrom + 0.4;
    if (hasBufferedRanges(state.videoSb)) {
      if (!isBuffered(state.videoSb, at, 0.5)) return false;
    } else if (!isBuffered(video, at, 0.5)) {
      return false;
    }
    if (state.audioSbReady && hasBufferedRanges(state.audioSb)) {
      if (!isBuffered(state.audioSb, at, 0.5)) return false;
    }
    return true;
  }

  function resetGapState() {
    stopWatchdog();
    state.pendingGap = null;
    state.wasPlaying = false;
    state.allowSeekOnce = false;
  }

  function skipGap(video) {
    if (!video) return;
    const gap = state.pendingGap;
    // 视频 gap 用视频 SourceBuffer 找下一个有数据的位置：
    // video.buffered 是音视频并集，按并集跳过会落回一个只有音频的区域。
    let source = video;
    if (gap && gap.media === 'audio' && state.audioSb) source = state.audioSb;
    else if (hasBufferedRanges(state.videoSb)) source = state.videoSb;
    const current = video.currentTime;
    const end = getBufferedEnd(source, current);
    const duration = isFinite(video.duration) && video.duration > 0 ? video.duration : current + 10;
    let target = getNextBufferedStart(source, end);
    if (target == null) target = Math.min(duration, current + 10);
    target = Math.max(0, Math.min(target + 0.05, duration - 0.1));
    state.pendingGap = null;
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

  function checkUpcomingGap(video) {
    if (!config.autoPauseOnGap || !video || video.paused || video.ended) return;
    if (state.pendingGap) return;
    if (Date.now() < state.userSeekUntil) return;
    const now = Date.now();
    if (now - state.lastGapCheck < 300) return;
    state.lastGapCheck = now;
    if (video.readyState < 2 || !video.buffered || video.buffered.length === 0) return;

    // 前方空洞按视频 SourceBuffer 判断：video.buffered 是音视频并集，
    // 音频还在而视频断了时会看不出来，导致没暂停就跳过画面。
    const source = hasBufferedRanges(state.videoSb) ? state.videoSb : video;
    const current = video.currentTime;
    const end = getBufferedEnd(source, current);
    if (end - current > 0.8) return;
    const next = getNextBufferedStart(source, end);
    if (next == null || next - end < 0.3) return;

    log('检测到前方缓冲空洞', { current, end, next });
    pauseForGap(video, '前方片段缺失，已暂停等待加载', next);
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
    renderDialog(item.options, (value) => {
      state.dialogActive = false;
      item.resolve(value);
      processDialogQueue();
    });
  }

  function renderDialog(options, done) {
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
    enqueueDialog({
      title: '片段加载持续失败',
      message: mediaType + '片段已连续重试 ' + times + ' 次仍未成功。' + range +
        '\n\n继续重试会临时提高当前页面的重试上限（不会保存，刷新后恢复原值），并重新请求当前片段；如果地址已失效，会改为换源重新加载。跳过则会放弃缺失片段，声音和画面可能出现不连续。',
      buttons: [
        { text: '继续重试', value: 'retry', primary: true },
        { text: '跳过这一段', value: 'skip' },
        { text: '暂停等待', value: 'pause' },
      ],
    }).then((choice) => {
      state.retryDialogKeys.delete(key);
      if (choice === 'retry') {
        // 只提高页面内运行时上限，不写 localStorage；刷新后从持久化配置恢复。
        state.runtimeMaxRetries = clamp(state.runtimeMaxRetries + 10, 1, 100);
        applyCoreSettings();
        // 地址已失效时重试同一个 URL 不会成功，直接走官方换源。
        const expired = state.lastUrlExpiredAt && Date.now() - state.lastUrlExpiredAt < 30000;
        if (expired && triggerSourceReload('分片地址已失效', true)) {
          showStatus('地址已失效，正在换源重新加载', 'warn', 5000);
        } else {
          retryCurrentFragment();
          showStatus('本次播放的重试上限已提高到 ' + state.runtimeMaxRetries + ' 次（刷新后恢复）', 'ok', 4000);
        }
      } else if (choice === 'skip') {
        skipGap(getVideo());
      } else {
        pauseForGap(getVideo(), '已暂停，等待片段加载', null);
      }
    });
  }

  function showWaitTimeoutDialog(video) {
    const expired = state.lastUrlExpiredAt && Date.now() - state.lastUrlExpiredAt < 30000;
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
        // Esc 或取消：保持暂停，允许用户稍后手动继续。
        showStatus('已暂停等待片段加载', 'warn', 0);
      }
    });
  }

  /* =========================================================================
   * video 事件
   * ======================================================================= */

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

    log('video 已绑定');
  }

  function onTimeUpdate() {
    const video = state.video;
    if (!video) return;
    if (state.pendingGap) {
      if (isPendingGapBuffered(video)) {
        stopWatchdog();
        state.pendingGap = null;
        showStatus('片段已加载，继续播放', 'ok', 3000);
        if (state.wasPlaying) video.play().catch(() => {});
      }
      return;
    }
    checkUpcomingGap(video);
  }

  function onWaiting() {
    if (state.pendingGap) return;
    showStatus('缓冲中，等待片段加载…', 'info', 0);
  }

  function onPlaying() {
    if (state.pendingGap) return;
    showStatus(defaultStatusText(), 'ok', 0);
  }

  function onPlay() {
    const video = state.video;
    if (!video) return;
    if (state.pendingGap) {
      // 尊重用户手动点击播放的意图，允许继续播放；如果播放器再次尝试
      // 跳过缺失片段，currentTime setter 会继续拦截。
      showStatus('继续播放，等待缺失片段…', 'warn', 3000);
      return;
    }
    // 刚恢复播放时 buffered 可能还没更新，延迟检查当前时间是否真的有数据。
    setTimeout(() => {
      if (!video.isConnected || video.paused || state.pendingGap) return;
      // 用户主动 seek 到未缓冲位置时，浏览器本来就会等待，不要重复打断。
      if (Date.now() < state.userSeekUntil) return;
      // 视频没数据但音频有，video.buffered 仍会显示有缓冲；
      // 这里用双缓冲判断，避免播放器直接跳过没画面的那一段。
      if (video.readyState >= 2 && !isGapRangeReady(video, video.currentTime - 0.2)) {
        pauseForGap(video, '当前片段未加载，已暂停等待', null);
      }
    }, 350);
  }

  function onProgress() {
    const video = state.video;
    if (!video || !state.pendingGap) return;
    if (isPendingGapBuffered(video)) {
      stopWatchdog();
      state.pendingGap = null;
      showStatus('片段已加载，继续播放', 'ok', 3000);
      if (state.wasPlaying) video.play().catch(() => {});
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
      if (state.wasPlaying) video.play().catch(() => {});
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
      if (target && typeof target.closest === 'function' && target.closest(seekSelector)) {
        markUserSeek();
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
        markUserSeek();
      }
    }, true);

    pageDocument.addEventListener('fullscreenchange', onFullscreenChange);
    pageDocument.addEventListener('webkitfullscreenchange', onFullscreenChange);
    // B 站部分 CSS 全屏场景不触发 fullscreenchange，用 resize 兜底。
    pageWindow.addEventListener('resize', onFullscreenChange);
    pageWindow.addEventListener('pagehide', cleanup, { once: true });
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
    } catch (err) {
      warn('注册油猴菜单失败', err);
    }
  }

  function cleanup() {
    stopWatchdog();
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

    registerMenuCommands();
    state.player = getPlayer();
    hookXhrRetry();
    hookSourceBuffers();
    hookDashjs();
    hookCurrentTime();

    // 250ms 兜底轮询；音频 SourceBuffer 的 updateend 和 B 站 gap 事件
    // 是主触发路径，轮询只用于防止漏绑/短暂事件窗口。
    state.audioGapTimer = setInterval(checkAudioGap, 250);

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
    }, 1000);

    pageWindow.addEventListener('pagehide', () => clearInterval(videoTimer), { once: true });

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
      getKernel,
      applyCoreSettings,
      effectiveMaxRetries,
      holdRetrySend,
      retryIdentity,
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
      checkAudioGap,
      hookSourceBuffers,
    };
  }

  init();
})();
