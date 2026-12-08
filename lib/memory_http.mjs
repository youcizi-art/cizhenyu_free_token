/**
 * /api/memory/* 路由处理（并入 Free Token 网关）。
 */
import { projectStats } from "./memory/db.mjs";
import { ingestProject } from "./memory/ingest.mjs";
import {
  addNote,
  formatContextPack,
  retrieve,
} from "./memory/retrieve.mjs";
import {
  listObjectProjects,
  objectProjectPath,
  sanitizeProjectId,
  systemRoot,
  workRoot,
} from "./memory/paths.mjs";

export async function handleMemoryApi(path, method, req, res, { readJson, sendJson }) {
  if (path === "/api/memory/projects" && method === "GET") {
    const projects = listObjectProjects().map((p) => {
      let stats = null;
      try {
        stats = projectStats(p.id);
      } catch {
        stats = null;
      }
      return { ...p, stats };
    });
    sendJson(res, 200, {
      ok: true,
      workRoot: workRoot(),
      systemRoot: systemRoot(),
      memoryRoot: `${systemRoot()}/memory`.replace(/\\/g, "/"),
      projects,
    });
    return true;
  }

  if (path === "/api/memory/stats" && method === "GET") {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const projectId = sanitizeProjectId(url.searchParams.get("projectId"));
    sendJson(res, 200, {
      ok: true,
      path: objectProjectPath(projectId),
      ...projectStats(projectId),
    });
    return true;
  }

  if (path === "/api/memory/ingest" && method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid json" });
      return true;
    }
    try {
      const result = await ingestProject(body.projectId || "default", {
        preferWorkers: body.preferWorkers !== false,
      });
      sendJson(res, 200, {
        ok: true,
        ...result,
        stats: projectStats(result.projectId),
      });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
    return true;
  }

  if (path === "/api/memory/retrieve" && method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid json" });
      return true;
    }
    try {
      const result = await retrieve(body.projectId || "default", body.query || "", {
        topK: body.topK,
        preferWorkers: body.preferWorkers !== false,
      });
      const pack =
        body.pack === false
          ? undefined
          : formatContextPack(result, { maxChars: body.maxChars || 6000 });
      sendJson(res, 200, { ok: true, ...result, pack });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
    return true;
  }

  if (path === "/api/memory/notes" && method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid json" });
      return true;
    }
    try {
      const note = await addNote(body.projectId || "default", body.text, {
        kind: body.kind,
        preferWorkers: body.preferWorkers !== false,
      });
      sendJson(res, 200, { ok: true, ...note, stats: projectStats(note.projectId) });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
    return true;
  }

  // 兼容旧 project-memory 路径（若仍有脚本指向）
  if (path === "/api/retrieve" && method === "POST") {
    req.url = "/api/memory/retrieve";
    return handleMemoryApi("/api/memory/retrieve", method, req, res, { readJson, sendJson });
  }
  if (path === "/api/ingest" && method === "POST") {
    return handleMemoryApi("/api/memory/ingest", method, req, res, { readJson, sendJson });
  }
  if (path === "/api/notes" && method === "POST") {
    return handleMemoryApi("/api/memory/notes", method, req, res, { readJson, sendJson });
  }
  if (path === "/api/stats" && method === "GET") {
    return handleMemoryApi("/api/memory/stats", method, req, res, { readJson, sendJson });
  }

  return false;
}
