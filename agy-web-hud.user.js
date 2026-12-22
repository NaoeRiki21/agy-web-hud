// ==UserScript==
// @name         agy-web-hud (Antigravity Remote Control Token HUD)
// @namespace    https://antigravity.google.com/
// @version      3.3.0
// @description  原生嵌入 Antigravity Remote Control 输入框下方，支持 5 分钟 Prompt Cache 倒计时与「Token 用量 / 上下文分段占比」双详单卡片
// @author       NaoeRiki21
// @license      MIT
// @match        https://antigravity.google.com/*
// @match        https://antigravity.static.usercontent.goog/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const TOP_ORIGIN = 'https://antigravity.google.com';
  const IFRAME_ORIGIN = 'https://antigravity.static.usercontent.goog';
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  function extractConversationIdFromUrl(href) {
    try {
      const u = new URL(href || location.href);
      const p = u.searchParams.get('p');
      if (p) {
        const decoded = decodeURIComponent(p);
        const m = /(?:^|\/)(?:c|conversations?)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(decoded);
        if (m) return m[1].toLowerCase();
      }
      const pathAndHash = `${u.pathname}${u.hash}`;
      const m2 = /\/(?:c|conversations?)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(pathAndHash);
      if (m2) return m2[1].toLowerCase();
      const qCid = u.searchParams.get('cid') || u.searchParams.get('conversationId');
      if (qCid && UUID_RE.test(qCid)) return qCid.match(UUID_RE)[0].toLowerCase();
    } catch {}
    return 'auto';
  }

  // ===========================================================================
  // PART 1: Top Frame Bridge (https://antigravity.google.com/*)
  // ===========================================================================

  if (location.origin === TOP_ORIGIN && window.top === window.self) {
    let lastSentCid = null;

    function broadcastCid(force = false) {
      const cid = extractConversationIdFromUrl(location.href);
      if (!force && cid === lastSentCid) return;
      lastSentCid = cid;
      const frames = document.querySelectorAll('iframe');
      for (const frame of frames) {
        try {
          if (frame.src && frame.src.startsWith(IFRAME_ORIGIN) && frame.contentWindow) {
            frame.contentWindow.postMessage({ type: 'AGY_WEB_HUD_CID', cid }, IFRAME_ORIGIN);
          }
        } catch {}
      }
    }

    window.addEventListener('message', (ev) => {
      if (ev.origin !== IFRAME_ORIGIN) return;
      if (ev.data && ev.data.type === 'AGY_WEB_HUD_REQ_CID') {
        const cid = extractConversationIdFromUrl(location.href);
        lastSentCid = cid;
        try {
          ev.source.postMessage({ type: 'AGY_WEB_HUD_CID', cid }, IFRAME_ORIGIN);
        } catch {}
      }
    });

    const origPush = history.pushState;
    history.pushState = function (...args) {
      const r = origPush.apply(this, args);
      broadcastCid(false);
      return r;
    };
    const origReplace = history.replaceState;
    history.replaceState = function (...args) {
      const r = origReplace.apply(this, args);
      broadcastCid(false);
      return r;
    };
    window.addEventListener('popstate', () => broadcastCid(false));
    window.addEventListener('hashchange', () => broadcastCid(false));
    setInterval(() => broadcastCid(false), 1000);
    setTimeout(() => broadcastCid(true), 800);
    return;
  }

  // ===========================================================================
  // PART 2: Real UI Iframe (https://antigravity.static.usercontent.goog/*)
  // ===========================================================================

  if (location.origin !== IFRAME_ORIGIN) return;
  if (document.getElementById('agy-web-hud-host')) return;

  const SERVER_HOST = '127.0.0.1';
  const SERVER_PORT = 17891;
  const HTTP_BASE = `http://${SERVER_HOST}:${SERVER_PORT}`;
  const WS_BASE = `ws://${SERVER_HOST}:${SERVER_PORT}/ws`;
  const STORE_FOLLOW = 'agy_web_hud_mode_v1'; // 'url' | 'auto'
  const CACHE_TTL_MS = 5 * 60 * 1000;

  const state = {
    followMode: GM_getValue(STORE_FOLLOW, 'url') === 'auto' ? 'auto' : 'url',
    topCid: 'auto',
    currentCid: 'auto',
    transport: 'init',
    wsBlocked: false,
    ws: null,
    pollReq: null,
    pollTimer: null,
    reconnectTimer: null,
    lastRev: '',
    lastPayload: null,
    lastActivityMs: 0,
    mountMode: 'none',
    anchorCard: null,
    activeCard: null, // 'tok' | 'ctx' | null
    pinnedCard: null, // 'tok' | 'ctx' | null
    hideTimer: 0,
  };

  // ---------------------------------------------------------------------------
  // Formatting Helpers
  // ---------------------------------------------------------------------------

  function fmtShort(n, upper = true) {
    const val = Number(n) || 0;
    const mUnit = 'M';
    const kUnit = upper ? 'K' : 'k';
    if (val >= 999950) {
      const s = (val / 1e6).toFixed(val >= 10e6 ? 1 : 2).replace(/\.?0+$/, '');
      return `${s}${mUnit}`;
    }
    if (val >= 999.5) {
      const s = (val / 1e3).toFixed(val >= 100e3 ? 0 : 1).replace(/\.0$/, '');
      return s === '1000' ? `1${mUnit}` : `${s}${kUnit}`;
    }
    return String(Math.round(val));
  }

  function fmtLimit(n) {
    const val = Number(n) || 0;
    if (val >= 999950 && val <= 1100000) return '1M';
    if (val >= 1950000 && val <= 2150000) return '2M';
    return fmtShort(val, true);
  }

  function fmtExact(n) {
    return (Number(n) || 0).toLocaleString('en-US');
  }

  function getDesiredCid() {
    if (state.followMode === 'auto') return 'auto';
    if (state.topCid && state.topCid !== 'auto') return state.topCid;
    return extractConversationIdFromUrl(location.href);
  }

  window.addEventListener('message', (ev) => {
    if (ev.origin !== TOP_ORIGIN) return;
    if (ev.data && ev.data.type === 'AGY_WEB_HUD_CID') {
      const next = typeof ev.data.cid === 'string' && ev.data.cid ? ev.data.cid : 'auto';
      if (next !== state.topCid) {
        state.topCid = next;
        syncConversationId(false);
      }
    }
  });

  function requestTopCid() {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'AGY_WEB_HUD_REQ_CID' }, TOP_ORIGIN);
      }
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // Safe DOM + SVG Helpers (zero innerHTML for Google Trusted Types CSP)
  // ---------------------------------------------------------------------------

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function createCoinStackIcon(size = 14) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.style.flexShrink = '0';

    const make = (tag, attrs) => {
      const n = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      svg.appendChild(n);
    };
    const stroke = 'currentColor';
    make('ellipse', { cx: '8', cy: '4', rx: '5.5', ry: '2.1', stroke, 'stroke-width': '1.3' });
    make('path', { d: 'M2.5 4v4c0 1.16 2.46 2.1 5.5 2.1s5.5-.94 5.5-2.1V4', stroke, 'stroke-width': '1.3' });
    make('path', { d: 'M2.5 8v4c0 1.16 2.46 2.1 5.5 2.1s5.5-.94 5.5-2.1V8', stroke, 'stroke-width': '1.3' });
    return svg;
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM Inline Bar + Dual Popover Cards
  // ---------------------------------------------------------------------------

  const host = document.createElement('div');
  host.id = 'agy-web-hud-host';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial;
      display: block;
      width: 100%;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    .mono {
      font-family: ui-monospace, SFMono-Regular, "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace;
      font-variant-numeric: tabular-nums;
    }
    .line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 4px 10px;
      padding: 4px 8px 2px;
      font-size: 11.5px;
      line-height: 1.4;
      color: #9ca3af;
      user-select: none;
    }
    .line.inside {
      padding: 5px 12px 6px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }
    .left {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px 6px;
      min-width: 0;
    }
    .right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      margin-left: auto;
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #64748b;
    }
    .dot.live { background: #34d399; box-shadow: 0 0 5px rgba(52, 211, 153, 0.65); }
    .dot.warn { background: #fbbf24; }
    .dot.off  { background: #f87171; }
    .trigger {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 6px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.14s ease, color 0.14s ease;
    }
    .trigger:hover, .trigger.active {
      background: rgba(255, 255, 255, 0.07);
      color: #f3f4f6;
    }
    .sep {
      color: rgba(156, 163, 175, 0.3);
      font-size: 11px;
    }
    .tok-total { color: #e5e7eb; font-weight: 600; }
    .tok-hit { color: #34d399; font-weight: 600; font-size: 11px; }
    .ttl { font-size: 11px; font-weight: 600; }
    .ttl.fresh { color: #34d399; }
    .ttl.soon  { color: #fbbf24; }
    .ttl.exp   { color: #6b7280; font-weight: 500; }
    .ctx-pct { color: #e5e7eb; font-weight: 600; }
    .ctx-ratio { color: #9ca3af; font-size: 11px; }
    .c-dim { color: #6b7280; }
    .c-warn { color: #fde68a; }
    .c-err { color: #fca5a5; }

    /* Multi-segment stacked context bar (shared by inline mini bar & popover card) */
    .seg-bar {
      display: inline-flex;
      align-items: stretch;
      gap: 1.5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.11);
      overflow: hidden;
      vertical-align: middle;
    }
    .seg-bar.mini {
      width: 60px;
      height: 5px;
    }
    .seg-bar.full {
      width: 100%;
      height: 6px;
      gap: 2px;
      margin: 10px 0 12px;
    }
    .seg-fill {
      display: block;
      height: 100%;
      border-radius: 999px;
      transition: width 0.25s ease;
      flex-shrink: 0;
    }
    .seg-sys  { background: #9ca3af; }
    .seg-tool { background: #a78bfa; }
    .seg-msg  { background: #3b82f6; }
    .seg-out  { background: #34d399; }

    .mode-btn {
      all: unset;
      cursor: pointer;
      font-size: 10px;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 4px;
      color: #9ca3af;
      background: rgba(255, 255, 255, 0.07);
      transition: background 0.12s, color 0.12s;
    }
    .mode-btn:hover {
      background: rgba(255, 255, 255, 0.16);
      color: #f9fafb;
    }

    /* ===== Popover Cards (matching clean dark IDE style) ===== */
    .popover {
      position: fixed;
      z-index: 2147483647;
      width: 324px;
      max-width: calc(100vw - 16px);
      padding: 14px 16px;
      border-radius: 12px;
      background: #1d1f24;
      border: 1px solid rgba(255, 255, 255, 0.09);
      box-shadow: 0 12px 34px rgba(0, 0, 0, 0.56), 0 0 0 1px rgba(0, 0, 0, 0.35);
      color: #e5e7eb;
      font-size: 13px;
      line-height: 1.4;
      user-select: none;
      opacity: 0;
      transform: translateY(4px);
      pointer-events: none;
      transition: opacity 0.14s ease, transform 0.14s ease;
    }
    .popover.open {
      opacity: 1;
      transform: translateY(0);
      pointer-events: auto;
    }
    .pop-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .pop-title {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-weight: 600;
      font-size: 13.5px;
      color: #f3f4f6;
    }
    .pop-title-muted {
      color: #9ca3af;
      font-weight: 500;
      font-size: 13.5px;
    }
    .pop-title-strong {
      color: #f9fafb;
      font-weight: 700;
      margin-left: 5px;
    }
    .pop-head-val {
      font-weight: 700;
      font-size: 13.5px;
      color: #f9fafb;
      white-space: nowrap;
    }
    .pop-divider {
      height: 1px;
      background: rgba(255, 255, 255, 0.08);
      margin: 10px 0;
    }
    .pop-rows {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .pop-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 13px;
    }
    .pop-k {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: #9ca3af;
    }
    .pop-v {
      color: #e5e7eb;
      font-weight: 500;
      white-space: nowrap;
    }
    .swatch {
      width: 9px;
      height: 9px;
      border-radius: 2.5px;
      flex-shrink: 0;
      display: inline-block;
    }
    .pop-foot {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid rgba(255, 255, 255, 0.07);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 11px;
      color: #6b7280;
      white-space: nowrap;
    }
    .hidden { display: none !important; }
  `;

  // --- Inline Bar ---
  const line = el('div', 'line');
  const left = el('div', 'left');
  const right = el('div', 'right');

  const dot = el('span', 'dot');
  const noticeEl = el('span', 'hidden');

  // Trigger 1: Token Usage summary + 5m cache TTL countdown
  const tokTrigger = el('div', 'trigger');
  const tokIcon = createCoinStackIcon(13);
  const tokTotalEl = el('span', 'tok-total mono', '-- tok');
  const tokHitEl = el('span', 'tok-hit mono', '');
  const tokTtlEl = el('span', 'ttl exp mono', '');
  tokTrigger.append(tokIcon, tokTotalEl, tokHitEl, tokTtlEl);

  const sep1 = el('span', 'sep', '|');

  // Trigger 2: Context Usage summary + mini multi-segment bar
  const ctxTrigger = el('div', 'trigger');
  const ctxLabelEl = el('span', '', '上下文');
  const ctxPctInline = el('span', 'ctx-pct mono', '0%');
  const miniBar = el('span', 'seg-bar mini');
  const miniSys = el('span', 'seg-fill seg-sys');
  const miniTool = el('span', 'seg-fill seg-tool');
  const miniMsg = el('span', 'seg-fill seg-msg');
  const miniOut = el('span', 'seg-fill seg-out');
  miniBar.append(miniSys, miniTool, miniMsg, miniOut);
  const ctxRatioInline = el('span', 'ctx-ratio mono', '--');
  ctxTrigger.append(ctxLabelEl, ctxPctInline, miniBar, ctxRatioInline);

  left.append(dot, noticeEl, tokTrigger, sep1, ctxTrigger);

  const stepEl = el('span', 'c-dim mono', '');
  const modeBtn = el('button', 'mode-btn mono', state.followMode === 'url' ? 'URL' : 'AUTO');
  modeBtn.title = '切换追踪：URL（跟随当前网页对话） / AUTO（本地最新活跃对话）';
  right.append(stepEl, modeBtn);
  line.append(left, right);

  // --- Popover Card 1: Token 用量 ---
  const tokPop = el('div', 'popover');
  const tokPopHead = el('div', 'pop-head');
  const tokPopTitle = el('div', 'pop-title');
  tokPopTitle.append(createCoinStackIcon(16), el('span', '', 'Token 用量'));
  const tokPopTotal = el('div', 'pop-head-val mono', '0 tok');
  tokPopHead.append(tokPopTitle, tokPopTotal);

  const tokPopRows = el('div', 'pop-rows');
  function makeKvRow(label, swatchCls) {
    const row = el('div', 'pop-row');
    const k = el('span', 'pop-k');
    if (swatchCls) k.appendChild(el('span', `swatch ${swatchCls}`));
    k.appendChild(el('span', '', label));
    const v = el('span', 'pop-v mono', '--');
    row.append(k, v);
    return { row, v };
  }

  const rHit = makeKvRow('缓存命中');
  const rTtl = makeKvRow('缓存倒计时');
  const rUncached = makeKvRow('未缓存输入');
  const rCacheRead = makeKvRow('缓存读取');
  const rOutput = makeKvRow('输出');
  tokPopRows.append(rHit.row, rTtl.row, rUncached.row, rCacheRead.row, rOutput.row);

  const tokPopFoot = el('div', 'pop-foot mono');
  const tokPopFootL = el('span', '', '最近一步');
  const tokPopFootR = el('span', '', '--');
  tokPopFoot.append(tokPopFootL, tokPopFootR);

  tokPop.append(tokPopHead, el('div', 'pop-divider'), tokPopRows, tokPopFoot);

  // --- Popover Card 2: 上下文已用 ---
  const ctxPop = el('div', 'popover');
  const ctxPopHead = el('div', 'pop-head');
  const ctxPopTitle = el('div', 'pop-title-muted');
  const ctxPopPct = el('span', 'pop-title-strong mono', '0%');
  ctxPopTitle.append(el('span', '', '上下文已用'), ctxPopPct);
  const ctxPopRatio = el('div', 'pop-head-val mono', '~0 / 1M');
  ctxPopHead.append(ctxPopTitle, ctxPopRatio);

  const fullBar = el('div', 'seg-bar full');
  const fullSys = el('span', 'seg-fill seg-sys');
  const fullTool = el('span', 'seg-fill seg-tool');
  const fullMsg = el('span', 'seg-fill seg-msg');
  const fullOut = el('span', 'seg-fill seg-out');
  fullBar.append(fullSys, fullTool, fullMsg, fullOut);

  const ctxPopRows = el('div', 'pop-rows');
  const rSys = makeKvRow('系统提示词', 'seg-sys');
  const rToolDefs = makeKvRow('工具定义', 'seg-tool');
  const rMsgs = makeKvRow('对话消息', 'seg-msg');
  const rToolRes = makeKvRow('工具输出', 'seg-out');
  ctxPopRows.append(rSys.row, rToolDefs.row, rMsgs.row, rToolRes.row);

  ctxPop.append(ctxPopHead, fullBar, ctxPopRows);

  shadow.append(style, line, tokPop, ctxPop);

  // ---------------------------------------------------------------------------
  // Popover Interaction (hover + click pin + viewport-safe positioning)
  // ---------------------------------------------------------------------------

  function clearHideTimer() {
    if (state.hideTimer) {
      clearTimeout(state.hideTimer);
      state.hideTimer = 0;
    }
  }

  function positionPopover(cardEl, triggerEl) {
    const tr = triggerEl.getBoundingClientRect();
    const vw = window.innerWidth || 800;
    const vh = window.innerHeight || 600;
    const cardW = Math.min(324, vw - 16);
    const leftPx = Math.min(Math.max(8, tr.left), Math.max(8, vw - cardW - 8));
    const bottomPx = Math.max(12, vh - tr.top + 8);
    cardEl.style.left = `${Math.round(leftPx)}px`;
    cardEl.style.bottom = `${Math.round(bottomPx)}px`;
    cardEl.style.top = 'auto';
  }

  function showPopover(which) {
    clearHideTimer();
    state.activeCard = which;
    const showTok = which === 'tok';
    const showCtx = which === 'ctx';

    tokTrigger.classList.toggle('active', showTok);
    ctxTrigger.classList.toggle('active', showCtx);

    if (showTok) positionPopover(tokPop, tokTrigger);
    if (showCtx) positionPopover(ctxPop, ctxTrigger);

    tokPop.classList.toggle('open', showTok);
    ctxPop.classList.toggle('open', showCtx);
  }

  function hideAllPopovers(force = false) {
    clearHideTimer();
    if (!force && state.pinnedCard) {
      showPopover(state.pinnedCard);
      return;
    }
    state.activeCard = null;
    state.pinnedCard = null;
    tokTrigger.classList.remove('active');
    ctxTrigger.classList.remove('active');
    tokPop.classList.remove('open');
    ctxPop.classList.remove('open');
  }

  function scheduleHide() {
    clearHideTimer();
    if (state.pinnedCard) return;
    state.hideTimer = setTimeout(() => hideAllPopovers(false), 140);
  }

  function bindPopoverTrigger(which, triggerEl, popEl) {
    triggerEl.addEventListener('mouseenter', () => {
      if (!state.lastPayload || state.lastPayload.status !== 'ok') return;
      showPopover(which);
    });
    triggerEl.addEventListener('mouseleave', scheduleHide);
    popEl.addEventListener('mouseenter', clearHideTimer);
    popEl.addEventListener('mouseleave', scheduleHide);

    triggerEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!state.lastPayload || state.lastPayload.status !== 'ok') return;
      if (state.pinnedCard === which) {
        hideAllPopovers(true);
      } else {
        state.pinnedCard = which;
        showPopover(which);
      }
    });
  }

  bindPopoverTrigger('tok', tokTrigger, tokPop);
  bindPopoverTrigger('ctx', ctxTrigger, ctxPop);

  document.addEventListener('click', (e) => {
    if (!state.pinnedCard && !state.activeCard) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (path.includes(host)) return;
    hideAllPopovers(true);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (state.pinnedCard || state.activeCard)) {
      hideAllPopovers(true);
    }
  });

  modeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    state.followMode = state.followMode === 'url' ? 'auto' : 'url';
    modeBtn.textContent = state.followMode === 'url' ? 'URL' : 'AUTO';
    GM_setValue(STORE_FOLLOW, state.followMode);
    syncConversationId(true);
  });

  // ---------------------------------------------------------------------------
  // Composer Card Discovery (runs inside real UI iframe, zero floating overlay)
  // ---------------------------------------------------------------------------

  const INPUT_SELECTOR =
    'textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]';
  const MODEL_BTN_RE = /claude|gemini|gpt|sonnet|opus|haiku|flash|pro\b|hydrogen|neon|carbon|argon/i;
  const HINT_RE = /ask|anything|mention|message|prompt|actions/i;

  function deepQueryAll(selector) {
    const out = [];
    const stack = [document];
    let roots = 0;
    while (stack.length && roots++ < 300) {
      const r = stack.pop();
      try {
        for (const n of r.querySelectorAll(selector)) {
          if (n !== host && !host.contains(n)) out.push(n);
        }
        for (const e of r.querySelectorAll('*')) {
          if (e.shadowRoot && e !== host) stack.push(e.shadowRoot);
        }
      } catch {}
    }
    return out;
  }

  function isVisible(node, rect) {
    if (rect.width < 1 || rect.height < 1) return false;
    const cs = getComputedStyle(node);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) !== 0;
  }

  function findComposerInput() {
    if (!document.body) return null;
    const vh = window.innerHeight || 800;
    let best = null;
    let bestScore = -Infinity;

    for (const node of deepQueryAll(INPUT_SELECTOR)) {
      const rect = node.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 14 || rect.height > vh * 0.65) continue;
      if (rect.bottom < vh * 0.25 || rect.top > vh) continue;
      if (!isVisible(node, rect)) continue;

      let score = rect.bottom * 2 + Math.min(rect.width, 900) * 0.3;
      const hint =
        (node.getAttribute('placeholder') || '') +
        ' ' +
        (node.getAttribute('aria-label') || '') +
        ' ' +
        (node.getAttribute('data-placeholder') || '') +
        ' ' +
        (node.textContent || '').slice(0, 80);
      if (HINT_RE.test(hint)) score += 5000;
      if (node === document.activeElement || node.contains(document.activeElement)) score += 800;

      let anc = node.parentElement;
      for (let i = 0; i < 7 && anc; i++, anc = anc.parentElement) {
        const btns = anc.querySelectorAll('button, [role="button"], [role="combobox"]');
        let hit = false;
        for (const b of btns) {
          if (MODEL_BTN_RE.test(b.textContent || '')) { hit = true; break; }
        }
        if (hit) { score += 4000; break; }
      }

      if (score > bestScore) {
        bestScore = score;
        best = node;
      }
    }
    return best;
  }

  function hasVisualBox(cs) {
    const br = parseFloat(cs.borderTopLeftRadius) || 0;
    const bw =
      (parseFloat(cs.borderTopWidth) || 0) +
      (parseFloat(cs.borderBottomWidth) || 0) +
      (parseFloat(cs.borderLeftWidth) || 0);
    const hasBg =
      cs.backgroundColor &&
      cs.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
      cs.backgroundColor !== 'transparent';
    const hasShadow = cs.boxShadow && cs.boxShadow !== 'none';
    return br >= 6 || bw > 0 || hasBg || hasShadow;
  }

  function findComposerCard(inputEl) {
    const vh = window.innerHeight || 800;
    let cur = inputEl.parentElement;
    let bestCard = null;
    let bestWithModelBtn = null;

    for (let depth = 0; depth < 9 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
      const rect = cur.getBoundingClientRect();
      if (rect.height > Math.min(520, vh * 0.65)) break;

      const btns = cur.querySelectorAll('button, [role="button"], [role="combobox"]');
      let hasModelBtn = false;
      for (const b of btns) {
        if (MODEL_BTN_RE.test(b.textContent || '')) { hasModelBtn = true; break; }
      }

      const cs = getComputedStyle(cur);
      if (hasModelBtn && hasVisualBox(cs)) {
        if (!bestWithModelBtn) bestWithModelBtn = cur;
      } else if (btns.length >= 1 && hasVisualBox(cs)) {
        bestCard = cur;
      } else if (!bestCard && btns.length >= 2) {
        bestCard = cur;
      }
      cur = cur.parentElement;
    }

    return bestWithModelBtn || bestCard;
  }

  function applyInlineAlignment(card, inside) {
    if (inside) {
      line.className = 'line inside';
      host.style.cssText = 'display:block;width:100%;flex:0 0 auto;position:static;';
      return;
    }
    line.className = 'line';
    const cardCs = getComputedStyle(card);
    const maxW = cardCs.maxWidth && cardCs.maxWidth !== 'none' ? cardCs.maxWidth : '';
    const mLeft = cardCs.marginLeft === 'auto' || cardCs.marginLeft !== '0px' ? 'auto' : '0px';
    const mRight = cardCs.marginRight === 'auto' || cardCs.marginRight !== '0px' ? 'auto' : '0px';
    host.style.cssText =
      `display:block;width:100%;flex:0 0 auto;position:static;` +
      (maxW ? `max-width:${maxW};` : '') +
      `margin-left:${mLeft};margin-right:${mRight};margin-top:2px;`;
  }

  function detachWhenNoComposer() {
    state.mountMode = 'none';
    state.anchorCard = null;
    hideAllPopovers(true);
    if (host.isConnected) host.remove();
    scheduleMountCheck(900);
  }

  function ensureMountedUnderComposer() {
    if (!document.body) return;

    if (
      state.anchorCard &&
      state.anchorCard.isConnected &&
      host.isConnected &&
      ((state.mountMode === 'inline-after' && state.anchorCard.nextElementSibling === host) ||
        (state.mountMode === 'inline-inside' && host.parentElement === state.anchorCard))
    ) {
      return;
    }

    const inputEl = findComposerInput();
    if (!inputEl) {
      detachWhenNoComposer();
      return;
    }

    const card = findComposerCard(inputEl);
    if (!card) {
      detachWhenNoComposer();
      return;
    }

    const parent = card.parentElement;
    const parentCs = parent ? getComputedStyle(parent) : null;
    const parentIsHorizontal =
      !parent ||
      (parentCs.display.includes('flex') && !parentCs.flexDirection.startsWith('column')) ||
      parentCs.display.includes('grid');

    if (parentIsHorizontal) {
      state.mountMode = 'inline-inside';
      state.anchorCard = card;
      applyInlineAlignment(card, true);
      card.appendChild(host);
    } else {
      state.mountMode = 'inline-after';
      state.anchorCard = card;
      applyInlineAlignment(card, false);
      card.insertAdjacentElement('afterend', host);
    }
  }

  let mountTimer = 0;
  function scheduleMountCheck(delay = 250) {
    if (mountTimer) return;
    mountTimer = setTimeout(() => {
      mountTimer = 0;
      ensureMountedUnderComposer();
    }, delay);
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function setMetricsVisible(show) {
    tokTrigger.classList.toggle('hidden', !show);
    sep1.classList.toggle('hidden', !show);
    ctxTrigger.classList.toggle('hidden', !show);
    noticeEl.classList.toggle('hidden', show);
    if (!show) hideAllPopovers(true);
  }

  function setBarSegment(node, tokens, limit, minPx) {
    if (!tokens || tokens <= 0 || !limit) {
      node.style.display = 'none';
      node.style.width = '0%';
      return;
    }
    const pct = Math.min(100, (tokens / limit) * 100);
    node.style.display = 'block';
    node.style.width = `max(${minPx}px, ${pct.toFixed(2)}%)`;
  }

  function updateCacheCountdown() {
    if (!state.lastPayload || state.lastPayload.status !== 'ok' || !state.lastActivityMs) {
      tokTtlEl.textContent = '';
      rTtl.v.textContent = '--';
      rTtl.v.className = 'pop-v mono';
      return;
    }
    const elapsed = Math.max(0, Date.now() - state.lastActivityMs);
    const remainMs = CACHE_TTL_MS - elapsed;
    if (remainMs <= 0) {
      tokTtlEl.textContent = '⏱已过期';
      tokTtlEl.className = 'ttl exp mono';
      tokTtlEl.title = '距上次模型响应已超 5 分钟，Prompt Cache 可能已过期；上下文较大时建议 /compact 或新开对话';
      rTtl.v.textContent = '可能已过期';
      rTtl.v.className = 'pop-v mono ttl exp';
      return;
    }
    const totalSec = Math.ceil(remainMs / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = String(totalSec % 60).padStart(2, '0');
    const timeStr = `${mins}:${secs}`;
    const level = totalSec <= 60 ? 'soon' : 'fresh';
    tokTtlEl.textContent = `⏱${timeStr}`;
    tokTtlEl.className = `ttl ${level} mono`;
    tokTtlEl.title = `Prompt Cache 预计剩余有效期 ${timeStr}（按 5 分钟 TTL 估算）`;
    rTtl.v.textContent = `${timeStr}（5m TTL）`;
    rTtl.v.className = `pop-v mono ttl ${level}`;
  }

  function renderOffline(errText) {
    state.transport = 'offline';
    state.lastActivityMs = 0;
    dot.className = 'dot off';
    dot.title = '离线';
    setMetricsVisible(false);
    noticeEl.className = 'c-err';
    noticeEl.textContent = errText || `HUD 离线 · 请先启动 start-hud.bat (127.0.0.1:${SERVER_PORT})`;
    stepEl.textContent = '';
  }

  function renderPayload(data) {
    state.lastPayload = data;
    const connLabel = state.transport === 'ws' ? 'WebSocket 实时' : state.transport === 'lp' ? 'Long-Poll 实时' : '连接中';

    if (!data || data.status === 'not_found_locally' || data.status === 'empty') {
      dot.className = 'dot warn';
      dot.title = connLabel;
      setMetricsVisible(false);
      noticeEl.className = 'c-warn';
      noticeEl.textContent =
        (data && data.message) ||
        (data && data.status === 'empty'
          ? '等待首个模型响应...'
          : '当前会话无本地日志（可点右侧 URL 切至 AUTO）');
      stepEl.textContent = '';
      return;
    }

    setMetricsVisible(true);
    dot.className = 'dot live';
    const modelName = data.modelDisplay || data.model || 'Unknown';
    dot.title = `${connLabel} · ${modelName}${data.title ? '\n' + data.title : ''}\nCID: ${data.cid}`;

    const ctx = data.context || { tokens: 0, limit: 1048576, percent: 0 };
    const sess = data.session || {};
    const step = data.lastStep || {};
    const bd = ctx.breakdown || {
      systemPrompt: Math.round((ctx.tokens || 0) * 0.2),
      toolDefs: Math.round((ctx.tokens || 0) * 0.12),
      messages: Math.round((ctx.tokens || 0) * 0.68),
      toolResults: 0,
    };

    const totalTok = Number(sess.totalTokens) || (sess.inputTokens || 0) + (sess.cacheReadTokens || 0) + (sess.outputTokens || 0);
    const hitRounded = Math.round(Number(sess.cacheHitRate) || 0);
    const ctxPctDisplay = ctx.percent >= 10 || ctx.percent === 0 ? `${Math.round(ctx.percent)}%` : `${ctx.percent.toFixed(1)}%`;
    const limitStr = fmtLimit(ctx.limit);
    const ctxUsedStr = fmtShort(ctx.tokens, true);

    // Inline summary bar
    tokTotalEl.textContent = `${fmtShort(totalTok, true)} tok`;
    tokHitEl.textContent = `${hitRounded}% 缓存`;

    ctxPctInline.textContent = ctxPctDisplay;
    ctxRatioInline.textContent = `~${ctxUsedStr} / ${limitStr}`;

    setBarSegment(miniSys, bd.systemPrompt, ctx.limit, 2);
    setBarSegment(miniTool, bd.toolDefs, ctx.limit, 2);
    setBarSegment(miniMsg, bd.messages, ctx.limit, 2);
    setBarSegment(miniOut, bd.toolResults, ctx.limit, 2);

    stepEl.textContent = `#${data.lastStepIndex || 0}`;

    // Popover Card 1: Token 用量
    const stepTs = Date.parse(step.createdAt || '') || Date.parse(data.updatedAt || '') || Number(data.mtimeMs) || 0;
    state.lastActivityMs = stepTs;
    updateCacheCountdown();

    tokPopTotal.textContent = `${fmtExact(totalTok)} tok`;
    rHit.v.textContent = `${hitRounded}%`;
    rUncached.v.textContent = `${fmtExact(sess.inputTokens)} tok`;
    rCacheRead.v.textContent = `${fmtExact(sess.cacheReadTokens)} tok`;
    rOutput.v.textContent = `${fmtExact(sess.outputTokens)} tok`;
    tokPopFootL.textContent = `最近一步 (#${step.stepIndex || data.lastStepIndex || 0})`;
    tokPopFootR.textContent = `+${fmtShort(step.inputTokens, true)} 入 · ${fmtShort(step.cacheReadTokens, true)} 缓 · ${fmtShort(step.outputTokens, true)} 出`;

    // Popover Card 2: 上下文已用
    ctxPopPct.textContent = ctxPctDisplay;
    ctxPopRatio.textContent = `~${ctxUsedStr} / ${limitStr}`;

    setBarSegment(fullSys, bd.systemPrompt, ctx.limit, 4);
    setBarSegment(fullTool, bd.toolDefs, ctx.limit, 4);
    setBarSegment(fullMsg, bd.messages, ctx.limit, 4);
    setBarSegment(fullOut, bd.toolResults, ctx.limit, 4);

    rSys.v.textContent = `~${fmtShort(bd.systemPrompt, true)}`;
    rToolDefs.v.textContent = `~${fmtShort(bd.toolDefs, true)}`;
    rMsgs.v.textContent = `~${fmtShort(bd.messages, true)}`;
    if (bd.toolResults > 0) {
      rToolRes.row.classList.remove('hidden');
      rToolRes.v.textContent = `~${fmtShort(bd.toolResults, true)}`;
    } else {
      rToolRes.row.classList.add('hidden');
    }
  }

  // ---------------------------------------------------------------------------
  // Transport: WebSocket + GM_xmlhttpRequest Long-Polling Fallback
  // ---------------------------------------------------------------------------

  function stopLongPoll() {
    if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
    if (state.pollReq && typeof state.pollReq.abort === 'function') {
      try { state.pollReq.abort(); } catch {}
    }
    state.pollReq = null;
  }

  function startLongPoll() {
    stopLongPoll();
    const cidAtStart = state.currentCid;
    const revParam = encodeURIComponent(state.lastRev || '');
    const url = `${HTTP_BASE}/api/poll?cid=${encodeURIComponent(cidAtStart)}&rev=${revParam}&timeout=18000`;

    state.pollReq = GM_xmlhttpRequest({
      method: 'GET',
      url,
      timeout: 24000,
      onload(resp) {
        state.pollReq = null;
        if (cidAtStart !== state.currentCid) { startLongPoll(); return; }
        if (resp.status >= 200 && resp.status < 300) {
          try {
            const data = JSON.parse(resp.responseText);
            state.transport = 'lp';
            state.lastRev = data.rev || '';
            renderPayload(data);
            state.pollTimer = setTimeout(startLongPoll, 120);
            return;
          } catch {}
        }
        renderOffline();
        state.pollTimer = setTimeout(startLongPoll, 3000);
      },
      onerror() {
        state.pollReq = null;
        if (cidAtStart !== state.currentCid) { startLongPoll(); return; }
        renderOffline();
        state.pollTimer = setTimeout(startLongPoll, 3000);
      },
      ontimeout() {
        state.pollReq = null;
        state.pollTimer = setTimeout(startLongPoll, 250);
      },
    });
  }

  function connectWebSocket() {
    if (state.wsBlocked) { startLongPoll(); return; }
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }

    let ws;
    try {
      ws = new WebSocket(`${WS_BASE}?cid=${encodeURIComponent(state.currentCid)}`);
    } catch {
      state.wsBlocked = true;
      startLongPoll();
      return;
    }

    state.ws = ws;
    let opened = false;
    const openGuard = setTimeout(() => {
      if (!opened) {
        try { ws.close(); } catch {}
        state.wsBlocked = true;
        startLongPoll();
      }
    }, 1800);

    ws.addEventListener('open', () => {
      opened = true;
      clearTimeout(openGuard);
      state.transport = 'ws';
    });

    ws.addEventListener('message', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        state.transport = 'ws';
        state.lastRev = data.rev || '';
        renderPayload(data);
      } catch {}
    });

    ws.addEventListener('error', () => {
      if (!opened) {
        clearTimeout(openGuard);
        state.wsBlocked = true;
        try { ws.close(); } catch {}
        startLongPoll();
      }
    });

    ws.addEventListener('close', () => {
      clearTimeout(openGuard);
      if (state.ws === ws) state.ws = null;
      if (state.wsBlocked) return;
      if (!opened) {
        state.wsBlocked = true;
        startLongPoll();
        return;
      }
      renderOffline();
      state.reconnectTimer = setTimeout(connectWebSocket, 2500);
    });
  }

  function syncConversationId(force = false) {
    const nextCid = getDesiredCid();
    if (!force && nextCid === state.currentCid) return;
    state.currentCid = nextCid;
    state.lastRev = '';
    scheduleMountCheck(150);

    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      try {
        state.ws.send(JSON.stringify({ type: 'subscribe', cid: nextCid }));
        return;
      } catch {}
    }

    if (state.wsBlocked) startLongPoll();
    else if (!state.ws) connectWebSocket();
  }

  const origPushState = history.pushState;
  history.pushState = function (...args) {
    const ret = origPushState.apply(this, args);
    syncConversationId(false);
    return ret;
  };
  const origReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    const ret = origReplaceState.apply(this, args);
    syncConversationId(false);
    return ret;
  };
  window.addEventListener('popstate', () => syncConversationId(false));
  window.addEventListener('hashchange', () => syncConversationId(false));
  setInterval(() => {
    requestTopCid();
    syncConversationId(false);
  }, 1500);
  setInterval(updateCacheCountdown, 1000);

  function boot() {
    if (!document.body) {
      setTimeout(boot, 150);
      return;
    }
    requestTopCid();
    ensureMountedUnderComposer();

    const mo = new MutationObserver(() => {
      if (!host.isConnected) {
        scheduleMountCheck(250);
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });

    window.addEventListener('resize', () => {
      scheduleMountCheck(200);
      if (state.activeCard === 'tok') positionPopover(tokPop, tokTrigger);
      if (state.activeCard === 'ctx') positionPopover(ctxPop, ctxTrigger);
    });
    setTimeout(ensureMountedUnderComposer, 800);
    setTimeout(ensureMountedUnderComposer, 2000);
  }

  boot();
  state.currentCid = getDesiredCid();
  connectWebSocket();
})();
