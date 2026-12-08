/**
 * 把纯文本里的假 tool-call 救成标准 OpenAI tool_calls。
 */

const FENCE_RE =
  /```(?:json|tool|tool_call|tool_calls)?\s*([\s\S]*?)```/gi;
const XML_RE =
  /<(?:tool_call|function_call|invoke)\b[^>]*>[\s\S]*?<\/(?:tool_call|function_call|invoke)>/gi;

function tryParseJson(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    /* continue */
  }
  // 截取首个 {…} / […]
  const startObj = s.indexOf("{");
  const startArr = s.indexOf("[");
  let start = -1;
  if (startObj >= 0 && (startArr < 0 || startObj < startArr)) start = startObj;
  else if (startArr >= 0) start = startArr;
  if (start < 0) return null;
  const slice = s.slice(start);
  try {
    return JSON.parse(slice);
  } catch {
    return null;
  }
}

function normalizeOneCall(raw, index) {
  if (!raw || typeof raw !== "object") return null;
  const name =
    raw.name ||
    raw.function?.name ||
    raw.tool_name ||
    raw.tool ||
    raw.function_name ||
    "";
  if (!String(name).trim()) return null;
  let args = raw.arguments ?? raw.parameters ?? raw.args ?? raw.input ?? {};
  if (typeof args === "object") {
    try {
      args = JSON.stringify(args);
    } catch {
      args = "{}";
    }
  } else {
    args = String(args);
  }
  return {
    id: String(raw.id || `call_rescue_${index}_${Date.now().toString(36)}`),
    type: "function",
    function: {
      name: String(name).trim(),
      arguments: args,
    },
  };
}

function extractFromObject(obj) {
  if (!obj || typeof obj !== "object") return [];
  if (Array.isArray(obj)) {
    return obj.map((x, i) => normalizeOneCall(x, i)).filter(Boolean);
  }
  if (Array.isArray(obj.tool_calls)) {
    return obj.tool_calls.map((x, i) => normalizeOneCall(x, i)).filter(Boolean);
  }
  if (obj.function || obj.name || obj.tool_name) {
    const one = normalizeOneCall(obj, 0);
    return one ? [one] : [];
  }
  if (obj.tool_call) {
    const one = normalizeOneCall(obj.tool_call, 0);
    return one ? [one] : [];
  }
  return [];
}

/**
 * @param {object} completion OpenAI chat.completion
 * @returns {{ completion: object, rescued: boolean }}
 */
export function rescueToolCallsInCompletion(completion) {
  if (!completion || typeof completion !== "object") {
    return { completion, rescued: false };
  }
  const choices = Array.isArray(completion.choices) ? completion.choices : [];
  if (!choices.length) return { completion, rescued: false };

  let rescued = false;
  const nextChoices = choices.map((ch, ci) => {
    const msg = ch?.message;
    if (!msg || typeof msg !== "object") return ch;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) return ch;

    const content = msg.content == null ? "" : String(msg.content);
    if (!content.trim()) return ch;

    const candidates = [];
    let m;
    FENCE_RE.lastIndex = 0;
    while ((m = FENCE_RE.exec(content))) {
      candidates.push(m[1]);
    }
    XML_RE.lastIndex = 0;
    while ((m = XML_RE.exec(content))) {
      candidates.push(m[0]);
    }
    // 整段像 JSON
    if (/^\s*[\[{]/.test(content) && /tool|function|name|arguments/i.test(content)) {
      candidates.push(content);
    }
    // 行内 invoke pattern
    const invoke = content.match(
      /(?:call|invoke|tool)\s*[:=]\s*([a-zA-Z0-9_.-]+)\s*(?:with|args)?\s*(\{[\s\S]*\})/i,
    );
    if (invoke) {
      candidates.push(JSON.stringify({ name: invoke[1], arguments: invoke[2] }));
    }

    let calls = [];
    for (const c of candidates) {
      const parsed = tryParseJson(c);
      if (!parsed) continue;
      calls = extractFromObject(parsed);
      if (calls.length) break;
    }
    if (!calls.length) return ch;

    rescued = true;
    return {
      ...ch,
      finish_reason: "tool_calls",
      message: {
        ...msg,
        content: null,
        tool_calls: calls.map((tc, i) =>
          normalizeOneCall(tc.function ? tc : { ...tc, id: tc.id }, ci * 10 + i),
        ),
      },
    };
  });

  if (!rescued) return { completion, rescued: false };
  return {
    completion: { ...completion, choices: nextChoices },
    rescued: true,
  };
}

/** 目录/启发式：模型是否声明支持 tools */
export function modelSupportsTools(modelId, providerId = "", connection = null) {
  const mid = String(modelId || "").trim();
  if (connection?.modelCapabilities?.[mid]?.includes?.("tools")) return true;
  if (Array.isArray(connection?.capabilities) && connection.capabilities.includes("tools")) {
    return true;
  }
  // 付费/主流聊天模型默认支持；极小免费 instruct 也可能支持，默认 true（硬过滤用显式 no_tools）
  if (connection?.modelCapabilities?.[mid]?.includes?.("no_tools")) return false;
  const provCaps = connection?.__providerNoTools;
  if (provCaps) return false;
  // 启发式：embedding / tts / whisper 等非 chat
  if (/embed|whisper|tts|speech|rerank|moderation/i.test(mid)) return false;
  return true;
}
