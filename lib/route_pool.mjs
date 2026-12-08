/**
 * é»è¾æ¨¡å + è·¯ç±æ± ï¼P3ï¼auto æåå®¹åæµï¼æä»¶æ¢æµï¼å®æ¹ DeepSeek ç´è¿ï¼ã
 */
import {
  LOGICAL_AUTO,
  LOGICAL_AUTO_TEXT,
  LOGICAL_AUTO_VISION,
  inferCapabilities,
  modelHasCapability,
  baseUrlUsable,
} from "./config.mjs";
import {
  TIER_RANK,
  attachRoundRobinHints,
  isModelCooling,
  normalizeBase,
} from "./router.mjs";
import { scoreForSort } from "./route_stats.mjs";
import {
  isOfficialDeepseekModel,
  officialCandidate,
  hasOfficialDeepseekKey,
} from "./official_deepseek.mjs";
import { parseGatewayModelId } from "./model_ids.mjs";
import {
  canMakeRequest,
  headroomScore,
  resolveLimits,
} from "./quota_ledger.mjs";
import {
  parseAutoAlias,
  resolveProfile,
  applyProfileOrder,
} from "./profiles.mjs";
import { isConnectionHealthyForRoute } from "./key_health.mjs";
import { modelSupportsTools } from "./tool_rescue.mjs";

export {
  LOGICAL_AUTO,
  LOGICAL_AUTO_TEXT,
  LOGICAL_AUTO_VISION,
  inferCapabilities,
  modelHasCapability,
};

const TEXT_FILE_HINT =
  /\.(txt|md|markdown|csv|json|jsonl|xml|html|htm|css|js|ts|tsx|jsx|mjs|cjs|py|rs|go|java|kt|swift|rb|php|yml|yaml|toml|ini|log|sql|sh|bat|ps1)$/i;

export function isLogicalModel(id) {
  const m = String(id || "").trim();
  return (
    m === LOGICAL_AUTO ||
    m === LOGICAL_AUTO_TEXT ||
    m === LOGICAL_AUTO_VISION ||
    m.startsWith("cizhenyu/auto")
  );
}

function partLooksVideo(part) {
  const t = String(part?.type || "");
  if (t === "video_url" || t === "input_video" || t === "video") return true;
  if (part?.video_url) return true;
  const url = String(part?.image_url?.url || part?.url || part?.file?.url || "");
  if (/\.(mp4|webm|mov)(\?|$)/i.test(url)) return true;
  const mt = String(part?.source?.media_type || part?.mime_type || part?.file?.mime_type || "");
  if (mt.startsWith("video/")) return true;
  return false;
}

function partLooksImage(part) {
  const t = String(part?.type || "");
  if (
    t === "image_url" ||
    t === "input_image" ||
    t === "image" ||
    part?.image_url ||
    (part?.source?.type === "base64" &&
      String(part?.source?.media_type || "").startsWith("image/")) ||
    part?.source?.type === "url"
  ) {
    return !partLooksVideo(part);
  }
  const mt = String(part?.mime_type || part?.file?.mime_type || "");
  if (mt.startsWith("image/")) return true;
  return false;
}

function partLooksFile(part) {
  const t = String(part?.type || "");
  return (
    t === "file" ||
    t === "document" ||
    t === "input_file" ||
    Boolean(part?.file) ||
    Boolean(part?.document)
  );
}

function fileMimeAndName(part) {
  const mime = String(
    part?.mime_type ||
      part?.file?.mime_type ||
      part?.source?.media_type ||
      part?.document?.mime_type ||
      "",
  ).toLowerCase();
  const name = String(
    part?.filename || part?.file?.filename || part?.name || part?.document?.name || "",
  );
  return { mime, name };
}

/**
 * è§èåè¯·æ±ï¼æå¯è§£æææ¬æä»¶æ½æ text partï¼æ è®°ä¸æ¯æçæä»¶ã
 * @returns {{ body: object, error?: { status: number, body: object }, forceVision?: boolean }}
 */
