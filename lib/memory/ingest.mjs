import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { blobFromFloat32, openProjectDb } from "./db.mjs";
import { embedTexts } from "./embed.mjs";
import { resolveProjectPath, sanitizeProjectId } from "./paths.mjs";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  "target",
  "__pycache__",
  ".cache",
  "coverage",
  ".turbo",
]);

const TEXT_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".mdx",
  ".txt",
  ".yml",
  ".yaml",
  ".toml",
  ".rs",
  ".py",
  ".go",
  ".java",
  ".kt",
  ".css",
  ".scss",
  ".html",
  ".vue",
  ".svelte",
  ".sql",
  ".sh",
  ".ps1",
  ".bat",
  ".xml",
  ".csv",
]);

const MAX_FILE_BYTES = 400_000;
const CHUNK_LINES = 80;
const CHUNK_OVERLAP = 10;

function extOf(p) {
  const i = p.lastIndexOf(".");
  return i >= 0 ? p.slice(i).toLowerCase() : "";
}

function walkFiles(root) {
  const out = [];
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".env.example") {
        if (SKIP_DIRS.has(ent.name) || ent.name === ".git") continue;
      }
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!TEXT_EXT.has(extOf(ent.name))) continue;
      try {
        const st = statSync(full);
        if (st.size > MAX_FILE_BYTES) continue;
        out.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* skip */
      }
    }
  }
  walk(root);
  return out;
}

function fileHash(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 32);
}

function chunkText(text) {
  const lines = String(text || "").split(/\r?\n/);
  if (!lines.length) return [];
  const chunks = [];
  let start = 0;
  while (start < lines.length) {
    const end = Math.min(lines.length, start + CHUNK_LINES);
    const slice = lines.slice(start, end).join("\n");
    if (slice.trim()) {
      chunks.push({
        chunkIndex: chunks.length,
        startLine: start + 1,
        endLine: end,
        content: slice,
      });
    }
    if (end >= lines.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP);
  }
  return chunks;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 全量/增量摄入项目文件到 SQLite。
 */
export async function ingestProject(projectId, { preferWorkers = true } = {}) {
  const id = sanitizeProjectId(projectId);
  const root = resolveProjectPath(id);
  if (!existsSync(root)) {
    throw new Error(`项目目录不存在: ${root}`);
  }

  const db = openProjectDb(id);
  const files = walkFiles(root);
  let upserted = 0;
  let skipped = 0;
  let removed = 0;
  const seenPaths = new Set();

  const upsertFile = db.prepare(`
    INSERT INTO files(path, hash, mtime_ms, bytes, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      hash=excluded.hash,
      mtime_ms=excluded.mtime_ms,
      bytes=excluded.bytes,
      updated_at=excluded.updated_at
  `);
  const getFile = db.prepare("SELECT hash FROM files WHERE path = ?");
  const delChunks = db.prepare("DELETE FROM chunks WHERE path = ?");
  const insertChunk = db.prepare(`
    INSERT INTO chunks(path, chunk_index, start_line, end_line, content, embedding, dim, provider, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const f of files) {
    const rel = relative(root, f.full).split(sep).join("/");
    seenPaths.add(rel);
    let content;
    try {
      content = readFileSync(f.full, "utf8");
    } catch {
      skipped++;
      continue;
    }
    const hash = fileHash(content);
    const prev = getFile.get(rel);
    if (prev?.hash === hash) {
      skipped++;
      continue;
    }

    const parts = chunkText(content);
    const { vectors, provider } = await embedTexts(
      parts.map((p) => `path:${rel}\n${p.content}`),
      { preferWorkers },
    );

    db.exec("BEGIN");
    try {
      delChunks.run(rel);
      upsertFile.run(rel, hash, Math.floor(f.mtimeMs), f.size, nowIso());
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const vec = vectors[i] || [];
        insertChunk.run(
          rel,
          p.chunkIndex,
          p.startLine,
          p.endLine,
          p.content,
          blobFromFloat32(vec),
          vec.length,
          provider,
          nowIso(),
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
    upserted++;
  }

  const allRows = db.prepare("SELECT path FROM files").all();
  const delFile = db.prepare("DELETE FROM files WHERE path = ?");
  for (const row of allRows) {
    if (seenPaths.has(row.path)) continue;
    delChunks.run(row.path);
    delFile.run(row.path);
    removed++;
  }

  db.prepare(
    "INSERT INTO meta(key, value) VALUES('last_ingest', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(nowIso());

  return {
    projectId: id,
    root,
    scanned: files.length,
    upserted,
    skipped,
    removed,
  };
}
