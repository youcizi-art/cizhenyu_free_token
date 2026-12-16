/**
 * Cloudflare AI Gateway = 出站通道（Transport），不是商家/模型源。
 *
 * Agent → Free Token（模型目录/Key）→ 可选 CF AI Gateway → 上游
 * 用户只配 Gateway 名 + 开关；模型仍只在 Free Token 连接里管一份。
 */
import { fetchCfCredentials, openCfAuth } from "./bridge_client.mjs";

/** 旧错误形态：把 Gateway 当商家；加载时禁用/剥离 */
export const CF_AIG_PROVIDER = "cloudflare-ai-gateway";
export const CF_AIG_CONN_ID = "conn-cf-ai-gateway";

/**
 * Free Token providerId → CF AI Gateway provider slug。
 * 无映射则出站直连（不经 Gateway）。
 */
export const CF_PROVIDER_SLUG = {
  groq: "groq",
  deepseek: "deepseek",
  "google-ai-studio": "google-ai-studio",
  cerebras: "cerebras",
  mistral: "mistral",
  cohere: "cohere",
  "openrouter-free": "openrouter",
  openrouter: "openrouter",
  openai: "openai",
  "cloudflare-workers-ai": "workers-ai",
  anthropic: "anthropic",
  perplexity: "perplexity",
  "x-ai": "grok",
  xai: "grok",
  huggingface: "huggingface",
};

/** 走 CF OpenAI-compat 统一面（改写 model 前缀）的商家 */
const COMPAT_PROVIDERS = new Set(["google-ai-studio"]);

export function sanitizeGatewayId(id) {
  const raw = String(id || "cizhenyu")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (raw || "cizhenyu").slice(0, 64);
}

export function cfSlugForProvider(providerId) {
  const id = String(providerId || "").trim();
  if (!id || id === CF_AIG_PROVIDER) return null;
  return CF_PROVIDER_SLUG[id] || null;
}

export function providerSupportsGateway(providerId) {
  return Boolean(cfSlugForProvider(providerId));
}

const CF_AUTH_HINT =
  "当前 Cloudflare 凭证缺少 AI Gateway 权限。请到磁帧鱼「设置 → Cloudflare」用「打开推荐权限 Token 页」或「打开全账号读写 Token 页」重新生成并粘贴 API Token（须含 AI Gateway Read/Edit/Run；BYOK 另需 Secrets Store）。浏览器 OAuth 不含此项权限。";

function isCfPermissionError(status, data, msg) {
  const code = data?.errors?.[0]?.code;
  if (code === 10000 || code === 9109 || code === 100000) return true;
  if (status === 401 || status === 403) return true;
  const m = String(msg || "").toLowerCase();
  return (
    m.includes("authentication error") ||
    m.includes("authentication") ||
    m.includes("not authorized") ||
    m.includes("permission") ||
    m.includes("forbidden") ||
    m.includes("access denied")
  );
}

function humanizeCfApiError(status, data) {
  const raw =
    data?.errors?.[0]?.message ||
    data?.messages?.[0]?.message ||
    `Cloudflare API ${status}`;
  if (isCfPermissionError(status, data, raw)) {
    return `${raw}。${CF_AUTH_HINT}`;
  }
  return raw;
}

async function cfFetch(accountId, token, path, { method = "GET", body } = {}) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    const msg = humanizeCfApiError(res.status, data);
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    err.permissionDenied = isCfPermissionError(res.status, data, msg);
    throw err;
  }
  return data;
}

export async function resolveCfAuth({ openAuth = true } = {}) {
  let creds;
  try {
    creds = await fetchCfCredentials();
  } catch (e) {
    return {
      ok: false,
      bridgeOffline: true,
      needAuth: false,
      error: e?.message || String(e),
    };
  }
  if (!creds?.authorized || !creds?.accountId || !creds?.apiToken) {
    if (openAuth) {
      try {
        await openCfAuth("Free Token：配置 Cloudflare AI Gateway 出站通道");
      } catch {
        /* ignore */
      }
    }
    return {
      ok: false,
      needAuth: true,
      error: creds?.message || "Cloudflare 未授权",
    };
  }
  return {
    ok: true,
    accountId: String(creds.accountId).trim(),
    apiToken: String(creds.apiToken).trim(),
  };
}

export async function listGateways(accountId, token) {
  const data = await cfFetch(accountId, token, "/ai-gateway/gateways?per_page=50");
  const list = Array.isArray(data?.result) ? data.result : [];
  return list.map((g) => ({
    id: g.id,
    authentication: Boolean(g.authentication),
    collectLogs: g.collect_logs !== false,
    createdAt: g.created_at || null,
  }));
}

