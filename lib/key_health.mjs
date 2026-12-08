/**
 * 连接 Key 后台健康探测：healthy / rate_limited / invalid / error / unknown
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir, ensureHome } from "./paths.mjs";
import { completionsUrl, classifyUpstreamError } from "./router.mjs";

function healthPath() {
  return join(homeDir(), "key_health.json");
}

function empty() {
  return { version: 1, byConnection: {}, updatedAt: new Date().toISOString() };
}

let cache = null;

function load() {
  ensureHome();
  if (cache) return cache;
  const p = healthPath();
  if (!existsSync(p)) {
    cache = empty();
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    cache = { ...empty(), ...raw, byConnection: raw.byConnection || {} };
  } catch {
    cache = empty();
  }
  return cache;
}

function save() {
  ensureHome();
  cache.updatedAt = new Date().toISOString();
  writeFileSync(healthPath(), JSON.stringify(cache, null, 2) + "\n", "utf8");
}

export function getKeyHealth(connectionId) {
  const st = load();
  return st.byConnection[connectionId] || {
    status: "unknown",
    checkedAt: 0,
    detail: "",
  };
}

export function setKeyHealth(connectionId, status, detail = "") {
  const st = load();
  st.byConnection[connectionId] = {
    status: String(status || "unknown"),
    checkedAt: Date.now(),
    detail: String(detail || "").slice(0, 200),
  };
  save();
  return st.byConnection[connectionId];
}

export function publicKeyHealth(cfg) {
  const st = load();
  return (cfg?.connections || []).map((c) => {
    const h = st.byConnection[c.id] || { status: "unknown", checkedAt: 0, detail: "" };
    return {
      connectionId: c.id,
      label: c.label,
      providerId: c.providerId,
      status: h.status,
      checkedAt: h.checkedAt || 0,
      detail: h.detail || "",
    };
  });
}

/** 单连接探测：打一条极短 chat */
export async function probeConnection(conn, { signal } = {}) {
  if (!conn?.id) return { status: "unknown", detail: "missing connection" };
  const key = String(conn.apiKey || "").trim();
  const base = String(conn.baseUrl || "").trim();
  if (!key || !base) {
    const row = setKeyHealth(conn.id, "invalid", "missing key or baseUrl");
    return row;
  }
  const url = completionsUrl(base);
  const model = Array.isArray(conn.models) && conn.models[0] ? String(conn.models[0]) : "";
  if (!model) {
    const row = setKeyHealth(conn.id, "error", "no models");
    return row;
  }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...(conn.requestHeaders && typeof conn.requestHeaders === "object"
          ? conn.requestHeaders
          : {}),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 8,
        temperature: 0,
      }),
      signal,
    });
    const text = await res.text();
    if (res.ok) {
      return setKeyHealth(conn.id, "healthy", `HTTP ${res.status}`);
    }
    const kind = classifyUpstreamError(res.status, text);
    if (kind === "auth") return setKeyHealth(conn.id, "invalid", `HTTP ${res.status}`);
    if (kind === "rate_limit" || kind === "quota") {
      return setKeyHealth(conn.id, "rate_limited", `HTTP ${res.status}`);
    }
    return setKeyHealth(conn.id, "error", `HTTP ${res.status} ${kind}`);
  } catch (e) {
    return setKeyHealth(conn.id, "error", String(e?.message || e).slice(0, 160));
  }
}

export async function probeAllConnections(cfg, { concurrency = 2 } = {}) {
  const list = (cfg?.connections || []).filter(
    (c) => c && c.enabled !== false && String(c.apiKey || "").trim(),
  );
  const out = [];
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const idx = i++;
      const row = await probeConnection(list[idx]);
      out.push({ connectionId: list[idx].id, ...row });
    }
  }
  const n = Math.max(1, Math.min(concurrency, list.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

/** 路由：invalid 键默认跳过（可配置） */
export function isConnectionHealthyForRoute(connectionId, { skipInvalid = true } = {}) {
  if (!skipInvalid) return true;
  const h = getKeyHealth(connectionId);
  if (h.status === "invalid") return false;
  return true;
}
