/**
 * Free Token 纯控制面直连同步器（Control-Plane Direct Wiring）：
 * - 不再通过本地 :20188 HTTP 代理中转聊天流量，也不再注入 cizhenyu/auto 虚拟混池；
 * - 统一管理各商家 API Key、模型能力画像与 Cloudflare AI Gateway 出站地址；
 * - 一键生成并同步原生直连配置到：
 *   1. DSH (`dsh_agent`)：通过内置 `@deepseek-ai/dsh-llm-pi-ai` + `llm-deepseek` 原生真流式直连（保留 32K~128K 原生输出上限与 Thinking）；
 *   2. OpenCode (`opencode_agent`)：按真实 providerId 写入 `opencode.json` 原生 `provider` 字典（真流式直连或直连 CF AI Gateway）。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  copyFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { homeDir } from "./paths.mjs";
import { loadConfig, baseUrlUsable } from "./config.mjs";
import { getProvider } from "./catalog.mjs";
import { cfSlugForProvider, sanitizeGatewayId } from "./cf_ai_gateway.mjs";
import { resolveModelProfile } from "./model_policy.mjs";
import {
  OFFICIAL_DEEPSEEK_MODELS,
  isGatewayLocalKey,
  loadOfficialDeepseek,
  saveOfficialDeepseek,
  hasOfficialDeepseekKey,
} from "./official_deepseek.mjs";

const STATE_NAME = "agent-wire.json";
const LEGACY_MANAGED_PROVIDER = "cizhenyu-free-token";
const DSH_OPS_ENV = ".cizhenyu-ops-env.json";
const DSH_CORDIS_BAK = "dsh-cordis.bak.yml";
const DSH_CORDIS_BEGIN = "# --- cizhenyu-free-token-begin ---";
const DSH_CORDIS_END = "# --- cizhenyu-free-token-end ---";
const CRED_PREFIX = "CIZHENYU_FT_KEY_";

function systemRoot() {
  const fromEnv = String(process.env.CIZHENYU_SYSTEM_ROOT || "").trim();
  if (fromEnv) return fromEnv;
  const candidates = [
    join(homeDir(), "..", "..", ".."),
    join(homeDir(), "..", ".."),
  ];
  for (const c of candidates) {
    if (existsSync(join(c, "agents", "dsh_agent")) || existsSync(join(c, "agents"))) {
      return c;
    }
  }
  return candidates[0];
}

function agentsDir() {
  return join(systemRoot(), "agents");
}

function statePath() {
  return join(homeDir(), STATE_NAME);
}

function cordisBakPath() {
  return join(homeDir(), DSH_CORDIS_BAK);
}

export function loadState() {
  const p = statePath();
  if (!existsSync(p)) return { active: false };
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { active: false };
  }
}

/** 进程启动时：若用户曾启用控制面同步则自动校验并恢复直连配置 */
export function resumeWireIfPreferred() {
  const st = loadState();
  if (st?.preferWired || st?.active) {
    return applyOnGatewayUp();
  }
  return wireStatus();
}

function saveState(st) {
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(st, null, 2) + "\n", "utf8");
}

function dshHome() {
  return join(agentsDir(), "dsh_agent", "home");
}

function dshInstalled() {
  const root = join(agentsDir(), "dsh_agent");
  return existsSync(join(root, "package.json")) || existsSync(join(root, "node_modules"));
}

function dshCordisPatchPath(profile = "web") {
  return join(dshHome(), "profiles", profile, "cordis.patch.yml");
}

function dshCordisPatchPaths() {
  const webPath = dshCordisPatchPath("web");
  const headlessPath = dshCordisPatchPath("headless");
  const list = [webPath];
  if (existsSync(headlessPath) || existsSync(dirname(headlessPath))) {
    list.push(headlessPath);
  }
  return list;
}

function opencodeJsonPath() {
  return join(agentsDir(), "opencode_agent", "home", "config", "opencode", "opencode.json");
}

function opencodeInstalled() {
  const root = join(agentsDir(), "opencode_agent");
  return (
    existsSync(join(root, "package.json")) ||
    existsSync(join(root, ".cizhenyu-installed")) ||
    existsSync(opencodeJsonPath())
  );
}

