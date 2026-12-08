/**
 * /v1/embeddings — 走已连接的 OpenAI 兼容上游（优先声明 embeddings 能力）。
 */
import { normalizeBase } from "./router.mjs";
import { resolveLimits, recordQuotaUsage, canMakeRequest } from "./quota_ledger.mjs";

function embeddingsUrl(baseUrl) {
  const base = normalizeBase(baseUrl);
  if (!base) return "";
  if (/\/embeddings\/?$/i.test(base)) return base;
  if (/\/compat$/i.test(base)) return `${base}/embeddings`;
  if (/\/(?:openai\/)?v\d+$/i.test(base) || /\/paas\/v\d+$/i.test(base)) {
    return `${base}/embeddings`;
  }
  if (/\/v1beta\/openai$/i.test(base)) return `${base}/embeddings`;
  return `${base}/v1/embeddings`;
}

function pickEmbeddingModel(conn) {
  const models = Array.isArray(conn.models) ? conn.models.map(String) : [];
  const hinted = models.find((m) => /embed/i.test(m));
  if (hinted) return hinted;
  // 常见默认
  if (conn.providerId === "google-ai-studio") return "text-embedding-004";
  if (conn.providerId === "openai" || conn.providerId === "custom") {
    return models[0] || "text-embedding-3-small";
  }
  return models[0] || "";
}

function rankConnections(cfg) {
  const now = Date.now();
  return (cfg.connections || [])
    .filter(
      (c) =>
        c &&
        c.enabled !== false &&
        String(c.apiKey || "").trim() &&
        String(c.baseUrl || "").trim() &&
        Number(c.cooldownUntil || 0) <= now,
    )
    .map((c) => {
      const caps = c.capabilities || [];
      const hasEmbed =
        caps.includes("embeddings") ||
        caps.includes("embedding") ||
        (c.models || []).some((m) => /embed/i.test(String(m)));
      return { c, hasEmbed, priority: c.priority || 100 };
    })
    .sort((a, b) => Number(b.hasEmbed) - Number(a.hasEmbed) || a.priority - b.priority)
    .map((x) => x.c);
}

export async function proxyEmbeddings(cfg, reqBody, { signal } = {}) {
  const input = reqBody?.input;
  if (input == null || (Array.isArray(input) && !input.length)) {
    return {
      status: 400,
      body: { error: { message: "input is required", type: "invalid_request" } },
    };
  }
  const requestedModel = String(reqBody?.model || "").trim();
  const list = rankConnections(cfg);
  if (!list.length) {
    return {
      status: 503,
      body: {
        error: {
          message: "没有可用连接用于 embeddings。请先连接 OpenAI 兼容商家。",
          type: "no_upstream",
        },
      },
    };
  }

  const errors = [];
  for (const conn of list.slice(0, 6)) {
    const model = requestedModel || pickEmbeddingModel(conn);
    if (!model) continue;
    const limits = resolveLimits(conn.providerId, conn, model);
    const gate = canMakeRequest(conn.id, model, limits);
    if (!gate.ok) continue;
    const url = embeddingsUrl(conn.baseUrl);
    if (!url) continue;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${String(conn.apiKey).trim()}`,
          "Content-Type": "application/json",
          ...(conn.requestHeaders || {}),
        },
        body: JSON.stringify({
          model,
          input,
          encoding_format: reqBody?.encoding_format,
          dimensions: reqBody?.dimensions,
          user: reqBody?.user,
        }),
        signal,
      });
      const text = await res.text();
      if (!res.ok) {
        errors.push({ id: conn.id, status: res.status, body: text.slice(0, 200) });
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return {
          status: 502,
          body: { error: { message: "Upstream returned non-JSON", type: "bad_upstream" } },
        };
      }
      const usage = parsed?.usage || {};
      recordQuotaUsage({
        connectionId: conn.id,
        modelId: model,
        promptTokens: usage.prompt_tokens,
        totalTokens: usage.total_tokens || usage.prompt_tokens,
      });
      return {
        status: 200,
        body: parsed,
        headers: {
          "X-Routed-Via": `${conn.providerId}/${model}`,
          "X-Cizhenyu-Upstream": conn.id,
        },
      };
    } catch (e) {
      errors.push({ id: conn.id, error: String(e?.message || e) });
    }
  }

  return {
    status: 502,
    body: {
      error: {
        message: "所有 embeddings 上游均失败。",
        type: "upstream_exhausted",
        details: errors,
      },
    },
  };
}
