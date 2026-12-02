/**
 * OpenAI chat/completions → 逻辑模型路由 / 官方 DeepSeek / 连接回退（P3）。
 */
import {
  completionsUrl,
  classifyUpstreamError,
  markModelCooldown,
  markAuthCooldown,
  bumpRoundRobin,
} from "./router.mjs";
import { resolveRoute, buildCandidates } from "./route_pool.mjs";
import { recordRouteOutcome } from "./route_stats.mjs";
import { promoteDsmlInOpenAIResponse } from "./dsml.mjs";

function attemptHeaders(cand, logical) {
  return {
    "X-Cizhenyu-Upstream": cand.connectionId,
    "X-Cizhenyu-Provider": cand.providerId || "",
    "X-Cizhenyu-Mapped-Model": cand.upstreamModelId,
    "X-Cizhenyu-Logical-Model": logical,
  };
}

function applyFailure(working, cand, kind, allowRemap, strategy, status = 0) {
  if (cand?.official) return working;
  if (kind === "quota") {
    // 429/额度：只冷却该模型，不整连接冷却（同连接其它模型仍可用）
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId);
  } else if (kind === "auth") {
    working = markAuthCooldown(working, cand.connectionId);
  } else if (kind === "model_not_found") {
    const sec = allowRemap || strategy?.remapOnModelError !== false ? 120 : 30;
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId, sec);
  } else if (kind === "other" && (status === 400 || status === 422)) {
    // 请求被拒（常见于工具 schema / 扩展字段）：短冷却该模型，避免 auto 反复撞同一死路
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId, 45);
  }
  return working;
}

/** 只转发主流 OpenAI chat 字段，避免 DSH/扩展字段导致免费上游整片 HTTP 400。 */
function sanitizeOpenAIChatBody(body) {
  const src = body && typeof body === "object" ? body : {};
  const allow = [
    "model",
    "messages",
    "max_tokens",
    "temperature",
    "top_p",
    "stream",
    "stop",
    "tools",
    "tool_choice",
    "user",
    "n",
    "presence_penalty",
    "frequency_penalty",
    "response_format",
    "seed",
    "logit_bias",
  ];
  const out = {};
  for (const k of allow) {
    if (src[k] !== undefined) out[k] = src[k];
  }
  if (!Array.isArray(out.messages)) out.messages = [];
  return out;
}

function summarizeExhausted(logical, errors) {
  const list = Array.isArray(errors) ? errors : [];
  const kindCount = new Map();
  for (const e of list) {
    const k = String(e?.kind || (e?.error ? "network" : "unknown"));
    kindCount.set(k, (kindCount.get(k) || 0) + 1);
  }
  const ranked = [...kindCount.entries()].sort((a, b) => b[1] - a[1]);
  const topKind = ranked[0]?.[0] || "unknown";
  const samples = list
    .slice(0, 3)
    .map((e) => {
      const snip = String(e?.body || e?.error || "")
        .replace(/\s+/g, " ")
        .slice(0, 100);
      return `${e?.label || e?.id || "?"}/${e?.model || "?"}: HTTP ${e?.status || "?"} ${snip}`;
    })
    .join(" | ");

  if (topKind === "other" || list.every((e) => e?.status === 400 || e?.status === 422)) {
    return `所有候选上游均拒绝请求（多为 HTTP 400/422：工具协议或参数不兼容，通常不是额度用尽）。逻辑模型 ${logical}。采样：${samples}`;
  }
  if (topKind === "quota") {
    return `候选上游额度用尽或限流。逻辑模型 ${logical}。采样：${samples}`;
  }
  if (topKind === "auth") {
    return `候选上游鉴权失败（密钥无效或权限不足）。逻辑模型 ${logical}。采样：${samples}`;
  }
  if (topKind === "model_not_found") {
    return `候选物理模型不可用或不存在。逻辑模型 ${logical}。采样：${samples}`;
  }
  return `所有可用连接均失败（${topKind}）。逻辑模型 ${logical}。采样：${samples}`;
}

export async function proxyChatCompletions(cfg, reqBody, { signal } = {}) {
  let working = cfg;
  const route = resolveRoute(working, reqBody);
  if (route.error) {
    return { status: route.error.status, body: route.error.body };
  }
  const { logical, allowRemap, candidates } = route;
  const effectiveBody = route.reqBody || reqBody;
  if (!candidates.length) {
    return {
      status: 503,
      body: {
        error: {
          message:
            "没有可用连接。请打开配置页：从商家目录注册并回填 API Key，或检查连接是否在冷却中。",
          type: "no_upstream",
        },
      },
    };
  }

  const errors = [];
  const baseBody = sanitizeOpenAIChatBody(effectiveBody);
  for (const cand of candidates) {
    const url = completionsUrl(cand.baseUrl);
    if (!url) continue;
    const body = { ...baseBody, model: cand.upstreamModelId };
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${String(cand.apiKey).trim()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });
      const text = await res.text();
      if (res.ok) {
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          recordRouteOutcome({
            ok: false,
            connectionId: cand.connectionId,
            providerId: cand.providerId,
            label: cand.label,
            model: cand.upstreamModelId,
            logical,
            kind: "bad_upstream",
            status: 502,
          });
          return {
            status: 502,
            body: { error: { message: "Upstream returned non-JSON", type: "bad_upstream" } },
          };
        }
        if (!cand.official) bumpRoundRobin(cand.connectionId);
        recordRouteOutcome({
          ok: true,
          connectionId: cand.connectionId,
          providerId: cand.providerId,
          label: cand.label,
          model: cand.upstreamModelId,
          logical,
          status: 200,
        });
        return {
          status: 200,
          body: promoteDsmlInOpenAIResponse(parsed),
          upstreamId: cand.connectionId,
          providerId: cand.providerId,
          mappedModel: cand.upstreamModelId,
          logicalModel: logical,
          headers: attemptHeaders(cand, logical),
          stream: false,
        };
      }
      const kind = classifyUpstreamError(res.status, text);
      recordRouteOutcome({
        ok: false,
        connectionId: cand.connectionId,
        providerId: cand.providerId,
        label: cand.label,
        model: cand.upstreamModelId,
        logical,
        kind,
        status: res.status,
      });
      errors.push({
        id: cand.connectionId,
        label: cand.label,
        model: cand.upstreamModelId,
        status: res.status,
        kind,
        body: text.slice(0, 400),
      });
      working = applyFailure(working, cand, kind, allowRemap, working.strategy, res.status);
    } catch (e) {
      recordRouteOutcome({
        ok: false,
        connectionId: cand.connectionId,
        providerId: cand.providerId,
        label: cand.label,
        model: cand.upstreamModelId,
        logical,
        kind: "network",
      });
      errors.push({
        id: cand.connectionId,
        label: cand.label,
        model: cand.upstreamModelId,
        error: String(e?.message || e),
      });
    }
  }

  return {
    status: 502,
    body: {
      error: {
        message: summarizeExhausted(logical, errors),
        type: "upstream_exhausted",
        logicalModel: logical,
        details: errors,
      },
    },
  };
}