export function normalizeRequestBody(reqBody) {
  const body = { ...reqBody, messages: Array.isArray(reqBody?.messages) ? [...reqBody.messages] : [] };
  let forceVision = false;
  const messages = [];
  for (const msg of body.messages) {
    const c = msg?.content;
    if (!Array.isArray(c)) {
      messages.push(msg);
      continue;
    }
    const parts = [];
    for (const part of c) {
      if (partLooksVideo(part)) {
        return {
          body,
          error: {
            status: 400,
            body: {
              error: {
                message:
                  "å½åç½å³å°æªæä¾è§é¢æ± ãè¯·å»æè§é¢åå®¹ï¼æä½¿ç¨æ¯æè§é¢çç©çä¸æ¸¸ã",
                type: "video_not_supported",
              },
            },
          },
        };
      }
      if (partLooksImage(part)) {
        forceVision = true;
        parts.push(part);
        continue;
      }
      if (partLooksFile(part)) {
        const { mime, name } = fileMimeAndName(part);
        if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i.test(name)) {
          forceVision = true;
          // å°½éè½¬æ image_url
          const url =
            part?.file?.url ||
            part?.url ||
            (part?.source?.type === "base64" && part?.source?.data
              ? `data:${mime || "image/png"};base64,${part.source.data}`
              : "");
          if (url) {
            parts.push({ type: "image_url", image_url: { url } });
          } else {
            parts.push(part);
          }
          continue;
        }
        if (
          mime.startsWith("text/") ||
          mime === "application/json" ||
          mime === "application/xml" ||
          TEXT_FILE_HINT.test(name)
        ) {
          let text = "";
          if (typeof part?.text === "string") text = part.text;
          else if (typeof part?.file?.content === "string") text = part.file.content;
          else if (part?.source?.type === "base64" && part?.source?.data) {
            try {
              text = Buffer.from(String(part.source.data), "base64").toString("utf8");
            } catch {
              text = "";
            }
          }
          if (!text) {
            return {
              body,
              error: {
                status: 400,
                body: {
                  error: {
                    message: `æ æ³è¯»åææ¬æä»¶åå®¹ï¼${name || mime || "file"}ï¼ãè¯·ç²è´´æ­£æï¼æä½¿ç¨å¸¦ææ¬åå®¹çéä»¶ã`,
                    type: "unsupported_file",
                  },
                },
              },
            };
          }
          const label = name || "file";
          parts.push({
            type: "text",
            text: `\n--- file: ${label} ---\n${text}\n--- end file ---\n`,
          });
          continue;
        }
        return {
          body,
          error: {
            status: 400,
            body: {
              error: {
                message: `ä¸æ¯æçéä»¶ç±»åï¼${name || mime || "unknown"}ï¼ãè¯·æ¹ç¨å¾çï¼æ txt/md/csv/json/ä»£ç ç­ææ¬æä»¶ï¼PDF/Office éåè½¬ææ¬ã`,
                type: "unsupported_file",
              },
            },
          },
        };
      }
      parts.push(part);
    }
    messages.push({ ...msg, content: parts });
  }
  body.messages = messages;
  return { body, forceVision };
}

/** @returns {'text'|'vision'|'video'|'image_gen'} */
export function detectModality(reqBody) {
  if (reqBody?.__cizhenyuImageGen) return "image_gen";
  const messages = reqBody?.messages;
  let sawImage = false;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      const c = msg?.content;
      if (!Array.isArray(c)) continue;
      for (const part of c) {
        if (partLooksVideo(part)) return "video";
        if (partLooksImage(part)) sawImage = true;
      }
    }
  }
  if (sawImage) return "vision";
  return "text";
}

const WORK_PROVIDER_BOOST = {
  "cloudflare-workers-ai": 0,
  deepseek: 1,
  moonshot: 2,
  zhipu: 3,
};

function providerBoost(providerId, lane) {
  if (lane !== "work") return 50;
  const id = String(providerId || "");
  if (Object.prototype.hasOwnProperty.call(WORK_PROVIDER_BOOST, id)) {
    return WORK_PROVIDER_BOOST[id];
  }
  return 40;
}

