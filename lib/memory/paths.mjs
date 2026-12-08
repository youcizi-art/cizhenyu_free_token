/**
 * 项目记忆数据面：{systemRoot}/memory/projects/<id>/
 * 摄入根：{workRoot}/object/<id>
 */
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, "..", "..");

export function systemRoot() {
  const fromEnv = String(process.env.CIZHENYU_SYSTEM_ROOT || "").trim();
  if (fromEnv) return resolve(fromEnv);
  const candidates = [resolve(ROOT, "..", ".."), resolve(ROOT, "..", "..", "..")];
  for (const c of candidates) {
    if (existsSync(join(c, "agents")) || existsSync(join(c, "scripts"))) return c;
  }
  return candidates[0];
}

export function workRoot() {
  const fromEnv = String(process.env.CIZHENYU_WORK_ROOT || "").trim();
  if (fromEnv) return resolve(fromEnv);
  const sys = systemRoot();
  const parent = dirname(sys);
  const guess = join(parent, "cizhenyu");
  if (existsSync(join(guess, "object"))) return guess;
  return join(parent, "cizhenyu");
}

export function memoryRoot() {
  const d = join(systemRoot(), "memory");
  mkdirSync(d, { recursive: true });
  return d;
}

export function sanitizeProjectId(projectId) {
  const raw = String(projectId || "default").trim() || "default";
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
}

export function projectMemoryDir(projectId) {
  const id = sanitizeProjectId(projectId);
  const d = join(memoryRoot(), "projects", id);
  mkdirSync(d, { recursive: true });
  return d;
}

export function projectDbPath(projectId) {
  return join(projectMemoryDir(projectId), "memory.sqlite");
}

export function objectProjectPath(projectId) {
  return join(workRoot(), "object", sanitizeProjectId(projectId));
}

export function resolveProjectPath(projectId) {
  return objectProjectPath(projectId);
}

/** 列出 workRoot/object 下可用运营项目 */
export function listObjectProjects() {
  const root = join(workRoot(), "object");
  const out = [];
  if (!existsSync(root)) {
    return [{ id: "default", path: objectProjectPath("default"), exists: false }];
  }
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".")) continue;
      const id = sanitizeProjectId(ent.name);
      const full = join(root, ent.name);
      let mtime = 0;
      try {
        mtime = statSync(full).mtimeMs;
      } catch {
        /* ignore */
      }
      out.push({ id, path: full, exists: true, mtime });
    }
  } catch {
    /* ignore */
  }
  out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.id.localeCompare(b.id));
  if (!out.some((p) => p.id === "default")) {
    out.unshift({
      id: "default",
      path: objectProjectPath("default"),
      exists: existsSync(objectProjectPath("default")),
      mtime: 0,
    });
  }
  return out;
}
