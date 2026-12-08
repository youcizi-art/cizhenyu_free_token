/**
 * 连接排序、冷却、错误分类（P0 含连接级 + 模型级冷却）。
 */
import { saveConfig, baseUrlUsable } from "./config.mjs";

export const TIER_RANK = { free: 0, trial: 1, cheap: 2, paid: 3, custom: 4 };

export function normalizeBase(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "");
}

export function completionsUrl(baseUrl) {
  const base = normalizeBase(baseUrl);
  if (!base) return "";
  if (/\/chat\/completions\/?$/i.test(base)) return base;
  // CF AI Gateway OpenAI-compat 面：…/compat/chat/completions（勿再拼 /v1）
  if (/\/compat$/i.test(base)) return `${base}/chat/completions`;
  // CF AI Gateway provider 面：…/{slug} 直接拼 chat/completions
  if (/gateway\.ai\.cloudflare\.com\/v1\/[^/]+\/[^/]+\/[a-z0-9-]+$/i.test(base)) {
    return `${base}/chat/completions`;
  }
  // Gemini OpenAI 兼容面
  if (/\/v1beta\/openai$/i.test(base)) return `${base}/chat/completions`;
  // 已带版本段：/v1、/v4、/openai/v1、/paas/v4（智谱）等 → 直接拼 chat/completions
  // 旧逻辑对非 /v1 一律加 /v1/…，会把智谱打成 …/paas/v4/v1/chat/completions → 404
  if (/\/(?:openai\/)?v\d+$/i.test(base) || /\/paas\/v\d+$/i.test(base)) {
    return `${base}/chat/completions`;
  }
  return `${base}/v1/chat/completions`;
}

/**
 * DSH/Anthropic 常把「剩余上下文窗口」误当成 max_tokens（输出上限），会出现 20万～40万。
 * 多数免费上游会因此 400/413。按商家钳制到可接受输出长度。
 */
const PROVIDER_MAX_TOKENS = {
  "cloudflare-workers-ai": 4096,
  zhipu: 8192,
  "google-ai-studio": 8192,
  groq: 8192,
  deepseek: 8192,
  moonshot: 8192,
  siliconflow: 8192,
  dashscope: 8192,
  fireworks: 8192,
  together: 8192,
  cerebras: 8192,
  openrouter: 8192,
};

export function clampMaxTokens(value, providerId = "", { hasTools = false } = {}) {
  const floor = hasTools ? 2048 : 512;
  const pid = String(providerId || "").trim();
  const cap = PROVIDER_MAX_TOKENS[pid] || 8192;
  let n = Number(value);
  if (!Number.isFinite(n) || n <= 0) n = floor;
  n = Math.floor(n);
  if (n < floor) n = floor;
  if (n > cap) n = cap;
  return n;
}

export function enabledConnections(cfg) {
  const now = Date.now();
  return (cfg.connections || []).filter(
    (c) =>
      c &&
      c.enabled !== false &&
      baseUrlUsable(c.baseUrl) &&
      String(c.apiKey || "").trim() &&
      Number(c.cooldownUntil || 0) <= now,
  );
}

function sortConnections(cfg, list) {
  const mode = cfg.strategy?.mode || "priority";
  const preferFree = cfg.strategy?.preferFree !== false;
  const arr = [...list];
  arr.sort((a, b) => {
    if (preferFree) {
      const ta = TIER_RANK[a.tier] ?? 9;
      const tb = TIER_RANK[b.tier] ?? 9;
      if (ta !== tb) return ta - tb;
    }
    if (mode === "round_robin") {
      return (a._rr || 0) - (b._rr || 0) || a.priority - b.priority;
    }
    return (a.priority || 100) - (b.priority || 100);
  });
  return arr;
}

/** @deprecated 保留给旧调用；新路径用 route_pool.resolveRoute */
export function orderConnections(cfg, model) {
  const list = attachRoundRobinHints(enabledConnections(cfg));
  if (!list.length) return [];
  const sorted = sortConnections(cfg, list);
  const m = String(model || "").trim();
  if (!m) return sorted;
  const hit = sorted.filter((c) => (c.models || []).includes(m));
  const rest = sorted.filter((c) => !(c.models || []).includes(m));
  return [...hit, ...rest];
}

/**
 * 账单/余额耗尽（应少见；勿与免费层 RPM/日限 429 混为一谈）。
 * 注意：Gemini 免费层常返回 “exceeded your current quota … billing details”，
 * 那是单模型免费额度，对网关应按限流处理并换其它商家，不能当成整账户耗尽去终结 Agent。
 */