function sortCandidates(cfg, list) {
  const mode = cfg.strategy?.mode || "priority";
  const lane = String(cfg.strategy?.__lane || cfg.strategy?.defaultLane || "work").toLowerCase();
  // work 档：永不按免费优先（避免 Agent 任务被免费 429 拖死）；economy 才轮换免费池
  const preferFree = lane === "economy" && cfg.strategy?.preferFree !== false;
  const preferReliable = cfg.strategy?.preferReliable !== false;
  const arr = attachRoundRobinHints(list);
  arr.sort((a, b) => {
    if (lane === "work") {
      const pa = providerBoost(a.providerId, lane);
      const pb = providerBoost(b.providerId, lane);
      if (pa !== pb) return pa - pb;
    }
    if (preferFree) {
      const ta = TIER_RANK[a.tier] ?? 9;
      const tb = TIER_RANK[b.tier] ?? 9;
      if (ta !== tb) return ta - tb;
    } else if (lane === "work") {
      // work：付费/稳定优先于 free
      const ta = TIER_RANK[a.tier] ?? 9;
      const tb = TIER_RANK[b.tier] ?? 9;
      if (ta !== tb) return tb - ta;
    }
    // 配额 headroom：剩余越多越靠前
    const ha = Number(a._headroom);
    const hb = Number(b._headroom);
    if (Number.isFinite(ha) && Number.isFinite(hb) && Math.abs(ha - hb) >= 0.12) {
      return hb - ha;
    }
    if (preferReliable) {
      const sa = scoreForSort(a.connectionId, a.upstreamModelId);
      const sb = scoreForSort(b.connectionId, b.upstreamModelId);
      if (Math.abs(sa - sb) >= 0.15) return sb - sa;
    }
    if (mode === "round_robin") {
      return (a._rr || 0) - (b._rr || 0) || (a.priority || 100) - (b.priority || 100);
    }
    return (a.priority || 100) - (b.priority || 100);
  });
  return arr;
}

/** 健康候选过少时只保留评分靠前的子集，停止「探索」 */
export function applyDegradedMode(cfg, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length <= 2) return list;
  const ratio = Number(cfg.strategy?.degradedHealthyRatio);
  const threshold = Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : 0.5;
  const enabled = (cfg.connections || []).filter(
    (c) => c && c.enabled !== false && baseUrlUsable(c.baseUrl) && String(c.apiKey || "").trim(),
  );
  if (!enabled.length) return list;
  const cooling = enabled.filter((c) => Number(c.cooldownUntil || 0) > Date.now()).length;
  const healthyRatio = (enabled.length - cooling) / enabled.length;
  if (healthyRatio >= threshold) return list;
  // degraded：只取前半（至少 2）
  const keep = Math.max(2, Math.ceil(list.length * 0.5));
  return list.slice(0, keep);
}

/** 优先每条连接各试一次，避免 maxAttempts 全耗在同一连接的死模型上 */
export function takeDiverseCandidates(cands, n) {
  const limit = Math.max(1, Number(n) || 5);
  const list = Array.isArray(cands) ? cands : [];
  const firstPass = [];
  const rest = [];
  const seen = new Set();
  for (const c of list) {
    const id = String(c?.connectionId || "");
    if (id && !seen.has(id)) {
      seen.add(id);
      firstPass.push(c);
    } else {
      rest.push(c);
    }
  }
  return [...firstPass, ...rest].slice(0, limit);
}

