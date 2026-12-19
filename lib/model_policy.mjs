/**
 * 磁帧鱼平台模型能力画像与工具准入契约（Model Capability Profile & Tool modelPolicy）：
 * - 启发式推断上下文/输出能力与工程评级，仅供各工具 UI「推荐/不适配」软过滤；
 * - 不写入 DSH/OpenCode 接线，也不构成请求级 max_tokens 封顶（真实额度由上游与 Agent 决定）；
 * - 各工具 `cizhenyu.tool.json` 的 `workbench.modelPolicy` 可复用本预设。
 */

/** 平台标准工具模型准入预设（工具在 cizhenyu.tool.json 中只需声明 preset 即可复用，也可按字段覆盖） */
export const MODEL_POLICY_PRESETS = {
  /** 重度全栈工程构建（如 WebDesign）：需连续 15~40 步精准工具调用 + 大输出窗口 */
  "agentic-coding": {
    preset: "agentic-coding",
    strict: true,
    requiredCapabilities: ["tools", "streaming"],
    recommendedCapabilities: ["vision", "reasoning"],
    minContextTokens: 128000,
    minOutputTokens: 16384,
    allowedTiers: ["flagship", "standard"],
    hint: "重度工程构建任务需连续多步读写源码与结构化数据，仅开放原生工具调用稳定且单次输出 ≥16K 的工程级模型。",
  },
  /** 结构化运营与多工具编排（如 SEM / SEO / GEO / CMS 批处理） */
  "structured-ops": {
    preset: "structured-ops",
    strict: true,
    requiredCapabilities: ["tools", "streaming"],
    recommendedCapabilities: ["reasoning"],
    minContextTokens: 64000,
    minOutputTokens: 8192,
    allowedTiers: ["flagship", "standard"],
    hint: "多工具编排任务需稳定原生 Tool Calling 与 ≥8K 输出能力。",
  },
  /** 视觉理解与浏览器自动化（如 Stagehand / 设计还原） */
  "vision-automation": {
    preset: "vision-automation",
    strict: true,
    requiredCapabilities: ["tools", "vision", "streaming"],
    recommendedCapabilities: ["reasoning"],
    minContextTokens: 64000,
    minOutputTokens: 8192,
    allowedTiers: ["flagship", "standard"],
    hint: "视觉自动化任务强制要求模型具备图像理解（vision）与原生工具调用能力。",
  },
  /** 通用轻量问答与文案辅助 */
  general: {
    preset: "general",
    strict: false,
    requiredCapabilities: ["text"],
    recommendedCapabilities: [],
    minContextTokens: 16000,
    minOutputTokens: 2048,
    allowedTiers: ["flagship", "standard", "light"],
    hint: "通用轻量任务不限制模型级别。",
  },
};

// 注意：勿用裸 `deepseek-v4` 吞掉 `deepseek-v4.1-flash*`；flash 属 standard，须先匹配 STANDARD。
const FLAGSHIP_MODEL_RE =
  /claude-(?:sonnet|opus)-[34]|gpt-4\.1(?!-mini|-nano)|gpt-5(?!-mini|-nano)|o3(?!-mini)|o4-mini|gemini-(?:[23]\.\d+-pro|4-(?:hydrogen|pro))|deepseek-(?:chat|reasoner|v3(?:\.\d+)?(?:-chat|-reasoner)?|v4-pro(?:-\d+)?|v4(?![\w.-]*flash))|qwen3-coder-plus|qwen3-max|glm-5(?:\.[34])?(?!-flash)|kimi-k[23](?!-mini)|minimax-m2/i;

const STANDARD_MODEL_RE =
  /claude-haiku|gpt-4o|gpt-4\.1-mini|gpt-5-mini|gemini-(?:[23]\.\d+-flash|4-(?:neon|flash))|deepseek-v4(?:\.\d+)?-flash|deepseek-flash|deepseek-ai\/deepseek-v4(?:\.\d+)?-?flash|glm-5(?:\.\d+)?-flash|qwen3-coder|qwen-plus|mistral-large|command-a|nemotron-3-ultra|gpt-oss-120b|llama-4-scout|qwen3(?:\.|-)8/i;

