#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency Antigravity conversation Token & Context Usage inspector.
 *
 * Usage:
 *   node inspect-usage.js                  # Current conversation ($ANTIGRAVITY_CONVERSATION_ID or latest)
 *   node inspect-usage.js <cid>            # Specific conversation UUID
 *   node inspect-usage.js --recent [N]     # Summary table of recent N conversations (default 5)
 *   node inspect-usage.js --json           # Raw JSON output
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_TTL_MS = 5 * 60 * 1000;

function resolveDataDir() {
  if (process.env.AGY_DATA_DIR && fs.existsSync(process.env.AGY_DATA_DIR)) {
    return process.env.AGY_DATA_DIR;
  }
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli'),
    process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'antigravity-cli') : null,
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

function toNonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function estimateTextTokens(str) {
  if (!str || typeof str !== 'string') return 0;
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) cjk++;
  }
  const ascii = str.length - cjk;
  return Math.round(ascii / 3.8 + cjk * 0.7);
}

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
  const g = /^gemini-(?:([\d.]+)-)?([a-z]+)(?:-tiered)?-(xhigh|high|medium|low|thinking)$/i.exec(m);
  if (g) {
    const [, ver, codename, tier] = g;
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    const tierLabel = tier.toLowerCase() === 'xhigh' ? 'XHigh' : cap(tier);
    return ver ? `Gemini ${ver} ${cap(codename)} (${tierLabel})` : `Gemini ${cap(codename)} (${tierLabel})`;
  }
  return m;
}