export async function proxyChatCompletionsStream(cfg, reqBody, res, { signal } = {}) {
  let working = cfg;
  const route = resolveRoute(working, reqBody);
  if (route.error) {
    res.writeHead(route.error.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(route.error.body));
    return;
  }
  const { logical, allowRemap, candidates } = route;
  const effectiveBody = route.reqBody || reqBody;
  if (!candidates.length) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "没有可用连接", type: "no_upstream" } }));
    return;
  }

  const errors = [];
  const baseBody = sanitizeOpenAIChatBody(effectiveBody);
  for (const cand of candidates) {
    const url = completionsUrl(cand.baseUrl);
    const body = { ...baseBody, stream: true, model: cand.upstreamModelId };
    try {
      const upstream = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${String(cand.apiKey).trim()}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text();
        const kind = classifyUpstreamError(upstream.status, text);
        recordRouteOutcome({
          ok: false,
          connectionId: cand.connectionId,
          providerId: cand.providerId,
          label: cand.label,
          model: cand.upstreamModelId,
          logical,
          kind,
          status: upstream.status,
        });
        errors.push({
          id: cand.connectionId,
          label: cand.label,
          model: cand.upstreamModelId,
          status: upstream.status,
          kind,
          body: text.slice(0, 400),
        });
        working = applyFailure(
          working,
          cand,
          kind,
          allowRemap,
          working.strategy,
          upstream.status,
        );
        continue;
      }
      if (!cand.official) bumpRoundRobin(cand.connectionId);
      recordRouteOutcome({
        ok: true,
        connectionId: cand.connectionId,
        providerId: cand.providerId,
        label: cand.label,
        model: cand.upstreamModelId,
        logical,
        status: 200,
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...attemptHeaders(cand, logical),
      });
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
      res.end();
      return;
    } catch (e) {
      recordRouteOutcome({
        ok: false,
        connectionId: cand.connectionId,
        providerId: cand.providerId,
        label: cand.label,
        model: cand.upstreamModelId,
        logical,
        kind: "network",
      });
      errors.push({
        id: cand.connectionId,
        label: cand.label,
        model: cand.upstreamModelId,
        error: String(e?.message || e),
      });
    }
  }

  if (!res.headersSent) {
    res.writeHead(502, { "Content-Type": "application/json" });
  }
  res.end(
    JSON.stringify({
      error: {
        message: summarizeExhausted(logical, errors),
        type: "upstream_exhausted",
        logicalModel: logical,
        details: errors,
      },
    }),
  );
}

/** 生图：无上游则明确 400；有 image_gen 候选则尝试 OpenAI images API 形态 */
export async function proxyImageGenerations(cfg, reqBody, { signal } = {}) {
  const candidates = buildCandidates(cfg, { capability: "image_gen" });
  if (!candidates.length) {
    return {
      status: 400,
      body: {
        error: {
          message:
            "没有可用的生图上游。请连接支持 image_gen 的商家；本网关不会用聊天模型假装生图。",
          type: "no_image_gen_upstream",
        },
      },
    };
  }
  const maxAttempts = Math.max(1, Number(cfg.strategy?.maxAttemptsPerRequest) || 5);
  const errors = [];
  for (const cand of candidates.slice(0, maxAttempts)) {
    const base = String(cand.baseUrl || "").replace(/\/+$/, "");
    let url = `${base}/images/generations`;
    if (!/\/v1$/i.test(base) && !/\/images\/generations/i.test(base)) {
      url = `${base}/v1/images/generations`;
    }
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${String(cand.apiKey).trim()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...reqBody, model: cand.upstreamModelId }),
        signal,
      });
      const text = await res.text();
      if (res.ok) {
        try {
          return {
            status: 200,
            body: JSON.parse(text),
            headers: attemptHeaders(cand, "image_gen"),
          };
        } catch {
          return {
            status: 502,
            body: { error: { message: "Upstream returned non-JSON", type: "bad_upstream" } },
          };
        }
      }
      errors.push({
        id: cand.connectionId,
        model: cand.upstreamModelId,
        status: res.status,
        body: text.slice(0, 300),
      });
    } catch (e) {
      errors.push({ id: cand.connectionId, error: String(e?.message || e) });
    }
  }
  return {
    status: 502,
    body: {
      error: {
        message: "生图上游均失败",
        type: "upstream_exhausted",
        details: errors,
      },
    },
  };
}
