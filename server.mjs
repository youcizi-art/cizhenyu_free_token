#!/usr/bin/env node
/**
 * Free Token Gateway
 * - UI：商家目录 / 连接 / 轮换
 * - OpenAI：/v1/*
 * - Anthropic(DSH)：/v1/messages 、 /models
 */
import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  loadConfig,
  saveConfig,
  publicConfigView,
  listModelIds,
  listModelCatalog,
  effectiveDefaultModel,
  upsertConnection,
  removeConnection,
  genId,
} from "./lib/config.mjs";
import {
  publicCatalog,
  getProvider,
  upsertCustomProvider,
  removeCustomProvider,
  primaryTier,
} from "./lib/catalog.mjs";
import {
  proxyChatCompletions,
  proxyChatCompletionsStream,
  proxyImageGenerations,
} from "./lib/proxy.mjs";
import { proxyAnthropicMessages, writeAnthropicSSE } from "./lib/anthropic.mjs";
import { poolStats } from "./lib/route_pool.mjs";
import {
  publicRouteStats,
  resetRouteStats,
  flushRouteStats,
} from "./lib/route_stats.mjs";
import { flushQuotaLedger, publicQuotaSnapshot } from "./lib/quota_ledger.mjs";
import { flushSticky } from "./lib/sticky.mjs";
import {
  publicKeyHealth,
  probeAllConnections,
  probeConnection,
} from "./lib/key_health.mjs";
import { listProfiles } from "./lib/profiles.mjs";
import { proxyEmbeddings } from "./lib/embeddings.mjs";
import { handleMemoryApi } from "./lib/memory_http.mjs";
import { loadObservability } from "./lib/observability.mjs";
import {
  applyOnGatewayUp,
  buildDirectRoutes,
  restoreOnGatewayDown,
  resumeWireIfPreferred,
  wireStatus,
} from "./lib/agent_wire.mjs";
import {
  MODEL_POLICY_PRESETS,
  filterModelsByPolicy,
} from "./lib/model_policy.mjs";
import { ROOT, ensureHome, portPath, pidPath, defaultPort } from "./lib/paths.mjs";
import { fetchCfCredentials, openCfAuth } from "./lib/bridge_client.mjs";
import {
  ensureGateway,
  listGateways,
  listGatewayCapableProviders,
  providerSupportsGateway,
  resolveCfAuth,
  sanitizeGatewayId,
  syncProviderKeysToGateway,
} from "./lib/cf_ai_gateway.mjs";

const CF_WORKERS_AI_PROVIDER = "cloudflare-workers-ai";
const CF_WORKERS_AI_BASE =
  "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1";

ensureHome();
writeFileSync(pidPath(), String(process.pid), "utf8");

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  });
  res.end(data);
}

function checkLocalAuth(req, cfg) {
  const auth = String(req.headers.authorization || "");
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const key = m ? m[1].trim() : "";
  if (!key) return false;
  return key === cfg.localApiKey;
}

function checkAnyAuth(req, cfg) {
  if (checkLocalAuth(req, cfg)) return true;
  const x = String(req.headers["x-api-key"] || "").trim();
  return Boolean(x) && x === cfg.localApiKey;
}

