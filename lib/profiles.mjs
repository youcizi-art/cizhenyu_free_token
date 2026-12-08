/**
 * 命名剖面 / auto:* 别名。
 * lane（work/economy）与 profile（链内偏好）正交。
 */

export const BUILTIN_PROFILES = {
  coding: {
    label: "编程",
    preferProviders: [
      "deepseek",
      "moonshot",
      "zhipu",
      "cloudflare-workers-ai",
      "groq",
      "cerebras",
      "siliconflow",
    ],
    preferModelHints: [/code|coder|gpt-oss|deepseek|qwen.*coder|flash/i],
    capability: "text",
  },
  vision: {
    label: "视觉",
    preferProviders: ["google-ai-studio", "zhipu", "openrouter-free"],
    preferModelHints: [/vl|vision|gemini|pixtral|flash/i],
    capability: "image",
  },
  "long-context": {
    label: "长上下文",
    preferProviders: ["google-ai-studio", "moonshot", "zhipu", "deepseek"],
    preferModelHints: [/gemini|kimi|long|200k|1m/i],
    capability: "text",
  },
  fast: {
    label: "最快",
    preferProviders: ["groq", "cerebras", "cloudflare-workers-ai", "siliconflow"],
    preferModelHints: [/flash|instant|mini|small|lite|oss-20b/i],
    capability: "text",
  },
  smart: {
    label: "更强",
    preferProviders: ["deepseek", "moonshot", "zhipu", "google-ai-studio", "mistral"],
    preferModelHints: [/pro|large|reasoner|r1|120b|70b|ultra/i],
    capability: "text",
  },
};

/**
 * @returns {{ kind: 'auto'|'profile'|'alias'|'physical', profileId?: string, logical: string } | null}
 */
export function parseAutoAlias(modelId) {
  const m = String(modelId || "").trim();
  if (!m) return null;
  if (m === "cizhenyu/auto" || m === "auto") {
    return { kind: "auto", logical: "cizhenyu/auto" };
  }
  if (m === "cizhenyu/auto-text") return { kind: "auto", logical: "cizhenyu/auto-text" };
  if (m === "cizhenyu/auto-vision") return { kind: "auto", logical: "cizhenyu/auto-vision" };

  // auto:coding / cizhenyu/auto:coding / auto/coding
  const m1 = m.match(/^(?:cizhenyu\/)?auto[:/]([a-z0-9_-]+)$/i);
  if (m1) {
    const id = m1[1].toLowerCase();
    if (id === "text") return { kind: "auto", logical: "cizhenyu/auto-text" };
    if (id === "vision") return { kind: "auto", logical: "cizhenyu/auto-vision" };
    return { kind: "profile", profileId: id, logical: `cizhenyu/auto:${id}` };
  }
  return null;
}

export function resolveProfile(cfg, profileId) {
  const id = String(profileId || "").trim().toLowerCase();
  if (!id) return null;
  const custom = (cfg?.strategy?.profiles || {})[id];
  if (custom && typeof custom === "object") {
    return {
      id,
      label: custom.label || id,
      preferProviders: Array.isArray(custom.preferProviders)
        ? custom.preferProviders.map(String)
        : BUILTIN_PROFILES[id]?.preferProviders || [],
      preferModelHints: Array.isArray(custom.preferModelHints)
        ? custom.preferModelHints.map((x) =>
            x instanceof RegExp ? x : new RegExp(String(x), "i"),
          )
        : BUILTIN_PROFILES[id]?.preferModelHints || [],
      capability: custom.capability || BUILTIN_PROFILES[id]?.capability || "text",
      chain: Array.isArray(custom.chain) ? custom.chain.map(String) : [],
    };
  }
  const builtin = BUILTIN_PROFILES[id];
  if (!builtin) return null;
  return { id, ...builtin, chain: [] };
}

function providerRank(preferProviders, providerId) {
  const idx = preferProviders.indexOf(String(providerId || ""));
  return idx >= 0 ? idx : preferProviders.length + 5;
}

function modelHintScore(hints, modelId) {
  const mid = String(modelId || "");
  for (let i = 0; i < hints.length; i++) {
    const h = hints[i];
    const re = h instanceof RegExp ? h : new RegExp(String(h), "i");
    if (re.test(mid)) return i;
  }
  return hints.length + 5;
}

/** 按剖面重排候选；chain 命中的 provider/model 最前 */
export function applyProfileOrder(candidates, profile) {
  if (!profile || !Array.isArray(candidates) || !candidates.length) return candidates;
  const chain = profile.chain || [];
  const preferProviders = profile.preferProviders || [];
  const hints = profile.preferModelHints || [];

  const scored = candidates.map((c, idx) => {
    const pin = `${c.providerId}/${c.upstreamModelId}`;
    const chainIdx = chain.findIndex(
      (x) =>
        x === pin ||
        x === c.upstreamModelId ||
        x === `${c.connectionId}::${c.upstreamModelId}`,
    );
    return {
      c,
      idx,
      chainIdx: chainIdx >= 0 ? chainIdx : 9999,
      prov: providerRank(preferProviders, c.providerId),
      hint: modelHintScore(hints, c.upstreamModelId),
    };
  });
  scored.sort(
    (a, b) =>
      a.chainIdx - b.chainIdx || a.prov - b.prov || a.hint - b.hint || a.idx - b.idx,
  );
  return scored.map((x) => x.c);
}

export function listProfiles(cfg) {
  const ids = new Set([
    ...Object.keys(BUILTIN_PROFILES),
    ...Object.keys(cfg?.strategy?.profiles || {}),
  ]);
  return [...ids].map((id) => {
    const p = resolveProfile(cfg, id);
    return { id, label: p?.label || id, capability: p?.capability || "text" };
  });
}
