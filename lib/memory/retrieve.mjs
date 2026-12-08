import {
  blobFromFloat32,
  cosine,
  float32FromBlob,
  openProjectDb,
  projectStats,
} from "./db.mjs";
import { embedOne } from "./embed.mjs";
import { sanitizeProjectId } from "./paths.mjs";

function keywordScore(query, text) {
  const q = String(query || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length > 1);
  if (!q.length) return 0;
  const hay = String(text || "").toLowerCase();
  let hits = 0;
  for (const t of q) {
    if (hay.includes(t)) hits++;
  }
  return hits / q.length;
}

/**
 * 检索项目记忆：向量 + 关键词混合。
 */
export async function retrieve(projectId, query, { topK = 8, preferWorkers = true } = {}) {
  const id = sanitizeProjectId(projectId);
  const db = openProjectDb(id);
  const { vector, provider } = await embedOne(query, { preferWorkers });
  const k = Math.max(1, Math.min(40, Number(topK) || 8));

  const chunks = db
    .prepare(
      "SELECT id, path, chunk_index, start_line, end_line, content, embedding, dim, provider FROM chunks",
    )
    .all();

  const scored = [];
  for (const row of chunks) {
    const emb = float32FromBlob(row.embedding);
    const vScore = emb ? cosine(vector, emb) : -1;
    const kw = keywordScore(query, `${row.path}\n${row.content}`);
    const score = vScore < 0 ? kw * 0.6 : vScore * 0.85 + kw * 0.15;
    scored.push({
      id: row.id,
      path: row.path,
      chunkIndex: row.chunk_index,
      startLine: row.start_line,
      endLine: row.end_line,
      content: row.content,
      score,
      embeddingProvider: row.provider,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const hits = scored.slice(0, k).filter((h) => h.score > 0.05);

  const notes = db
    .prepare("SELECT id, kind, text, embedding, created_at FROM notes ORDER BY id DESC LIMIT 50")
    .all();
  const noteHits = [];
  for (const n of notes) {
    const emb = float32FromBlob(n.embedding);
    const vScore = emb ? cosine(vector, emb) : -1;
    const kw = keywordScore(query, n.text);
    const score = vScore < 0 ? kw * 0.7 : vScore * 0.8 + kw * 0.2;
    if (score > 0.08) {
      noteHits.push({
        id: n.id,
        kind: n.kind,
        text: n.text,
        createdAt: n.created_at,
        score,
      });
    }
  }
  noteHits.sort((a, b) => b.score - a.score);

  return {
    projectId: id,
    query,
    embedProvider: provider,
    hits,
    notes: noteHits.slice(0, Math.min(5, k)),
    stats: projectStats(id),
  };
}

/**
 * 把检索结果压成可注入 Agent 的短上下文包。
 */
export function formatContextPack(result, { maxChars = 6000 } = {}) {
  const lines = [
    `## Project memory (${result.projectId})`,
    `Query: ${result.query}`,
    "",
  ];
  let used = lines.join("\n").length;
  for (const h of result.hits || []) {
    const block = [
      `### ${h.path}:${h.startLine}-${h.endLine} (score ${h.score.toFixed(3)})`,
      "```",
      h.content.slice(0, 1200),
      "```",
      "",
    ].join("\n");
    if (used + block.length > maxChars) break;
    lines.push(block);
    used += block.length;
  }
  for (const n of result.notes || []) {
    const block = `- note#${n.id} [${n.kind}] ${n.text.slice(0, 400)}\n`;
    if (used + block.length > maxChars) break;
    lines.push(block);
    used += block.length;
  }
  return lines.join("\n").trim();
}

export async function addNote(projectId, text, { kind = "work", preferWorkers = true } = {}) {
  const id = sanitizeProjectId(projectId);
  const db = openProjectDb(id);
  const body = String(text || "").trim();
  if (!body) throw new Error("笔记内容为空");
  const { vector, provider } = await embedOne(body, { preferWorkers });
  const info = db
    .prepare(
      "INSERT INTO notes(kind, text, embedding, dim, provider, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      String(kind || "work").slice(0, 32),
      body.slice(0, 8000),
      blobFromFloat32(vector),
      vector.length,
      provider,
      new Date().toISOString(),
    );
  return { id: Number(info.lastInsertRowid), projectId: id, provider };
}