function mime(p) {
  switch (extname(p)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function serveStatic(res, rel) {
  const file = join(ROOT, "public", rel);
  if (!existsSync(file) || !file.startsWith(join(ROOT, "public"))) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  res.writeHead(200, { "Content-Type": mime(file) });
  res.end(readFileSync(file));
}

function modelsPayload(cfg) {
  const catalog = listModelCatalog(cfg);
  const byId = new Map(catalog.map((r) => [r.id, r]));
  return listModelIds(cfg).map((id) => {
    const row = byId.get(id);
    return {
      id,
      object: "model",
      created: 0,
      owned_by: row?.providerId || "cizhenyu-free-token",
      display_name: row?.logical
        ? id
        : row
          ? `${row.label}: ${row.upstreamModelId}`
          : id,
      provider_id: row?.providerId || null,
      upstream_model_id: row?.upstreamModelId || id,
    };
  });
}

function tryApplyWire() {
  try {
    return { ok: true, wire: applyOnGatewayUp() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), wire: wireStatus() };
  }
}

async function handle(req, res) {
  const cfg = loadConfig();
  const host = req.headers.host || `127.0.0.1:${cfg.port}`;
  const url = new URL(req.url || "/", `http://${host}`);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key, anthropic-version",
    });
    res.end();
    return;
  }

  if (path === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "cizhenyu-free-token",
      port: cfg.port,
      connections: (cfg.connections || []).filter((c) => c.enabled !== false).length,
      models: listModelIds(cfg).length,
      wire: wireStatus(),
      memory: true,
      pid: process.pid,
    });
    return;
  }

  if (await handleMemoryApi(path, req.method, req, res, { readJson, sendJson })) {
    return;
  }

  if (path === "/api/catalog" && req.method === "GET") {
    sendJson(res, 200, publicCatalog());
    return;
  }

  /** 平台统一工具条消费接口：返回所有已配置物理模型（含直连路由与标准化能力画像） */
  if (path === "/api/models/catalog" && req.method === "GET") {
    const routes = buildDirectRoutes(cfg);
    const models = routes.flatMap((r) =>
      r.models.map((m) => ({
        ...m,
        routeKey: r.routeKey,
        displayName: r.displayName,
        viaGateway: r.viaGateway,
        gatewayId: r.gatewayId,
        baseUrl: r.baseUrl,
      })),
    );
    sendJson(res, 200, {
      ok: true,
      mode: "control-plane-direct",
      presets: MODEL_POLICY_PRESETS,
      models,
    });
    return;
  }

  /** 平台统一工具条按工具 modelPolicy 实时过滤准入模型 */
  if (path === "/api/models/evaluate" && req.method === "POST") {
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid json" });
      return;
    }
    const routes = buildDirectRoutes(cfg);
    const models = routes.flatMap((r) =>
      r.models.map((m) => ({
        ...m,
        routeKey: r.routeKey,
        displayName: r.displayName,
        viaGateway: r.viaGateway,
        gatewayId: r.gatewayId,
      })),
    );
    const result = filterModelsByPolicy(models, body?.modelPolicy || body?.policy || null);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  /** 用户自定义商家：写入 home/custom-providers.json，可选同时建连接 */
  if (path === "/api/catalog/custom" && req.method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: "invalid json" });
      return;
    }
    let provider;
    let created;
    try {
      ({ provider, created } = upsertCustomProvider(body));
    } catch (e) {
      sendJson(res, 400, { error: String(e?.message || e) });
      return;
    }

    let saved = cfg;
    const apiKey = String(body.apiKey || "").trim();
    const connect = body.connect !== false && Boolean(apiKey);
    if (connect) {
      const priority =
        Number(body.priority ?? body.defaultPriority) > 0
          ? Number(body.priority ?? body.defaultPriority)
          : provider.tier === "free"
            ? 10
            : provider.tier === "trial"
              ? 20
              : 30;
      saved = upsertConnection(cfg, {
        id: genId("conn"),
        providerId: provider.id,
        label: provider.name,
        apiKey,
        baseUrl: provider.baseUrl || String(body.baseUrl || "").trim(),
        models: [...(provider.models || [])],
        enabled: true,
        priority,
        tier: primaryTier(provider),
      });
    }
    const wire = connect ? tryApplyWire() : wireStatus();
    sendJson(res, 200, {
      ok: true,
      created,
      catalog: publicCatalog(),
      provider,
      ...(connect
        ? { ...publicConfigView(saved), wire }
        : { ...publicConfigView(cfg), wire }),
    });
    return;
  }

  if (path.startsWith("/api/catalog/custom/") && req.method === "DELETE") {
    const id = decodeURIComponent(path.slice("/api/catalog/custom/".length));
    try {
      removeCustomProvider(id);
    } catch (e) {
      sendJson(res, 400, { error: String(e?.message || e) });
      return;
    }
    sendJson(res, 200, { ok: true, catalog: publicCatalog() });
    return;
  }

  /** WebView 常吞掉 target=_blank；用系统浏览器打开外链 */
  if (path === "/api/open-url" && req.method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: "invalid json" });
      return;
    }
    const url = String(body.url || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      sendJson(res, 400, { error: "url must be http(s)" });
      return;
    }
    try {
      if (process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", url], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }).unref();
      } else if (process.platform === "darwin") {
        spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
      } else {
        spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
      }
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    }
    return;
  }

  if (path === "/api/config" && req.method === "GET") {
    sendJson(res, 200, { ...publicConfigView(cfg), wire: wireStatus() });
    return;
  }

  if (path === "/api/wire" && req.method === "GET") {
    sendJson(res, 200, wireStatus());
    return;
  }

  if (path === "/api/profiles" && req.method === "GET") {
    sendJson(res, 200, { profiles: listProfiles(cfg) });
    return;
  }

  if (path === "/api/quota" && req.method === "GET") {
    sendJson(res, 200, publicQuotaSnapshot(cfg));
    return;
  }

  if (path === "/api/key-health" && req.method === "GET") {
    sendJson(res, 200, { connections: publicKeyHealth(cfg) });
    return;
  }

  if (path === "/api/key-health/probe" && req.method === "POST") {
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    if (body.connectionId) {
      const conn = (cfg.connections || []).find((c) => c.id === body.connectionId);
      if (!conn) {
        sendJson(res, 404, { error: "connection not found" });
        return;
      }
      const row = await probeConnection(conn);
      sendJson(res, 200, { result: row, connections: publicKeyHealth(loadConfig()) });
      return;
    }
    const results = await probeAllConnections(cfg);
    sendJson(res, 200, { results, connections: publicKeyHealth(loadConfig()) });
    return;
  }

  if (path === "/api/route-status" && req.method === "GET") {
    sendJson(res, 200, {
      ...poolStats(cfg),
      ...publicRouteStats(cfg),
      quota: publicQuotaSnapshot(cfg, { limit: 12 }),
      profiles: listProfiles(cfg),
      keyHealth: publicKeyHealth(cfg),
      defaultModel: cfg.defaultModel || "",
      effectiveDefaultModel: effectiveDefaultModel(cfg),
      injectedModels: listModelIds(cfg),
      strategy: cfg.strategy,
    });
    return;
  }

  if (path === "/api/route-stats/reset" && req.method === "POST") {
    resetRouteStats();
    sendJson(res, 200, { ok: true, ...publicRouteStats(cfg) });
    return;
  }

  if (path === "/api/observability" && req.method === "GET") {
    sendJson(res, 200, { ok: true, ...loadObservability(), strategy: cfg.strategy });
    return;
  }

  if (path === "/api/wire/apply" && req.method === "POST") {
    sendJson(res, 200, tryApplyWire());
    return;
  }

  if (path === "/api/wire/restore" && req.method === "POST") {
    // UI「断开」：恢复 Agent 默认网关配置，并清除 preferWired，避免下次启动自动接线
    sendJson(res, 200, { ok: true, wire: restoreOnGatewayDown({ clearPrefer: true }) });
    return;
  }

  if (path === "/api/config" && req.method === "PUT") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: "invalid json" });
      return;
    }
    const next = { ...cfg };
    if (body.port != null) {
      const p = Number(body.port);
      if (Number.isFinite(p) && p > 0) next.port = p;
    }
    if (typeof body.defaultModel === "string") next.defaultModel = body.defaultModel.trim();
    if (body.strategy && typeof body.strategy === "object") {
      next.strategy = { ...next.strategy, ...body.strategy };
      if (Array.isArray(body.strategy.injectedModelIds)) {
        next.strategy.injectedModelIds = body.strategy.injectedModelIds.map(String);
      }
    }
    if (body.cfAiGateway && typeof body.cfAiGateway === "object") {
      next.cfAiGateway = { ...(next.cfAiGateway || {}), ...body.cfAiGateway };
    }
    if (body.rotateLocalKey === true) {
      next.localApiKey = `sk-cizhenyu-${randomUUID().replace(/-/g, "").slice(0, 32)}`;
    }
    if (Array.isArray(body.connections)) {
      next.connections = body.connections.map((c, i) => {
        const prev = (cfg.connections || []).find((x) => x.id === c.id);
        const apiKey =
          c.apiKey === undefined || c.apiKey === null || c.apiKey === ""
            ? prev?.apiKey || ""
            : String(c.apiKey);
        return { ...c, apiKey };
      });
    }
    const saved = saveConfig(next);
    const wire = tryApplyWire();
    sendJson(res, 200, { ...publicConfigView(saved), wire });
    return;
  }

  if (path === "/api/connections" && req.method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: "invalid json" });
      return;
    }
    const providerId = String(body.providerId || "custom").trim();
    const prov = getProvider(providerId);
    const editId = String(body.id || "").trim();
    const prev = editId
      ? (cfg.connections || []).find((x) => x.id === editId)
      : null;
    // 编辑时 apiKey 省略/空串 → 保留原密钥
    const apiKeyRaw = body.apiKey;
    const apiKey =
      apiKeyRaw === undefined || apiKeyRaw === null || String(apiKeyRaw).trim() === ""
        ? prev?.apiKey || ""
        : String(apiKeyRaw).trim();
    if (!apiKey) {
      sendJson(res, 400, { error: "apiKey required" });
      return;
    }
    const saved = upsertConnection(cfg, {
      id: editId || genId("conn"),
      providerId,
      label: body.label || prov?.name || "连接",
      apiKey,
      baseUrl: body.baseUrl || prev?.baseUrl || prov?.baseUrl || "",
      models:
        Array.isArray(body.models) && body.models.length
          ? body.models
          : [...(prev?.models || prov?.models || [])],
      enabled: body.enabled !== false,
      priority: body.priority,
      tier: body.tier || prev?.tier || prov?.tier || "paid",
      capabilities: body.capabilities || prev?.capabilities,
      requestHeaders: body.requestHeaders || prev?.requestHeaders,
      cfAiGateway: body.cfAiGateway || prev?.cfAiGateway,
    });
    const wire = tryApplyWire();
    sendJson(res, 200, { ...publicConfigView(saved), wire });
    return;
  }

  if (path === "/api/cf-ai-gateway" && req.method === "GET") {
    const routePreview = (cfg.connections || [])
      .filter((c) => c.enabled !== false && String(c.apiKey || "").trim())
      .map((c) => ({
        providerId: c.providerId,
        label: c.label,
        supported: providerSupportsGateway(c.providerId),
      }));
    const auth = await resolveCfAuth({ openAuth: false });
    if (!auth.ok) {
      sendJson(res, 200, {
        ok: false,
        needAuth: Boolean(auth.needAuth),
        bridgeOffline: Boolean(auth.bridgeOffline),
        error: auth.error,
        cfAiGateway: cfg.cfAiGateway,
        capableProviders: listGatewayCapableProviders(),
        connections: routePreview,
        mode: "transport",
      });
      return;
    }
    try {
      const gateways = await listGateways(auth.accountId, auth.apiToken);
      sendJson(res, 200, {
        ok: true,
        accountId: auth.accountId,
        gateways,
        cfAiGateway: cfg.cfAiGateway,
        capableProviders: listGatewayCapableProviders(),
        connections: routePreview,
        mode: "transport",
      });
    } catch (e) {
      sendJson(res, 200, {
        ok: false,
        error: e?.message || String(e),
        permissionDenied: Boolean(e?.permissionDenied),
        accountId: auth.accountId,
        cfAiGateway: cfg.cfAiGateway,
        capableProviders: listGatewayCapableProviders(),
        connections: routePreview,
        mode: "transport",
      });
    }
    return;
  }

  if (path === "/api/cf-ai-gateway/ensure" && req.method === "POST") {
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    const auth = await resolveCfAuth({ openAuth: body.openAuth !== false });
    if (!auth.ok) {
      sendJson(res, auth.needAuth ? 409 : 502, {
        ok: false,
        needAuth: Boolean(auth.needAuth),
        bridgeOffline: Boolean(auth.bridgeOffline),
        error: auth.error,
      });
      return;
    }
    const gatewayId = sanitizeGatewayId(body.gatewayId || cfg.cfAiGateway?.gatewayId || "cizhenyu");
    try {
      const ensured = await ensureGateway(auth.accountId, auth.apiToken, gatewayId);
      const saved = saveConfig({
        ...cfg,
        cfAiGateway: {
          ...(cfg.cfAiGateway || {}),
          gatewayId,
          accountId: auth.accountId,
          // 不落盘长期 Token；运行时从 bridge 取
          transportV1: 1,
        },
      });
      sendJson(res, 200, {
        ok: true,
        created: ensured.created,
        gateway: ensured.gateway,
        gateways: ensured.gateways,
        accountId: auth.accountId,
        cfAiGateway: saved.cfAiGateway,
      });
    } catch (e) {
      sendJson(res, 502, {
        ok: false,
        error: e?.message || String(e),
        permissionDenied: Boolean(e?.permissionDenied),
      });
    }
    return;
  }

  /** 启用/保存出站通道（不再创建假商家连接） */
  if (path === "/api/cf-ai-gateway/enable" && req.method === "POST") {
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    const auth = await resolveCfAuth({ openAuth: body.openAuth !== false });
    if (!auth.ok) {
      sendJson(res, auth.needAuth ? 409 : 502, {
        ok: false,
        needAuth: Boolean(auth.needAuth),
        bridgeOffline: Boolean(auth.bridgeOffline),
        error: auth.error,
      });
      return;
    }
    const gatewayId = sanitizeGatewayId(body.gatewayId || cfg.cfAiGateway?.gatewayId || "cizhenyu");
    const enabled = body.enabled !== false;
    try {
      const ensured = enabled
        ? await ensureGateway(auth.accountId, auth.apiToken, gatewayId)
        : { created: false, gateway: { id: gatewayId }, gateways: [] };
      const lanes =
        Array.isArray(body.lanes) && body.lanes.length
          ? body.lanes.map(String)
          : cfg.cfAiGateway?.lanes || ["work"];
      const saved = saveConfig({
        ...cfg,
        connections: (cfg.connections || []).filter(
          (c) => c.providerId !== "cloudflare-ai-gateway",
        ),
        cfAiGateway: {
          ...(cfg.cfAiGateway || {}),
          enabled,
          gatewayId,
          accountId: auth.accountId,
          lanes,
          forceAllLanes: Boolean(body.forceAllLanes),
          useByok: Boolean(body.useByok ?? cfg.cfAiGateway?.useByok),
          transportV1: 1,
          lastSyncedAt: new Date().toISOString(),
        },
      });
      sendJson(res, 200, {
        ok: true,
        created: ensured.created,
        gateway: ensured.gateway,
        message: enabled
          ? `已启用出站通道 AI Gateway「${gatewayId}」（work 档默认经 Gateway；模型仍用「我的连接」）`
          : `已关闭出站通道，请求将直连各商家`,
        ...publicConfigView(saved),
      });
    } catch (e) {
      sendJson(res, 502, {
        ok: false,
        error: e?.message || String(e),
        permissionDenied: Boolean(e?.permissionDenied),
      });
    }
    return;
  }

  /** 兼容旧按钮：转到 enable */
  if (path === "/api/cf-ai-gateway/apply" && req.method === "POST") {
    req.url = "/api/cf-ai-gateway/enable";
    // fallthrough by re-calling is messy; duplicate thin wrapper
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    body.enabled = body.enabled !== false;
    const auth = await resolveCfAuth({ openAuth: body.openAuth !== false });
    if (!auth.ok) {
      sendJson(res, auth.needAuth ? 409 : 502, {
        ok: false,
        needAuth: Boolean(auth.needAuth),
        error: auth.error,
      });
      return;
    }
    const gatewayId = sanitizeGatewayId(body.gatewayId || cfg.cfAiGateway?.gatewayId || "cizhenyu");
    try {
      const ensured = await ensureGateway(auth.accountId, auth.apiToken, gatewayId);
      const saved = saveConfig({
        ...cfg,
        connections: (cfg.connections || []).filter(
          (c) => c.providerId !== "cloudflare-ai-gateway",
        ),
        cfAiGateway: {
          ...(cfg.cfAiGateway || {}),
          enabled: true,
          gatewayId,
          accountId: auth.accountId,
          lanes: ["work"],
          transportV1: 1,
          lastSyncedAt: new Date().toISOString(),
        },
      });
      sendJson(res, 200, {
        ok: true,
        created: ensured.created,
        gateway: ensured.gateway,
        message: `已启用出站通道「${gatewayId}」`,
        ...publicConfigView(saved),
      });
    } catch (e) {
      sendJson(res, 502, {
        ok: false,
        error: e?.message || String(e),
        permissionDenied: Boolean(e?.permissionDenied),
      });
    }
    return;
  }

  if (path === "/api/cf-ai-gateway/sync-byok" && req.method === "POST") {
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    const auth = await resolveCfAuth({ openAuth: body.openAuth !== false });
    if (!auth.ok) {
      sendJson(res, auth.needAuth ? 409 : 502, {
        ok: false,
        needAuth: Boolean(auth.needAuth),
        error: auth.error,
      });
      return;
    }
    const gatewayId = sanitizeGatewayId(body.gatewayId || cfg.cfAiGateway?.gatewayId || "cizhenyu");
    try {
      await ensureGateway(auth.accountId, auth.apiToken, gatewayId);
      const results = await syncProviderKeysToGateway(
        auth.accountId,
        auth.apiToken,
        gatewayId,
        cfg.connections || [],
      );
      const okCount = results.filter((r) => r.ok).length;
      const saved = saveConfig({
        ...cfg,
        cfAiGateway: {
          ...(cfg.cfAiGateway || {}),
          gatewayId,
          accountId: auth.accountId,
          useByok: body.useByok !== false,
          enabled: cfg.cfAiGateway?.enabled !== false ? true : cfg.cfAiGateway?.enabled,
          byokSyncedAt: new Date().toISOString(),
          transportV1: 1,
        },
      });
      sendJson(res, 200, {
        ok: true,
        synced: okCount,
        results,
        message: `已同步 ${okCount}/${results.length} 个商家 Key 到 Gateway BYOK`,
        cfAiGateway: saved.cfAiGateway,
      });
    } catch (e) {
      sendJson(res, 502, {
        ok: false,
        error: e?.message || String(e),
        permissionDenied: Boolean(e?.permissionDenied),
      });
    }
    return;
  }

  if (
    path === `/api/connections/${CF_WORKERS_AI_PROVIDER}/auto` &&
    req.method === "POST"
  ) {
    let body = {};
    try {
      body = await readJson(req);
    } catch {
      body = {};
    }
    const openAuthIfNeeded = body.openAuth !== false;
    let creds;
    try {
      creds = await fetchCfCredentials();
    } catch (e) {
      sendJson(res, 502, {
        error: String(e?.message || e),
        needAuth: false,
        bridgeOffline: true,
      });
      return;
    }
    if (!creds?.authorized || !creds?.accountId || !creds?.apiToken) {
      if (openAuthIfNeeded) {
        try {
          await openCfAuth("Free Token Gateway：一键设置 Cloudflare Workers AI");
        } catch {
          // 开窗失败仍返回 needAuth，由 UI 提示用户去 Deploy 授权
        }
      }
      sendJson(res, 409, {
        error: creds?.message || "Cloudflare 未授权，请先在磁帧鱼客户端完成授权",
        needAuth: true,
      });
      return;
    }
    const accountId = String(creds.accountId).trim();
    const apiToken = String(creds.apiToken).trim();
    const prov = getProvider(CF_WORKERS_AI_PROVIDER);
    const baseUrl = CF_WORKERS_AI_BASE.replace("{account_id}", accountId);
    const existing = (cfg.connections || []).find(
      (c) => c.providerId === CF_WORKERS_AI_PROVIDER,
    );
    const saved = upsertConnection(cfg, {
      id: existing?.id || genId("conn"),
      providerId: CF_WORKERS_AI_PROVIDER,
      label: existing?.label || prov?.name || "Cloudflare Workers AI",
      apiKey: apiToken,
      baseUrl,
      models:
        Array.isArray(existing?.models) && existing.models.length
          ? existing.models
          : [...(prov?.models || [])],
      enabled: true,
      priority: existing?.priority ?? (Number(prov?.defaultPriority) || 10),
      tier: existing?.tier || prov?.tier || "free",
      capabilities: existing?.capabilities,
    });
    const wire = tryApplyWire();
    sendJson(res, 200, {
      ...publicConfigView(saved),
      wire,
      autoConnected: true,
      accountId,
      message: "已使用磁帧鱼 Cloudflare 授权完成 Workers AI 连接",
    });
    return;
  }

  if (path.startsWith("/api/connections/") && req.method === "DELETE") {
    const id = decodeURIComponent(path.slice("/api/connections/".length));
    // 避免误删「…/auto」路径（已在上方处理）
    if (id.includes("/")) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const saved = removeConnection(cfg, id);
    const wire = tryApplyWire();
    sendJson(res, 200, { ...publicConfigView(saved), wire });
    return;
  }

  if (path === "/models" && req.method === "GET") {
    if (!checkAnyAuth(req, cfg)) {
      sendJson(res, 401, { error: { type: "authentication_error", message: "Invalid API key" } });
      return;
    }
    sendJson(res, 200, { data: modelsPayload(cfg) });
    return;
  }

  if (path === "/v1/models" && req.method === "GET") {
    if (!checkAnyAuth(req, cfg)) {
      sendJson(res, 401, { error: { message: "Invalid API key", type: "auth" } });
      return;
    }
    sendJson(res, 200, { object: "list", data: modelsPayload(cfg) });
    return;
  }

  if (path === "/v1/messages" && req.method === "POST") {
    if (!checkAnyAuth(req, cfg)) {
      sendJson(res, 401, {
        type: "error",
        error: { type: "authentication_error", message: "Invalid API key" },
      });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, {
        type: "error",
        error: { type: "invalid_request_error", message: "invalid json" },
      });
      return;
    }
    const result = await proxyAnthropicMessages(loadConfig(), body, {
      headers: req.headers || {},
    });
    if (result.status >= 400) {
      sendJson(res, result.status, result.body, result.headers || {});
      return;
    }
    if (body.stream || result.stream) {
      writeAnthropicSSE(res, result.body, result.headers || {});
      return;
    }
    sendJson(res, result.status, result.body, result.headers || {});
    return;
  }

  if (path === "/v1/chat/completions" && req.method === "POST") {
    if (!checkAnyAuth(req, cfg)) {
      sendJson(res, 401, { error: { message: "Invalid API key", type: "auth" } });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: { message: "invalid json" } });
      return;
    }
    const live = loadConfig();
    const hdrs = req.headers || {};
    if (body.stream) {
      await proxyChatCompletionsStream(live, body, res, { headers: hdrs });
      return;
    }
    const result = await proxyChatCompletions(live, body, { headers: hdrs });
    sendJson(res, result.status, result.body, result.headers || {});
    return;
  }

  if (path === "/v1/embeddings" && req.method === "POST") {
    if (!checkAnyAuth(req, cfg)) {
      sendJson(res, 401, { error: { message: "Invalid API key", type: "auth" } });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: { message: "invalid json" } });
      return;
    }
    const result = await proxyEmbeddings(loadConfig(), body);
    sendJson(res, result.status, result.body, result.headers || {});
    return;
  }

  if (
    (path === "/v1/images/generations" || path === "/images/generations") &&
    req.method === "POST"
  ) {
    if (!checkAnyAuth(req, cfg)) {
      sendJson(res, 401, { error: { message: "Invalid API key", type: "auth" } });
      return;
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: { message: "invalid json" } });
      return;
    }
    const result = await proxyImageGenerations(loadConfig(), body);
    sendJson(res, result.status, result.body, result.headers || {});
    return;
  }

  if (path === "/" || path === "/index.html") {
    serveStatic(res, "index.html");
    return;
  }
  if (path === "/app.js" || path === "/style.css") {
    serveStatic(res, path.slice(1));
    return;
  }

  sendJson(res, 404, { error: "not found", path });
}

const boot = loadConfig();
const port = Number(process.env.CIZHENYU_FREE_TOKEN_PORT || boot.port || defaultPort());
boot.port = port;
saveConfig(boot);
writeFileSync(portPath(), String(port), "utf8");

createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) sendJson(res, 500, { error: String(e?.message || e) });
  });
}).listen(port, "127.0.0.1", () => {
  console.log(`cizhenyu-free-token http://127.0.0.1:${port}`);
  try {
    const w = resumeWireIfPreferred();
    console.log(
      `agent wire models=${(w.models || []).length} dsh=${w.dshWired} opencode=${w.opencodeWired}`,
    );
  } catch (e) {
    console.log(`agent wire status: ${e?.message || e}`);
  }
});

function shutdown() {
  try {
    flushRouteStats();
  } catch {
    /* ignore */
  }
  try {
    flushQuotaLedger();
  } catch {
    /* ignore */
  }
  try {
    flushSticky();
  } catch {
    /* ignore */
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
