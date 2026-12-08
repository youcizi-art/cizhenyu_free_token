/**
 * 每 (connectionId, modelId) 的 RPM/RPD/TPM/TPD 账本。
 * 硬门：超限不可选；软导向：headroom 参与排序。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir, ensureHome } from "./paths.mjs";
import { getProvider } from "./catalog.mjs";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 目录未声明 limits 时的保守默认（按商家） */
export const DEFAULT_PROVIDER_LIMITS = {
  groq: { rpm: 30, rpd: 1000, tpm: 6000 },
  "openrouter-free": { rpm: 20, rpd: 50 },
  "google-ai-studio": { rpm: 15, rpd: 1500 },
  cerebras: { rpm: 30, rpd: 14400 },
  "cloudflare-workers-ai": { rpd: 400 },
  ovhcloud: { rpm: 2 },
  "kilo-code": { rpm: 20, rpd: 200 },
  llm7: { rpm: 20, rpd: 500 },
  mistral: { rpm: 60, rpd: 1000 },
  cohere: { rpm: 20, rpd: 40 },
  "nvidia-nim": { rpm: 40, rpd: 1000 },
  siliconflow: { rpm: 60, rpd: 2000 },
  zhipu: { rpm: 60, rpd: 5000 },
  moonshot: { rpm: 60, rpd: 5000 },
  deepseek: { rpm: 60, rpd: 10000 },
};

function ledgerPath() {
  return join(homeDir(), "quota_ledger.json");
}

function emptyLedger() {
  return { version: 1, windows: {}, updatedAt: new Date().toISOString() };
}

let cache = null;
let dirty = false;
let flushTimer = null;

function load() {
  ensureHome();
  if (cache) return cache;
  const p = ledgerPath();
  if (!existsSync(p)) {
    cache = emptyLedger();
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    cache = {
      ...emptyLedger(),
      ...raw,
      windows: raw.windows && typeof raw.windows === "object" ? raw.windows : {},
    };
  } catch {
    cache = emptyLedger();
  }
  return cache;
}

function scheduleFlush() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushQuotaLedger();
  }, 600);
}

export function flushQuotaLedger() {
  if (!dirty || !cache) return;
  ensureHome();
  cache.updatedAt = new Date().toISOString();
  writeFileSync(ledgerPath(), JSON.stringify(cache, null, 2) + "\n", "utf8");
  dirty = false;
}

function keyOf(connectionId, modelId) {
  return `${connectionId}::${String(modelId || "").trim()}`;
}

function pruneWindow(arr, cutoff) {
  if (!Array.isArray(arr)) return [];
  return arr.filter((x) => Number(x?.at || 0) > cutoff);
}

function ensureRow(connectionId, modelId) {
  const st = load();
  const k = keyOf(connectionId, modelId);
  if (!st.windows[k]) {
    st.windows[k] = { minute: [], day: [] };
  }
  const now = Date.now();
  st.windows[k].minute = pruneWindow(st.windows[k].minute, now - MINUTE_MS);
  st.windows[k].day = pruneWindow(st.windows[k].day, now - DAY_MS);
  return { st, k, row: st.windows[k] };
}

/**
 * 解析商家/连接/模型 limits。
 * @returns {{ rpm?: number, rpd?: number, tpm?: number, tpd?: number }}
 */
export function resolveLimits(providerId, connection = null, modelId = "") {
  const mid = String(modelId || "").trim();
  const fromConn =
    connection?.limits && typeof connection.limits === "object" ? connection.limits : null;
  const fromConnModel =
    connection?.modelLimits?.[mid] && typeof connection.modelLimits[mid] === "object"
      ? connection.modelLimits[mid]
      : null;
  const prov = getProvider(providerId);
  const fromProv = prov?.limits && typeof prov.limits === "object" ? prov.limits : null;
  const fromProvModel =
    prov?.modelLimits?.[mid] && typeof prov.modelLimits[mid] === "object"
      ? prov.modelLimits[mid]
      : null;
  const fallback = DEFAULT_PROVIDER_LIMITS[String(providerId || "")] || null;
  return {
    ...(fallback || {}),
    ...(fromProv || {}),
    ...(fromProvModel || {}),
    ...(fromConn || {}),
    ...(fromConnModel || {}),
  };
}

function sumTokens(arr) {
  let n = 0;
  for (const x of arr || []) n += Number(x?.tokens || 0) || 0;
  return n;
}

/**
 * @returns {{ ok: boolean, reason?: string, headroom: number, usage: object, limits: object }}
 */