export async function createGateway(accountId, token, gatewayId) {
  const id = sanitizeGatewayId(gatewayId);
  const data = await cfFetch(accountId, token, "/ai-gateway/gateways", {
    method: "POST",
    body: {
      id,
      cache_invalidate_on_update: true,
      cache_ttl: 0,
      collect_logs: true,
      rate_limiting_interval: 0,
      rate_limiting_limit: 0,
      authentication: true,
    },
  });
  return data?.result || { id };
}

export async function ensureGateway(accountId, token, gatewayId) {
  const id = sanitizeGatewayId(gatewayId);
  const existing = await listGateways(accountId, token);
  if (existing.some((g) => g.id === id)) {
    return { gateway: existing.find((g) => g.id === id), created: false, gateways: existing };
  }
  try {
    const gateway = await createGateway(accountId, token, id);
    const gateways = await listGateways(accountId, token);
    return { gateway: { id: gateway.id || id, ...gateway }, created: true, gateways };
  } catch (err) {
    const gateways = await listGateways(accountId, token);
    const hit = gateways.find((g) => g.id === id);
    if (hit) return { gateway: hit, created: false, gateways };
    throw err;
  }
}

/**
 * 是否应对本次请求启用 Gateway 出站。
 * P1：work 默认开；economy 默认直连（除非 forceAllLanes）。
 */
export function shouldUseGatewayTransport(cfg, lane = "work") {
  const gw = cfg?.cfAiGateway || {};
  if (!gw.enabled) return false;
  if (!String(gw.accountId || "").trim() || !String(gw.cfApiToken || "").trim()) {
    // token 可能只在运行时从 bridge 取；enabled + gatewayId 也可先尝试
    if (!String(gw.gatewayId || "").trim()) return false;
  }
  const l = String(lane || "work").toLowerCase();
  if (gw.forceAllLanes) return true;
  const lanes = Array.isArray(gw.lanes) && gw.lanes.length ? gw.lanes.map(String) : ["work"];
  return lanes.map((x) => x.toLowerCase()).includes(l);
}

/**
 * 把候选连接改写为经 CF AI Gateway 出站。
 * @returns {{ cand, viaGateway: boolean, reason?: string }}
 */
export function applyGatewayTransport(cand, cfg, { lane = "work", cfAuth = null } = {}) {
  if (!cand || cand.official) {
    return { cand, viaGateway: false, reason: "official_or_empty" };
  }
  if (!shouldUseGatewayTransport(cfg, lane)) {
    return { cand, viaGateway: false, reason: "disabled_or_lane" };
  }

  const slug = cfSlugForProvider(cand.providerId);
  if (!slug) {
    return { cand, viaGateway: false, reason: "unsupported_provider" };
  }

  const gw = cfg.cfAiGateway || {};
  const gatewayId = sanitizeGatewayId(gw.gatewayId || "cizhenyu");
  const accountId = String(cfAuth?.accountId || gw.accountId || "").trim();
  const cfToken = String(cfAuth?.apiToken || gw.cfApiToken || "").trim();
  if (!accountId || !cfToken) {
    return { cand, viaGateway: false, reason: "missing_cf_auth" };
  }

  const useByok = Boolean(gw.useByok);
  const next = { ...cand, requestHeaders: { ...(cand.requestHeaders || {}) } };
  // 清掉旧「商家形态」残留头
  delete next.requestHeaders["cf-aig-gateway-id"];

  if (cand.providerId === "cloudflare-workers-ai") {
    // Workers AI：仍走 api.cloudflare.com OpenAI 面，只加 gateway id
    next.baseUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
    next.apiKey = cfToken;
    next.requestHeaders["cf-aig-authorization"] = `Bearer ${cfToken}`;
    next.requestHeaders["cf-aig-gateway-id"] = gatewayId;
    next.viaGateway = true;
    next.gatewayId = gatewayId;
    return { cand: next, viaGateway: true };
  }

  if (COMPAT_PROVIDERS.has(cand.providerId)) {
    next.baseUrl = `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/compat`;
    const upstream = String(cand.upstreamModelId || "").trim();
    if (upstream && !upstream.startsWith(`${slug}/`)) {
      next.upstreamModelId = `${slug}/${upstream}`;
    }
    next.requestHeaders["cf-aig-authorization"] = `Bearer ${cfToken}`;
    if (useByok) {
      // BYOK：不传商家 Authorization，由 Gateway 代填
      next.apiKey = cfToken;
      next.omitProviderAuth = true;
    } else {
      // passthrough：商家 Key 作 Authorization，CF Token 作 cf-aig-authorization
      next.requestHeaders["cf-aig-authorization"] = `Bearer ${cfToken}`;
    }
    next.viaGateway = true;
    next.gatewayId = gatewayId;
    return { cand: next, viaGateway: true };
  }

  // 常规 OpenAI 兼容商家：替换 base 为 Gateway provider 路径
  next.baseUrl = `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/${slug}`;
  next.requestHeaders["cf-aig-authorization"] = `Bearer ${cfToken}`;
  if (useByok) {
    next.apiKey = cfToken;
    next.omitProviderAuth = true;
  }
  next.viaGateway = true;
  next.gatewayId = gatewayId;
  return { cand: next, viaGateway: true };
}

