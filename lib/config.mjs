import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { configPath, defaultPort, ensureHome } from "./paths.mjs";
import { getProvider } from "./catalog.mjs";
import { gatewayModelId } from "./model_ids.mjs";
import { openConnectionSecrets, sealConnectionSecrets } from "./secrets.mjs";

/** 与 route_pool 保持同名，避免 config↔route_pool 循环依赖 */
export const LOGICAL_AUTO = "cizhenyu/auto";
export const LOGICAL_AUTO_TEXT = "cizhenyu/auto-text";
export const LOGICAL_AUTO_VISION = "cizhenyu/auto-vision";

/**
 * 模型 id 启发式：仅用于「单模型」是否带视觉。
 * 勿用过宽的 flash\b——否则纯文本 flash 也会进视觉池。
 */
const VISION_MODEL_HINT =
  /pixtral|vision|\bvl\b|-vl-|\/vl[.-]|omni|gpt-4o|gpt-4\.1|llama-4-scout|gemini-[234]|gemma-[34]|glm-4(\.\d+)?v|glm-4v|qwen2\.5-vl|qwen2-vl|qwen3-vl|nemotron.*vl|llava|moondream|idefics/i;

/** 整家商家默认可视觉（目录里所有列出的模型都能看图） */
const PROVIDER_ALL_VISION = new Set(["google-ai-studio"]);

export function modelHasCapability(modelId, capability, providerId = "") {
  const mid = String(modelId || "").trim();
  if (!mid) return false;
  if (capability === "text") return true;
  if (capability === "image") {
    const prov = getProvider(providerId);
    const override = prov?.modelCapabilities?.[mid];
    if (Array.isArray(override)) return override.map(String).includes("image");
    if (PROVIDER_ALL_VISION.has(String(providerId || ""))) return true;
    if (Array.isArray(prov?.capabilities) && prov.capabilities.includes("image")) {
      // 商家标了 image，但仍按模型启发式过滤，避免「一家有一个 VL、整池全塞」
      // 例外：PROVIDER_ALL_VISION 已在上面放行
    }
    return VISION_MODEL_HINT.test(mid);
  }
  if (capability === "video") {
    const prov = getProvider(providerId);
    const override = prov?.modelCapabilities?.[mid];
    if (Array.isArray(override)) return override.map(String).includes("video");
    return /video|veo|sora|kling/i.test(mid);
  }
  if (capability === "image_gen") {
    const prov = getProvider(providerId);
    const override = prov?.modelCapabilities?.[mid];
    if (Array.isArray(override)) return override.map(String).includes("image_gen");
    if (Array.isArray(prov?.capabilities) && prov.capabilities.includes("image_gen")) {
      return true;
    }
    return /dall-e|imagen|flux|stable-diffusion|image-gen|gpt-image/i.test(mid);
  }
  return false;
}

/** 连接级能力 = 商家声明 ∪ 各模型启发式（用于是否注入 auto-vision） */
export function inferCapabilities(providerId, models) {
  const prov = getProvider(providerId);
  const caps = new Set(["text"]);
  if (Array.isArray(prov?.capabilities)) {
    for (const c of prov.capabilities) caps.add(String(c));
  }
  if (PROVIDER_ALL_VISION.has(String(providerId || ""))) caps.add("image");
  for (const m of models || []) {
    if (modelHasCapability(m, "image", providerId)) caps.add("image");
    if (modelHasCapability(m, "video", providerId)) caps.add("video");
    if (modelHasCapability(m, "image_gen", providerId)) caps.add("image_gen");
  }
  return [...caps];
}

function genLocalKey() {
  return `sk-cizhenyu-${randomBytes(16).toString("hex")}`;
}