function sanitizeRouteKey(raw) {
  return (
    String(raw || "custom")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "custom"
  );
}

function credEnvKeyForRoute(routeKey) {
  return `${CRED_PREFIX}${routeKey.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

function yamlQuote(s) {
  return JSON.stringify(String(s));
}

/** 纠偏旧版遗留的非法 provider: cizhenyu-free-token */
function sanitizeDshProvider(raw) {
  return String(raw || "").replace(
    /^(\s*provider\s*:\s*)(?:["']?cizhenyu-free-token["']?)\s*$/gm,
    "$1deepseek-official",
  );
}

function isTopLevelYamlItem(line) {
  return /^- /.test(line) || line.startsWith("#");
}

function removeTopLevelYamlItems(raw, shouldDrop) {
  const lines = String(raw || "").split(/\r?\n/);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("- id:")) {
      const block = [line];
      i += 1;
      while (i < lines.length && !isTopLevelYamlItem(lines[i])) {
        block.push(lines[i]);
        i += 1;
      }
      if (!shouldDrop(block.join("\n"))) out.push(...block);
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

function stripDshCordisManaged(raw) {
  let text = String(raw || "");
  const begin = text.indexOf(DSH_CORDIS_BEGIN);
  if (begin >= 0) {
    const end = text.indexOf(DSH_CORDIS_END, begin);
    if (end < 0) text = text.slice(0, begin);
    else {
      const after = text.slice(end + DSH_CORDIS_END.length).replace(/^\r?\n/, "");
      text = text.slice(0, begin) + after;
    }
  }
  text = removeTopLevelYamlItems(text, (block) => {
    if (block.startsWith("- id: llm-deepseek")) {
      return block.includes("127.0.0.1:") || block.includes("cizhenyu/auto");
    }
    if (block.startsWith("- id: llm-pi-ai") && block.includes(CRED_PREFIX)) {
      return true;
    }
    if (block.startsWith("- id: agent-default-model")) {
      return block.includes(LEGACY_MANAGED_PROVIDER) || block.includes("cizhenyu/auto");
    }
    return false;
  });
  return sanitizeDshProvider(text).trimEnd();
}

function readDeepseekKeyFromCredentials() {
  const path = join(dshHome(), ".credentials.yaml");
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("DEEPSEEK_API_KEY:")) {
      return t.slice("DEEPSEEK_API_KEY:".length).trim().replace(/^"|"$/g, "");
    }
  }
  const inline = raw.match(/refs\s*:\s*\{[^}]*\bDEEPSEEK_API_KEY\s*:\s*([^,}\n]+)/);
  if (inline) {
    return String(inline[1] || "").trim().replace(/^["']|["']$/g, "");
  }
  return null;
}

/**
 * 批量同步凭据键值到 DSH `.credentials.yaml` 的 `refs:` 节点（同时清理旧版 sk-cizhenyu-* 伪密钥）。
 */
function syncDshCredentialRefs(entries = {}, { removeManaged = false } = {}) {
  const path = join(dshHome(), ".credentials.yaml");
  mkdirSync(dirname(path), { recursive: true });
  let raw = existsSync(path)
    ? readFileSync(path, "utf8")
    : "version: 1\nrecords: {}\nrefs: {}\n";

  // 展开单行 inline refs
  raw = raw.replace(
    /^(\s*refs\s*:)\s*\{\s*DEEPSEEK_API_KEY\s*:\s*([^}\n]+)\s*\}\s*$/m,
    (_, head, val) => `${head}\n  DEEPSEEK_API_KEY: ${String(val).trim()}`,
  );

  const incomingKeys = new Set(Object.keys(entries));
  const lines = raw.split(/\r?\n/).filter((line) => {
    const m = line.match(/^\s+([A-Z0-9_]+)\s*:\s*(.*)$/);
    if (!m) return true;
    const keyName = m[1];
    const keyVal = m[2].trim().replace(/^["']|["']$/g, "");
    if (keyName === "DEEPSEEK_API_KEY" && isGatewayLocalKey(keyVal)) return false;
    if (removeManaged && keyName.startsWith(CRED_PREFIX)) return false;
    if (incomingKeys.has(keyName)) return false;
    return true;
  });

  let text = lines.join("\n");
  text = text.replace(/^\s*refs\s*:\s*\{\s*\}\s*\r?\n(?:\s+\S.*\r?\n)*/m, "refs: {}\n");

  const refLines = Object.entries(entries)
    .filter(([, val]) => String(val || "").trim())
    .map(([k, val]) => `  ${k}: ${yamlQuote(String(val).trim())}`);

  if (refLines.length > 0) {
    const block = refLines.join("\n");
    if (/^\s*refs\s*:\s*\{\s*\}\s*$/m.test(text)) {
      text = text.replace(/^\s*refs\s*:\s*\{\s*\}\s*$/m, `refs:\n${block}`);
    } else if (/^\s*refs\s*:\s*$/m.test(text)) {
      text = text.replace(/^\s*refs\s*:\s*$/m, `refs:\n${block}`);
    } else if (/^\s*refs\s*:/m.test(text)) {
      text = text.replace(/^(\s*refs\s*:)\s*\r?\n/m, `$1\n${block}\n`);
    } else {
      text = `${text.trimEnd()}\nrefs:\n${block}\n`;
    }
  } else if (!/^\s*refs\s*:/m.test(text)) {
    text = `${text.trimEnd()}\nrefs: {}\n`;
  } else {
    text = text.replace(/^(\s*refs\s*:)\s*$/m, "$1 {}");
  }

  text = text.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  writeFileSync(path, text, "utf8");
}

/**
 * 构建所有已启用商家的「直连 / CF AI Gateway 出站」路由表（彻底绕过本地 :20188 代理）。
 */
export function buildDirectRoutes(cfg) {
  const gw = cfg?.cfAiGateway || {};
  const gwEnabled = Boolean(gw.enabled && String(gw.accountId || "").trim() && String(gw.cfApiToken || "").trim());
  const gwId = sanitizeGatewayId(gw.gatewayId || "cizhenyu");
  const gwAccountId = String(gw.accountId || "").trim();
  const gwToken = String(gw.cfApiToken || "").trim();
  const useByok = Boolean(gw.useByok);

  const routes = [];
  const usedKeys = new Set();

  for (const conn of cfg.connections || []) {
    if (!conn || conn.enabled === false) continue;
    const apiKey = String(conn.apiKey || "").trim();
    if (!apiKey || !baseUrlUsable(conn.baseUrl)) continue;

    const providerMeta = getProvider(conn.providerId);
    let routeKey = sanitizeRouteKey(conn.providerId || conn.id);
    if (usedKeys.has(routeKey)) {
      routeKey = sanitizeRouteKey(`${routeKey}-${String(conn.id || "").slice(-4)}`);
    }
    usedKeys.add(routeKey);

    let directBaseUrl = String(conn.baseUrl || "").trim().replace(/\/+$/, "");
    let headers = null;
    let viaGateway = false;
    let effectiveApiKey = apiKey;

    if (gwEnabled) {
      const slug = cfSlugForProvider(conn.providerId);
      if (slug) {
        if (conn.providerId === "cloudflare-workers-ai") {
          directBaseUrl = `https://api.cloudflare.com/client/v4/accounts/${gwAccountId}/ai/v1`;
          headers = {
            "cf-aig-authorization": `Bearer ${gwToken}`,
            "cf-aig-gateway-id": gwId,
          };
          effectiveApiKey = gwToken;
          viaGateway = true;
        } else if (conn.providerId === "google-ai-studio") {
          directBaseUrl = `https://gateway.ai.cloudflare.com/v1/${gwAccountId}/${gwId}/compat`;
          headers = { "cf-aig-authorization": `Bearer ${gwToken}` };
          if (useByok) effectiveApiKey = gwToken;
          viaGateway = true;
        } else {
          directBaseUrl = `https://gateway.ai.cloudflare.com/v1/${gwAccountId}/${gwId}/${slug}`;
          headers = { "cf-aig-authorization": `Bearer ${gwToken}` };
          if (useByok) effectiveApiKey = gwToken;
          viaGateway = true;
        }
      }
    }

    const models = (conn.models || [])
      .map((m) => String(m || "").trim())
      .filter(Boolean)
      .map((modelId) => {
        const effectiveModelId =
          viaGateway && conn.providerId === "google-ai-studio" && !modelId.startsWith("google-ai-studio/")
            ? `google-ai-studio/${modelId}`
            : modelId;
        const profile = resolveModelProfile(conn.providerId, modelId, providerMeta);
        return {
          ...profile,
          upstreamModelId: effectiveModelId,
        };
      });

    if (models.length === 0) continue;

    const protocol = String(providerMeta?.protocol || "openai").toLowerCase();
    routes.push({
      routeKey,
      providerId: conn.providerId,
      connectionId: conn.id,
      displayName: String(conn.label || providerMeta?.name || routeKey),
      protocol,
      baseUrl: directBaseUrl,
      apiKey: effectiveApiKey,
      apiKeyEnv: credEnvKeyForRoute(routeKey),
      headers,
      viaGateway,
      gatewayId: viaGateway ? gwId : null,
      models,
    });
  }

  return routes;
}

