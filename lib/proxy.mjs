/**
 * OpenAI chat/completions → 逻辑模型路由 / 官方 DeepSeek / 连接回退（P3）。
 */
import {
  completionsUrl,
  classifyUpstreamError,
  clampMaxTokens,
  markModelCooldown,
  markAuthCooldown,
  bumpRoundRobin,
} from "./router.mjs";
import { resolveRoute, buildCandidates } from "./route_pool.mjs";
import { recordRouteOutcome } from "./route_stats.mjs";
import { promoteDsmlInOpenAIResponse } from "./dsml.mjs";
import {
  maybeInjectProjectMemory,
  resolveLane,
  resolveProjectId,
} from "./memory_inject.mjs";
import { recordChatObservation } from "./observability.mjs";
import {
  applyGatewayTransport,
  resolveCfAuth,
  shouldUseGatewayTransport,
} from "./cf_ai_gateway.mjs";

let cachedCfAuth = null;
let cachedCfAuthAt = 0;

async function getCfAuthForTransport(cfg) {
  if (!shouldUseGatewayTransport(cfg, "work") && !shouldUseGatewayTransport(cfg, "economy")) {
    return null;
  }
  const gw = cfg.cfAiGateway || {};
  if (gw.accountId && gw.cfApiToken) {
    return { accountId: gw.accountId, apiToken: gw.cfApiToken };
  }
  if (cachedCfAuth && Date.now() - cachedCfAuthAt < 60_000) return cachedCfAuth;
  const auth = await resolveCfAuth({ openAuth: false });
  if (auth?.ok) {
    cachedCfAuth = { accountId: auth.accountId, apiToken: auth.apiToken };
    cachedCfAuthAt = Date.now();
    return cachedCfAuth;
  }
  return null;
}

function buildUpstreamHeaders(cand) {
  const headers = {
    "Content-Type": "application/json",
    ...(cand.requestHeaders && typeof cand.requestHeaders === "object" ? cand.requestHeaders : {}),
  };
  if (!cand.omitProviderAuth) {
    headers.Authorization = `Bearer ${String(cand.apiKey || "").trim()}`;
  } else if (!headers["cf-aig-authorization"] && cand.apiKey) {
    headers["cf-aig-authorization"] = `Bearer ${String(cand.apiKey).trim()}`;
  }
  return headers;
}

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
  if (kind === "rate_limit") {
    // 免费层 RPM/日限：短冷却该模型，尽快换其它商家（勿用 5 分钟长冷却堵死轮换）
    const sec = Math.min(Number(strategy?.cooldownSeconds) || 120, 45);
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId, sec);
  } else if (kind === "quota") {
    // 账单/余额类：稍长冷却该模型，仍不整连接封死
    const sec = Math.min(Number(strategy?.modelCooldownSeconds) || 300, 120);
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId, sec);
  } else if (kind === "auth") {
    working = markAuthCooldown(working, cand.connectionId);
  } else if (kind === "model_not_found") {
    const sec = allowRemap || strategy?.remapOnModelError !== false ? 120 : 30;
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId, sec);
  } else if (kind === "other" && (status === 400 || status === 422 || status === 413)) {
    // 请求被拒（工具 schema / max_tokens 超限 / CF 413）：短冷却该模型
    working = markModelCooldown(working, cand.connectionId, cand.upstreamModelId, 45);
  }
  return working;
}

/** 去掉会触发 DSH isQuotaExceededError 的英文账单文案，避免误报「额度已用尽」并终止任务 */
function safeErrorSnippet(text) {
  return String(text || "")
    .replace(/\binsufficient[\s_-]*(?:quota|balance|credits?)\b/gi, "limited")
    .replace(/\b(?:quota|usage[\s_-]*limit)[\s_-]*(?:exceeded|exhausted|reached)\b/gi, "limited")
    .replace(/\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/gi, "limited")
    .replace(/\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/gi, "limited")
    .replace(/\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/gi, "limited")
    .replace(/\s+/g, " ")
    .slice(0, 100);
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
      const snip = safeErrorSnippet(e?.body || e?.error || "");
      return `${e?.label || e?.id || "?"}/${e?.model || "?"}: HTTP ${e?.status || "?"} ${snip}`;
    })
    .join(" | ");

  const tried = [...new Set(list.map((e) => e?.label || e?.id).filter(Boolean))].join("、");

  if (topKind === "other" || list.every((e) => e?.status === 400 || e?.status === 422)) {
    return `所有候选上游均拒绝请求（多为 HTTP 400/422：工具协议或参数不兼容）。逻辑模型 ${logical}。已试：${tried || "无"}。采样：${samples}`;
  }
  if (topKind === "rate_limit") {
    // 刻意不用「额度用尽 / insufficient_quota / quota exceeded」等字样，避免 DSH 误判 QUOTA 并终止任务
    return `候选上游暂时限流或繁忙，已自动换过其它商家仍未成功。逻辑模型 ${logical}。已试：${tried || "无"}。请稍后重试或检查各商家控制台限流。采样：${samples}`;
  }
  if (topKind === "quota") {
    return `部分上游返回账单/余额类限制，且其余候选也未成功。逻辑模型 ${logical}。已试：${tried || "无"}。请检查对应商家余额后重试。采样：${samples}`;
  }
  if (topKind === "auth") {
    return `候选上游鉴权失败（密钥无效或权限不足）。逻辑模型 ${logical}。已试：${tried || "无"}。采样：${samples}`;
  }
  if (topKind === "model_not_found") {
    return `候选物理模型不可用或不存在。逻辑模型 ${logical}。已试：${tried || "无"}。采样：${samples}`;
  }
  return `所有可用连接均失败（${topKind}）。逻辑模型 ${logical}。已试：${tried || "无"}。采样：${samples}`;
}