export function isBillingQuotaError(status, text) {
  if (status === 402) return true;
  const t = String(text || "").toLowerCase();
  // 明确的付费/余额语义（不含 Gemini 模板里的 “billing details” 套话）
  if (
    /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted|insufficient)\b/.test(t) ||
    /\binsufficient[\s_-]+(?:balance|credits?)\b/.test(t) ||
    /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/.test(t) ||
    t.includes("payment required") ||
    t.includes("please recharge") ||
    t.includes("top up") ||
    t.includes("余额不足") ||
    t.includes("套餐用量耗尽") ||
    t.includes("账户欠费") ||
    t.includes("请充值")
  ) {
    return true;
  }
  // insufficient_quota 仅在没有免费层/限流套话时视为账单问题
  if (/\binsufficient[\s_-]+quota\b/.test(t) && !isRateLimitWording(t)) {
    return true;
  }
  return false;
}

function isRateLimitWording(t) {
  return (
    t.includes("rate limit") ||
    t.includes("rate_limit") ||
    t.includes("too many requests") ||
    t.includes("resource_exhausted") ||
    t.includes("resource exhausted") ||
    t.includes("high demand") ||
    t.includes("overloaded") ||
    t.includes("temporarily unavailable") ||
    t.includes("try again later") ||
    t.includes("限流") ||
    t.includes("请求过于频繁") ||
    // 免费层「当前配额/当日额度」用尽：换模型/换商家即可，不是整网关账单耗尽
    t.includes("exceeded your current quota") ||
    t.includes("exceeded your quota") ||
    t.includes("free tier") ||
    t.includes("free_tier") ||
    t.includes("daily limit") ||
    t.includes("per minute") ||
    t.includes("per day") ||
    t.includes("rpm") ||
    t.includes("tpm") ||
    t.includes("rpd")
  );
}

/** 限流 / 暂时不可用（应冷却该模型并继续轮换） */
export function isRateLimitError(status, text) {
  if (status === 429) return !isBillingQuotaError(status, text);
  const t = String(text || "").toLowerCase();
  if (
    status === 503 &&
    (t.includes("high demand") ||
      t.includes("overloaded") ||
      t.includes("temporarily") ||
      t.includes("unavailable") ||
      t.includes("try again later"))
  ) {
    return true;
  }
  return isRateLimitWording(t);
}

/** @deprecated 兼容旧名：限流或账单类都算「额度类」冷却触发 */
export function isQuotaLikeError(status, text) {
  return isBillingQuotaError(status, text) || isRateLimitError(status, text);
}

export function isAuthLikeError(status, text) {
  if (status === 401 || status === 403) return true;
  const t = String(text || "").toLowerCase();
  return (
    t.includes("invalid api key") ||
    t.includes("incorrect api key") ||
    t.includes("authentication") ||
    t.includes("unauthorized")
  );
}

export function isModelNotFoundError(status, text) {
  if (status !== 400 && status !== 404) return false;
  const t = String(text || "").toLowerCase();
  // Gemini: "no longer available to new users" / "update your code to use models/…"
  if (t.includes("no longer available") || t.includes("is not found for api")) return true;
  return (
    t.includes("model") &&
    (t.includes("not found") ||
      t.includes("does not exist") ||
      t.includes("unknown") ||
      t.includes("invalid") ||
      t.includes("unsupported") ||
      t.includes("not supported"))
  );
}

/**
 * @returns {'rate_limit'|'quota'|'auth'|'model_not_found'|'transient'|'other'}
 */
export function classifyUpstreamError(status, text) {
  // 鉴权优先：403 不应被「quota」文案抢走
  if (isAuthLikeError(status, text)) return "auth";
  if (isBillingQuotaError(status, text)) return "quota";
  if (isRateLimitError(status, text)) return "rate_limit";
  if (isModelNotFoundError(status, text)) return "model_not_found";
  // Cloudflare 413「input + max_tokens 过大」、智谱 max_tokens 非法 → 参数问题，可换家
  const t = String(text || "").toLowerCase();
  if (
    status === 413 ||
    (status === 400 &&
      (t.includes("max_tokens") || t.includes("max tokens") || t.includes("context length")))
  ) {
    return "other";
  }
  if (status >= 500 || status === 408 || status === 425) return "transient";
  return "other";
}

export function isModelCooling(connection, modelId, now = Date.now()) {
  const until = Number(connection?.modelCooldowns?.[modelId] || 0);
  return until > now;
}

/** 解析 Retry-After（秒或 HTTP-date）→ 冷却秒数；无效返回 0 */
export function parseRetryAfterSeconds(resOrHeaders, bodyText = "") {
  const headers =
    resOrHeaders && typeof resOrHeaders.get === "function"
      ? resOrHeaders
      : resOrHeaders && typeof resOrHeaders === "object"
        ? {
            get(k) {
              const key = String(k).toLowerCase();
              for (const [hk, hv] of Object.entries(resOrHeaders)) {
                if (String(hk).toLowerCase() === key) return hv;
              }
              return undefined;
            },
          }
        : null;
  const raw = headers?.get?.("retry-after") || headers?.get?.("Retry-After");
  if (raw != null && String(raw).trim()) {
    const s = String(raw).trim();
    const asInt = Number(s);
    if (Number.isFinite(asInt) && asInt >= 0) return Math.min(Math.ceil(asInt), 86400);
    const when = Date.parse(s);
    if (Number.isFinite(when)) {
      return Math.min(Math.max(0, Math.ceil((when - Date.now()) / 1000)), 86400);
    }
  }
  const t = String(bodyText || "");
  const m = t.match(/retry[- ]after[^0-9]*(\d+)/i) || t.match(/try again in[^0-9]*(\d+)/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return Math.min(Math.ceil(n), 86400);
  }
  return 0;
}

