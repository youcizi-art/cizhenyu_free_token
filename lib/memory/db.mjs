import { DatabaseSync } from "node:sqlite";
import { projectDbPath, sanitizeProjectId } from "./paths.mjs";

const openDbs = new Map();

function migrate(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding BLOB,
      dim INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'local',
      updated_at TEXT NOT NULL,
      UNIQUE(path, chunk_index)
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'work',
      text TEXT NOT NULL,
      embedding BLOB,
      dim INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'local',
      created_at TEXT NOT NULL
    );
  `);
}

export function openProjectDb(projectId) {
  const id = sanitizeProjectId(projectId);
  if (openDbs.has(id)) return openDbs.get(id);
  const db = new DatabaseSync(projectDbPath(id));
  migrate(db);
  openDbs.set(id, db);
  return db;
}

export function blobFromFloat32(arr) {
  const f = Float32Array.from(arr);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

export function float32FromBlob(buf) {
  if (!buf) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.byteLength % 4 !== 0) return null;
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return -1;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function projectStats(projectId) {
  const db = openProjectDb(projectId);
  const files = db.prepare("SELECT COUNT(*) AS n FROM files").get().n;
  const chunks = db.prepare("SELECT COUNT(*) AS n FROM chunks").get().n;
  const notes = db.prepare("SELECT COUNT(*) AS n FROM notes").get().n;
  const emb = db
    .prepare("SELECT COUNT(*) AS n FROM chunks WHERE embedding IS NOT NULL")
    .get().n;
  const last = db.prepare("SELECT value FROM meta WHERE key = 'last_ingest'").get();
  const prov = db
    .prepare(
      "SELECT provider, COUNT(*) AS n FROM chunks WHERE embedding IS NOT NULL GROUP BY provider ORDER BY n DESC LIMIT 1",
    )
    .get();
  return {
    projectId: sanitizeProjectId(projectId),
    files,
    chunks,
    embeddedChunks: emb,
    notes,
    lastIngestAt: last?.value || null,
    embedProvider: prov?.provider || null,
  };
}
