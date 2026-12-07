/**
 * 网关对外模型 id：
 * - 逻辑：cizhenyu/auto*
 * - 物理：{providerId}/{upstreamModel}（避免跨商家撞名）
 * Agent 里点名物理 id 即钉死该上游，不经 auto 轮换。
 */

export function isLogicalAutoId(id) {
  const m = String(id || "").trim();
  return m === "auto" || m.startsWith("cizhenyu/auto");
}

export function gatewayModelId(providerId, upstreamModel) {
  const p = String(providerId || "custom").trim() || "custom";
  const m = String(upstreamModel || "").trim();
  if (!m) return "";
  if (m.startsWith(`${p}/`)) return m;
  return `${p}/${m}`;
}

/**
 * 把 Agent/客户端传来的 model 解析成上游真实 id + 可选钉死 provider。
 */
export function parseGatewayModelId(logical, knownProviderIds = []) {
  const raw = String(logical || "").trim();
  if (!raw || isLogicalAutoId(raw)) {
    return { logical: raw, providerId: null, upstreamModelId: raw, namespaced: false };
  }

  const providers = [...knownProviderIds].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const pid of providers) {
    const prefix = `${pid}/`;
    if (raw.startsWith(prefix)) {
      return {
        logical: raw,
        providerId: pid,
        upstreamModelId: raw.slice(prefix.length),
        namespaced: true,
      };
    }
  }

  // 兼容旧裸 id（无 provider 前缀）
  return {
    logical: raw,
    providerId: null,
    upstreamModelId: raw,
    namespaced: false,
  };
}

export function connectionReadyModels(cfg) {
  const out = [];
  for (const c of cfg.connections || []) {
    if (!c || c.enabled === false) continue;
    if (!String(c.apiKey || "").trim()) continue;
    const base = String(c.baseUrl || "");
    if (!base || /\{[a-zA-Z0-9_]+\}/.test(base)) continue;
    for (const m of c.models || []) {
      const upstream = String(m || "").trim();
      if (!upstream) continue;
      out.push({
        connectionId: c.id,
        providerId: c.providerId,
        label: c.label,
        tier: c.tier,
        upstreamModelId: upstream,
        gatewayId: gatewayModelId(c.providerId, upstream),
      });
    }
  }
  return out;
}
