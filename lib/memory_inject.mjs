/**
 * work 档：请求前从 Project Memory 拉取短上下文包并注入 messages。
 */
/** project-memory 默认口；20190 留给 webdesign */
const DEFAULT_MEMORY_PORT = 20191;

function memoryBaseUrl() {
  const fromEnv = String(process.env.CIZHENYU_PROJECT_MEMORY_URL || "").trim();
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  const port = Number(process.env.CIZHENYU_PROJECT_MEMORY_PORT || DEFAULT_MEMORY_PORT);
  return `http://127.0.0.1:${Number.isFinite(port) && port > 0 ? port : DEFAULT_MEMORY_PORT}`;
}

function extractUserQuery(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content.slice(0, 2000);
    if (Array.isArray(m.content)) {
      const texts = m.content
        .filter((p) => p?.type === "text" && p.text)
        .map((p) => String(p.text));
      if (texts.length) return texts.join("\n").slice(0, 2000);
    }
  }
  return "";
}

function alreadyInjected(messages) {
  return (Array.isArray(messages) ? messages : []).some(
    (m) =>
      m?.role === "system" &&
      typeof m.content === "string" &&
      m.content.includes("## Project memory"),
  );
}

/**
 * @param {object} reqBody
 * @param {{ lane?: string, projectId?: string, enabled?: boolean }} opts
 */
export async function maybeInjectProjectMemory(reqBody, opts = {}) {
  const lane = String(opts.lane || "economy").toLowerCase();
  if (lane !== "work") return { body: reqBody, injected: false, skipped: "lane" };
  if (opts.enabled === false) return { body: reqBody, injected: false, skipped: "disabled" };

  const projectId = String(opts.projectId || "default").trim() || "default";
  const messages = Array.isArray(reqBody?.messages) ? [...reqBody.messages] : [];
  if (alreadyInjected(messages)) {
    return { body: reqBody, injected: false, skipped: "already" };
  }

  const query = extractUserQuery(messages);
  if (!query || query.length < 8) {
    return { body: reqBody, injected: false, skipped: "short_query" };
  }

  try {
    const res = await fetch(`${memoryBaseUrl()}/api/retrieve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId,
        query,
        topK: 6,
        pack: true,
        maxChars: 4500,
      }),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return { body: reqBody, injected: false, skipped: `http_${res.status}` };
    }
    const data = await res.json();
    const pack = String(data?.pack || "").trim();
    if (!pack || pack.length < 40) {
      return { body: reqBody, injected: false, skipped: "empty_pack" };
    }

    const system = {
      role: "system",
      content:
        "Use the following project memory excerpts when relevant. Prefer tools to re-read full files if needed.\n\n" +
        pack,
    };
    // 插在首条 system 之后，否则作为第一条
    let insertAt = 0;
    if (messages[0]?.role === "system") insertAt = 1;
    messages.splice(insertAt, 0, system);

    return {
      body: { ...reqBody, messages },
      injected: true,
      projectId,
      hitCount: Array.isArray(data?.hits) ? data.hits.length : 0,
    };
  } catch (err) {
    return {
      body: reqBody,
      injected: false,
      skipped: "unreachable",
      error: err?.message || String(err),
    };
  }
}

export function resolveLane(cfg, reqHeaders = {}, reqBody = {}) {
  const fromHeader = String(
    reqHeaders["x-cizhenyu-lane"] || reqHeaders["X-Cizhenyu-Lane"] || "",
  )
    .trim()
    .toLowerCase();
  if (fromHeader === "work" || fromHeader === "economy") return fromHeader;

  const fromBody = String(reqBody?.cizhenyu_lane || reqBody?.lane || "")
    .trim()
    .toLowerCase();
  if (fromBody === "work" || fromBody === "economy") return fromBody;

  const model = String(reqBody?.model || "").toLowerCase();
  if (model.includes("economy") || model.endsWith("/free")) return "economy";

  const def = String(cfg?.strategy?.defaultLane || "work").toLowerCase();
  return def === "economy" ? "economy" : "work";
}

export function resolveProjectId(reqHeaders = {}, reqBody = {}) {
  const fromHeader = String(
    reqHeaders["x-cizhenyu-project-id"] ||
      reqHeaders["X-Cizhenyu-Project-Id"] ||
      "",
  ).trim();
  if (fromHeader) return fromHeader;
  const fromBody = String(reqBody?.cizhenyu_project_id || reqBody?.projectId || "").trim();
  if (fromBody) return fromBody;
  const fromEnv = String(process.env.CIZHENYU_PROJECT_ID || "").trim();
  if (fromEnv) return fromEnv;
  const ws = String(process.env.CIZHENYU_WORKSPACE || "").trim();
  if (ws) {
    const parts = ws.replace(/\\/g, "/").split("/").filter(Boolean);
    const objectIdx = parts.lastIndexOf("object");
    if (objectIdx >= 0 && parts[objectIdx + 1]) return parts[objectIdx + 1];
    return parts[parts.length - 1] || "default";
  }
  return "default";
}