/** 选出默认激活的真实物理模型（优先 cfg.defaultModel，其次最高工程评级模型） */
function pickDefaultRouteAndModel(cfg, routes) {
  const explicit = String(cfg?.defaultModel || "").trim();
  if (explicit && explicit.includes("/") && !explicit.startsWith("cizhenyu/auto")) {
    const slashIdx = explicit.indexOf("/");
    const wantProv = explicit.slice(0, slashIdx);
    const wantModel = explicit.slice(slashIdx + 1);
    const hitRoute = routes.find((r) => r.routeKey === wantProv || r.providerId === wantProv);
    const hitModel = hitRoute?.models.find(
      (m) => m.modelId === wantModel || m.upstreamModelId === wantModel,
    );
    if (hitRoute && hitModel) {
      return { route: hitRoute, model: hitModel };
    }
  }
  // 优先选 flagship / standard 工程级模型，避免误把轻量模型设为默认
  for (const tier of ["flagship", "standard", "light"]) {
    for (const r of routes) {
      const hit = r.models.find((m) => m.agentTier === tier);
      if (hit) return { route: r, model: hit };
    }
  }
  return routes[0] && routes[0].models[0] ? { route: routes[0], model: routes[0].models[0] } : null;
}

/**
 * Free Token 职责边界（控制面直连）：
 * - 只把上游真实协议能力接到 DSH/OpenCode（含 thinkingFormat），让原生 UI / 各业务工具能选思考档位；
 * - 不在此替 WebDesign 等业务工具写工程默认（默认档位、任务策略由业务工具或原生 Agent UI 决定）。
 *
 * 对 66opc / DeepSeek OpenAI 兼容面：不传 thinking 时上游常默认开思考，
 * 仅 `reasoningEfforts:false` 不够（等于不发字段）。必须声明 thinkingFormat=deepseek
 * 且暴露带 off 的 reasoningEfforts，调用方选 off 时才能发出 thinking.disabled。
 */
