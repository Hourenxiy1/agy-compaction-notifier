#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const COLD_IDLE_SECONDS = 300;
const MID_TURN_DELTA_TOKENS = 15000;
const MID_TURN_DELTA_PCT = 3;
const FAST_SCAN_MARKERS = [
  '"CHECKPOINT"',
  '"USER_INPUT"',
  '"PLANNER_RESPONSE"',
  '"model"',
  '"usage"',
  '"prompt_tokens"',
  '"input_tokens"',
  '"image"',
  '"media"',
];

function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    const onData = (chunk) => {
      data += chunk;
    };
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", done);
      process.stdin.off("error", done);
      try {
        process.stdin.pause();
        process.stdin.unref?.();
      } catch {}
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    process.stdin.resume();
  });
}

function toNonNegNum(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function firstPosOrNonNeg(...vals) {
  let zeroCandidate = null;
  for (const v of vals) {
    const n = toNonNegNum(v);
    if (n === null) continue;
    if (n > 0) return n;
    if (zeroCandidate === null) zeroCandidate = n;
  }
  return zeroCandidate;
}

function extractMaxTokenLimit(step) {
  if (!step || typeof step !== "object") return null;
  const candidates = [
    step.max_token_limit,
    step.maxTokenLimit,
    step.model_config?.max_token_limit,
    step.model_config?.maxTokenLimit,
    step.modelConfig?.max_token_limit,
    step.modelConfig?.maxTokenLimit,
    step.metadata?.maxTokenLimit,
    step.metadata?.max_token_limit,
    step.config?.maxTokenLimit,
    step.config?.max_token_limit,
  ];
  for (const c of candidates) {
    const n = toNonNegNum(c);
    if (n !== null && n >= 1024) return Math.round(n);
  }
  return null;
}

function extractContextTokens(step) {
  if (!step || typeof step !== "object") return 0;
  const usage =
    (step.usage && typeof step.usage === "object" ? step.usage : null) ||
    (step.usageMetadata && typeof step.usageMetadata === "object" ? step.usageMetadata : null) ||
    (step.usage_metadata && typeof step.usage_metadata === "object" ? step.usage_metadata : null) ||
    {};

  const hasAnthropicCacheFields =
    toNonNegNum(step.cache_read_input_tokens) !== null ||
    toNonNegNum(usage.cache_read_input_tokens) !== null ||
    toNonNegNum(step.cache_creation_input_tokens) !== null ||
    toNonNegNum(usage.cache_creation_input_tokens) !== null ||
    (usage.cache_creation !== null && typeof usage.cache_creation === "object");

  const hasInclusiveGatewayCacheDetails =
    !hasAnthropicCacheFields &&
    ((usage.input_tokens_details !== null &&
      typeof usage.input_tokens_details === "object" &&
      toNonNegNum(usage.input_tokens_details.cached_tokens) !== null) ||
      (usage.prompt_tokens_details !== null &&
        typeof usage.prompt_tokens_details === "object" &&
        toNonNegNum(usage.prompt_tokens_details.cached_tokens) !== null) ||
      toNonNegNum(usage.cachedContentTokenCount) !== null ||
      toNonNegNum(usage.cached_content_token_count) !== null ||
      toNonNegNum(usage.prompt_cache_hit_tokens) !== null);

  const cacheReadTokens =
    firstPosOrNonNeg(
      step.cache_read_tokens,
      step.cache_read_input_tokens,
      usage.cache_read_tokens,
      usage.cache_read_input_tokens,
      usage.cachedContentTokenCount,
      usage.cached_content_token_count,
      usage.prompt_tokens_details?.cached_tokens,
      usage.input_tokens_details?.cached_tokens,
      usage.prompt_cache_hit_tokens
    ) ?? 0;

  const cacheCreation1hTokens =
    firstPosOrNonNeg(
      step.cache_creation_1h_tokens,
      usage.cache_creation?.ephemeral_1h_input_tokens
    ) ?? 0;
  const cacheCreation5mTokens =
    firstPosOrNonNeg(usage.cache_creation?.ephemeral_5m_input_tokens) ?? 0;
  const rawCacheCreate = firstPosOrNonNeg(
    step.cache_creation_tokens,
    step.cache_creation_input_tokens,
    usage.cache_creation_tokens,
    usage.cache_creation_input_tokens
  );
  const cacheCreationTokens =
    rawCacheCreate !== null ? rawCacheCreate : cacheCreation5mTokens + cacheCreation1hTokens;

  const disjointIn = hasInclusiveGatewayCacheDetails
    ? firstPosOrNonNeg(step.input_tokens)
    : firstPosOrNonNeg(step.input_tokens, usage.input_tokens);
  const inclusivePrompt = firstPosOrNonNeg(
    step.prompt_tokens,
    step.promptTokenCount,
    usage.prompt_tokens,
    hasInclusiveGatewayCacheDetails ? usage.input_tokens : null,
    usage.promptTokenCount,
    usage.prompt_token_count
  );

  let inputTokens = 0;
  if (disjointIn !== null && (disjointIn > 0 || inclusivePrompt === null)) {
    inputTokens = disjointIn;
  } else if (inclusivePrompt !== null) {
    inputTokens = Math.max(0, inclusivePrompt - cacheReadTokens - cacheCreationTokens);
  }

  return inputTokens + cacheReadTokens + cacheCreationTokens;
}

function entryHasMedia(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (Array.isArray(entry.images) && entry.images.length > 0) return true;
  if (Array.isArray(entry.media) && entry.media.length > 0) return true;
  if (Array.isArray(entry.attachments) && entry.attachments.length > 0) return true;
  if (Array.isArray(entry.parts)) {
    for (const p of entry.parts) {
      if (p && (p.inlineData || p.inline_data || p.image_url || p.type === "image")) return true;
    }
  }
  if (Array.isArray(entry.content)) {
    for (const c of entry.content) {
      if (c && (c.type === "image" || c.type === "image_url" || c.inlineData || c.inline_data)) {
        return true;
      }
    }
  }
  return false;
}

function parseTimestampMs(entry) {
  const ts = entry?.created_at || entry?.createdAt || entry?.timestamp || "";
  if (typeof ts !== "string" || !ts.trim()) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function inferModelMaxTokens(modelName) {
  const m = String(modelName || "").trim().toLowerCase();
  if (!m) return null;
  if (m.includes("gemini-4")) return 512000;
  if (m.includes("gemini-3") || m.includes("gemini-2.5")) return 1000000;
  if (m.includes("claude-")) return 200000;
  return null;
}

function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return [Number(val), i];
    }
    shift += 7n;
  }
  return [Number(val), i];
}

