/**
 * P3：本机轻量观测（lane / memory / 路由命中），落盘到 home。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./paths.mjs";

const FILE = "observability.json";

function path() {
  return join(homeDir(), FILE);
}

function empty() {
  return {
    updatedAt: null,
    chatRequests: 0,
    byLane: { work: 0, economy: 0 },
    memoryInjected: 0,
    memorySkipped: 0,
    streamSynthesized: 0,
  };
}

export function loadObservability() {
  try {
    if (!existsSync(path())) return empty();
    return { ...empty(), ...JSON.parse(readFileSync(path(), "utf8")) };
  } catch {
    return empty();
  }
}

export function recordChatObservation({ lane, memoryInjected, stream } = {}) {
  const cur = loadObservability();
  cur.chatRequests += 1;
  const l = lane === "economy" ? "economy" : "work";
  cur.byLane[l] = (cur.byLane[l] || 0) + 1;
  if (memoryInjected) cur.memoryInjected += 1;
  else if (l === "work") cur.memorySkipped += 1;
  if (stream) cur.streamSynthesized += 1;
  cur.updatedAt = new Date().toISOString();
  try {
    mkdirSync(homeDir(), { recursive: true });
    writeFileSync(path(), JSON.stringify(cur, null, 2) + "\n", "utf8");
  } catch {
    /* ignore */
  }
  return cur;
}