function providerNeedsThinkingControl(route) {
  const pid = String(route?.providerId || route?.routeKey || "").toLowerCase();
  if (pid === "discount-token" || pid === "deepseek") return true;
  const base = String(route?.baseUrl || "").toLowerCase();
  if (/66opc\.com|api\.deepseek\.com/.test(base)) return true;
  return (route?.models || []).some((m) =>
    /deepseek/i.test(String(m?.modelId || m?.upstreamModelId || "")),
  );
}

function buildDshPiAiBlock(routes, defaultSel) {
  const lines = [DSH_CORDIS_BEGIN];
  // NOTE: 不再覆写 DSH 内置的 llm-deepseek（Anthropic 适配器，专供官方 deepseek-chat / deepseek-reasoner）。
  // Free Token 托管的所有商家（含 deepseek OpenAI 兼容端点）统一通过内置 @deepseek-ai/dsh-llm-pi-ai
  // 按各自真实协议（openai-completions / anthropic-messages）与真实 baseURL 直连，避免协议错配导致 404。
  if (routes.length > 0) {
    lines.push("- id: llm-pi-ai");
    lines.push("  name: '@deepseek-ai/dsh-llm-pi-ai'");
    lines.push("  config:");
    lines.push("    providers:");
    for (const r of routes) {
      const apiProto = r.protocol === "anthropic" ? "anthropic-messages" : "openai-completions";
      const maxCtx = Math.max(...r.models.map((m) => m.contextTokens || 128000));
      const maxOut = Math.max(...r.models.map((m) => m.maxOutputTokens || 16384));
      const exposeThinkingControl =
        apiProto === "openai-completions" && providerNeedsThinkingControl(r);
      lines.push(`      ${r.routeKey}:`);
      lines.push(`        displayName: ${yamlQuote(r.displayName)}`);
      lines.push(`        api: ${yamlQuote(apiProto)}`);
      lines.push(`        baseURL: ${yamlQuote(r.baseUrl)}`);
      lines.push(`        apiKeyEnv: ${yamlQuote(r.apiKeyEnv)}`);
      lines.push(`        defaultContextWindow: ${maxCtx}`);
      lines.push(`        defaultMaxTokens: ${maxOut}`);
      if (exposeThinkingControl) {
        lines.push("        compat:");
        lines.push("          thinkingFormat: deepseek");
      }
      if (r.headers && Object.keys(r.headers).length > 0) {
        lines.push("        headers:");
        for (const [hk, hv] of Object.entries(r.headers)) {
          lines.push(`          ${hk}: ${yamlQuote(hv)}`);
        }
      }
      lines.push("        models:");
      for (const m of r.models) {
        const inputs = m.capabilities.includes("vision") ? ["text", "image"] : ["text"];
        const isReasoning = m.capabilities.includes("reasoning");
        lines.push(`          - id: ${yamlQuote(m.upstreamModelId)}`);
        lines.push(`            name: ${yamlQuote(m.modelId)}`);
        lines.push(`            contextWindow: ${m.contextTokens}`);
        lines.push(`            maxTokens: ${m.maxOutputTokens}`);
        if (exposeThinkingControl) {
          // 暴露 off/high(/max) 供原生 UI 与业务工具选择；默认选哪档不由 Free Token 决定
          lines.push("            reasoningEfforts:");
          lines.push("              off: disabled");
          lines.push("              high: high");
          if (isReasoning) {
            lines.push("              max: max");
          }
        } else if (!isReasoning) {
          lines.push("            reasoningEfforts: false");
        }
        lines.push("            input:");
        for (const inp of inputs) lines.push(`              - ${inp}`);
      }
    }
  }

  if (defaultSel) {
    lines.push("- id: agent-default-model");
    lines.push("  name: '@deepseek-ai/dsh-agent-default-model'");
    lines.push("  config:");
    lines.push(`    provider: ${yamlQuote(defaultSel.route.routeKey)}`);
    lines.push(`    model: ${yamlQuote(defaultSel.model.upstreamModelId)}`);
  }

  lines.push(DSH_CORDIS_END);
  lines.push("");
  return lines.join("\n");
}

