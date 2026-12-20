'use strict';

/**
 * agy-web-hud — Zero-dependency local token usage daemon for agy CLI + Remote Control Web.
 *
 * Reads real-time per-step token usage from:
 *   %USERPROFILE%\.gemini\antigravity-cli\brain\<conversation-id>\.system_generated\logs\transcript.jsonl
 *
 * Exposes on 127.0.0.1:17891 (override with AGY_WEB_HUD_PORT):
 *   - ws://127.0.0.1:17891/ws?cid=<uuid|auto>         (RFC 6455 WebSocket push)
 *   - GET /api/usage?cid=<uuid|auto>                  (JSON snapshot)
 *   - GET /api/poll?cid=<uuid|auto>&rev=<n>&timeout=n (HTTP long-poll for CSP-bypass via GM_xmlhttpRequest)
 *   - GET /api/recent                                 (Recently updated conversations)
 *   - GET /health                                     (Health check)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const HOST = '127.0.0.1';
const PORT = Number(process.env.AGY_WEB_HUD_PORT || 17891);
const POLL_INTERVAL_MS = 700;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveDataDir() {
  if (process.env.AGY_DATA_DIR && fs.existsSync(process.env.AGY_DATA_DIR)) {
    return process.env.AGY_DATA_DIR;
  }
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'antigravity-cli') : null,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'antigravity-cli') : null,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'brain'))) return dir;
  }
  return candidates[0];
}

const DATA_DIR = resolveDataDir();
const BRAIN_DIR = path.join(DATA_DIR, 'brain');
const ANNOTATIONS_DIR = path.join(DATA_DIR, 'annotations');

function inferContextLimit(modelId, observedTokens = 0) {
  const m = String(modelId || '').toLowerCase();
  let limit = 1_048_576;
  if (!m) {
    limit = 1_048_576;
  } else if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) {
    limit = m.includes('1m') || /sonnet-5|opus-5|sonnet-4\.6|opus-4\.6/.test(m) ? 1_000_000 : 200_000;
  } else if (m.includes('gpt-5') || m.includes('o3') || m.includes('o4')) {
    limit = 400_000;
  } else if (m.includes('gpt')) {
    limit = 128_000;
  }
  if (observedTokens > limit) {
    return observedTokens > 1_000_000 ? 2_000_000 : 1_000_000;
  }
  return limit;
}

function formatModelDisplay(modelId) {
  if (!modelId) return 'Unknown';
  const m = String(modelId).trim();
  const geminiTiered = /^gemini-([\d.]+)-([a-z]+)(?:-tiered)?-(xhigh|high|medium|low|thinking)$/i.exec(m);
  if (geminiTiered) {
    const [, ver, codename, tier] = geminiTiered;
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    const tierLabel = tier.toLowerCase() === 'xhigh' ? 'XHigh' : cap(tier);
    return `Gemini ${ver} ${cap(codename)} (${tierLabel})`;
  }
  return m;
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function readConversationTitle(cid) {
  try {
    const p = path.join(ANNOTATIONS_DIR, `${cid}.pbtxt`);
    if (!fs.existsSync(p)) return '';
    const text = fs.readFileSync(p, 'utf8');
    const match = /title:"((?:[^"\\]|\\.)*)"/.exec(text);
    if (!match) return '';
    return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  } catch {
    return '';
  }
}

/**
 * Per-conversation incremental transcript parser cache.
 * Reads only newly appended bytes on subsequent updates.
 */
const convCache = new Map();

function estimateTextTokens(str) {
  if (!str || typeof str !== 'string') return 0;
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) cjk++;
  }
  const ascii = str.length - cjk;
  return Math.round(ascii / 3.8 + cjk * 0.7);
}

function createEmptyConvState(cid, filePath) {
  return {
    cid,
    filePath,
    offset: 0,
    leftover: '',
    mtimeMs: 0,
    size: 0,
    rev: 0,
    title: '',
    model: '',
    modelDisplay: '',
    plannerSteps: 0,
    lastStepIndex: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalOutputTokens: 0,
    firstStepContext: 0,
    firstUserEstTokens: 0,
    estMessageTokens: 0,
    estToolTokens: 0,
    lastStep: null,
    updatedAt: null,
  };
}