/** 是否像「日限额」用尽（冷却到日窗重置，而非短 RPM 冷却） */
export function isDailyQuotaExhausted(status, text) {
  const t = String(text || "").toLowerCase();
  if (
    t.includes("daily limit") ||
    t.includes("per day") ||
    t.includes("requests per day") ||
    t.includes("rpd") ||
    t.includes("quota exceeded for the day") ||
    t.includes("day's quota") ||
    t.includes("今日额度") ||
    t.includes("当日额度") ||
    (t.includes("每天") && t.includes("限额"))
  ) {
    return true;
  }
  // Gemini 免费层「exceeded your current quota」常是日/模型额度
  if (status === 429 && t.includes("exceeded your current quota")) return true;
  return false;
}

/** 下一 UTC 午夜的秒数（至少 60s，最多 24h） */
export function secondsUntilUtcMidnight() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.min(86400, Math.max(60, Math.ceil((next - now.getTime()) / 1000)));
}

/**
 * 根据错误类型与响应头决定模型冷却秒数。
 * @returns {{ seconds: number, kind: 'heuristic'|'authoritative'|'daily'|'credit'|'auth' }}
 */
export function resolveCooldownPolicy(kind, status, text, resOrHeaders, strategy = {}) {
  const retrySec = parseRetryAfterSeconds(resOrHeaders, text);
  if (kind === "auth") {
    return { seconds: Math.min(Number(strategy.cooldownSeconds) || 120, 60), kind: "auth" };
  }
  if (kind === "quota") {
    return {
      seconds: retrySec || Math.min(Number(strategy.modelCooldownSeconds) || 300, 600),
      kind: "credit",
    };
  }
  if (kind === "rate_limit") {
    if (isDailyQuotaExhausted(status, text)) {
      return {
        seconds: retrySec || secondsUntilUtcMidnight(),
        kind: "daily",
      };
    }
    if (retrySec > 0) {
      return { seconds: Math.max(retrySec, 15), kind: "authoritative" };
    }
    return {
      seconds: Math.min(Number(strategy.cooldownSeconds) || 120, 45),
      kind: "heuristic",
    };
  }
  if (kind === "model_not_found") {
    return { seconds: 120, kind: "heuristic" };
  }
  return { seconds: 45, kind: "heuristic" };
}

/** 标记连接冷却并落盘 */
export function markCooldown(cfg, connectionId, seconds) {
  const sec = Number(seconds) > 0 ? Number(seconds) : cfg.strategy?.cooldownSeconds || 120;
  const until = Date.now() + sec * 1000;
  const connections = (cfg.connections || []).map((c) =>
    c.id === connectionId ? { ...c, cooldownUntil: until } : c,
  );
  return saveConfig({ ...cfg, connections });
}

/** 标记 (连接, 模型) 冷却 */
export function markModelCooldown(cfg, connectionId, modelId, seconds, meta = {}) {
  const sec =
    Number(seconds) > 0
      ? Number(seconds)
      : cfg.strategy?.modelCooldownSeconds || cfg.strategy?.cooldownSeconds || 300;
  const until = Date.now() + sec * 1000;
  const mid = String(modelId || "").trim();
  if (!mid) return cfg;
  const connections = (cfg.connections || []).map((c) => {
    if (c.id !== connectionId) return c;
    const modelCooldowns = { ...(c.modelCooldowns || {}), [mid]: until };
    const modelCooldownMeta = {
      ...(c.modelCooldownMeta || {}),
      [mid]: {
        kind: meta.kind || "heuristic",
        until,
        at: Date.now(),
      },
    };
    return { ...c, modelCooldowns, modelCooldownMeta };
  });
  return saveConfig({ ...cfg, connections });
}

/** auth 失败：短冷却整连接，避免立刻重试坏 Key */
export function markAuthCooldown(cfg, connectionId) {
  return markCooldown(cfg, connectionId, Math.min(cfg.strategy?.cooldownSeconds || 120, 60));
}

const rrCounters = new Map();

export function bumpRoundRobin(connectionId) {
  rrCounters.set(connectionId, (rrCounters.get(connectionId) || 0) + 1);
}

export function attachRoundRobinHints(list) {
  return list.map((c) => ({
    ...c,
    _rr: rrCounters.get(c.connectionId || c.id) || 0,
  }));
}