function fmtShort(n) {
  const val = Number(n) || 0;
  if (val >= 999950) {
    return `${(val / 1e6).toFixed(val >= 10e6 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  }
  if (val >= 999.5) {
    const s = (val / 1e3).toFixed(val >= 100e3 ? 0 : 1).replace(/\.0$/, '');
    return s === '1000' ? '1M' : `${s}K`;
  }
  return String(Math.round(val));
}

function fmtLimit(n) {
  if (n >= 999950 && n <= 1100000) return '1M';
  if (n >= 1950000 && n <= 2150000) return '2M';
  return fmtShort(n);
}

function fmtExact(n) {
  return (Number(n) || 0).toLocaleString('en-US');
}

function makeBar(pct, width = 16) {
  const clamped = Math.min(100, Math.max(0, pct));
  const filled = Math.round((clamped / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function readTitle(cid) {
  try {
    const p = path.join(ANNOTATIONS_DIR, `${cid}.pbtxt`);
    if (!fs.existsSync(p)) return '';
    const m = /title:"((?:[^"\\]|\\.)*)"/.exec(fs.readFileSync(p, 'utf8'));
    return m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '';
  } catch {
    return '';
  }
}

function transcriptPathFor(cid) {
  return path.join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
}

function findRecentCids(limit = 5) {
  if (!fs.existsSync(BRAIN_DIR)) return [];
  const entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
  const items = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
    const p = transcriptPathFor(ent.name);
    try {
      const st = fs.statSync(p);
      items.push({ cid: ent.name, mtimeMs: st.mtimeMs });
    } catch {}
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, limit);
}

function analyzeConversation(cid) {
  const filePath = transcriptPathFor(cid);
  if (!fs.existsSync(filePath)) return null;
  const st = fs.statSync(filePath);
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');

  let model = '';
  let plannerSteps = 0;
  let lastStepIndex = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheCreate = 0;
  let totalOutput = 0;
  let firstStepContext = 0;
  let firstUserEst = 0;
  let estMsg = 0;
  let estTool = 0;
  let lastStep = null;
  let prevModel = '';
  const bigMisses = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj.step_index === 'number' && obj.step_index > lastStepIndex) {
      lastStepIndex = obj.step_index;
    }

    const mediaWeight = Array.isArray(obj.media) ? obj.media.length * 320 : 0;
    if (obj.type === 'USER_INPUT') {
      const t = estimateTextTokens(obj.content) + mediaWeight;
      estMsg += t;
      if (obj.step_index === 0 && firstUserEst === 0) firstUserEst = t;
      continue;
    }
    if (obj.type === 'GENERIC' || obj.type === 'SYSTEM_MESSAGE' || obj.type === 'ERROR_MESSAGE') {
      const t = estimateTextTokens(obj.content) + mediaWeight;
      estTool += t;
      if (obj.step_index === 0 && firstUserEst === 0) firstUserEst = t;
      continue;
    }

    const hasUsage =
      obj.type === 'PLANNER_RESPONSE' ||
      'input_tokens' in obj ||
      'output_tokens' in obj ||
      'cache_read_tokens' in obj ||
      'cache_read_input_tokens' in obj;
    if (!hasUsage) continue;

    if (obj.content) estMsg += estimateTextTokens(obj.content);
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      estTool += estimateTextTokens(JSON.stringify(obj.tool_calls));
    }

    const inp = toNonNegInt(obj.input_tokens);
    const cr = toNonNegInt(obj.cache_read_tokens !== undefined ? obj.cache_read_tokens : obj.cache_read_input_tokens);
    const cc = toNonNegInt(obj.cache_creation_tokens !== undefined ? obj.cache_creation_tokens : obj.cache_creation_input_tokens);
    const out = toNonNegInt(obj.output_tokens);
    if (inp === 0 && cr === 0 && cc === 0 && out === 0 && obj.status !== 'DONE') continue;

    const curModel = obj.model ? String(obj.model) : model;
    const switchedModel = Boolean(prevModel && curModel && curModel !== prevModel);
    if (curModel) {
      model = curModel;
      prevModel = curModel;
    }

    plannerSteps += 1;
    totalInput += inp;
    totalCacheRead += cr;
    totalCacheCreate += cc;
    totalOutput += out;

    const stepCtx = inp + cr + cc;
    if (firstStepContext === 0 && stepCtx > 0) firstStepContext = stepCtx;

    if (plannerSteps > 1 && inp >= 50000 && cr === 0) {
      bigMisses.push({
        stepIndex: obj.step_index,
        inputTokens: inp,
        model: formatModelDisplay(curModel),
        switchedModel,
        createdAt: obj.created_at || null,
      });
    }

    lastStep = {
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : lastStepIndex,
      model: curModel,
      inputTokens: inp,
      cacheReadTokens: cr,
      cacheCreationTokens: cc,
      outputTokens: out,
      contextTokens: stepCtx,
      cacheHitRate: stepCtx > 0 ? Number(((cr / stepCtx) * 100).toFixed(1)) : 0,
      createdAt: obj.created_at || null,
    };
  }

  const promptTokens = totalInput + totalCacheRead + totalCacheCreate;
  const totalTokens = promptTokens + totalOutput;
  const cacheHitRate = promptTokens > 0 ? Number(((totalCacheRead / promptTokens) * 100).toFixed(1)) : 0;
  const ctxTokens = lastStep ? lastStep.contextTokens : 0;
  const ctxLimit = inferContextLimit(model, ctxTokens);
  const ctxPercent = ctxLimit > 0 ? Number(Math.min(100, (ctxTokens / ctxLimit) * 100).toFixed(1)) : 0;

  const baseOverhead = Math.min(ctxTokens, Math.max(0, firstStepContext - firstUserEst));
  const systemPrompt = Math.round(baseOverhead * 0.6);
  const toolDefs = Math.max(0, baseOverhead - systemPrompt);
  const dynamicCtx = Math.max(0, ctxTokens - baseOverhead);
  const rawDyn = estMsg + estTool;
  let messages = 0;
  let toolResults = 0;
  if (dynamicCtx > 0) {
    if (rawDyn > 0) {
      messages = Math.round(dynamicCtx * (estMsg / rawDyn));
      toolResults = Math.max(0, dynamicCtx - messages);
    } else {
      messages = dynamicCtx;
    }
  }

  const lastTs = Date.parse(lastStep?.createdAt || '') || st.mtimeMs;
  const elapsedMs = Math.max(0, Date.now() - lastTs);
  const remainMs = CACHE_TTL_MS - elapsedMs;

  return {
    cid,
    title: readTitle(cid),
    model: model || 'Unknown',
    modelDisplay: formatModelDisplay(model),
    plannerSteps,
    lastStepIndex,
    session: {
      totalTokens,
      promptTokens,
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      cacheCreationTokens: totalCacheCreate,
      outputTokens: totalOutput,
      cacheHitRate,
    },
    context: {
      tokens: ctxTokens,
      limit: ctxLimit,
      percent: ctxPercent,
      breakdown: { systemPrompt, toolDefs, messages, toolResults },
    },
    cacheTtl: {
      remainingSec: Math.max(0, Math.ceil(remainMs / 1000)),
      expired: remainMs <= 0,
      lastStepAt: lastStep?.createdAt || new Date(st.mtimeMs).toISOString(),
    },
    lastStep,
    bigMisses,
  };
}

function formatTtl(ttl) {
  if (ttl.expired) return '可能已过期（距上次响应已超 5 分钟）';
  const m = Math.floor(ttl.remainingSec / 60);
  const s = String(ttl.remainingSec % 60).padStart(2, '0');
  return `剩余约 ${m}:${s}（5 分钟 TTL）`;
}

function printMarkdownReport(r) {
  const s = r.session;
  const c = r.context;
  const b = c.breakdown;
  const ls = r.lastStep || { stepIndex: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, cacheHitRate: 0 };

  const out = [];
  out.push(`### Token 与上下文用量报告`);
  out.push(`- **会话**：${r.title ? `${r.title} (` : ''}\`${r.cid.slice(0, 8)}\`${r.title ? ')' : ''} · **模型**：\`${r.modelDisplay}\` · **步数**：\`#${r.lastStepIndex}\`（${r.plannerSteps} 次模型调用）`);
  out.push('');
  out.push(`#### 1. Token 累计用量（总计 **${fmtExact(s.totalTokens)} tok** / ${fmtShort(s.totalTokens)}）`);
  out.push('| 指标 | 数值 |');
  out.push('| --- | ---: |');
  out.push(`| 缓存命中率 | **${s.cacheHitRate}%** |`);
  out.push(`| 缓存状态 | ${formatTtl(r.cacheTtl)} |`);
  out.push(`| 未缓存输入 | ${fmtExact(s.inputTokens)} tok (${fmtShort(s.inputTokens)}) |`);
  out.push(`| 缓存读取 | ${fmtExact(s.cacheReadTokens)} tok (${fmtShort(s.cacheReadTokens)}) |`);
  if (s.cacheCreationTokens > 0) {
    out.push(`| 缓存写入 | ${fmtExact(s.cacheCreationTokens)} tok (${fmtShort(s.cacheCreationTokens)}) |`);
  }
  out.push(`| 输出 | ${fmtExact(s.outputTokens)} tok (${fmtShort(s.outputTokens)}) |`);
  out.push(`| 最近一步 (#${ls.stepIndex}) | +${fmtShort(ls.inputTokens)} 入 · ${fmtShort(ls.cacheReadTokens)} 缓 · ${fmtShort(ls.outputTokens)} 出（本步命中 ${ls.cacheHitRate}%） |`);
  out.push('');
  out.push(`#### 2. 上下文已用 **${c.percent}%**（~${fmtShort(c.tokens)} / ${fmtLimit(c.limit)}）`);
  out.push(`\`[${makeBar(c.percent)}]\` ${fmtExact(c.tokens)} / ${fmtExact(c.limit)} tok`);
  out.push('');
  out.push('| 构成（估算） | 约占 Token |');
  out.push('| --- | ---: |');
  out.push(`| 系统提示词 | ~${fmtShort(b.systemPrompt)} |`);
  out.push(`| 工具定义（含 MCP / Skills 索引） | ~${fmtShort(b.toolDefs)} |`);
  out.push(`| 对话消息 | ~${fmtShort(b.messages)} |`);
  if (b.toolResults > 0) {
    out.push(`| 工具输出 | ~${fmtShort(b.toolResults)} |`);
  }

  if (r.bigMisses.length > 0) {
    const missSum = r.bigMisses.reduce((acc, m) => acc + m.inputTokens, 0);
    const switchCount = r.bigMisses.filter((m) => m.switchedModel).length;
    out.push('');
    out.push(
      `> **缓存失效记录**：本会话共发生 **${r.bigMisses.length} 次**大额整段缓存未命中（累计多计 **${fmtShort(missSum)}** 未缓存输入${switchCount > 0 ? `，其中 ${switchCount} 次由切换模型触发` : ''}）。`
    );
  }

  if (c.percent >= 35) {
    out.push(`> **建议**：当前上下文已占 ${c.percent}%，阶段收尾时建议执行 \`/compact\` 或新开对话，避免后续缓存失效重算。`);
  }

  console.log(out.join('\n'));
}

function printRecentTable(limit) {
  const recent = findRecentCids(limit);
  if (recent.length === 0) {
    console.log('未在本地找到任何 transcript.jsonl 会话日志。');
    return;
  }
  const rows = recent.map((item) => analyzeConversation(item.cid)).filter(Boolean);
  console.log(`### 最近 ${rows.length} 个会话 Token 用量汇总\n`);
  console.log('| 会话 | 模型 | 总 Token | 未缓存入 | 缓存命中 | 上下文占用 | 步数 |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows) {
    const name = r.title ? `${r.title.slice(0, 22)} (\`${r.cid.slice(0, 6)}\`)` : `\`${r.cid.slice(0, 8)}\``;
    console.log(
      `| ${name} | ${r.modelDisplay} | ${fmtShort(r.session.totalTokens)} | ${fmtShort(r.session.inputTokens)} | ${r.session.cacheHitRate}% | ${fmtShort(r.context.tokens)} (${r.context.percent}%) | #${r.lastStepIndex} |`
    );
  }
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const recentIdx = args.indexOf('--recent');

  if (recentIdx !== -1) {
    const n = Math.min(20, Math.max(1, Number(args[recentIdx + 1]) || 5));
    if (asJson) {
      const list = findRecentCids(n).map((i) => analyzeConversation(i.cid)).filter(Boolean);
      console.log(JSON.stringify(list, null, 2));
    } else {
      printRecentTable(n);
    }
    return;
  }

  const explicitCid = args.find((a) => UUID_RE.test(a));
  const envCid = process.env.ANTIGRAVITY_CONVERSATION_ID && UUID_RE.test(process.env.ANTIGRAVITY_CONVERSATION_ID)
    ? process.env.ANTIGRAVITY_CONVERSATION_ID
    : null;
  const targetCid = explicitCid || envCid || (findRecentCids(1)[0] && findRecentCids(1)[0].cid);

  if (!targetCid) {
    console.log('未找到可用的会话日志（brain 目录下暂无 transcript.jsonl）。');
    process.exit(0);
  }

  const report = analyzeConversation(targetCid);
  if (!report) {
    console.log(`未找到会话 \`${targetCid}\` 的本地日志（可能尚未生成或位于远端主机）。`);
    process.exit(0);
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printMarkdownReport(report);
  }
}

main();