function transcriptPathFor(cid) {
  return path.join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
}

function parseLineIntoState(state, rawLine) {
  const line = rawLine.trim();
  if (!line) return false;

  const isPlanner =
    line.includes('"PLANNER_RESPONSE"') ||
    line.includes('"input_tokens"') ||
    line.includes('"output_tokens"') ||
    line.includes('"cache_read_tokens"') ||
    line.includes('"cache_read_input_tokens"');

  const isUser = !isPlanner && line.includes('"USER_INPUT"');
  const isToolOrSys =
    !isPlanner &&
    !isUser &&
    (line.includes('"GENERIC"') || line.includes('"SYSTEM_MESSAGE"') || line.includes('"ERROR_MESSAGE"'));

  if (!isPlanner && !isUser && !isToolOrSys) return false;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return false;
  }

  if (typeof obj.step_index === 'number' && obj.step_index > state.lastStepIndex) {
    state.lastStepIndex = obj.step_index;
  }

  const mediaWeight = Array.isArray(obj.media) ? obj.media.length * 320 : 0;

  if (obj.type === 'USER_INPUT') {
    const t = estimateTextTokens(obj.content) + mediaWeight;
    state.estMessageTokens += t;
    if (obj.step_index === 0 && state.firstUserEstTokens === 0) {
      state.firstUserEstTokens = t;
    }
    return false;
  }

  if (obj.type === 'GENERIC' || obj.type === 'SYSTEM_MESSAGE' || obj.type === 'ERROR_MESSAGE') {
    const t = estimateTextTokens(obj.content) + mediaWeight;
    state.estToolTokens += t;
    if (obj.step_index === 0 && state.firstUserEstTokens === 0) {
      state.firstUserEstTokens = t;
    }
    return false;
  }

  const hasUsage =
    obj.type === 'PLANNER_RESPONSE' ||
    'input_tokens' in obj ||
    'output_tokens' in obj ||
    'cache_read_tokens' in obj ||
    'cache_read_input_tokens' in obj;

  if (!hasUsage) return false;

  if (obj.content) {
    state.estMessageTokens += estimateTextTokens(obj.content);
  }
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
    state.estToolTokens += estimateTextTokens(JSON.stringify(obj.tool_calls));
  }

  const inputTokens = toNonNegInt(obj.input_tokens);
  const cacheReadTokens = toNonNegInt(
    obj.cache_read_tokens !== undefined ? obj.cache_read_tokens : obj.cache_read_input_tokens
  );
  const cacheCreationTokens = toNonNegInt(
    obj.cache_creation_tokens !== undefined ? obj.cache_creation_tokens : obj.cache_creation_input_tokens
  );
  const outputTokens = toNonNegInt(obj.output_tokens);

  // Ignore incomplete placeholder rows where all counters are 0 and status !== DONE
  if (
    inputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheCreationTokens === 0 &&
    outputTokens === 0 &&
    obj.status !== 'DONE'
  ) {
    return false;
  }

  state.plannerSteps += 1;
  state.totalInputTokens += inputTokens;
  state.totalCacheReadTokens += cacheReadTokens;
  state.totalCacheCreationTokens += cacheCreationTokens;
  state.totalOutputTokens += outputTokens;

  if (obj.model) {
    state.model = String(obj.model);
    state.modelDisplay = formatModelDisplay(state.model);
  }
  if (obj.created_at) {
    state.updatedAt = obj.created_at;
  }

  const stepPromptTotal = inputTokens + cacheReadTokens + cacheCreationTokens;
  if (state.firstStepContext === 0 && stepPromptTotal > 0) {
    state.firstStepContext = stepPromptTotal;
  }
  const stepCacheHitRate =
    stepPromptTotal > 0 ? Number(((cacheReadTokens / stepPromptTotal) * 100).toFixed(1)) : 0;

  state.lastStep = {
    stepIndex: typeof obj.step_index === 'number' ? obj.step_index : state.lastStepIndex,
    model: state.model,
    inputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    contextTokens: stepPromptTotal,
    cacheHitRate: stepCacheHitRate,
    createdAt: obj.created_at || null,
  };

  return true;
}

