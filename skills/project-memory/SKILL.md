---
name: project-memory
description: Use local per-project memory (SQLite + embeddings) before large codebase reads. Ingest, retrieve short context packs, and write work notes.
---

# Project Memory (via Free Token)

Memory lives inside **Free Token Gateway** (not a separate tool). UI: Free Token →「项目记忆」.

When working on an ops project under `object/<projectId>`:

1. Call `project_memory_retrieve` with the user task before dumping whole trees into context.
2. If retrieval is empty or stale, call `project_memory_ingest` once, then retrieve again.
3. After important decisions or pitfalls, call `project_memory_note`.
4. Prefer the returned pack paths + `read` tools for full files; do not paste the entire repo into chat.
5. Free Token **work** lane also auto-injects a short pack on chat requests.

Default projectId is the current object folder name (e.g. `default`). Gateway: `http://127.0.0.1:20188/`.