function applyDshDirect(routes, defaultSel) {
  const home = dshHome();
  mkdirSync(home, { recursive: true });

  // 彻底删除旧版代理环境变量文件（不再把 DEEPSEEK_BASE_URL 指向 127.0.0.1:20188）
  try {
    unlinkSync(join(home, DSH_OPS_ENV));
  } catch {
    /* ignore */
  }
  try {
    unlinkSync(join(home, ".cizhenyu-free-token-env.json"));
  } catch {
    /* ignore */
  }

  // 抢救并保留官方 DeepSeek Key
  const curKey = readDeepseekKeyFromCredentials();
  if (curKey && !isGatewayLocalKey(curKey)) {
    saveOfficialDeepseek(curKey);
  }
  const credEntries = {};
  const official = loadOfficialDeepseek();
  const deepseekRoute = routes.find((r) => r.providerId === "deepseek");
  const realDeepseekKey = deepseekRoute?.apiKey || official.apiKey || "";
  if (realDeepseekKey && !isGatewayLocalKey(realDeepseekKey)) {
    credEntries.DEEPSEEK_API_KEY = realDeepseekKey;
  }
  for (const r of routes) {
    credEntries[r.apiKeyEnv] = r.apiKey;
  }
  syncDshCredentialRefs(credEntries, { removeManaged: true });

  const block = buildDshPiAiBlock(routes, defaultSel);
  for (const p of dshCordisPatchPaths()) {
    mkdirSync(dirname(p), { recursive: true });
    let raw = existsSync(p) ? readFileSync(p, "utf8") : "";
    raw = stripDshCordisManaged(raw);
    const next = raw.trimEnd() ? `${raw.trimEnd()}\n${block}` : block;
    writeFileSync(p, next, "utf8");
  }
}

