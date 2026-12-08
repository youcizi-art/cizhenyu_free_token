/**
 * 连接 apiKey AES-256-GCM 落盘加密；请求时内存解密。
 * 主密钥：home/.master_key（自动生成）。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { join } from "node:path";
import { homeDir, ensureHome } from "./paths.mjs";

const PREFIX = "enc:v1:";

function masterPath() {
  return join(homeDir(), ".master_key");
}

function loadOrCreateMaster() {
  ensureHome();
  const p = masterPath();
  if (existsSync(p)) {
    const raw = readFileSync(p, "utf8").trim();
    if (raw.length >= 32) return Buffer.from(raw, "hex");
  }
  const key = randomBytes(32);
  writeFileSync(p, key.toString("hex") + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    // Windows 上 mode 可能无效；尽量不抛
  } catch {
    /* ignore */
  }
  return key;
}

function deriveKey() {
  const master = loadOrCreateMaster();
  // 固定盐：单用户本地工具；主密钥本身已随机
  return scryptSync(master, "cizhenyu-free-token-v1", 32);
}

export function isEncryptedSecret(value) {
  return String(value || "").startsWith(PREFIX);
}

export function encryptSecret(plain) {
  const text = String(plain || "");
  if (!text || isEncryptedSecret(text)) return text;
  const key = deriveKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptSecret(value) {
  const text = String(value || "");
  if (!text) return "";
  if (!isEncryptedSecret(text)) return text;
  try {
    const payload = text.slice(PREFIX.length);
    const [ivB64, tagB64, dataB64] = payload.split(".");
    if (!ivB64 || !tagB64 || !dataB64) return "";
    const key = deriveKey();
    const iv = Buffer.from(ivB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    const data = Buffer.from(dataB64, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

/** 保存前：明文 → 密文 */
export function sealConnectionSecrets(connections) {
  return (connections || []).map((c) => {
    if (!c || typeof c !== "object") return c;
    const apiKey = String(c.apiKey || "");
    if (!apiKey || isEncryptedSecret(apiKey)) return c;
    return { ...c, apiKey: encryptSecret(apiKey) };
  });
}

/** 读入后：密文 → 明文（内存） */
export function openConnectionSecrets(connections) {
  return (connections || []).map((c) => {
    if (!c || typeof c !== "object") return c;
    const apiKey = String(c.apiKey || "");
    if (!isEncryptedSecret(apiKey)) return c;
    return { ...c, apiKey: decryptSecret(apiKey) };
  });
}

export function maskSecret(value) {
  const s = decryptSecret(value);
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}
