/**
 * Deploy 本机能力桥客户端（127.0.0.1:13991）
 * 用于复用磁帧鱼已保存的 Cloudflare 授权（Workers AI 一键设置）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "./paths.mjs";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:13991";
const BRIDGE_FILE = ".deploy-bridge.json";

let lastGoodAuth = null;

function bridgeFileCandidates() {
  const dirs = new Set();
  const authDir = String(process.env.CIZHENYU_AUTH_DIR || "").trim();
  if (authDir) dirs.add(resolve(authDir));
  const sysRoot = String(process.env.CIZHENYU_SYSTEM_ROOT || "").trim();
  if (sysRoot) dirs.add(join(resolve(sysRoot), "credentials"));
  // 安装副本：{systemRoot}/scripts/free-token → 上两级 credentials
  dirs.add(resolve(ROOT, "..", "..", "credentials"));
  return [...dirs].map((d) => join(d, BRIDGE_FILE));
}

function resolveBridgeCandidates() {
  const fromFiles = [];
  for (const file of bridgeFileCandidates()) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const token = String(parsed?.token || "").trim();
      if (!token) continue;
      fromFiles.push({
        baseUrl: String(parsed?.baseUrl || parsed?.url || DEFAULT_BRIDGE_URL).replace(
          /\/$/,
          "",
        ),
        token,
        mtime: statSync(file).mtimeMs,
      });
    } catch {
      // ignore corrupt bridge files
    }
  }
  fromFiles.sort((a, b) => b.mtime - a.mtime);

  const list = fromFiles.map(({ baseUrl, token }) => ({ baseUrl, token }));
  const envToken = String(process.env.CIZHENYU_DEPLOY_BRIDGE_TOKEN || "").trim();
  if (envToken) {
    list.push({
      baseUrl: String(process.env.CIZHENYU_DEPLOY_BRIDGE_URL || DEFAULT_BRIDGE_URL).replace(
        /\/$/,
        "",
      ),
      token: envToken,
    });
  }

  const seen = new Set();
  return list.filter((c) => {
    if (seen.has(c.token)) return false;
    seen.add(c.token);
    return true;
  });
}

async function sendOnce(auth, method, path, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Authorization: `Bearer ${auth.token}`, Accept: "application/json" };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${auth.baseUrl}${path}`, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`磁帧鱼客户端返回了无法识别的数据 (${res.status})`);
    }
    return { status: res.status, data };
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("连接磁帧鱼客户端超时，请稍后重试");
    if (String(err?.cause?.code || "").includes("ECONNREFUSED")) {
      throw new Error("磁帧鱼客户端未运行，请先打开磁帧鱼客户端");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function requestBridge(method, path, body = undefined, timeoutMs = 15000) {
  const candidates = lastGoodAuth
    ? [lastGoodAuth, ...resolveBridgeCandidates().filter((c) => c.token !== lastGoodAuth.token)]
    : resolveBridgeCandidates();
  if (!candidates.length) {
    throw new Error("未找到磁帧鱼客户端的连接凭据，请先打开磁帧鱼客户端");
  }

  for (const auth of candidates) {
    const { status, data } = await sendOnce(auth, method, path, body, timeoutMs);
    if (status === 401) {
      if (lastGoodAuth?.token === auth.token) lastGoodAuth = null;
      continue;
    }
    // 桥鉴权已通过；业务未授权（如 CF needAuth）也记住 Token，避免反复试候选
    if (status < 400) lastGoodAuth = auth;
    if (status >= 400 || data?.ok === false) {
      if (data?.needAuth) return data;
      throw new Error(data?.message || data?.error || `磁帧鱼客户端请求失败 (${status})`);
    }
    return data;
  }
  throw new Error("磁帧鱼客户端连接凭据已过期，请重启磁帧鱼客户端后再试");
}

/** 读取 Deploy 已保存的 Cloudflare Account ID + API Token */
export async function fetchCfCredentials() {
  return requestBridge("GET", "/v1/context/cf-credentials", undefined, 8000);
}

/** 打开 Deploy 主窗 Cloudflare 授权弹窗 */
export async function openCfAuth(reason = "") {
  return requestBridge(
    "POST",
    "/v1/context/open-cf-auth",
    { reason: reason || "Free Token Gateway 需要 Cloudflare 授权以使用 Workers AI" },
    10000,
  );
}