export function canMakeRequest(connectionId, modelId, limits, { soft = false } = {}) {
  const lim = limits && typeof limits === "object" ? limits : {};
  const hasAny =
    Number(lim.rpm) > 0 || Number(lim.rpd) > 0 || Number(lim.tpm) > 0 || Number(lim.tpd) > 0;
  if (!hasAny) {
    return { ok: true, headroom: 1, usage: {}, limits: lim };
  }
  const { row } = ensureRow(connectionId, modelId);
  const rpmUsed = row.minute.length;
  const rpdUsed = row.day.length;
  const tpmUsed = sumTokens(row.minute);
  const tpdUsed = sumTokens(row.day);
  const usage = { rpm: rpmUsed, rpd: rpdUsed, tpm: tpmUsed, tpd: tpdUsed };

  const ratios = [];
  if (Number(lim.rpm) > 0) ratios.push(rpmUsed / lim.rpm);
  if (Number(lim.rpd) > 0) ratios.push(rpdUsed / lim.rpd);
  if (Number(lim.tpm) > 0) ratios.push(tpmUsed / lim.tpm);
  if (Number(lim.tpd) > 0) ratios.push(tpdUsed / lim.tpd);
  const worst = ratios.length ? Math.max(...ratios) : 0;
  const headroom = Math.max(0, Math.min(1, 1 - worst));

  if (soft) {
    return { ok: true, headroom, usage, limits: lim };
  }

  if (Number(lim.rpm) > 0 && rpmUsed >= lim.rpm) {
    return { ok: false, reason: "rpm", headroom: 0, usage, limits: lim };
  }
  if (Number(lim.rpd) > 0 && rpdUsed >= lim.rpd) {
    return { ok: false, reason: "rpd", headroom: 0, usage, limits: lim };
  }
  if (Number(lim.tpm) > 0 && tpmUsed >= lim.tpm) {
    return { ok: false, reason: "tpm", headroom: 0, usage, limits: lim };
  }
  if (Number(lim.tpd) > 0 && tpdUsed >= lim.tpd) {
    return { ok: false, reason: "tpd", headroom: 0, usage, limits: lim };
  }
  return { ok: true, headroom, usage, limits: lim };
}

/** 排序用：0–1，越高越好 */
export function headroomScore(connectionId, modelId, limits) {
  return canMakeRequest(connectionId, modelId, limits, { soft: true }).headroom;
}

/**
 * @param {{ connectionId: string, modelId: string, promptTokens?: number, completionTokens?: number, totalTokens?: number }} ev
 */
export function recordQuotaUsage(ev) {
  const connectionId = String(ev.connectionId || "");
  const modelId = String(ev.modelId || "").trim();
  if (!connectionId || !modelId) return;
  const { st, row } = ensureRow(connectionId, modelId);
  const prompt = Number(ev.promptTokens) || 0;
  const completion = Number(ev.completionTokens) || 0;
  let total = Number(ev.totalTokens);
  if (!Number.isFinite(total) || total <= 0) total = prompt + completion;
  if (!Number.isFinite(total) || total < 0) total = 0;
  const now = Date.now();
  row.minute.push({ at: now, tokens: total });
  row.day.push({ at: now, tokens: total });
  // 裁剪窗口体积
  if (row.minute.length > 500) row.minute = row.minute.slice(-400);
  if (row.day.length > 5000) row.day = row.day.slice(-4000);
  scheduleFlush();
  return st;
}

export function publicQuotaSnapshot(cfg, { limit = 30 } = {}) {
  const st = load();
  const now = Date.now();
  const rows = [];
  for (const [k, win] of Object.entries(st.windows || {})) {
    const [connectionId, ...rest] = k.split("::");
    const modelId = rest.join("::");
    const minute = pruneWindow(win.minute, now - MINUTE_MS);
    const day = pruneWindow(win.day, now - DAY_MS);
    const conn = (cfg?.connections || []).find((c) => c.id === connectionId);
    const limits = resolveLimits(conn?.providerId, conn, modelId);
    const gate = canMakeRequest(connectionId, modelId, limits, { soft: true });
    rows.push({
      connectionId,
      label: conn?.label || connectionId,
      providerId: conn?.providerId || "",
      model: modelId,
      rpm: minute.length,
      rpd: day.length,
      tpm: sumTokens(minute),
      tpd: sumTokens(day),
      headroom: Math.round(gate.headroom * 1000) / 10,
      limits,
    });
  }
  rows.sort((a, b) => a.headroom - b.headroom || b.rpd - a.rpd);
  return { rows: rows.slice(0, limit), updatedAt: st.updatedAt };
}

export function estimateTokensFromBody(body) {
  try {
    const s = JSON.stringify(body?.messages || body || "");
    return Math.max(1, Math.ceil(s.length / 4));
  } catch {
    return 256;
  }
}
