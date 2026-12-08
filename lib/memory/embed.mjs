/**
 * Embedding：优先 Cloudflare Workers AI，失败回退本地哈希向量。
 */
import { fetchCfCredentials } from "../bridge_client.mjs";

const LOCAL_DIM = 384;
const WORKERS_MODEL = "@cf/baai/bge-base-en-v1.5";
const BATCH = 16;

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_./\\-]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 512);
}

function hashToken(token) {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function localEmbed(text) {
  const vec = new Float32Array(LOCAL_DIM);
  const tokens = tokenize(text);
  if (!tokens.length) return Array.from(vec);
  for (const t of tokens) {
    const h = hashToken(t);
    const i = h % LOCAL_DIM;
    const sign = h & 1 ? 1 : -1;
    vec[i] += sign;
    vec[(h >>> 8) % LOCAL_DIM] += sign * 0.5;
  }
  let norm = 0;
  for (let i = 0; i < LOCAL_DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < LOCAL_DIM; i++) vec[i] /= norm;
  return Array.from(vec);
}

async function workersEmbedBatch(texts, accountId, token) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${WORKERS_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    const msg =
      data?.errors?.[0]?.message || data?.error || `Workers AI ${res.status}`;
    throw new Error(msg);
  }
  const result = data?.result;
  if (Array.isArray(result?.data)) return result.data;
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.embedding)) return [result.embedding];
  throw new Error("Workers AI embedding 响应格式异常");
}

let cachedCf = null;
let cachedAt = 0;

async function resolveWorkersAuth() {
  if (cachedCf && Date.now() - cachedAt < 60_000) return cachedCf;
  try {
    const data = await fetchCfCredentials();
    if (data?.needAuth || !data?.ok) return null;
    const accountId = String(data.accountId || "").trim();
    const token = String(data.apiToken || "").trim();
    if (!accountId || !token) return null;
    cachedCf = { accountId, token };
    cachedAt = Date.now();
    return cachedCf;
  } catch {
    return null;
  }
}

/**
 * @returns {{ vectors: number[][], provider: 'workers'|'local' }}
 */
export async function embedTexts(texts, { preferWorkers = true } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) =>
    String(t || "").slice(0, 8000),
  );
  if (!list.length) return { vectors: [], provider: "local" };

  if (preferWorkers) {
    const auth = await resolveWorkersAuth();
    if (auth) {
      try {
        const out = [];
        for (let i = 0; i < list.length; i += BATCH) {
          const slice = list.slice(i, i + BATCH);
          const part = await workersEmbedBatch(slice, auth.accountId, auth.token);
          if (!Array.isArray(part) || part.length !== slice.length) {
            throw new Error("batch size mismatch");
          }
          for (const v of part) out.push(Array.from(v));
        }
        return { vectors: out, provider: "workers" };
      } catch (err) {
        console.warn("[free-token/memory] Workers embedding 失败，回退本地:", err?.message || err);
      }
    }
  }

  return {
    vectors: list.map((t) => localEmbed(t)),
    provider: "local",
  };
}

export async function embedOne(text, opts) {
  const { vectors, provider } = await embedTexts([text], opts);
  return { vector: vectors[0], provider };
}