function backupDsh() {
  const bak = {
    hadDeepseekKey: false,
    deepseekApiKey: null,
    hadCordis: false,
    cordisSavedTo: null,
  };
  const key = readDeepseekKeyFromCredentials();
  if (key && !isGatewayLocalKey(key)) {
    bak.hadDeepseekKey = true;
    bak.deepseekApiKey = key;
    saveOfficialDeepseek(key);
  } else {
    const existing = loadOfficialDeepseek();
    if (existing.apiKey) {
      bak.hadDeepseekKey = true;
      bak.deepseekApiKey = existing.apiKey;
    }
  }
  const cordisPath = dshCordisPatchPath("web");
  if (existsSync(cordisPath)) {
    if (!existsSync(cordisBakPath())) {
      copyFileSync(cordisPath, cordisBakPath());
    }
    bak.hadCordis = true;
    bak.cordisSavedTo = DSH_CORDIS_BAK;
  }
  return bak;
}

function restoreDsh(bak) {
  const home = dshHome();
  try {
    unlinkSync(join(home, DSH_OPS_ENV));
  } catch {
    /* ignore */
  }
  const webPath = dshCordisPatchPath("web");
  const bakFile = cordisBakPath();
  if (bak?.hadCordis && existsSync(bakFile)) {
    mkdirSync(dirname(webPath), { recursive: true });
    writeFileSync(webPath, sanitizeDshProvider(readFileSync(bakFile, "utf8")), "utf8");
    try {
      unlinkSync(bakFile);
    } catch {
      /* ignore */
    }
  } else if (existsSync(webPath)) {
    const cleaned = stripDshCordisManaged(readFileSync(webPath, "utf8"));
    writeFileSync(webPath, cleaned ? `${cleaned}\n` : "", "utf8");
  }

  const headlessPath = dshCordisPatchPath("headless");
  if (existsSync(headlessPath)) {
    const cleaned = stripDshCordisManaged(readFileSync(headlessPath, "utf8"));
    writeFileSync(headlessPath, cleaned ? `${cleaned}\n` : "", "utf8");
  }

  const official = loadOfficialDeepseek();
  const restoreKey =
    (bak?.deepseekApiKey && !isGatewayLocalKey(bak.deepseekApiKey) && bak.deepseekApiKey) ||
    (official.apiKey && !isGatewayLocalKey(official.apiKey) && official.apiKey) ||
    "";
  syncDshCredentialRefs(restoreKey ? { DEEPSEEK_API_KEY: restoreKey } : {}, {
    removeManaged: true,
  });
}

function backupOpencode() {
  const path = opencodeJsonPath();
  if (!existsSync(path)) return { model: null, managedProviderKeys: [], _hadFile: false };
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return {
      model: Object.prototype.hasOwnProperty.call(v, "model") ? v.model : null,
      managedProviderKeys: [],
      _hadFile: true,
    };
  } catch {
    return { model: null, managedProviderKeys: [], _hadFile: true };
  }
}