function refreshConversation(cid) {
  if (!cid || !UUID_RE.test(cid)) return null;
  const filePath = transcriptPathFor(cid);

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }

  let state = convCache.get(cid);
  // Reset if new or file shrank/replaced
  if (!state || stat.size < state.offset) {
    state = createEmptyConvState(cid, filePath);
    convCache.set(cid, state);
  }

  if (stat.size === state.offset && stat.mtimeMs === state.mtimeMs && state.rev > 0) {
    return state;
  }

  let changed = false;
  if (stat.size > state.offset) {
    const bytesToRead = stat.size - state.offset;
    const buf = Buffer.allocUnsafe(bytesToRead);
    const fd = fs.openSync(filePath, 'r');
    try {
      let totalRead = 0;
      while (totalRead < bytesToRead) {
        const n = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, state.offset + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      state.offset += totalRead;
      const chunk = state.leftover + buf.subarray(0, totalRead).toString('utf8');
      const lines = chunk.split('\n');
      state.leftover = lines.pop() || '';
      for (const line of lines) {
        if (parseLineIntoState(state, line)) {
          changed = true;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  const title = readConversationTitle(cid);
  if (title && title !== state.title) {
    state.title = title;
    changed = true;
  }

  state.mtimeMs = stat.mtimeMs;
  state.size = stat.size;
  if (changed || state.rev === 0) {
    state.rev += 1;
  }
  return state;
}

function findLatestConversationId() {
  let entries;
  try {
    entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
  } catch {
    return null;
  }

  let bestCid = null;
  let bestMtime = -1;

  for (const ent of entries) {
    if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
    const p = transcriptPathFor(ent.name);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        bestCid = ent.name;
      }
    } catch {
      // Directory without transcript.jsonl yet
    }
  }
  return bestCid;
}

function listRecentConversations(limit = 10) {
  let entries;
  try {
    entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
    const p = transcriptPathFor(ent.name);
    try {
      const st = fs.statSync(p);
      items.push({ cid: ent.name, mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
  }

  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, limit).map((item) => {
    const st = refreshConversation(item.cid);
    return {
      cid: item.cid,
      title: st?.title || '',
      model: st?.modelDisplay || st?.model || '',
      plannerSteps: st?.plannerSteps || 0,
      contextTokens: st?.lastStep?.contextTokens || 0,
      mtimeMs: item.mtimeMs,
    };
  });
}

function buildPayload(requestedCid) {
  const mode = requestedCid && requestedCid !== 'auto' ? 'pinned' : 'auto';
  const targetCid = mode === 'pinned' ? requestedCid : findLatestConversationId();

  if (!targetCid) {
    return {
      ok: true,
      status: 'empty',
      mode,
      requestedCid: requestedCid || 'auto',
      rev: 'empty',
      serverTime: Date.now(),
    };
  }

  const state = refreshConversation(targetCid);
  if (!state) {
    return {
      ok: true,
      status: 'not_found_locally',
      mode,
      requestedCid: targetCid,
      rev: `missing:${targetCid}`,
      message: '当前会话尚未写入本地日志（可能属于远端主机上的会话）',
      serverTime: Date.now(),
    };
  }

  const totalPromptTokens =
    state.totalInputTokens + state.totalCacheReadTokens + state.totalCacheCreationTokens;
  const cacheHitRate =
    totalPromptTokens > 0
      ? Number(((state.totalCacheReadTokens / totalPromptTokens) * 100).toFixed(1))
      : 0;

  const contextTokens = state.lastStep ? state.lastStep.contextTokens : 0;
  const contextLimit = inferContextLimit(state.model, contextTokens);
  const contextPercent =
    contextLimit > 0 ? Number(Math.min(100, (contextTokens / contextLimit) * 100).toFixed(1)) : 0;

  // Estimate context composition (scaled so all parts sum cleanly to contextTokens)
  const rawBase = Math.max(0, state.firstStepContext - state.firstUserEstTokens);
  const baseOverhead = Math.min(contextTokens, rawBase);
  const systemPromptEst = Math.round(baseOverhead * 0.6);
  const toolDefsEst = Math.max(0, baseOverhead - systemPromptEst);
  const dynamicCtx = Math.max(0, contextTokens - baseOverhead);
  const rawDynSum = state.estMessageTokens + state.estToolTokens;
  let messagesEst = 0;
  let toolResultsEst = 0;
  if (dynamicCtx > 0) {
    if (rawDynSum > 0) {
      messagesEst = Math.round(dynamicCtx * (state.estMessageTokens / rawDynSum));
      toolResultsEst = Math.max(0, dynamicCtx - messagesEst);
    } else {
      messagesEst = dynamicCtx;
    }
  }

  return {
    ok: true,
    status: 'ok',
    mode,
    cid: state.cid,
    title: state.title || '',
    rev: `${state.cid}:${state.rev}`,
    model: state.model || 'Unknown',
    modelDisplay: state.modelDisplay || state.model || 'Unknown',
    plannerSteps: state.plannerSteps,
    lastStepIndex: state.lastStepIndex,
    context: {
      tokens: contextTokens,
      limit: contextLimit,
      percent: contextPercent,
      breakdown: {
        systemPrompt: systemPromptEst,
        toolDefs: toolDefsEst,
        messages: messagesEst,
        toolResults: toolResultsEst,
      },
    },
    session: {
      inputTokens: state.totalInputTokens,
      cacheReadTokens: state.totalCacheReadTokens,
      cacheCreationTokens: state.totalCacheCreationTokens,
      promptTokens: totalPromptTokens,
      outputTokens: state.totalOutputTokens,
      totalTokens: totalPromptTokens + state.totalOutputTokens,
      cacheHitRate,
    },
    lastStep: state.lastStep || {
      stepIndex: 0,
      model: state.model || '',
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      contextTokens: 0,
      cacheHitRate: 0,
      createdAt: null,
    },
    updatedAt: state.updatedAt,
    mtimeMs: state.mtimeMs,
    serverTime: Date.now(),
  };
}

// ============================================================================
// Minimal RFC 6455 WebSocket implementation (zero external dependencies)
// ============================================================================

const wsClients = new Set();

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsText(client, obj) {
  if (!client.socket || client.socket.destroyed) return;
  try {
    const data = Buffer.from(JSON.stringify(obj), 'utf8');
    client.socket.write(encodeWsFrame(0x1, data));
  } catch {
    cleanupWsClient(client);
  }
}

function cleanupWsClient(client) {
  wsClients.delete(client);
  if (client.socket && !client.socket.destroyed) {
    try {
      client.socket.destroy();
    } catch {}
  }
}

function handleWsData(client, chunk) {
  client.buffer = Buffer.concat([client.buffer, chunk]);

  while (client.buffer.length >= 2) {
    const first = client.buffer[0];
    const second = client.buffer[1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let payloadLen = second & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (client.buffer.length < 4) return;
      payloadLen = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (client.buffer.length < 10) return;
      payloadLen = Number(client.buffer.readBigUInt64BE(2));
      offset = 10;
    }

    const maskLen = masked ? 4 : 0;
    if (client.buffer.length < offset + maskLen + payloadLen) return;

    const maskKey = masked ? client.buffer.subarray(offset, offset + 4) : null;
    offset += maskLen;
    const payload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
    client.buffer = client.buffer.subarray(offset + payloadLen);

    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i & 3];
      }
    }

    if (opcode === 0x8) {
      // Close frame
      try {
        client.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
      } catch {}
      cleanupWsClient(client);
      return;
    } else if (opcode === 0x9) {
      // Ping -> Pong
      try {
        client.socket.write(encodeWsFrame(0xa, payload));
      } catch {}
    } else if (opcode === 0x1) {
      // Text frame
      try {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg && msg.type === 'subscribe') {
          client.cid = normalizeCidParam(msg.cid);
          client.lastRev = '';
          pushToWsClient(client, true);
        }
      } catch {}
    }
  }
}

