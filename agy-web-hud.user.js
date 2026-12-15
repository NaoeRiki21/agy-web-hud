// ==UserScript==
// @name         agy-web-hud (Antigravity Remote Control Token HUD)
// @namespace    https://antigravity.google.com/
// @version      3.1.1
// @description  精简嵌入到 Antigravity Remote Control 输入框模型选择栏下方（类似 agy-hud），零遮挡实时显示 Input / Output / Cache / Context Token 用量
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
  // Remote Control renders the actual UI inside a cross-origin iframe
  // (https://antigravity.static.usercontent.goog/web/...).
  // The top frame renders ZERO UI; it only relays the URL conversation-id to
  // its child iframe via per-tab postMessage.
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
  // Mounts the inline agy-hud status line directly underneath the composer card.
  // ===========================================================================

  if (location.origin !== IFRAME_ORIGIN) return;
  if (document.getElementById('agy-web-hud-host')) return;

  const SERVER_HOST = '127.0.0.1';
  const SERVER_PORT = 17891;
  const HTTP_BASE = `http://${SERVER_HOST}:${SERVER_PORT}`;
  const WS_BASE = `ws://${SERVER_HOST}:${SERVER_PORT}/ws`;
  const STORE_FOLLOW = 'agy_web_hud_mode_v1'; // 'url' | 'auto'

  const state = {
    followMode: GM_getValue(STORE_FOLLOW, 'url') === 'auto' ? 'auto' : 'url',
    topCid: 'auto',
    currentCid: 'auto',
    transport: 'init', // 'ws' | 'lp' | 'offline' | 'init'
    wsBlocked: false,
    ws: null,
    pollReq: null,
    pollTimer: null,
    reconnectTimer: null,
    lastRev: '',
    lastPayload: null,
    mountMode: 'none', // 'inline-after' | 'inline-inside' | 'none'
    anchorCard: null,
  };

  // ---------------------------------------------------------------------------
  // Formatting Helpers
  // ---------------------------------------------------------------------------

  function fmtTokens(n) {
    const val = Number(n) || 0;
    if (val >= 999950) {
      const s = (val / 1e6).toFixed(val >= 10e6 ? 1 : 2).replace(/\.?0+$/, '');
      return `${s}M`;
    }
    if (val >= 999.5) {
      const s = (val / 1e3).toFixed(val >= 100e3 ? 0 : 1).replace(/\.0$/, '');
      return s === '1000' ? '1M' : `${s}k`;
    }
    return String(Math.round(val));
  }

  function fmtExact(n) {
    return (Number(n) || 0).toLocaleString('en-US');
  }

  function getDesiredCid() {
    if (state.followMode === 'auto') return 'auto';
    if (state.topCid && state.topCid !== 'auto') return state.topCid;
    return extractConversationIdFromUrl(location.href);
  }

  // Receive per-tab conversation-id from top frame (antigravity.google.com)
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
  // Shadow DOM Inline Statusline (agy-hud style, zero innerHTML)
  // ---------------------------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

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
      font-family: ui-monospace, SFMono-Regular, "Cascadia Code", "JetBrains Mono", Menlo, Consolas, "PingFang SC", "Microsoft YaHei", monospace;
    }
    * { box-sizing: border-box; }
    .line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 3px 10px;
      padding: 4px 10px 2px;
      font-size: 11px;
      line-height: 1.4;
      font-variant-numeric: tabular-nums;
      color: #94a3b8;
      user-select: none;
    }
    .line.inside {
      padding: 4px 12px 6px;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
    }
    .left {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 3px 7px;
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
    .seg {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .sep {
      color: rgba(148, 163, 184, 0.35);
      user-select: none;
    }
    .c-in { color: #60a5fa; font-weight: 600; }
    .c-out { color: #c084fc; font-weight: 600; }
    .c-cache { color: #34d399; font-weight: 600; }
    .c-ctx { color: #cbd5e1; font-weight: 600; }
    .c-dim { color: #64748b; }
    .c-warn { color: #fde68a; }
    .c-err { color: #fca5a5; }
    .bar-bg {
      width: 56px;
      height: 5px;
      border-radius: 3px;
      background: rgba(148, 163, 184, 0.2);
      overflow: hidden;
      display: inline-flex;
      align-items: stretch;
      vertical-align: middle;
    }
    .bar-fill {
      display: block;
      height: 100%;
      width: 0%;
      border-radius: 3px;
      background: #34d399;
      transition: width 0.25s ease, background-color 0.25s ease;
    }
    .bar-fill.warn { background: #fbbf24; }
    .bar-fill.crit { background: #f87171; }
    .mode-btn {
      all: unset;
      cursor: pointer;
      font-size: 10px;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 4px;
      color: #94a3b8;
      background: rgba(148, 163, 184, 0.12);
      transition: background 0.12s, color 0.12s;
    }
    .mode-btn:hover {
      background: rgba(148, 163, 184, 0.26);
      color: #f1f5f9;
    }
    .hidden { display: none !important; }
  `;

  const line = el('div', 'line');
  const left = el('div', 'left');
  const right = el('div', 'right');

  const dot = el('span', 'dot');
  const noticeEl = el('span', 'hidden');

  const tokSeg = el('span', 'seg');
  const inPart = el('span', '');
  inPart.append(el('span', 'c-dim', 'In '), el('span', 'c-in', '--'));
  const outPart = el('span', '');
  outPart.append(el('span', 'c-dim', ' · Out '), el('span', 'c-out', '--'));
  const cachePart = el('span', '');
  cachePart.append(el('span', 'c-dim', ' · Cache '), el('span', 'c-cache', '--'));
  tokSeg.append(inPart, outPart, cachePart);

  const sep1 = el('span', 'sep', '|');

  const ctxSeg = el('span', 'seg');
  const ctxText = el('span', 'c-ctx', '--');
  const barBg = el('span', 'bar-bg');
  const barFill = el('span', 'bar-fill');
  barBg.appendChild(barFill);
  const ctxPct = el('span', '', '0%');
  ctxSeg.append(el('span', 'c-dim', 'CTX'), ctxText, barBg, ctxPct);

  left.append(dot, noticeEl, tokSeg, sep1, ctxSeg);

  const stepEl = el('span', 'c-dim', '');
  const modeBtn = el('button', 'mode-btn', state.followMode === 'url' ? 'URL' : 'AUTO');
  modeBtn.title = '切换追踪：URL（跟随当前网页对话） / AUTO（本地最新活跃对话）';
  right.append(stepEl, modeBtn);

  line.append(left, right);
  shadow.append(style, line);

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

      // Strong signal: model selector button sits inside the same composer card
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
      // Stop climbing if container spans most of the viewport height (chat pane / page shell)
      if (rect.height > Math.min(520, vh * 0.65)) break;

      const btns = cur.querySelectorAll('button, [role="button"], [role="combobox"]');
      let hasModelBtn = false;
      for (const b of btns) {
        if (MODEL_BTN_RE.test(b.textContent || '')) { hasModelBtn = true; break; }
      }

      const cs = getComputedStyle(cur);
      if (hasModelBtn && hasVisualBox(cs)) {
        // Keep the tightest bordered/rounded box that wraps BOTH input and model selector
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
    tokSeg.classList.toggle('hidden', !show);
    sep1.classList.toggle('hidden', !show);
    ctxSeg.classList.toggle('hidden', !show);
    noticeEl.classList.toggle('hidden', show);
  }

  function renderOffline(errText) {
    state.transport = 'offline';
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
    dot.title = `${connLabel} · 上次响应模型: ${modelName}${data.title ? '\n' + data.title : ''}\nCID: ${data.cid}`;

    const ctx = data.context || { tokens: 0, limit: 1048576, percent: 0 };
    const sess = data.session || {};
    const step = data.lastStep || {};

    inPart.lastChild.textContent = fmtTokens(sess.inputTokens);
    inPart.title = `累计新增输入(未缓存): ${fmtExact(sess.inputTokens)}\n累计总输入(含缓存): ${fmtExact(sess.promptTokens)}`;

    outPart.lastChild.textContent = fmtTokens(sess.outputTokens);
    outPart.title = `累计输出: ${fmtExact(sess.outputTokens)} tokens\n总调用次数: ${data.plannerSteps || 0}`;

    cachePart.lastChild.textContent = `${fmtTokens(sess.cacheReadTokens)} (${sess.cacheHitRate || 0}%)`;
    cachePart.title = `累计缓存命中读取: ${fmtExact(sess.cacheReadTokens)} tokens\n平均缓存命中率: ${sess.cacheHitRate || 0}%`;

    ctxText.textContent = `${fmtTokens(ctx.tokens)}/${fmtTokens(ctx.limit)}`;
    ctxPct.textContent = `${ctx.percent}%`;
    ctxSeg.title = `当前上下文精确值: ${fmtExact(ctx.tokens)} / ${fmtExact(ctx.limit)} tokens`;

    const pct = Math.min(100, Math.max(0, ctx.percent || 0));
    barFill.style.width = pct > 0 ? `max(2px, ${pct}%)` : '0%';
    barFill.className = pct >= 85 ? 'bar-fill crit' : pct >= 60 ? 'bar-fill warn' : 'bar-fill';

    stepEl.textContent = `#${data.lastStepIndex || 0}`;
    stepEl.title =
      `最近一步 (Step #${step.stepIndex || 0})\n` +
      `新增输入: ${fmtExact(step.inputTokens)}\n` +
      `缓存读取: ${fmtExact(step.cacheReadTokens)}\n` +
      `输出: ${fmtExact(step.outputTokens)}\n` +
      `本步命中率: ${step.cacheHitRate || 0}%`;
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

  // Hook SPA navigation inside the iframe as well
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

  // Boot & observe SPA re-renders inside the UI iframe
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

    window.addEventListener('resize', () => scheduleMountCheck(200));
    setTimeout(ensureMountedUnderComposer, 800);
    setTimeout(ensureMountedUnderComposer, 2000);
  }

  boot();
  state.currentCid = getDesiredCid();
  connectWebSocket();
})();