export function buildCandidates(
  cfg,
  { capability = "text", physicalModel = null, requireTools = false } = {},
) {
  const now = Date.now();
  const lane = String(cfg.strategy?.__lane || cfg.strategy?.defaultLane || "work").toLowerCase();
  const hardGate =
    cfg.strategy?.quotaHardGate !== false &&
    !(lane === "work" && cfg.strategy?.quotaSoftOnWork !== false);
  const skipInvalid = cfg.strategy?.skipInvalidKeys !== false;
  const out = [];
  for (const c of cfg.connections || []) {
    if (!c || c.enabled === false) continue;
    if (!baseUrlUsable(c.baseUrl) || !String(c.apiKey || "").trim()) continue;
    if (Number(c.cooldownUntil || 0) > now) continue;
    if (!isConnectionHealthyForRoute(c.id, { skipInvalid })) continue;
    const caps = c.capabilities?.length
      ? c.capabilities
      : inferCapabilities(c.providerId, c.models);

    const models = Array.isArray(c.models) ? c.models.map(String).filter(Boolean) : [];
    if (!models.length) continue;

    const wanted = physicalModel ? [physicalModel] : models;
    for (const mid of wanted) {
      if (physicalModel && !models.includes(mid) && models.length) continue;
      if (!physicalModel && !models.includes(mid)) continue;
      if (isModelCooling(c, mid, now)) continue;

      if (capability === "image") {
        if (!modelHasCapability(mid, "image", c.providerId)) continue;
      } else if (capability === "video") {
        if (!modelHasCapability(mid, "video", c.providerId)) continue;
      } else if (capability === "image_gen") {
        if (!modelHasCapability(mid, "image_gen", c.providerId)) continue;
      } else if (capability === "text") {
        if (!modelHasCapability(mid, "text", c.providerId)) continue;
      }

      if (requireTools && !modelSupportsTools(mid, c.providerId, c)) continue;

      const limits = resolveLimits(c.providerId, c, mid);
      const gate = canMakeRequest(c.id, mid, limits, { soft: !hardGate });
      if (!gate.ok) continue;
      const hr = hardGate
        ? gate.headroom
        : headroomScore(c.id, mid, limits);

      out.push({
        connectionId: c.id,
        providerId: c.providerId,
        label: c.label,
        tier: c.tier,
        priority: c.priority,
        apiKey: c.apiKey,
        baseUrl: c.baseUrl,
        requestHeaders: c.requestHeaders || {},
        upstreamModelId: mid,
        capabilities: caps,
        _headroom: hr,
        _limits: limits,
      });
    }
  }
  return applyDegradedMode(cfg, sortCandidates(cfg, out));
}

function err(status, type, message) {
  return {
    status,
    body: { error: { message, type } },
  };
}

/**
 * @returns {{
 *   logical: string,
 *   allowRemap: boolean,
 *   modality: string,
 *   candidates: object[],
 *   reqBody?: object,
 *   error?: { status: number, body: object }
 * }}
 */
function finishRoute(cfg, {
  logical,
  allowRemap,
  modality,
  candidates,
  reqBody,
  error,
  profileId = "",
  requireTools = false,
}) {
  let list = Array.isArray(candidates) ? candidates : [];
  if (requireTools && list.length) {
    list = list.filter((c) => modelSupportsTools(c.upstreamModelId, c.providerId));
  }
  if (profileId) {
    const profile = resolveProfile(cfg, profileId);
    if (profile) list = applyProfileOrder(list, profile);
  }
  return {
    logical,
    allowRemap,
    modality,
    candidates: list,
    reqBody,
    error:
      error ||
      (list.length
        ? undefined
        : requireTools
          ? err(503, "no_tools_upstream", "没有支持 tools 的可用上游。请连接支持工具调用的模型。")
          : undefined),
    profileId: profileId || "",
    requireTools: Boolean(requireTools),
  };
}