function pushToWsClient(client, force = false) {
  const payload = buildPayload(client.cid);
  if (force || payload.rev !== client.lastRev) {
    client.lastRev = payload.rev;
    sendWsText(client, payload);
  }
}

// ============================================================================
// HTTP Long-Poll Waiters (CSP-immune fallback via GM_xmlhttpRequest)
// ============================================================================

const pollWaiters = new Set();

function resolveWaiter(waiter, payload) {
  if (waiter.done) return;
  waiter.done = true;
  clearTimeout(waiter.timer);
  pollWaiters.delete(waiter);
  sendJson(waiter.res, 200, payload);
}

function checkAllSubscribers() {
  for (const client of wsClients) {
    pushToWsClient(client, false);
  }
  for (const waiter of [...pollWaiters]) {
    const payload = buildPayload(waiter.cid);
    if (payload.rev !== waiter.lastRev) {
      resolveWaiter(waiter, payload);
    }
  }
}

// ============================================================================
// HTTP Server
// ============================================================================

function normalizeCidParam(val) {
  if (!val || val === 'auto') return 'auto';
  const s = String(val).trim();
  return UUID_RE.test(s) ? s.toLowerCase() : 'auto';
}

function sendJson(res, statusCode, body) {
  if (res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
  });
  res.end(json);
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
    });
    res.end();
    return;
  }

  const parsed = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = parsed.pathname;

  if (pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'agy-web-hud',
      port: PORT,
      dataDir: DATA_DIR,
      brainExists: fs.existsSync(BRAIN_DIR),
      wsClients: wsClients.size,
      pollWaiters: pollWaiters.size,
      uptimeSec: Math.round(process.uptime()),
    });
    return;
  }

  if (pathname === '/api/recent') {
    const limit = Math.min(30, Math.max(1, Number(parsed.searchParams.get('limit') || 10)));
    sendJson(res, 200, { ok: true, conversations: listRecentConversations(limit) });
    return;
  }

  if (pathname === '/api/usage') {
    const cid = normalizeCidParam(parsed.searchParams.get('cid'));
    sendJson(res, 200, buildPayload(cid));
    return;
  }

  if (pathname === '/api/poll') {
    const cid = normalizeCidParam(parsed.searchParams.get('cid'));
    const lastRev = parsed.searchParams.get('rev') || '';
    const timeoutMs = Math.min(25000, Math.max(1000, Number(parsed.searchParams.get('timeout') || 18000)));

    const current = buildPayload(cid);
    if (!lastRev || current.rev !== lastRev) {
      sendJson(res, 200, current);
      return;
    }

    const waiter = {
      cid,
      lastRev,
      res,
      done: false,
      timer: null,
    };
    waiter.timer = setTimeout(() => {
      resolveWaiter(waiter, buildPayload(cid));
    }, timeoutMs);

    req.on('close', () => {
      if (!waiter.done) {
        waiter.done = true;
        clearTimeout(waiter.timer);
        pollWaiters.delete(waiter);
      }
    });

    pollWaiters.add(waiter);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not Found' });
});

