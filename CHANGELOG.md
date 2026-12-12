# Changelog

All notable milestones of **Universal Local-First Memory Engine (ULM)** are documented here.

## [1.0.0] — Unreleased

- Added Fast-V3 and Hyper-V2, evidence ledgers, structured observations, near-miss checks and procedural directives.
- Exposed HNSW, ledger and abstention helpers in both SDK entry points with strict TypeScript definitions.
- Added scoped index warming through the SDK, `ulm warm`, `POST /v1/warm` and the existing MCP consolidation tool.
- Added [offline scale and retrieval benchmarks and a Stage 7 public evaluation harness](bench/README.md). The published Stage 6 scores remain historical results.

### Wave 5 audit

- Separated English and Chinese question wording from content terms. Ordinal matches require the requested item and topic. Conflicting actors, missing targets and requests for new advice have separate checks.
- Fixed Chinese activity counts, year ranges, event ordering and day gaps. Updates follow the named object and unit. Cited L2 turns take precedence over overlapping observations.
- Scoped vector counts, fact keys, source clocks, bridge candidates and procedural feedback. Preserved failure warnings under tight budgets. Restoring snapshots reserves erased IDs. Full namespace backups reject reader, branch and time filters. Run `indexPending()` after upgrading to populate the new fact keys.
- [Verification](bench/results/v1-wave5-verification.json) passed 318/318 tests with 99.34% line coverage, strict TypeScript and zero runtime dependencies. All 41 frozen files matched their original hashes. Stage 7 preflight made zero external requests, with official QA inputs still missing.
- On the [same 52 histories](bench/results/v1-hard-archetypes.json), Fast-V3 and Hyper-V2 kept complete L2 delivery at 52/52. Exact ledgers rose from 28/32 and 26/32 to 32/32. False abstentions fell from 12/48 and 9/48 to 0/48. Both rejected 4/4 decoys, accepted 4/4 advice requests and met both budgets on 62/62 calls.
- [HNSW](bench/results/v1-scale-ann.json) at 10,000 × 384 reached 100% Recall@10 with 93.26% fewer cosine comparisons. Persisted `stats()` was 191.4× faster at P50. The [long-horizon run](bench/results/v1-long-horizon.json) now writes a separate v1 file. At 10,000 turns, Recall@5 was 31/32 and warm P95 was 5.924 ms.

## [0.4.0] — 2026-12-03

### Added
- **Stage 6 · Hyper-Memory Architecture**:
  - **Role-Aware Packing & User-Turn Co-Inclusion** (`src/core/role-packing.mjs`): automatically co-includes preceding visible user turns when assistant turns match, and guards budgets against verbose assistant boilerplate via verbatim multi-span slicing (`event.text.slice(start, end) === text`).
  - **Session-Diversified Retrieval & Deterministic Temporal Headers** (`src/core/session-retrieval.mjs`, `src/core/anchors.mjs`): two-pass session diversity quotas, planner-adaptive recall depth, and zero-LLM elapsed-time & relative-date annotations.
  - **Incremental Content-Hash-Cached L1 Episodic Observer** (`src/core/observer.mjs`, `src/core/observer-cache.mjs`, `src/core/observer-progress.mjs`): asymmetric low-cost input compression (~3.58× raw dialogue reduction), cross-DB content caching, date re-anchoring, and full branch/ACL/bi-temporal/tombstone compliance.
  - **Dual-Layer Hyper-Pack Fusion** (`src/core/hyper-pack.mjs`) with session-grouped chronological L1 rendering + verbatim L2 zoom-in excerpts, plus `preset: 'fast-v2'` and `preset: 'hyper'` across SDK, TypeScript, CLI, HTTP Sidecar, and 10-tool MCP.
  - **Verified Official LongMemEval-S 500-Question Results** (unmodified `xiaowu0162/LongMemEval` `gpt-4o-2024-08-06` judge):
    - `Hyper + GPU` (`gpt-4o`, 8K budget): **85.00% Overall (425/500) / 87.02% Macro**
    - `Fast-V2 + GPU` (\$0 write LLM, 4K budget): **81.80% Overall / 82.53% Macro** (`gpt-4o`), **90.00% Overall (450/500) / 92.12% Macro** (`gpt-5-mini`)
    - `Hyper Full-L1 + GPU` (`gpt-5-mini` `medium`): **93.40% Overall (467/500) / 94.36% Macro** (`high`: **93.20% Overall / 94.40% Macro**, 100% preference, 95.5% temporal)
- **Stage 5 · Production SDK, Transport & Cross-Framework Leaderboard**:
  - `createMemory({preset})` factory, `engine.timeline()`, `engine.stats()`, and strict TypeScript declarations (`types/*.d.ts`) across all 6 package entry points.
  - Complete 10-tool stdio MCP Server + Claude Code / Codex / Cursor configs (`examples/mcp/`).
  - Zero-dependency `node:http` REST Sidecar (`src/server/http.mjs`, loopback default + timing-safe Bearer auth + body cap), `ulm` CLI (`src/cli.mjs`), and stdlib Python client (`examples/python/client.py`).
  - Reproducible local cross-framework leaderboard (`bench/compare-oss.mjs`) against Raw-RAG, Mem0 OSS, and Mastra Memory.
- **Stage 4 · Procedural Memory, Utility Loop & Differential Stale Repair**:
  - `ingestTrajectory()`, `consolidateProcedures()`, `recordFeedback()`, `listStaleProcedures()`, and `repairStaleProcedures()` with cycle-safe transitive dependency invalidation and multi-version scope coexistence (0/9 stale misuse, 6/6 old-version non-regression, 57.9% repair token savings).
  - Zero external runtime dependencies (`dependencies: {}`) with built-in o200k_base tokenizer.
- **Stage 3 · Precision Packing, Reflect, Calibrated Abstention & 100K Stress Test**:
  - Reranker-gated adaptive packing, L2-cited `engine.reflect()`, calibrated abstention gate, progressive L1 rolling folding, 101K-token / 10,000-turn stress test (Recall@5 31/32, hot P95 5.70 ms, 12.72 MiB SQLite), and locked Holdout verification.
- **Stage 2 · QueryPlanner, 5-Way Heterogeneous PPR & Local CUDA GPU Reranker**:
  - 5-way hybrid retrieval, bounded entity-directed hop-2 expansion, ACL-checked ±1 neighbor windows, and local FP16 `Qwen3-Reranker-0.6B` loopback service.
- **Stage 1 · Asynchronous Consolidation & Bi-Temporal Entity Graph**:
  - Decontextualized MemCells with absolute ISO anchors, L0/L1 observations with `dirtyCount`, and bi-temporal `EntityNode` / `RelationEdge` conflict closure.
- **Stage 0 · Pure Local-First Foundation**:
  - Zero-DB-server SQLite WAL / IndexedDB / InMemory core, sequence branching (`fork`/`diff`), per-event ACL, snapshot round-trips, and multi-benchmark harness.