function applyOpencodeDirect(routes, defaultSel, previousManagedKeys = []) {
  const path = opencodeJsonPath();
  mkdirSync(dirname(path), { recursive: true });
  let root = {};
  if (existsSync(path)) {
    try {
      root = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      root = {};
    }
  }
  if (!root || typeof root !== "object") root = {};
  const existingProviders =
    root.provider && typeof root.provider === "object" ? { ...root.provider } : {};

  // 清除旧版代理 provider 及上一轮本工具托管的 provider key（保留用户自定义 provider）
  delete existingProviders[LEGACY_MANAGED_PROVIDER];
  for (const oldKey of previousManagedKeys || []) {
    delete existingProviders[oldKey];
  }

  const managedKeys = [];
  for (const r of routes) {
    const npmPkg =
      r.protocol === "anthropic" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible";
    const modelsMap = {};
    for (const m of r.models) {
      modelsMap[m.upstreamModelId] = {
        name: m.modelId,
        limit: {
          context: m.contextTokens,
          output: m.maxOutputTokens,
        },
      };
    }
    const options = {
      baseURL: r.baseUrl,
      apiKey: r.apiKey,
      ...(r.headers && Object.keys(r.headers).length > 0 ? { headers: r.headers } : {}),
    };
    existingProviders[r.routeKey] = {
      npm: npmPkg,
      name: r.viaGateway ? `${r.displayName} (CF Gateway)` : r.displayName,
      options,
      models: modelsMap,
    };
    managedKeys.push(r.routeKey);
  }

  root.provider = existingProviders;
  if (defaultSel) {
    root.model = `${defaultSel.route.routeKey}/${defaultSel.model.upstreamModelId}`;
  }
  writeFileSync(path, JSON.stringify(root, null, 2) + "\n", "utf8");
  return managedKeys;
}

function restoreOpencode(bak) {
  const path = opencodeJsonPath();
  if (!existsSync(path)) return;
  let root;
  try {
    root = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return;
  }
  if (!root || typeof root !== "object") return;
  if (root.provider && typeof root.provider === "object") {
    delete root.provider[LEGACY_MANAGED_PROVIDER];
    for (const k of bak?.managedProviderKeys || []) {
      delete root.provider[k];
    }
    if (Object.keys(root.provider).length === 0) delete root.provider;
  }
  if (bak?.model != null && !String(bak.model).startsWith(`${LEGACY_MANAGED_PROVIDER}/`)) {
    root.model = bak.model;
  } else if (String(root.model || "").startsWith(`${LEGACY_MANAGED_PROVIDER}/`)) {
    delete root.model;
  }
  writeFileSync(path, JSON.stringify(root, null, 2) + "\n", "utf8");
}