/** 轻量模型：禁止裸匹配 mini（会误伤 gemini）/ 裸匹配 7b（会误伤 27b、70b） */
const LIGHT_ONLY_RE =
  /:free$|llama-3\.[123]-(?:1|3|8)b|gemma-[234]-|phi-[34]|(?:^|[-_/])(?:mini|nano|lite)(?:[-_/]|$)|(?:^|[-_/])(?:8|7|3|1)b(?:[-_/]|$)|toolcall-fast|gpt-oss-20b/i;

/** Workers AI 中具备稳定工具调用与工程窗口的模型（非一律 light） */
const WORKERS_AI_STANDARD_RE =
  /gpt-oss-120b|llama-4-scout|qwen3(?:\.|-)8|qwen3\.8/i;

const VISION_RE =
  /claude-[34]|gpt-4o|gpt-4\.1|gpt-5|gemini-[234]|gemma-[34]|pixtral|vision|\bvl\b|-vl-|\/vl[.-]|omni|glm-5\.3-flash|glm-4v|qwen.*vl|nemotron.*vl|llava|llama-4-scout/i;

// flash 走普通补全画像；勿把 deepseek-v4.*-flash 标成 reasoning。
// 注意：66opc 等网关仍可能默认开思考——DSH 接线见 agent_wire providerNeedsForcedThinkingOff。
const REASONING_RE =
  /reasoner|thinking|\bo1\b|\bo3\b|\bo4\b|deepseek-v4-pro|deepseek-reasoner|claude-(?:sonnet|opus)-4|gemini-(?:[23]\.\d+-pro|4-hydrogen)|(?:^|[-_/])r1(?:[-_/]|$)/i;

/**
 * 推断并合并单个物理模型的标准化能力画像（优先读取 providers.json 中的显式声明，其次按家族规则推断）。
 *
 * @param {string} providerId
 * @param {string} modelId
 * @param {object} [providerMeta]
 */
export function resolveModelProfile(providerId, modelId, providerMeta = null) {
  const pid = String(providerId || "custom").trim();
  const mid = String(modelId || "").trim();
  const explicit = providerMeta?.modelProfiles?.[mid] || null;

  const isWorkersAi = pid === "cloudflare-workers-ai" || mid.includes("@cf/");
  const isFreePool = pid === "openrouter-free" || mid.endsWith(":free");

  let agentTier = explicit?.agentTier || "";
  if (!agentTier) {
    if (isFreePool) {
      agentTier = "light";
    } else if (isWorkersAi) {
      agentTier =
        WORKERS_AI_STANDARD_RE.test(mid) && !LIGHT_ONLY_RE.test(mid) ? "standard" : "light";
    } else if (STANDARD_MODEL_RE.test(mid)) {
      // standard 优先于 flagship：避免 deepseek-v4.*-flash 被裸 v4 规则抬成 flagship+reasoning
      agentTier = "standard";
    } else if (FLAGSHIP_MODEL_RE.test(mid)) {
      agentTier = "flagship";
    } else if (LIGHT_ONLY_RE.test(mid)) {
      agentTier = "light";
    } else {
      agentTier = "standard";
    }
  }

  let contextTokens = Number(explicit?.contextTokens || 0);
  if (!contextTokens) {
    if (agentTier === "light") contextTokens = 32768;
    else if (/gemini-[234]/i.test(mid)) contextTokens = 1000000;
    else if (/claude-[34]/i.test(mid)) contextTokens = 200000;
    else if (agentTier === "flagship" || agentTier === "standard") contextTokens = 128000;
    else contextTokens = 32768;
  }

  let maxOutputTokens = Number(explicit?.maxOutputTokens || 0);
  if (!maxOutputTokens) {
    if (agentTier === "light") {
      maxOutputTokens = 4096;
    } else if (/deepseek-(?:v4|reasoner|chat|flash)|claude-[34]|gemini-[234]|gpt-4\.1|gpt-5|glm-5/i.test(mid)) {
      maxOutputTokens = 65536;
    } else if (agentTier === "flagship") {
      maxOutputTokens = 32768;
    } else if (agentTier === "standard") {
      maxOutputTokens = 16384;
    } else {
      maxOutputTokens = 4096;
    }
  }

  const capSet = new Set(["text", "streaming"]);
  const explicitCaps = explicit?.capabilities || providerMeta?.modelCapabilities?.[mid];
  if (Array.isArray(explicitCaps)) {
    for (const c of explicitCaps) {
      capSet.add(c === "image" ? "vision" : String(c));
    }
  }
  if (Array.isArray(providerMeta?.capabilities)) {
    for (const c of providerMeta.capabilities) {
      capSet.add(c === "image" ? "vision" : String(c));
    }
  }
  if (agentTier === "flagship" || agentTier === "standard") {
    capSet.add("tools");
  }
  if (VISION_RE.test(mid) || pid === "google-ai-studio") {
    capSet.add("vision");
  }
  if (REASONING_RE.test(mid)) {
    capSet.add("reasoning");
  }

  return {
    providerId: pid,
    modelId: mid,
    fullId: `${pid}/${mid}`,
    agentTier,
    contextTokens,
    maxOutputTokens,
    capabilities: [...capSet],
    notes: explicit?.notes || "",
  };
}