server.on('upgrade', (req, socket) => {
  const parsed = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (parsed.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n')
  );

  const client = {
    socket,
    cid: normalizeCidParam(parsed.searchParams.get('cid')),
    lastRev: '',
    buffer: Buffer.alloc(0),
  };
  wsClients.add(client);

  socket.on('data', (chunk) => handleWsData(client, chunk));
  socket.on('close', () => cleanupWsClient(client));
  socket.on('error', () => cleanupWsClient(client));

  pushToWsClient(client, true);
});

const poller = setInterval(checkAllSubscribers, POLL_INTERVAL_MS);
poller.unref();

// Periodic WebSocket keepalive ping (every 25s)
const pinger = setInterval(() => {
  for (const client of wsClients) {
    if (client.socket && !client.socket.destroyed) {
      try {
        client.socket.write(encodeWsFrame(0x9, Buffer.from('ping')));
      } catch {
        cleanupWsClient(client);
      }
    }
  }
}, 25000);
pinger.unref();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[agy-web-hud] Port ${PORT} is already in use. Is agy-web-hud already running?`);
  } else {
    console.error(`[agy-web-hud] Server error:`, err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[agy-web-hud] Listening on http://${HOST}:${PORT} and ws://${HOST}:${PORT}/ws`);
  console.log(`[agy-web-hud] Watching transcripts under: ${BRAIN_DIR}`);
});
