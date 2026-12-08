#!/usr/bin/env node
/**
 * Free Token MCP：网关状态 + 项目记忆（原独立 project-memory 已并入）。
 */
import { createInterface } from "node:readline";
import { loadConfig, listModelIds, publicConfigView } from "./lib/config.mjs";
import { defaultPort } from "./lib/paths.mjs";
import { projectStats } from "./lib/memory/db.mjs";
import { ingestProject } from "./lib/memory/ingest.mjs";
import {
  addNote,
  formatContextPack,
  retrieve,
} from "./lib/memory/retrieve.mjs";
import { sanitizeProjectId } from "./lib/memory/paths.mjs";

async function fetchHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function toolResult(id, text) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text }],
    },
  };
}

function toolError(id, message) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    },
  };
}

const tools = [
  {
    name: "free_token_status",
    description:
      "Check whether the CIZHENYU Free Token local gateway is running and list endpoint info.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "free_token_models",
    description: "List model ids configured on the Free Token gateway.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "free_token_howto",
    description: "Explain how Agents should point baseURL to this gateway.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "project_memory_ingest",
    description:
      "Index or incrementally re-index an ops project (object/<projectId>) into local SQLite memory with embeddings.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Ops project folder under object/" },
        preferWorkers: { type: "boolean" },
      },
      required: ["projectId"],
    },
  },
  {
    name: "project_memory_retrieve",
    description:
      "Retrieve relevant code chunks and notes; returns a short context pack for Agent use.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        query: { type: "string" },
        topK: { type: "number" },
        maxChars: { type: "number" },
      },
      required: ["projectId", "query"],
    },
  },
  {
    name: "project_memory_note",
    description: "Append a work note into project memory (decision, pitfall, TODO).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        text: { type: "string" },
        kind: { type: "string" },
      },
      required: ["projectId", "text"],
    },
  },
  {
    name: "project_memory_stats",
    description: "Show indexed file/chunk/note counts for a project.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
    },
  },
];

async function handleMemoryTool(name, args = {}) {
  switch (name) {
    case "project_memory_ingest": {
      const result = await ingestProject(args.projectId, {
        preferWorkers: args.preferWorkers !== false,
      });
      return JSON.stringify(
        { ok: true, ...result, stats: projectStats(result.projectId) },
        null,
        2,
      );
    }
    case "project_memory_retrieve": {
      const result = await retrieve(args.projectId, args.query, { topK: args.topK });
      const pack = formatContextPack(result, { maxChars: args.maxChars || 6000 });
      return JSON.stringify(
        {
          ok: true,
          projectId: result.projectId,
          embedProvider: result.embedProvider,
          hitCount: result.hits.length,
          pack,
          hits: result.hits.map((h) => ({
            path: h.path,
            lines: `${h.startLine}-${h.endLine}`,
            score: Number(h.score.toFixed(4)),
          })),
          notes: result.notes,
        },
        null,
        2,
      );
    }
    case "project_memory_note": {
      const note = await addNote(args.projectId, args.text, { kind: args.kind });
      return JSON.stringify({ ok: true, ...note }, null, 2);
    }
    case "project_memory_stats": {
      return JSON.stringify(
        { ok: true, ...projectStats(sanitizeProjectId(args.projectId)) },
        null,
        2,
      );
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const raw = line.trim();
  if (!raw) return;
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  const { id, method, params } = msg;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "cizhenyu-free-token", version: "0.2.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools } });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name?.startsWith("project_memory_")) {
        send(toolResult(id, await handleMemoryTool(name, args)));
        return;
      }
      const cfg = loadConfig();
      const port = cfg.port || defaultPort();
      if (name === "free_token_status") {
        const h = await fetchHealth(port);
        const view = publicConfigView(cfg);
        send(
          toolResult(
            id,
            JSON.stringify(
              {
                running: Boolean(h?.ok),
                port,
                ui: `http://127.0.0.1:${port}/`,
                v1: `http://127.0.0.1:${port}/v1`,
                memory: true,
                localApiKeyHint: view.localApiKey ? `${view.localApiKey.slice(0, 12)}…` : "",
                connections: (view.connections || []).length,
                health: h,
              },
              null,
              2,
            ),
          ),
        );
        return;
      }
      if (name === "free_token_models") {
        send(
          toolResult(
            id,
            JSON.stringify(
              { models: listModelIds(cfg), defaultModel: cfg.defaultModel },
              null,
              2,
            ),
          ),
        );
        return;
      }
      if (name === "free_token_howto") {
        send(
          toolResult(
            id,
            [
              "1. Start Free Token Gateway in Deploy Ops.",
              "2. Open UI → connect providers; use「项目记忆」tab to index object/<project>.",
              "3. Agents use http://127.0.0.1:<port>/v1 ; work lane auto-injects memory packs.",
              `Current port: ${port}`,
            ].join("\n"),
          ),
        );
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      });
    } catch (err) {
      send(toolError(id, err?.message || String(err)));
    }
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (id != null) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