/**
 * 合并预设与自定义字段，得到最终生效的 modelPolicy。
 */
export function normalizeModelPolicy(rawPolicy) {
  if (!rawPolicy || typeof rawPolicy !== "object") {
    return { ...MODEL_POLICY_PRESETS.general };
  }
  const presetKey = String(rawPolicy.preset || rawPolicy.profile || "general");
  const base = MODEL_POLICY_PRESETS[presetKey] || MODEL_POLICY_PRESETS.general;
  return {
    ...base,
    ...rawPolicy,
    preset: presetKey,
    requiredCapabilities: Array.isArray(rawPolicy.requiredCapabilities)
      ? rawPolicy.requiredCapabilities
      : base.requiredCapabilities,
    recommendedCapabilities: Array.isArray(rawPolicy.recommendedCapabilities)
      ? rawPolicy.recommendedCapabilities
      : base.recommendedCapabilities,
    allowedTiers: Array.isArray(rawPolicy.allowedTiers) ? rawPolicy.allowedTiers : base.allowedTiers,
  };
}

/**
 * 依据工具声明的 modelPolicy 评估某个物理模型是否准入。
 */
export function evaluateModelForPolicy(profile, rawPolicy) {
  const policy = normalizeModelPolicy(rawPolicy);
  const reasons = [];
  const caps = new Set(profile.capabilities || []);

  for (const reqCap of policy.requiredCapabilities || []) {
    if (!caps.has(reqCap)) {
      reasons.push(`缺少必需能力：${reqCap}`);
    }
  }
  if (policy.minContextTokens && profile.contextTokens < policy.minContextTokens) {
    reasons.push(
      `上下文窗口仅 ${Math.round(profile.contextTokens / 1000)}K（需 ≥${Math.round(policy.minContextTokens / 1000)}K）`,
    );
  }
  if (policy.minOutputTokens && profile.maxOutputTokens < policy.minOutputTokens) {
    reasons.push(
      `单次最大输出仅 ${Math.round(profile.maxOutputTokens / 1024)}K（需 ≥${Math.round(policy.minOutputTokens / 1024)}K）`,
    );
  }
  if (Array.isArray(policy.allowedTiers) && !policy.allowedTiers.includes(profile.agentTier)) {
    reasons.push(`模型工程评级为 ${profile.agentTier}，不满足当前工具要求`);
  }

  const eligible = reasons.length === 0;
  if (!eligible) {
    return { eligible: false, tier: "incompatible", reasons };
  }

  const recCaps = policy.recommendedCapabilities || [];
  const hitsRecommended = recCaps.every((c) => caps.has(c));
  const tier = profile.agentTier === "flagship" || hitsRecommended ? "recommended" : "compatible";
  return { eligible: true, tier, reasons: [] };
}

/**
 * 将一组物理模型按工具 modelPolicy 分组为推荐 / 可用 / 不兼容三类。
 */
export function filterModelsByPolicy(profiles, rawPolicy) {
  const effectivePolicy = normalizeModelPolicy(rawPolicy);
  const recommended = [];
  const compatible = [];
  const incompatible = [];

  for (const profile of profiles || []) {
    const verdict = evaluateModelForPolicy(profile, effectivePolicy);
    const entry = { ...profile, ...verdict };
    if (verdict.tier === "recommended") recommended.push(entry);
    else if (verdict.tier === "compatible") compatible.push(entry);
    else incompatible.push(entry);
  }

  return { effectivePolicy, recommended, compatible, incompatible };
}
