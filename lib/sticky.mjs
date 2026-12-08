/**
 * Sticky session：同会话尽量钉在同一 (connection, model)。
 * 被迫切换时可选注入短 handoff note。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir, ensureHome } from "./paths.mjs";

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 200;

function stickyPath() {
  return join(homeDir(), "sticky_sessions.json");
}

function empty() {
  return { version: 1, sessions: {}, updatedAt: new Date().toISOString() };
}

let cache = null;
let dirty = false;
let flushTimer = null;

function load() {
  ensureHome();
  if (cache) return cache;
  const p = stickyPath();
  if (!existsSync(p)) {
    cache = empty();
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    cache = { ...empty(), ...raw, sessions: raw.sessions || {} };
  } catch {
    cache = empty();
  }
  return cache;
}

function scheduleFlush() {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushSticky();
  }, 800);
}

export function flushSticky() {
  if (!dirty || !cache) return;
  ensureHome();
  cache.updatedAt = new Date().toISOString();
  writeFileSync(stickyPath(), JSON.stringify(cache, null, 2) + "\n", "utf8");
  dirty = false;
}

export function resolveSessionId(headers = {}, body = {}) {
  const h = headers || {};
  const pick =
    h["x-cizhenyu-session"] ||
    h["x-session-id"] ||
    h["x-opencode-session"] ||
    h["x-dsh-session"] ||
    body?.user ||
    body?.metadata?.session_id ||
    "";
  return String(pick || "").trim().slice(0, 128);
}

function prune(st, now, ttl) {
  const entries = Object.entries(st.sessions || {});
  const kept = {};
  for (const [id, row] of entries) {
    if (Number(row?.expiresAt || 0) > now) kept[id] = row;
  }
  const list = Object.entries(kept).sort(
    (a, b) => Number(b[1].expiresAt || 0) - Number(a[1].expiresAt || 0),
  );
  st.sessions = Object.fromEntries(list.slice(0, MAX_SESSIONS));
}

/**
 * @returns {{ connectionId: string, modelId: string, providerId?: string, label?: string } | null}
 */
export function getSticky(sessionId, ttlMs = DEFAULT_TTL_MS) {
  const sid = String(sessionId || "").trim();
  if (!sid) return null;
  const st = load();
  const now = Date.now();
  prune(st, now, ttlMs);
  const row = st.sessions[sid];
  if (!row || Number(row.expiresAt || 0) <= now) return null;
  return {
    connectionId: row.connectionId,
    modelId: row.modelId,
    providerId: row.providerId || "",
    label: row.label || "",
  };
}

export function setSticky(sessionId, cand, ttlMs = DEFAULT_TTL_MS) {
  const sid = String(sessionId || "").trim();
  if (!sid || !cand?.connectionId || !cand?.upstreamModelId) return;
  const st = load();
  const now = Date.now();
  prune(st, now, ttlMs);
  st.sessions[sid] = {
    connectionId: cand.connectionId,
    modelId: cand.upstreamModelId,
    providerId: cand.providerId || "",
    label: cand.label || "",
    expiresAt: now + (Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS),
    updatedAt: now,
  };
  scheduleFlush();
}

/**
 * 把 sticky 命中的候选提到前面；若 sticky 不在候选中则原样返回。
 */
export function preferStickyCandidates(candidates, sticky) {
  if (!sticky?.connectionId || !Array.isArray(candidates) || !candidates.length) {
    return { candidates, stickyHit: false };
  }
  const hit = candidates.find(
    (c) =>
      c.connectionId === sticky.connectionId &&
      String(c.upstreamModelId) === String(sticky.modelId),
  );
  if (!hit) return { candidates, stickyHit: false };
  const rest = candidates.filter((c) => c !== hit);
  return { candidates: [hit, ...rest], stickyHit: true };
}

/**
 * 切换模型时注入短交接说明（仅当上一成功上游与本次不同）。
 */
export function maybeInjectHandoff(body, sticky, chosen, { enabled = true } = {}) {
  if (!enabled || !sticky || !chosen) return { body, injected: false };
  if (
    sticky.connectionId === chosen.connectionId &&
    String(sticky.modelId) === String(chosen.upstreamModelId)
  ) {
    return { body, injected: false };
  }
  const note =
    `[cizhenyu-handoff] Conversation continued after upstream switch. ` +
    `Previous: ${sticky.label || sticky.providerId}/${sticky.modelId}. ` +
    `Current: ${chosen.label || chosen.providerId}/${chosen.upstreamModelId}. ` +
    `Keep tool names, paths, and prior decisions consistent.`;
  const messages = Array.isArray(body?.messages) ? [...body.messages] : [];
  const sysIdx = messages.findIndex((m) => m?.role === "system");
  if (sysIdx >= 0) {
    const prev = messages[sysIdx];
    const content =
      typeof prev.content === "string"
        ? `${prev.content}\n\n${note}`
        : Array.isArray(prev.content)
          ? [...prev.content, { type: "text", text: note }]
          : note;
    messages[sysIdx] = { ...prev, content };
  } else {
    messages.unshift({ role: "system", content: note });
  }
  return { body: { ...body, messages }, injected: true };
}