async function listSecretsStores(accountId, token) {
  const data = await cfFetch(accountId, token, "/secrets_store/stores?per_page=50");
  return Array.isArray(data?.result) ? data.result : [];
}

async function createSecretsStore(accountId, token, name = "cizhenyu-ai-gateway") {
  const data = await cfFetch(accountId, token, "/secrets_store/stores", {
    method: "POST",
    body: { name },
  });
  return data?.result;
}

async function getGatewayDetail(accountId, token, gatewayId) {
  const id = sanitizeGatewayId(gatewayId);
  const data = await cfFetch(accountId, token, `/ai-gateway/gateways/${id}`);
  return data?.result || null;
}

/** 确保 Gateway 绑了 Secrets Store（BYOK 前置） */
export async function ensureGatewaySecretsStore(accountId, token, gatewayId) {
  const id = sanitizeGatewayId(gatewayId);
  const detail = await getGatewayDetail(accountId, token, id);
  if (detail?.store_id) {
    return { storeId: detail.store_id, attached: false };
  }
  let stores = [];
  try {
    stores = await listSecretsStores(accountId, token);
  } catch (err) {
    throw new Error(
      `无法列出 Secrets Store（需要 Secrets Store 权限）：${err?.message || err}`,
    );
  }
  let store = stores.find((s) => String(s?.name || "").includes("cizhenyu")) || stores[0];
  if (!store?.id) {
    store = await createSecretsStore(accountId, token, "cizhenyu-ai-gateway");
  }
  if (!store?.id) throw new Error("无法创建 Secrets Store");
  await cfFetch(accountId, token, `/ai-gateway/gateways/${id}`, {
    method: "PUT",
    body: {
      cache_invalidate_on_update: detail?.cache_invalidate_on_update ?? true,
      cache_ttl: detail?.cache_ttl ?? 0,
      collect_logs: detail?.collect_logs !== false,
      rate_limiting_interval: detail?.rate_limiting_interval ?? 0,
      rate_limiting_limit: detail?.rate_limiting_limit ?? 0,
      authentication: true,
      store_id: store.id,
    },
  });
  return { storeId: store.id, attached: true };
}

/** 从本机连接同步 Key 到 Gateway Provider Keys（BYOK） */
export async function syncProviderKeysToGateway(accountId, token, gatewayId, connections) {
  const id = sanitizeGatewayId(gatewayId);
  const { storeId } = await ensureGatewaySecretsStore(accountId, token, id);
  const results = [];
  const seen = new Set();
  for (const c of connections || []) {
    if (!c || c.enabled === false) continue;
    const slug = cfSlugForProvider(c.providerId);
    if (!slug || slug === "workers-ai") continue;
    const apiKey = String(c.apiKey || "").trim();
    if (!apiKey) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const secretName = `${id}_${slug}_default`;
    try {
      // 1) Secrets Store 命名约定：{gateway}_{slug}_{alias}
      try {
        await cfFetch(accountId, token, `/secrets_store/stores/${storeId}/secrets`, {
          method: "POST",
          body: [
            {
              name: secretName,
              value: apiKey,
              scopes: ["ai_gateway"],
              comment: `cizhenyu free-token sync ${c.providerId}`,
            },
          ],
        });
      } catch (err) {
        // 已存在则继续挂 provider_config
        const msg = String(err?.message || err);
        if (!/already|exist|duplicate/i.test(msg)) {
          // 尝试 duplicate 之外的错误：仍继续 provider_config（有的账号用 secret 直传）
        }
      }
      // 2) 挂到 Gateway provider_configs
      try {
        await cfFetch(accountId, token, `/ai-gateway/gateways/${id}/provider_configs`, {
          method: "POST",
          body: {
            alias: "default",
            default_config: true,
            provider_slug: slug,
            secret: apiKey,
          },
        });
      } catch (err) {
        // 若要求只引用已有 secret，再试不带 secret
        await cfFetch(accountId, token, `/ai-gateway/gateways/${id}/provider_configs`, {
          method: "POST",
          body: {
            alias: "default",
            default_config: true,
            provider_slug: slug,
          },
        });
      }
      results.push({ providerId: c.providerId, slug, ok: true });
    } catch (err) {
      results.push({
        providerId: c.providerId,
        slug,
        ok: false,
        error: err?.message || String(err),
      });
    }
  }
  return results;
}

export function listGatewayCapableProviders() {
  return Object.keys(CF_PROVIDER_SLUG);
}

/** @deprecated 旧商家形态；保留空实现避免引用炸裂 */
export function buildGatewayConnectionPatch() {
  return null;
}

export function defaultGatewayModels() {
  return [];
}