function parsePbMap(buf) {
  const fields = new Map();
  let i = 0;
  while (i < buf.length) {
    try {
      const [tag, nextI] = readVarint(buf, i);
      i = nextI;
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 0) break;
      if (!fields.has(fn)) fields.set(fn, []);
      if (wt === 0) {
        const [val, nI] = readVarint(buf, i);
        i = nI;
        fields.get(fn).push(val);
      } else if (wt === 2) {
        const [len, nI] = readVarint(buf, i);
        i = nI;
        if (len < 0 || i + len > buf.length) break;
        fields.get(fn).push(buf.subarray(i, i + len));
        i += len;
      } else if (wt === 5) {
        i += 4;
      } else if (wt === 1) {
        i += 8;
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return fields;
}

function resolveConversationDbPath(conversationId, transcriptPath) {
  const safeConvId = String(conversationId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!safeConvId) return "";
  const candidates = [];
  if (transcriptPath && typeof transcriptPath === "string") {
    const m = /^(.*[/\\]\.gemini[/\\]antigravity)(?:[/\\]|$)/i.exec(transcriptPath);
    if (m) {
      candidates.push(path.join(m[1], "conversations", `${safeConvId}.db`));
    }
  }
  candidates.push(path.join(os.homedir(), ".gemini", "antigravity", "conversations", `${safeConvId}.db`));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "";
}

async function readConversationDbTelemetry(conversationId, transcriptPath) {
  const dbPath = resolveConversationDbPath(conversationId, transcriptPath);
  if (!dbPath) return null;
  let db = null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 10").all();
    let latestUsage = null;
    let maxContextTokens = null;
    let ttftSec = null;

    for (const row of rows) {
      const top = parsePbMap(Buffer.from(row.data || []));
      if (!top.has(1)) continue;
      const m1 = parsePbMap(top.get(1)[0]);

      if (latestUsage === null && m1.has(4)) {
        const usage = parsePbMap(m1.get(4)[0]);
        const uncachedIn = usage.has(2) ? usage.get(2)[0] : 0;
        const cachedIn = usage.has(5) ? usage.get(5)[0] : 0;
        const contextTokens = uncachedIn + cachedIn;
        if (contextTokens > 0) {
          latestUsage = {
            contextTokens,
            cachedIn,
            uncachedIn,
            cacheHitPct: Math.round((cachedIn / contextTokens) * 100),
          };
        }
      }

      if (maxContextTokens === null && m1.has(9)) {
        const m9 = parsePbMap(m1.get(9)[0]);
        const m10 = m9.has(10) ? parsePbMap(m9.get(10)[0]) : null;
        const cand = m10?.get(4)?.[0];
        if (Number.isFinite(cand) && cand >= 1024) {
          maxContextTokens = Math.round(cand);
        }
      }

      if (ttftSec === null && m1.has(11)) {
        const d11 = parsePbMap(m1.get(11)[0]);
        const sec = (d11.get(1)?.[0] || 0) + (d11.get(2)?.[0] || 0) / 1e9;
        if (Number.isFinite(sec) && sec > 0) {
          ttftSec = sec;
        }
      }

      if (latestUsage && maxContextTokens !== null && ttftSec !== null) break;
    }

    if (!latestUsage && maxContextTokens === null && ttftSec === null) {
      return null;
    }

    return {
      contextTokens: latestUsage?.contextTokens ?? 0,
      cachedIn: latestUsage?.cachedIn ?? 0,
      uncachedIn: latestUsage?.uncachedIn ?? 0,
      cacheHitPct: latestUsage?.cacheHitPct ?? null,
      maxContextTokens,
      ttftSec,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function scanTranscript(transcriptPath) {
  const content = fs.readFileSync(transcriptPath, "utf8");
  const lines = content.split(/\r?\n/);

  let ckptCount = 0;
  let lastUserKey = "";
  let latestContextTokens = 0;
  let latestMaxTokenLimit = null;
  let latestModel = "";
  let latestPlannerMs = null;
  let hasMedia = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let maybeRelevant = false;
    for (let m = 0; m < FAST_SCAN_MARKERS.length; m++) {
      if (line.includes(FAST_SCAN_MARKERS[m])) {
        maybeRelevant = true;
        break;
      }
    }
    if (!maybeRelevant) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (entry.type === "CHECKPOINT") {
      ckptCount++;
      continue;
    }

    if (entry.type === "USER_INPUT") {
      const stepStr = entry.step_index !== undefined && entry.step_index !== null ? String(entry.step_index) : "";
      const tsStr = entry.created_at !== undefined && entry.created_at !== null ? String(entry.created_at) : "";
      lastUserKey = `${i + 1}|${stepStr}|${tsStr}`;
      if (!hasMedia && entryHasMedia(entry)) hasMedia = true;
      continue;
    }

    if (!hasMedia && entryHasMedia(entry)) {
      hasMedia = true;
    }

    if (typeof entry.model === "string" && entry.model.trim()) {
      latestModel = entry.model.trim();
    }

    const stepTokens = extractContextTokens(entry);
    const stepMaxLimit = extractMaxTokenLimit(entry);
    if (stepMaxLimit !== null) {
      latestMaxTokenLimit = stepMaxLimit;
    }
    if (stepTokens > 0) {
      latestContextTokens = stepTokens;
    }
    if (entry.type === "PLANNER_RESPONSE" || stepTokens > 0) {
      const tsMs = parseTimestampMs(entry);
      if (tsMs !== null) latestPlannerMs = tsMs;
    }
  }

  return {
    ckptCount,
    lastUserKey,
    latestContextTokens,
    latestMaxTokenLimit,
    latestModel,
    latestPlannerMs,
    hasMedia,
  };
}

function formatTokenCap(n) {
  if (n >= 1000000) {
    const m = n / 1000000;
    if (Math.abs(n - 1048576) < 1024 || Math.abs(m - Math.round(m)) < 0.06) {
      return `${Math.round(m)}M`;
    }
    return `${m.toFixed(1)}M`;
  }
  return `${Math.round(n / 1000)}k`;
}

function loadState(stateFile) {
  const def = {
    lastUserKey: "",
    ckptCount: 0,
    lastReportedTokens: 0,
    lastReportedMaxTokens: 0,
    lastReportedCold: false,
  };
  try {
    if (!fs.existsSync(stateFile)) return def;
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      lastUserKey: parsed?.lastUserKey !== undefined && parsed?.lastUserKey !== null ? String(parsed.lastUserKey) : "",
      ckptCount: Number.isFinite(Number(parsed?.ckptCount)) ? Number(parsed.ckptCount) : 0,
      lastReportedTokens: Number.isFinite(Number(parsed?.lastReportedTokens)) ? Number(parsed.lastReportedTokens) : 0,
      lastReportedMaxTokens: Number.isFinite(Number(parsed?.lastReportedMaxTokens))
        ? Number(parsed.lastReportedMaxTokens)
        : 0,
      lastReportedCold: Boolean(parsed?.lastReportedCold),
    };
  } catch {
    return def;
  }
}

function saveState(stateRoot, stateFile, state) {
  try {
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");
  } catch {}
}

function writeJsonOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
  const rawInput = await readStdin();
  if (!rawInput || !rawInput.trim()) {
    writeJsonOut({});
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    writeJsonOut({});
    return;
  }

  const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
  const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId.trim() : "";

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    writeJsonOut({});
    return;
  }

  let scan;
  try {
    scan = scanTranscript(transcriptPath);
  } catch {
    writeJsonOut({});
    return;
  }

  const localAppData = process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()
    ? process.env.LOCALAPPDATA.trim()
    : os.tmpdir();
  const stateRoot = path.join(localAppData, "antigravity-compaction-notifier");
  const safeId = conversationId ? conversationId.replace(/[^a-zA-Z0-9_-]/g, "_") : "unknown";
  const stateFile = path.join(stateRoot, `${safeId}.json`);
  const prev = loadState(stateFile);

  const isNewTurn = scan.lastUserKey !== prev.lastUserKey;
  const isNewCompaction = scan.ckptCount > prev.ckptCount;

  if (scan.ckptCount >= 1) {
    if (!isNewTurn && !isNewCompaction) {
      writeJsonOut({});
      return;
    }

    saveState(stateRoot, stateFile, {
      lastUserKey: scan.lastUserKey,
      ckptCount: scan.ckptCount,
      lastReportedTokens: prev.lastReportedTokens,
      lastReportedMaxTokens: prev.lastReportedMaxTokens,
      lastReportedCold: prev.lastReportedCold,
    });

    const banner =
      scan.ckptCount === 1
        ? "> ⚠️ **上下文已触发压缩（累计第 1 次）**：早期对话细节已被摘要压缩，当前仍可继续，或回复「热切」一键交接换窗。"
        : `> 🔴 **上下文已累计压缩 ${scan.ckptCount} 次**：信息损失可能进一步增加，建议回复「热切」一键交接换窗。`;

    const sysMsg = `[系统提醒：检测到当前对话已累计发生 ${scan.ckptCount} 次上下文压缩。请在本次回复的末尾另起一行原样附带如下提示（不要改动数字，也不要擅自拒绝回答或强制要求用户总结/切换对话，是否总结或开新对话完全由用户临场决定）：\n${banner}]`;

    writeJsonOut({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: sysMsg,
          },
        },
      ],
    });
    return;
  }

  // ckptCount === 0: Real-time context telemetry snapshot (independent of explicit-go-guard mode)
  const dbTelemetry = await readConversationDbTelemetry(conversationId, transcriptPath);
  const effectiveTokens = dbTelemetry?.contextTokens > 0 ? dbTelemetry.contextTokens : scan.latestContextTokens;
  if (!(effectiveTokens > 0)) {
    writeJsonOut({});
    return;
  }

  const effectiveMaxTokens =
    dbTelemetry?.maxContextTokens || scan.latestMaxTokenLimit || inferModelMaxTokens(scan.latestModel) || null;
  const ttftSec = dbTelemetry?.ttftSec ?? null;
  const cacheHitPct = dbTelemetry?.cacheHitPct ?? null;

  const idleSec = scan.latestPlannerMs !== null ? (Date.now() - scan.latestPlannerMs) / 1000 : 0;
  const isCold = scan.latestPlannerMs !== null && idleSec > COLD_IDLE_SECONDS;
  const hasReportedBefore = prev.lastReportedTokens > 0;
  const tokenDelta = Math.abs(effectiveTokens - prev.lastReportedTokens);
  const pct = effectiveMaxTokens ? (effectiveTokens / effectiveMaxTokens) * 100 : null;
  const prevPct =
    prev.lastReportedMaxTokens > 0 && prev.lastReportedTokens > 0
      ? (prev.lastReportedTokens / prev.lastReportedMaxTokens) * 100
      : null;
  const pctDelta = pct !== null && prevPct !== null ? Math.abs(pct - prevPct) : null;
  const capChanged = hasReportedBefore && (effectiveMaxTokens || 0) !== (prev.lastReportedMaxTokens || 0);
  const coldTransition = isCold && !prev.lastReportedCold;

  const shouldEmit =
    isNewTurn ||
    !hasReportedBefore ||
    tokenDelta >= MID_TURN_DELTA_TOKENS ||
    (pctDelta !== null && pctDelta >= MID_TURN_DELTA_PCT) ||
    capChanged ||
    coldTransition;

  if (!shouldEmit) {
    writeJsonOut({});
    return;
  }

  saveState(stateRoot, stateFile, {
    lastUserKey: scan.lastUserKey,
    ckptCount: 0,
    lastReportedTokens: effectiveTokens,
    lastReportedMaxTokens: effectiveMaxTokens || 0,
    lastReportedCold: isCold,
  });

  const tokenStr = effectiveTokens >= 1000 ? `${Math.round(effectiveTokens / 1000)}k` : `${effectiveTokens}`;
  const usageStr = effectiveMaxTokens
    ? `当前约 ${tokenStr} / ${formatTokenCap(effectiveMaxTokens)} tokens（${Math.round((effectiveTokens / effectiveMaxTokens) * 100)}%）`
    : `当前约 ${tokenStr} tokens（窗口上限未知）`;
  const ttftStr = ttftSec !== null ? `，最近 TTFT ${ttftSec.toFixed(1)}s` : "";
  const cacheStr = isCold
    ? "缓存已冷（距上轮超5分钟）"
    : cacheHitPct !== null
      ? `缓存热（上轮命中 ${cacheHitPct}%）`
      : "缓存热";
  const mediaStr = scan.hasMedia ? "，含图片/媒体" : "";
  const snapshotMsg = `[会话水位快照：${usageStr}，0 压缩${ttftStr}，${cacheStr}${mediaStr}；供方案定稿时综合评估开工窗口使用，无需在讨论中复述。]`;

  writeJsonOut({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: snapshotMsg,
        },
      },
    ],
  });
}

main().catch(() => {
  writeJsonOut({});
});