function genId(prefix) {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export function defaultConfig() {
  return {
    version: 2,
    port: defaultPort(),
    localApiKey: genLocalKey(),
    defaultModel: "",
    strategy: {
      /** priority：按 priority 升序；round_robin：可用连接轮询 */
      mode: "priority",
      /**
       * Agent 默认档：work（Workers AI / 付费优先 + 记忆注入）
       * economy：免费轮换，适合闲聊试模
       */
      defaultLane: "work",
      /** 仅 economy 默认 true；work 档忽略除非显式 preferFree:true */
      preferFree: false,
      /** work 档请求前注入 Project Memory 上下文包 */
      injectProjectMemory: true,
      cooldownSeconds: 120,
      modelCooldownSeconds: 300,
      // auto 路径：尽量覆盖「每连接一试」+ 同连接备胎模型，避免 5 次全撞在坏请求/死模型上
      maxAttemptsPerRequest: 10,
      remapOnModelError: true,
      /** P2：同 tier 内略偏好历史成功率更高的 (连接,模型) */
      preferReliable: true,
      /** 配额硬门：economy 默认开；work 可软导向 */
      quotaHardGate: true,
      /** work 档对配额仅 headroom 降权，不硬跳过（付费/Workers） */
      quotaSoftOnWork: true,
      /** sticky 会话粘性（分钟） */
      stickyMinutes: 30,
      stickyHandoff: true,
      /** 健康比例过低时进入 degraded，停止探索 */
      degradedHealthyRatio: 0.5,
      /** 跳过 key health=invalid 的连接 */
      skipInvalidKeys: true,
      /** 可选 prompt 压缩（默认关） */
      promptCompress: false,
      /**
       * 接线时注入各连接物理模型（默认开）。
       * Agent 可选 auto 或任意已连接模型；付费/高级模型可直选，不必走 auto。
       */
      injectPhysicalModels: true,
      /**
       * 可选：仅注入这些网关模型 id（provider/model）。
       * 空数组 = 注入全部已连接物理模型。
       */
      injectedModelIds: [],
      /** 自定义命名剖面（覆盖/扩展内置 coding/fast/smart…） */
      profiles: {},
    },
    /**
     * Cloudflare AI Gateway = 出站通道（不是商家）。
     * enabled 后，支持的连接经 Gateway 转发；模型仍只在 connections 里配置一份。
     */
    cfAiGateway: {
      enabled: false,
      gatewayId: "cizhenyu",
      accountId: "",
      /** 运行时可缓存；勿长期依赖，优先每次从 bridge 取 */
      cfApiToken: "",
      /** 默认仅 work 档走 Gateway；economy 直连免费池 */
      lanes: ["work"],
      forceAllLanes: false,
      /** true：出站不带商家 Key，改用 CF BYOK */
      useByok: false,
      lastSyncedAt: null,
      byokSyncedAt: null,
    },
    /** @type {Array<object>} */
    connections: [],
    updatedAt: new Date().toISOString(),
  };
}

/** 旧版 upstreams → connections（只迁移一次逻辑，读入时规范化） */
function migrateFromUpstreams(raw) {
  if (Array.isArray(raw.connections) && raw.connections.length) {
    return raw.connections;
  }
  const ups = Array.isArray(raw.upstreams) ? raw.upstreams : [];
  return ups.map((u, i) => ({
    id: String(u.id || genId("conn")),
    providerId: "custom",
    label: String(u.name || `上游 ${i + 1}`),
    apiKey: String(u.apiKey || ""),
    baseUrl: String(u.baseUrl || "").trim(),
    models: Array.isArray(u.models) ? u.models.map(String) : [],
    enabled: u.enabled !== false,
    priority: (i + 1) * 10,
    tier: "paid",
    cooldownUntil: 0,
  }));
}

/** 已下线/免费层不可用的 Groq 模型（保留企业专属 id 不在此列） */
const GROQ_DEAD_MODELS = new Set([
  "llama-3.1-8b-instant",
  "llama-3.3-70b-versatile",
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "moonshotai/kimi-k2-instruct",
  "gemma2-9b-it",
  "qwen/qwen3-32b",
  "qwen/qwen3.6-27b",
  "llama3-70b-8192",
  "llama3-8b-8192",
]);

/** Gemini 对「新用户」已不可用或目录已撤的旧 id（自动换成 providers.json 当前目录） */
const GEMINI_DEAD_MODELS = new Set([
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
  "gemini-2.0-flash-001",
  "gemini-2.0-flash-lite-001",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
  "gemini-1.5-flash",
  "gemini-1.5-flash-latest",
  "gemini-1.5-pro",
  "gemini-pro",
  "gemini-pro-vision",
  "gemma-3-27b-it",
  "gemma-3-12b-it",
  "gemma-3-4b-it",
  "gemma-2-27b-it",
  "gemma-2-9b-it",
]);

/** OpenRouter 已不在公开 :free 池的旧 id（2026-11 /models） */
const OPENROUTER_DEAD_FREE = new Set([
  "openrouter/free",
  "meta-llama/llama-3.3-70b-instruct:free",
  "qwen/qwen3-32b:free",
  "deepseek/deepseek-r1:free",
  "mistralai/mistral-small-3.1-24b-instruct:free",
  "cohere/north-mini-code:free",
  "dots-studio/dots-3-note-preview:free",
]);

const CEREBRAS_DEAD = new Set([
  "llama3.1-8b",
  "llama-3.3-70b",
  "qwen-3-32b",
  "zai-glm-4.7",
]);

const ZHIPU_DEAD = new Set([
  "glm-4-flash",
  "glm-4v-flash",
  "glm-z1-flash",
]);

const MOONSHOT_DEAD = new Set([
  "moonshot-v1-8k",
  "moonshot-v1-32k",
  "moonshot-v1-128k",
  "moonshot-v1-auto",
  "moonshot-v1-8k-vision-preview",
  "moonshot-v1-32k-vision-preview",
  "moonshot-v1-128k-vision-preview",
  "kimi-latest",
  "kimi-thinking-preview",
  // K2 系列：官方已对新增用户关闭，并将下线；连接里若残留则回落到 K3 目录
  "kimi-k2",
  "kimi-k2.5",
  "kimi-k2.6",
  "kimi-k2-thinking",
  "kimi-k2-thinking-turbo",
  "kimi-k2-turbo-preview",
  "kimi-k2-0711-preview",
  "kimi-k2-0905-preview",
  "kimi-k2.7-code",
  "kimi-k2.7-code-highspeed",
]);

const COHERE_DEAD = new Set(["command-r", "command-r-plus", "command", "command-light"]);

const MISTRAL_DEAD = new Set(["open-mistral-nemo", "open-mistral-7b"]);

const MINIMAX_DEAD = new Set([
  "MiniMax-Text-01",
  "MiniMax-M1",
  "abab6.5s-chat",
  "abab6.5-chat",
]);

/** 去掉已死 id；若清空则回落到商家目录默认 */
function filterDeadOrCatalog(list, deadSet, prov) {
  const next = list.filter((m) => !deadSet.has(m));
  if (next.length) return next;
  const catalog = [...(prov?.models || [])];
  return catalog.length ? catalog : list;
}

function sanitizeModels(providerId, models, prov) {
  let list = Array.isArray(models) ? models.map((m) => String(m).trim()).filter(Boolean) : [];
  if (providerId === "groq") {
    list = list.filter((m) => !GROQ_DEAD_MODELS.has(m));
  }
  if (providerId === "google-ai-studio") {
    // 2.x / 旧 Gemma 对新账号常 404；统一迁到目录默认
    const hadLegacy =
      list.some((m) => GEMINI_DEAD_MODELS.has(m) || /^gemini-2\./i.test(m) || /^gemma-3/i.test(m));
    list = list.filter(
      (m) => !GEMINI_DEAD_MODELS.has(m) && !/^gemini-2\./i.test(m) && !/^gemma-3/i.test(m),
    );
    if (!list.length || hadLegacy) {
      list = [...(prov?.models || [])];
    }
  }
  if (providerId === "openrouter-free") {
    const allow = new Set(prov?.models || []);
    const filtered = list.filter((m) => allow.has(m) || (m.endsWith(":free") && !OPENROUTER_DEAD_FREE.has(m)));
    // 若用户仍挂着大量已下线 :free，直接换成当前目录
    if (!filtered.length || filtered.length + 2 < list.length) {
      list = [...(prov?.models || [])];
    } else {
      list = filtered;
    }
  }
  if (providerId === "cerebras") list = filterDeadOrCatalog(list, CEREBRAS_DEAD, prov);
  if (providerId === "zhipu") list = filterDeadOrCatalog(list, ZHIPU_DEAD, prov);
  if (providerId === "moonshot") list = filterDeadOrCatalog(list, MOONSHOT_DEAD, prov);
  if (providerId === "cohere") list = filterDeadOrCatalog(list, COHERE_DEAD, prov);
  if (providerId === "mistral") list = filterDeadOrCatalog(list, MISTRAL_DEAD, prov);
  if (providerId === "minimax") list = filterDeadOrCatalog(list, MINIMAX_DEAD, prov);
  if (providerId === "deepseek") {
    // 保证主力 id 在前
    const prefer = ["deepseek-flash", "deepseek-v4-pro"];
    for (const id of prefer.reverse()) {
      if (list.includes(id)) {
        list = [id, ...list.filter((m) => m !== id)];
      }
    }
    if (!list.some((m) => prefer.includes(m)) && (prov?.models || []).length) {
      list = [...prov.models];
    }
  }
  if (!list.length) {
    list = [...(prov?.models || [])];
  }
  return list;
}

function normalizeConnection(c, i = 0) {
  const providerId = String(c.providerId || "custom").trim() || "custom";
  const prov = getProvider(providerId);
  const baseUrl = String(c.baseUrl || prov?.baseUrl || "").trim();
  const models = sanitizeModels(
    providerId,
    Array.isArray(c.models) && c.models.length ? c.models : null,
    prov,
  );
  const capabilities =
    Array.isArray(c.capabilities) && c.capabilities.length
      ? [...new Set(c.capabilities.map(String))]
      : inferCapabilities(providerId, models);
  const modelCooldowns =
    c.modelCooldowns && typeof c.modelCooldowns === "object" ? { ...c.modelCooldowns } : {};
  const modelCooldownMeta =
    c.modelCooldownMeta && typeof c.modelCooldownMeta === "object"
      ? { ...c.modelCooldownMeta }
      : {};
  // 清理过期 / 异常超长冷却（日限额可到 ~25h；更长视为脏数据）
  const now = Date.now();
  const maxCool = now + 25 * 60 * 60 * 1000;
  let cooldownUntil = Number(c.cooldownUntil) > 0 ? Number(c.cooldownUntil) : 0;
  if (cooldownUntil > maxCool) cooldownUntil = 0;
  if (cooldownUntil > 0 && cooldownUntil <= now) cooldownUntil = 0;
  for (const k of Object.keys(modelCooldowns)) {
    const u = Number(modelCooldowns[k] || 0);
    if (!u || u <= now || u > maxCool || (providerId === "groq" && GROQ_DEAD_MODELS.has(k))) {
      delete modelCooldowns[k];
      delete modelCooldownMeta[k];
    }
  }
  const requestHeaders =
    c.requestHeaders && typeof c.requestHeaders === "object"
      ? Object.fromEntries(
          Object.entries(c.requestHeaders)
            .map(([k, v]) => [String(k), String(v ?? "").trim()])
            .filter(([k, v]) => k && v),
        )
      : {};
  const cfAiGateway =
    c.cfAiGateway && typeof c.cfAiGateway === "object" ? { ...c.cfAiGateway } : undefined;
  return {
    id: String(c.id || genId("conn")),
    providerId,
    label: String(c.label || prov?.name || `连接 ${i + 1}`),
    apiKey: String(c.apiKey || ""),
    baseUrl,
    models,
    capabilities,
    enabled: c.enabled !== false,
    priority: Number.isFinite(Number(c.priority)) ? Number(c.priority) : (i + 1) * 10,
    tier: String(c.tier || prov?.tier || "paid"),
    cooldownUntil,
    modelCooldowns,
    modelCooldownMeta,
    limits: c.limits && typeof c.limits === "object" ? { ...c.limits } : undefined,
    modelLimits:
      c.modelLimits && typeof c.modelLimits === "object" ? { ...c.modelLimits } : undefined,
    requestHeaders,
    ...(cfAiGateway ? { cfAiGateway } : {}),
  };
}

export function loadConfig() {
  ensureHome();
  const p = configPath();
  if (!existsSync(p)) {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    const base = defaultConfig();
    const connections = migrateFromUpstreams(raw)
      .map((c, i) => normalizeConnection(c, i))
      // 剥离旧「Gateway 当商家」连接，避免重复模型与双份配置
      .filter((c) => c.providerId !== "cloudflare-ai-gateway");
    return {
      ...base,
      ...raw,
      version: 2,
      localApiKey: String(raw.localApiKey || base.localApiKey),
      port: Number(raw.port) > 0 ? Number(raw.port) : base.port,
      strategy: (() => {
        const merged = {
          ...base.strategy,
          ...(raw.strategy && typeof raw.strategy === "object" ? raw.strategy : {}),
        };
        // 旧配置无 defaultLane：升为 work，并关闭免费优先（P2）
        if (!raw.strategy || raw.strategy.defaultLane == null) {
          merged.defaultLane = "work";
          if (raw.strategy?.preferFree == null) merged.preferFree = false;
          if (raw.strategy?.injectProjectMemory == null) merged.injectProjectMemory = true;
        }
        // 旧默认只注入 3 个 auto：一次性升级为注入物理模型（用户仍可在 UI 关掉）
        if (raw.strategy?.catalogV2 == null) {
          merged.injectPhysicalModels = true;
          merged.catalogV2 = 1;
        }
        if (!Array.isArray(merged.injectedModelIds)) merged.injectedModelIds = [];
        return merged;
      })(),
      cfAiGateway: (() => {
        const merged = {
          ...base.cfAiGateway,
          ...(raw.cfAiGateway && typeof raw.cfAiGateway === "object" ? raw.cfAiGateway : {}),
        };
        // 旧字段 models[] 废弃；transportV1 标记通道形态
        if (merged.transportV1 == null) {
          merged.transportV1 = 1;
          // 若用户以前「接入」过假商家，默认打开通道（仍需 CF 授权）
          if (raw.cfAiGateway?.lastSyncedAt && merged.enabled == null) {
            merged.enabled = true;
          }
        }
        if (!Array.isArray(merged.lanes) || !merged.lanes.length) merged.lanes = ["work"];
        delete merged.models;
        return merged;
      })(),
      connections: openConnectionSecrets(connections),
      // 保留空数组，避免旧字段继续主导
      upstreams: undefined,
    };
  } catch {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
}

export function saveConfig(cfg) {
  ensureHome();
  const connections = openConnectionSecrets(
    (cfg.connections || [])
      .map((c, i) => normalizeConnection(c, i))
      .filter((c) => c.providerId !== "cloudflare-ai-gateway"),
  );
  const nextPlain = {
    version: 2,
    port: cfg.port,
    localApiKey: cfg.localApiKey,
    defaultModel: cfg.defaultModel || "",
    strategy: cfg.strategy || defaultConfig().strategy,
    cfAiGateway: cfg.cfAiGateway || defaultConfig().cfAiGateway,
    connections,
    updatedAt: new Date().toISOString(),
  };
  const nextDisk = {
    ...nextPlain,
    connections: sealConnectionSecrets(nextPlain.connections),
  };
  writeFileSync(configPath(), JSON.stringify(nextDisk, null, 2) + "\n", "utf8");
  return nextPlain;
}

export function publicConnectionView(c) {
  const now = Date.now();
  const modelCooldowns = c.modelCooldowns || {};
  const coolingModels = Object.entries(modelCooldowns)
    .filter(([, until]) => Number(until) > now)
    .map(([id, until]) => ({ id, until: Number(until) }));
  return {
    id: c.id,
    providerId: c.providerId,
    label: c.label,
    baseUrl: c.baseUrl,
    models: c.models || [],
    capabilities: c.capabilities || [],
    enabled: c.enabled !== false,
    priority: c.priority,
    tier: c.tier,
    hasApiKey: Boolean(String(c.apiKey || "").trim()),
    cooldownUntil: c.cooldownUntil || 0,
    cooling: Number(c.cooldownUntil || 0) > now,
    coolingModels,
    requestHeaders: c.requestHeaders || {},
    cfAiGateway: c.cfAiGateway || null,
  };
}

export function publicConfigView(cfg) {
  const injectedModels = listModelIds(cfg);
  return {
    version: cfg.version,
    port: cfg.port,
    localApiKey: cfg.localApiKey,
    defaultModel: cfg.defaultModel || "",
    effectiveDefaultModel: effectiveDefaultModel(cfg),
    injectedModels,
    modelCatalog: listModelCatalog(cfg),
    strategy: cfg.strategy,
    cfAiGateway: cfg.cfAiGateway || defaultConfig().cfAiGateway,
    updatedAt: cfg.updatedAt,
    connections: (cfg.connections || []).map(publicConnectionView),
  };
}

/** baseUrl 仍含 {account_id} 等占位符时不可用（常见于 Cloudflare Workers AI） */
export function baseUrlUsable(url) {
  const u = String(url || "").trim();
  if (!u) return false;
  if (/\{[a-zA-Z0-9_]+\}/.test(u)) return false;
  return true;
}

function connectionReady(c) {
  return (
    c &&
    c.enabled !== false &&
    String(c.apiKey || "").trim() &&
    baseUrlUsable(c.baseUrl) &&
    Array.isArray(c.models) &&
    c.models.length > 0
  );
}

/** 可供 UI 勾选/展示的完整模型目录（含是否注入 Agent） */
export function listModelCatalog(cfg) {
  const allow = Array.isArray(cfg.strategy?.injectedModelIds)
    ? cfg.strategy.injectedModelIds.map(String).filter(Boolean)
    : [];
  const allowSet = new Set(allow);
  const injectAllPhysical = Boolean(cfg.strategy?.injectPhysicalModels !== false);
  const rows = [];

  const pushLogical = (id, title) => {
    rows.push({
      id,
      upstreamModelId: id,
      providerId: "cizhenyu",
      connectionId: null,
      label: title,
      tier: "logical",
      logical: true,
      injected: true,
    });
  };

  let hasText = false;
  let hasVision = false;
  for (const c of cfg.connections || []) {
    if (!connectionReady(c)) continue;
    const caps = c.capabilities?.length
      ? c.capabilities
      : inferCapabilities(c.providerId, c.models);
    if (caps.includes("text") || caps.includes("image")) hasText = true;
    if (caps.includes("image")) hasVision = true;
  }
  if (hasText || hasVision) pushLogical(LOGICAL_AUTO, "自动分流（文本/看图）");
  if (hasText) pushLogical(LOGICAL_AUTO_TEXT, "自动文本池");
  if (hasVision) pushLogical(LOGICAL_AUTO_VISION, "自动视觉池");
  if (hasText) {
    pushLogical("cizhenyu/auto:coding", "剖面·编程");
    pushLogical("cizhenyu/auto:fast", "剖面·最快");
    pushLogical("cizhenyu/auto:smart", "剖面·更强");
    pushLogical("cizhenyu/auto:long-context", "剖面·长上下文");
  }
  if (hasVision) pushLogical("cizhenyu/auto:vision", "剖面·视觉");

  for (const c of cfg.connections || []) {
    if (!connectionReady(c)) continue;
    for (const m of c.models || []) {
      const upstream = String(m || "").trim();
      if (!upstream) continue;
      const id = gatewayModelId(c.providerId, upstream);
      const injected =
        injectAllPhysical && (allowSet.size === 0 || allowSet.has(id) || allowSet.has(upstream));
      rows.push({
        id,
        upstreamModelId: upstream,
        providerId: c.providerId,
        connectionId: c.id,
        label: c.label,
        tier: c.tier,
        logical: false,
        injected,
      });
    }
  }
  return rows;
}

/** Agent 接线用的模型列表：auto-* +（默认）全部物理模型 provider/model */
export function listModelIds(cfg) {
  const catalog = listModelCatalog(cfg);
  const out = [];
  for (const row of catalog) {
    if (!row.injected) continue;
    if (!out.includes(row.id)) out.push(row.id);
  }
  const def = String(cfg.defaultModel || "").trim();
  if (def && !out.includes(def)) out.unshift(def);
  return out;
}

export function effectiveDefaultModel(cfg) {
  let def = String(cfg.defaultModel || "").trim();
  const models = listModelIds(cfg);
  // P3：旧默认 auto-text 升为 auto（仍保留列表中的 auto-text 供钉死）
  if (def === LOGICAL_AUTO_TEXT && models.includes(LOGICAL_AUTO)) def = LOGICAL_AUTO;
  if (def) return def;
  if (models.includes(LOGICAL_AUTO)) return LOGICAL_AUTO;
  if (models.includes(LOGICAL_AUTO_TEXT)) return LOGICAL_AUTO_TEXT;
  return models[0] || "";
}

export function upsertConnection(cfg, patch) {
  const list = [...(cfg.connections || [])];
  const idx = list.findIndex((c) => c.id === patch.id);
  if (idx >= 0) {
    list[idx] = normalizeConnection({ ...list[idx], ...patch }, idx);
  } else {
    list.push(normalizeConnection({ ...patch, id: patch.id || genId("conn") }, list.length));
  }
  return saveConfig({ ...cfg, connections: list });
}

export function removeConnection(cfg, id) {
  const list = (cfg.connections || []).filter((c) => c.id !== id);
  return saveConfig({ ...cfg, connections: list });
}

export { genId, normalizeConnection };