function killPidFile(pidFile) {
  if (!existsSync(pidFile)) return false;
  let pid = 0;
  try {
    pid = Number(readFileSync(pidFile, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  try {
    unlinkSync(pidFile);
  } catch {
    /* ignore */
  }
  return true;
}

function bounceAgentsAfterWire() {
  const notes = [];
  const dshRoot = join(agentsDir(), "dsh_agent");
  if (killPidFile(join(dshRoot, ".cizhenyu-web.pid"))) {
    try {
      unlinkSync(join(dshRoot, ".cizhenyu-web.url"));
    } catch {
      /* ignore */
    }
    notes.push("dsh-restart-required");
  }
  const ocHome = join(agentsDir(), "opencode_agent", "home");
  if (killPidFile(join(ocHome, ".cizhenyu-opencode.pid"))) {
    notes.push("opencode-restart-required");
  }
  return notes;
}

function dshCordisWired() {
  const path = dshCordisPatchPath("web");
  if (!existsSync(path)) return false;
  const raw = readFileSync(path, "utf8");
  if (new RegExp(`^\\s*provider\\s*:\\s*["']?${LEGACY_MANAGED_PROVIDER}["']?\\s*$`, "m").test(raw)) {
    return false;
  }
  return raw.includes(DSH_CORDIS_BEGIN) && (raw.includes("llm-pi-ai") || raw.includes("llm-deepseek"));
}

export function wireStatus() {
  const st = loadState();
  const cfg = loadConfig();
  const routes = buildDirectRoutes(cfg);
  const models = routes.flatMap((r) => r.models.map((m) => `${r.routeKey}/${m.modelId}`));
  const active = Boolean(st.active);
  const official = hasOfficialDeepseekKey();
  const managedOcKeys = st?.opencode?.managedProviderKeys || [];

  return {
    mode: "control-plane-direct",
    active,
    dshInstalled: dshInstalled(),
    opencodeInstalled: opencodeInstalled(),
    dshWired: Boolean(active && dshCordisWired()),
    opencodeWired: Boolean(
      active &&
        existsSync(opencodeJsonPath()) &&
        (() => {
          try {
            const v = JSON.parse(readFileSync(opencodeJsonPath(), "utf8"));
            return managedOcKeys.some((k) => Boolean(v?.provider?.[k]));
          } catch {
            return false;
          }
        })(),
    ),
    cfGatewayEnabled: Boolean(cfg.cfAiGateway?.enabled),
    defaultModel: st.defaultModel || models[0] || "",
    models,
    routeCount: routes.length,
    officialDeepseek: official,
    upstreamCount: routes.length,
    note: "已采用纯控制面直连模式：Agent 原生真流式直连上游或 Cloudflare AI Gateway，不经过本地代理中转，无 8K 输出截断。",
  };
}

export function applyOnGatewayUp() {
  const cfg = loadConfig();
  const routes = buildDirectRoutes(cfg);
  if (routes.length === 0 && !hasOfficialDeepseekKey()) {
    throw new Error("尚未配置任何可用商家 Key，请先在商家目录添加并启用至少一个连接");
  }
  const defaultSel = pickDefaultRouteAndModel(cfg, routes);
  const st = loadState();
  if (!st.active) {
    st.dsh = dshInstalled() ? backupDsh() : null;
    st.opencode = opencodeInstalled() ? backupOpencode() : null;
  }

  const errors = [];
  if (dshInstalled()) {
    try {
      applyDshDirect(routes, defaultSel);
    } catch (e) {
      errors.push(`DSH: ${e?.message || e}`);
    }
  }
  if (opencodeInstalled()) {
    try {
      const prevKeys = st?.opencode?.managedProviderKeys || [];
      const managedKeys = applyOpencodeDirect(routes, defaultSel, prevKeys);
      st.opencode = { ...(st.opencode || {}), managedProviderKeys: managedKeys };
    } catch (e) {
      errors.push(`OpenCode: ${e?.message || e}`);
    }
  }

  st.mode = "control-plane-direct";
  st.active = true;
  st.preferWired = true;
  st.defaultModel = defaultSel ? `${defaultSel.route.routeKey}/${defaultSel.model.modelId}` : "";
  st.errors = errors;
  const bounced = bounceAgentsAfterWire();
  st.bounced = bounced;
  saveState(st);

  return {
    ...st,
    ...wireStatus(),
    errors,
    bounced,
    note:
      bounced.length > 0
        ? "已将直连/CF Gateway 模型配置同步到 DSH 与 OpenCode 并重启 Agent 进程。"
        : "已将直连/CF Gateway 模型配置同步到 DSH 与 OpenCode（原生真流式，无本地代理转发）。",
  };
}

export function restoreOnGatewayDown(opts = {}) {
  const clearPrefer = Boolean(opts?.clearPrefer);
  const st = loadState();
  if (dshInstalled()) {
    try {
      restoreDsh(st.dsh);
    } catch {
      /* ignore */
    }
  }
  if (opencodeInstalled()) {
    try {
      restoreOpencode(st.opencode);
    } catch {
      /* ignore */
    }
  }
  st.active = false;
  if (clearPrefer) st.preferWired = false;
  st.errors = [];
  const bounced = bounceAgentsAfterWire();
  st.bounced = bounced;
  saveState(st);
  return {
    ...st,
    ...wireStatus(),
    bounced,
    note: "已解除 Free Token 托管同步并恢复 Agent 原始配置。",
  };
}

export function reconcileIfStale() {
  // 纯控制面直连模式下 Agent 不依赖本地 :20188 常驻代理，停服无需强拆直连配置
}