export async function proxyChatCompletions(cfg, reqBody, { signal, headers, asStream } = {}) {
  const lane = resolveLane(cfg, headers || {}, reqBody || {});
  const projectId = resolveProjectId(headers || {}, reqBody || {});
  let working = {
    ...cfg,
    strategy: { ...(cfg.strategy || {}), __lane: lane },
  };

  let bodyForRoute = reqBody;
  let memoryMeta = { injected: false };
  if (lane === "work" && working.strategy?.injectProjectMemory !== false) {
    memoryMeta = await maybeInjectProjectMemory(reqBody, {
      lane,
      projectId,
      enabled: true,
    });
    bodyForRoute = memoryMeta.body || reqBody;
  }

  const route = resolveRoute(working, bodyForRoute);
  if (route.error) {
    return { status: route.error.status, body: route.error.body };
  }
  const { logical, allowRemap, candidates } = route;
  const effectiveBody = route.reqBody || bodyForRoute;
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
  const skipConnectionIds = new Set();
  const baseBody = sanitizeOpenAIChatBody(effectiveBody);
  const hasTools = Array.isArray(baseBody.tools) && baseBody.tools.length > 0;
  const cfAuth = await getCfAuthForTransport(working);
  for (const rawCand of candidates) {
    if (rawCand.connectionId && skipConnectionIds.has(rawCand.connectionId)) continue;
    const { cand } = applyGatewayTransport(rawCand, working, { lane, cfAuth });
    const url = completionsUrl(cand.baseUrl);
    if (!url) continue;
    const body = {
      ...baseBody,
      model: cand.upstreamModelId,
      max_tokens: clampMaxTokens(baseBody.max_tokens, cand.providerId, { hasTools }),
    };
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: buildUpstreamHeaders(cand),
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
        recordChatObservation({
          lane,
          memoryInjected: Boolean(memoryMeta.injected),
          stream: Boolean(asStream),
        });
        return {
          status: 200,
          body: promoteDsmlInOpenAIResponse(parsed),
          upstreamId: cand.connectionId,
          providerId: cand.providerId,
          mappedModel: cand.upstreamModelId,
          logicalModel: logical,
          lane,
          memoryInjected: Boolean(memoryMeta.injected),
          viaGateway: Boolean(cand.viaGateway),
          headers: {
            ...attemptHeaders(cand, logical),
            "X-Cizhenyu-Lane": lane,
            "X-Cizhenyu-Memory": memoryMeta.injected ? "1" : "0",
            "X-Cizhenyu-Gateway": cand.viaGateway ? cand.gatewayId || "1" : "0",
          },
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
      // 限流/鉴权：本轮跳过同连接其余模型，把尝试留给其它商家（含付费）
      if (
        (kind === "rate_limit" || kind === "auth" || kind === "quota") &&
        cand.connectionId
      ) {
        skipConnectionIds.add(cand.connectionId);
      }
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
        details: errors.map((e) => ({
          ...e,
          // 细节也不回传易触发 DSH QUOTA 误判的原文
          body: e.body ? safeErrorSnippet(e.body) : e.body,
        })),
      },
    },
  };
}

/**
 * 把完整 chat.completion 合成标准 OpenAI SSE。
 * 避免原样转发上游（Groq reasoning / CF 扩展字段）导致 OpenCode AI SDK
 * 「Invalid …/openai-compatible-chat stream event」。
 */
function writeOpenAICompatibleSSE(res, completion, extraHeaders = {}) {
  const id = String(completion?.id || `chatcmpl-${Date.now()}`);
  const created = Number(completion?.created) || Math.floor(Date.now() / 1000);
  const model = String(completion?.model || "cizhenyu/auto");
  const choice = completion?.choices?.[0] || {};
  const msg = choice?.message || {};
  const content = msg.content == null ? "" : String(msg.content);
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const finish =
    choice.finish_reason ||
    (toolCalls.length ? "tool_calls" : content ? "stop" : "stop");

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    ...extraHeaders,
  });

  const base = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
  };

  // role 首包
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    })}\n\n`,
  );

  if (content) {
    // 分片写出，避免超长单包
    const step = 80;
    for (let i = 0; i < content.length; i += step) {
      const slice = content.slice(i, i + step);
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: { content: slice }, finish_reason: null }],
        })}\n\n`,
      );
    }
  }

  if (toolCalls.length) {
    toolCalls.forEach((tc, index) => {
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index,
                    id: tc.id || `call_${index}`,
                    type: "function",
                    function: {
                      name: tc.function?.name || "",
                      arguments: "",
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      const args = String(tc.function?.arguments || "");
      const step = 120;
      for (let i = 0; i < args.length; i += step) {
        res.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index,
                      function: { arguments: args.slice(i, i + step) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
      }
    });
  }

  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * OpenCode / AI SDK 流式：上游改为非流式取完整结果，再合成干净 SSE。
 * 这样可保留候选轮换，且不把上游专有 stream event 泄漏给客户端。
 */
export async function proxyChatCompletionsStream(cfg, reqBody, res, { signal, headers } = {}) {
  const nonStreamBody = { ...(reqBody || {}), stream: false };
  const result = await proxyChatCompletions(cfg, nonStreamBody, {
    signal,
    headers,
    asStream: true,
  });
  if (result.status >= 400) {
    if (!res.headersSent) {
      res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify(result.body || { error: { message: "upstream error" } }));
    return;
  }
  writeOpenAICompatibleSSE(res, result.body, result.headers || {});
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
          ...(cand.requestHeaders && typeof cand.requestHeaders === "object"
            ? cand.requestHeaders
            : {}),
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
