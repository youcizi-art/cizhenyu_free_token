/**
 * 可选、fail-open 的请求压缩：去重连续同角色消息、截断过长 tool 输出。
 * 默认关闭（strategy.promptCompress !== true）。
 */

const DEFAULT_TOOL_MAX = 4000;
const DEFAULT_MSG_MAX = 120;

function trimToolContent(content, max) {
  const s = typeof content === "string" ? content : JSON.stringify(content ?? "");
  if (s.length <= max) return content;
  return `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}

/**
 * @returns {{ body: object, compressed: boolean, stats?: object }}
 */
export function maybeCompressPrompt(body, cfg) {
  const enabled = cfg?.strategy?.promptCompress === true;
  if (!enabled || !body || typeof body !== "object") {
    return { body, compressed: false };
  }
  try {
    const messages = Array.isArray(body.messages) ? [...body.messages] : [];
    if (!messages.length) return { body, compressed: false };

    const toolMax = Number(cfg.strategy?.promptCompressToolMax) || DEFAULT_TOOL_MAX;
    const msgMax = Number(cfg.strategy?.promptCompressMsgMax) || DEFAULT_MSG_MAX;

    let removedDup = 0;
    let trimmedTools = 0;
    const out = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      let next = msg;
      if (msg.role === "tool" || msg.role === "function") {
        const before = typeof msg.content === "string" ? msg.content.length : 0;
        const content = trimToolContent(msg.content, toolMax);
        if (typeof content === "string" && content.length < before) trimmedTools += 1;
        next = { ...msg, content };
      }
      const prev = out[out.length - 1];
      if (
        prev &&
        prev.role === next.role &&
        prev.role === "user" &&
        typeof prev.content === "string" &&
        typeof next.content === "string" &&
        prev.content === next.content
      ) {
        removedDup += 1;
        continue;
      }
      out.push(next);
    }

    // 过长对话：保留 system + 最近 N 条
    let dropped = 0;
    let final = out;
    if (out.length > msgMax) {
      const systems = out.filter((m) => m.role === "system");
      const rest = out.filter((m) => m.role !== "system");
      const keep = rest.slice(-(msgMax - systems.length));
      dropped = rest.length - keep.length;
      final = [...systems, ...keep];
    }

    const compressed = removedDup > 0 || trimmedTools > 0 || dropped > 0;
    if (!compressed) return { body, compressed: false };
    return {
      body: { ...body, messages: final },
      compressed: true,
      stats: { removedDup, trimmedTools, dropped },
    };
  } catch {
    return { body, compressed: false };
  }
}