export function resolveRoute(cfg, reqBody) {
  const normalized = normalizeRequestBody(reqBody || {});
  if (normalized.error) {
    return {
      logical: String(reqBody?.model || ""),
      allowRemap: false,
      modality: "text",
      candidates: [],
      error: normalized.error,
    };
  }
  const body = normalized.body;
  let logical = String(body?.model || cfg.defaultModel || "").trim();
  const alias = parseAutoAlias(logical);
  let profileId = "";
  if (alias?.kind === "profile") {
    profileId = alias.profileId;
    logical = alias.logical;
  } else if (alias?.kind === "auto") {
    logical = alias.logical;
  }
  let modality = detectModality(body);
  if (normalized.forceVision && modality === "text") modality = "vision";
  const maxAttempts = Math.max(1, Number(cfg.strategy?.maxAttemptsPerRequest) || 5);
  const requireTools = Array.isArray(body?.tools) && body.tools.length > 0;
  const buildOpts = { requireTools };

  if (!logical) {
    return {
      logical: "",
      allowRemap: true,
      modality,
      candidates: [],
      reqBody: body,
      error: err(
        400,
        "missing_model",
        "ç¼ºå° modelãè¯·éæ© cizhenyu/autoãcizhenyu/auto-textãcizhenyu/auto-vision æå·ä½ç©çæ¨¡åã",
      ),
    };
  }

  if (modality === "video") {
    return {
      logical,
      allowRemap: false,
      modality,
      candidates: [],
      reqBody: body,
      error: err(
        400,
        "video_not_supported",
        "å½åç½å³å°æªæä¾è§é¢æ± ãè¯·å»æè§é¢åå®¹ï¼æä½¿ç¨æ¯æè§é¢çç©çä¸æ¸¸ã",
      ),
    };
  }

  if (modality === "image_gen") {
    const candidates = buildCandidates(cfg, { capability: "image_gen" });
    return finishRoute(cfg, {
      logical,
      allowRemap: true,
      modality,
      candidates: takeDiverseCandidates(candidates, maxAttempts),
      reqBody: body,
      error: candidates.length
        ? undefined
        : err(
            400,
            "no_image_gen_upstream",
            "没有可用的生图上游。请连接支持 image_gen 的商家，或改用聊天模型描述需求（本网关不会用聊天模型假装生图）。",
          ),
    });
  }

  // 官方 DeepSeek：钉死官方 id 时直连（有官方 Key）
  if (isOfficialDeepseekModel(logical) && !isLogicalModel(logical)) {
    const cand = officialCandidate(logical);
    if (cand) {
      if (modality === "vision") {
        const mods = cand.capabilities || [];
        if (!mods.includes("image") && !modelHasCapability(logical, "image", "deepseek")) {
          // deepseek-flash 带 image；其它官方纯文本遇图 → 明确错误
          const flash = officialCandidate("deepseek-flash");
          if (flash) {
            return {
              logical,
              allowRemap: false,
              modality,
              candidates: [flash],
              reqBody: { ...body, model: "deepseek-flash" },
            };
          }
          return {
            logical,
            allowRemap: false,
            modality,
            candidates: [],
            reqBody: body,
            error: err(
              400,
              "no_vision_upstream",
              `官方模型 ${logical} 不支持图像。请改选 deepseek-flash 或 cizhenyu/auto。`,
            ),
          };
        }
      }
      return {
        logical,
        allowRemap: false,
        modality,
        candidates: [cand],
        reqBody: body,
      };
    }
    // 无官方 Key：若免费池声明了同 id 也可；否则提示
  }

  const isAutoFamily =
    logical === LOGICAL_AUTO ||
    logical === "auto" ||
    logical === "cizhenyu/auto" ||
    logical === LOGICAL_AUTO_TEXT ||
    logical === LOGICAL_AUTO_VISION ||
    Boolean(profileId);

  if (isAutoFamily) {
    const profile = profileId ? resolveProfile(cfg, profileId) : null;
    const forceVision =
      logical === LOGICAL_AUTO_VISION ||
      profile?.capability === "image" ||
      modality === "vision";
    const logicalOut = profileId
      ? `cizhenyu/auto:${profileId}`
      : logical === LOGICAL_AUTO_TEXT
        ? LOGICAL_AUTO_TEXT
        : logical === LOGICAL_AUTO_VISION
          ? LOGICAL_AUTO_VISION
          : LOGICAL_AUTO;

    if (forceVision) {
      let candidates = buildCandidates(cfg, { capability: "image", ...buildOpts });
      const flash = officialCandidate("deepseek-flash");
      if (flash) candidates = [...candidates, flash];
      candidates = sortCandidates(cfg, candidates);
      if (profile) candidates = applyProfileOrder(candidates, profile);
      return finishRoute(cfg, {
        logical: logicalOut,
        allowRemap: true,
        modality: modality === "text" ? "vision" : modality,
        candidates: takeDiverseCandidates(candidates, maxAttempts),
        reqBody: body,
        profileId,
        requireTools,
        error: candidates.length
          ? undefined
          : err(
              400,
              "no_vision_upstream",
              "请求含图像或选择了视觉剖面，但没有可用的视觉上游。请连接 VL/Vision 商家，或配置官方 DeepSeek Key，或去掉图片。",
            ),
      });
    }

    let candidates = buildCandidates(cfg, {
      capability: profile?.capability === "image" ? "image" : "text",
      ...buildOpts,
    });
    if (!candidates.length) {
      candidates = buildCandidates(cfg, { capability: "image", ...buildOpts });
    }
    for (const oid of ["deepseek-flash", "deepseek-chat", "deepseek-v4-pro", "deepseek-reasoner"]) {
      const oc = officialCandidate(oid);
      if (oc) candidates.push(oc);
    }
    candidates = sortCandidates(cfg, candidates);
    if (profile) candidates = applyProfileOrder(candidates, profile);
    return finishRoute(cfg, {
      logical: logicalOut,
      allowRemap: true,
      modality,
      candidates: takeDiverseCandidates(candidates, maxAttempts),
      reqBody: body,
      profileId,
      requireTools,
      error: candidates.length
        ? undefined
        : err(
            503,
            "no_text_upstream",
            "没有可用的文本上游。请到商家目录连接并回填 API Key，或在 DSH 保留官方 DeepSeek Key 后再接线。",
          ),
    });
  }

  // 物理模型：支持 provider/model 钉死；remapOnModelError 时追加同连接/其它连接回退。
  const knownProviders = [
    ...new Set((cfg.connections || []).map((c) => String(c.providerId || "").trim()).filter(Boolean)),
  ];
  const parsed = parseGatewayModelId(logical, knownProviders);
  const pinProvider = parsed.providerId;
  const pinModel = parsed.upstreamModelId || logical;

  const cap = modality === "vision" ? "image" : "text";
  const remap = cfg.strategy?.remapOnModelError !== false;
  let exact = buildCandidates(cfg, {
    capability: cap,
    physicalModel: pinModel,
    ...buildOpts,
  }).filter((c) => !pinProvider || c.providerId === pinProvider);
  if (!exact.length) {
    exact = buildCandidates(cfg, {
      capability: "image",
      physicalModel: pinModel,
      ...buildOpts,
    }).filter((c) => !pinProvider || c.providerId === pinProvider);
  }
  if (!exact.length) exact = buildPinnedLoose(cfg, pinModel, pinProvider);

  let merged = [...exact];
  // 显式 provider/model：只允许同商家内备胎，禁止串到别家（否则点名 CF Gateway 却落到 DeepSeek）
  if (remap) {
    const preferConn = new Set(
      (cfg.connections || [])
        .filter(
          (c) =>
            (!pinProvider || c.providerId === pinProvider) &&
            (c.models || []).map(String).includes(pinModel),
        )
        .map((c) => c.id),
    );
    const pool = buildCandidates(cfg, { capability: cap, ...buildOpts }).filter(
      (c) => !pinProvider || c.providerId === pinProvider,
    );
    const seen = new Set(merged.map((c) => `${c.connectionId}::${c.upstreamModelId}`));
    const ranked = [...pool].sort((a, b) => {
      const rank = (c) => (preferConn.has(c.connectionId) ? 0 : 1);
      return rank(a) - rank(b);
    });
    for (const c of ranked) {
      const k = `${c.connectionId}::${c.upstreamModelId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(c);
    }
  }

  // 物理+remap：保持「钉死 id → 同连接其它模型 → 其它连接」顺序，勿用 takeDiverse 打乱
  // （否则会先跳到另一家，点名 Gemini 却落到智谱，体感更怪）
  const list = remap
    ? merged.slice(0, maxAttempts)
    : takeDiverseCandidates(merged, maxAttempts);

  if (modality === "vision" && list.length) {
    const ok = list.filter(
      (c) =>
        modelHasCapability(c.upstreamModelId, "image", c.providerId) ||
        (c.capabilities || []).includes("image"),
    );
    if (!ok.length) {
      return {
        logical,
        allowRemap: false,
        modality,
        candidates: [],
        reqBody: body,
        error: err(
          400,
          "no_vision_upstream",
          `模型 ${logical} 不支持图像。请改选 cizhenyu/auto、auto-vision，或带 VL 的物理模型。`,
        ),
      };
    }
  }

  return finishRoute(cfg, {
    logical,
    allowRemap: remap,
    modality,
    candidates: list,
    reqBody: body,
    requireTools,
    error: list.length
      ? undefined
      : err(503, "no_upstream", physicalUnavailableMessage(cfg, logical)),
  });
}

function physicalUnavailableMessage(cfg, logical) {
  const now = Date.now();
  const cooling = [];
  const alts = [];
  let declared = false;
  for (const c of cfg.connections || []) {
    if (!c || c.enabled === false) continue;
    if (!baseUrlUsable(c.baseUrl) || !String(c.apiKey || "").trim()) continue;
    const models = Array.isArray(c.models) ? c.models.map(String) : [];
    if (models.includes(logical)) {
      declared = true;
      const until = Number(c.modelCooldowns?.[logical] || 0);
      if (Number(c.cooldownUntil || 0) > now) {
        cooling.push(`${c.label} 整连接冷却 ${Math.max(1, Math.ceil((c.cooldownUntil - now) / 1000))}s`);
      } else if (until > now) {
        cooling.push(`${c.label}/${logical} 冷却 ${Math.max(1, Math.ceil((until - now) / 1000))}s`);
      }
    }
    for (const m of models) {
      if (m === logical) continue;
      if (Number(c.cooldownUntil || 0) > now) continue;
      if (isModelCooling(c, m, now)) continue;
      if (!alts.includes(m)) alts.push(m);
    }
  }
  const tip =
    isOfficialDeepseekModel(logical) && !hasOfficialDeepseekKey()
      ? "若这是官方 DeepSeek 模型，请先保存官方 Key 后再接线。"
      : "";
  if (cooling.length) {
    return `模型 ${logical} 暂不可用（${cooling.join("；")}）。可改选 ${
      alts.slice(0, 4).join("、") || "cizhenyu/auto"
    }，或稍后再试。${tip}`;
  }
  if (declared) {
    return `模型 ${logical} 暂无可用上游。可改选 ${alts.slice(0, 4).join("、") || "cizhenyu/auto"}。${tip}`;
  }
  return `没有可用连接声明模型 ${logical}。可改选 ${
    alts.slice(0, 4).join("、") || "cizhenyu/auto"
  }，或在配置页把该模型加到对应连接。${tip}`;
}

function buildPinnedLoose(cfg, physicalModel, providerId = null) {
  const now = Date.now();
  const out = [];
  for (const c of cfg.connections || []) {
    if (!c || c.enabled === false) continue;
    if (providerId && c.providerId !== providerId) continue;
    if (!baseUrlUsable(c.baseUrl) || !String(c.apiKey || "").trim()) continue;
    if (Number(c.cooldownUntil || 0) > now) continue;
    const models = Array.isArray(c.models) ? c.models.map(String) : [];
    if (!models.includes(physicalModel)) continue;
    if (isModelCooling(c, physicalModel, now)) continue;
    out.push({
      connectionId: c.id,
      providerId: c.providerId,
      label: c.label,
      tier: c.tier,
      priority: c.priority,
      apiKey: c.apiKey,
      baseUrl: c.baseUrl,
      requestHeaders: c.requestHeaders || {},
      upstreamModelId: physicalModel,
      capabilities: c.capabilities || inferCapabilities(c.providerId, c.models),
    });
  }
  return sortCandidates(cfg, out);
}

export function poolStats(cfg) {
  const text = buildCandidates(cfg, { capability: "text" });
  const vision = buildCandidates(cfg, { capability: "image" });
  const imageGen = buildCandidates(cfg, { capability: "image_gen" });
  const coolingConn = (cfg.connections || []).filter(
    (c) => Number(c.cooldownUntil || 0) > Date.now(),
  ).length;
  let coolingModels = 0;
  for (const c of cfg.connections || []) {
    const mc = c.modelCooldowns || {};
    for (const until of Object.values(mc)) {
      if (Number(until) > Date.now()) coolingModels += 1;
    }
  }
  const sample = (list) =>
    list.slice(0, 5).map((c) => ({
      connectionId: c.connectionId,
      label: c.label,
      model: c.upstreamModelId,
      tier: c.tier,
    }));
  return {
    textCandidates: text.length,
    visionCandidates: vision.length,
    imageGenCandidates: imageGen.length,
    coolingConnections: coolingConn,
    coolingModels,
    auto: LOGICAL_AUTO,
    autoText: LOGICAL_AUTO_TEXT,
    autoVision: LOGICAL_AUTO_VISION,
    officialDeepseek: hasOfficialDeepseekKey(),
    sampleText: sample(text),
    sampleVision: sample(vision),
  };
}
