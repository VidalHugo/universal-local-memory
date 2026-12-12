<div align="center">

# Universal Local-First Memory Engine (`universal-local-memory`)

**Long-term memory for AI agents and applications — zero external databases, zero runtime dependencies, full verbatim L2 provenance.**

<p>
  <a href="README.md"><strong>English</strong></a> ·
  <a href="README_ZH.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/VidalHugo/universal-local-memory/actions/workflows/test.yml"><img alt="CI" src="https://github.com/VidalHugo/universal-local-memory/actions/workflows/test.yml/badge.svg" /></a>
  <img alt="Node >= 24" src="https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white" />
  <img alt="Zero Runtime Dependencies" src="https://img.shields.io/badge/dependencies-0-brightgreen" />
  <img alt="Tests 318/318" src="https://img.shields.io/badge/tests-318%2F318%20passing-brightgreen" />
  <img alt="Line Coverage 99.34%" src="https://img.shields.io/badge/coverage-99.34%25-brightgreen" />
  <img alt="TypeScript Strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" />
  <img alt="MCP 10 Tools" src="https://img.shields.io/badge/MCP-10%20tools-6B4FBB" />
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-blue" />
</p>

<p>
  Stage 6 · <strong>85.00% Overall / 87.02% Macro</strong> on LongMemEval-S (500Q, <code>gpt-4o</code>) ·
  <strong>93.40% Overall / 94.36% Macro</strong> (<code>gpt-5-mini</code>) ·
  <strong>90.00% Overall / 92.12% Macro</strong> with <strong>$0 write-time LLM</strong>
</p>

</div>

---

## Why Universal Local-First Memory Engine?

Modern AI memory frameworks usually force a painful trilemma:

1. **Infrastructure bloat**: Neo4j, Qdrant, Postgres, Redis, Docker Compose, or vendor cloud lock-in just to remember a user's history.
2. **Runaway write-time LLM bills**: Multi-pass LLM extraction on every turn, burning tokens before a single question is asked.
3. **Black-box summaries**: Aggressive summarization drops exact quotes and numbers, breaks per-user ACL isolation, and cannot branch, roll back, or repair stale procedures when upstream facts change.

**ULM (`universal-local-memory`) breaks that trilemma in one portable engine:**

- **Truly Local-First & Zero Runtime Dependencies (`dependencies: {}`)**: Runs directly on Node.js 24's built-in **SQLite WAL**, browser **IndexedDB**, or **InMemory** — zero Docker, zero external DB servers, zero third-party runtime packages.
- **Six presets.** `fast`, `fast-v2` and `fast-v3` work without a write-time LLM. `sota` enables the full graph pipeline. `hyper` and `hyper-v2` combine session observations with original excerpts. Fast-V3 and Hyper-V2 add a cited evidence ledger and near-miss checks.
- **Strict Verbatim L2 Provenance**: Every observation, summary, entity profile, relation edge, reflection, and procedure cites immutable L2 `sourceIds[]`. Call `expand(sourceIds)` anytime to inspect exact original utterances.
- **Git-Style Branching, Bi-Temporal Clocks & Per-Event ACL**: `fork({branch, from, atSeq})` and `diff()`, dual-clock time travel (`asOf` event validity vs. `knownAt` system knowledge), per-event reader ACLs (`visibility`), and `invalidate(sourceId)` tombstone propagation across all derived layers.
- **Procedural Memory with Differential Stale Repair**: Distills reusable procedures and guardrails from success/failure trajectories, learns per-scope Bayesian utility via `recordFeedback()`, automatically propagates staleness along dependency graphs (with multi-version coexistence), and repairs only stale procedures at minimal token cost.
- **Every Interface Out of the Box**: Strict **TypeScript / ESM SDK**, **10-Tool stdio MCP Server** (Claude Code, Codex, Cursor), zero-dep **`node:http` REST Sidecar**, **`ulm` CLI**, and a **3-line stdlib Python client**.

---

## Official LongMemEval-S (500 Questions) Leaderboard

<p align="center">
  <img src="docs/assets/longmemeval-benchmark.svg" alt="Official LongMemEval-S 500-Question Benchmark Comparison" width="100%" />
</p>

All ULM public scores below were graded by the **unmodified official [`xiaowu0162/LongMemEval`](https://github.com/xiaowu0162/LongMemEval) evaluation scripts** (`evaluate_qa.py` + `print_qa_metrics.py`, SHA-256 verified) with the pinned official **`gpt-4o-2024-08-06`** judge across all 500 questions (~115K tokens per conversation history). Every run's raw predictions, official judge labels, SHA-256 digests, and USD cost ledgers are checked into [`bench/results/`](bench/results/).

### 1. Same-Reader Benchmark (`gpt-4o`, Official `gpt-4o` Judge)

| System | Write-Time LLM | External DB | LongMemEval-S (500Q) | Receipt / Source |
| :--- | :--- | :--- | ---: | :--- |
| **ULM · `Hyper + GPU` (8K ctx)** | Single-pass `gpt-4o-mini` (\$5.53 total) | **None (SQLite)** | **85.00% Overall** (87.02% Macro) | [JSON Receipt](bench/results/stage6-public-hyper-gpt-4o-scores.json) |
| Mastra Observational Memory | Multi-pass Observer + Reflector | libSQL | 84.23% | Upstream reported |
| **ULM · `Fast-V2 + GPU` (4K ctx)** | **None (\$0 write LLM)** | **None (SQLite)** | **81.80% Overall** (82.53% Macro) | [JSON Receipt](bench/results/stage6-public-fast-v2-gpt-4o-scores.json) |
| Supermemory | Cloud / LLM extraction | Hosted / DB | 81.60% | Upstream reported |
| Mastra RAG (topK 20) | None | libSQL | 80.05% | Upstream reported |
| **ULM · `Fast-V1` (2K ctx)** | **None (\$0 write LLM)** | **None (SQLite)** | **80.00% Overall** (81.08% Macro) | [JSON Receipt](bench/results/stage5-public-standard-gpt-4o-scores.json) |
| Zep / Graphiti | Heavy LLM graph extraction | Graph DB | 71.20% | Upstream reported |
| Mem0 (baseline configs) | LLM extraction | Vector DB | ~65%–68% | Third-party reported |
| Full-Context GPT-4o (115K raw) | None | None | 60.20% | Official baseline |

### 2. Strong-Reader Benchmark (`gpt-5-mini` / Frontier Readers, Official `gpt-4o` Judge)

| System | Reader | Write-Time LLM | Overall (500Q) | Task-Averaged (Macro) | Abstention (30Q) | Receipt |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| Mastra Observational Memory | `gpt-5-mini` | Multi-pass Observer + Reflector | — | 94.87%\* | — | Upstream reported |
| **ULM · `Hyper Full-L1 + GPU`** | `gpt-5-mini` (`high`) | Single-pass `gpt-4o-mini` (\$5.53) | **93.20% (466/500)** | **94.40%** | **90.0% (27/30)** | [JSON Receipt](bench/results/stage6-public-hyper-full-gpt-5-mini-high-scores.json) |
| **ULM · `Hyper Full-L1 + GPU`** | `gpt-5-mini` (`medium`) | Single-pass `gpt-4o-mini` (\$5.53) | **93.40% (467/500)** | **94.36%** | **90.0% (27/30)** | [JSON Receipt](bench/results/stage6-public-hyper-full-gpt-5-mini-medium-scores.json) |
| Mastra Observational Memory | `gemini-3-pro-preview` | Multi-pass Observer + Reflector | — | 93.27%\* | — | Upstream reported |
| Hindsight | `gemini-3-pro-preview` | Heavy LLM + parallel reflection | 91.40% | — | — | Upstream reported |
| **ULM · `Fast-V2 + GPU` (4K ctx)** | `gpt-5-mini` (`low`) | **None (\$0 write LLM)** | **90.00% (450/500)** | **92.12%** | 86.7% (26/30) | [JSON Receipt](bench/results/stage6-public-fast-v2-gpt-5-mini-scores.json) |
| Hindsight | `GPT-OSS 120B` | Heavy LLM + parallel reflection | 89.00% | — | — | Upstream reported |
| **ULM · `Fast-V1` (2K ctx)** | `gpt-5-mini` (`low`) | **None (\$0 write LLM)** | **87.20% (436/500)** | **90.03%** | **93.3% (28/30)** | [JSON Receipt](bench/results/stage5-public-standard-gpt-5-mini-scores.json) |
| Supermemory | `gpt-5` / `gemini-3-pro` | Cloud / LLM extraction | 84.60%–85.20% | — | — | Upstream reported |

> **Full Per-Task Breakdown (`Hyper Full-L1 + GPU`, `gpt-5-mini`)**:
> - `medium` (**93.40% Overall / 94.36% Macro**, \$3.85 reader+judge): `single-session-user` **98.6%** (69/70) · `single-session-preference` **96.7%** (29/30) · `temporal-reasoning` **94.7%** (126/133) · `single-session-assistant` **94.6%** (53/56) · `knowledge-update` **93.6%** (73/78) · `multi-session` **88.0%** (117/133).
> - `high` (**93.20% Overall / 94.40% Macro**): `single-session-preference` **100.0%** (30/30) · `single-session-user` **98.6%** (69/70) · `temporal-reasoning` **95.5%** (127/133) · `single-session-assistant` **94.6%** (53/56) · `knowledge-update` **89.7%** (70/78) · `multi-session` **88.0%** (117/133).
>
> \* Upstream numbers are cited for reference from public reports; readers, context budgets, and write costs differ as noted. For complete transparency, our earlier strict-extractive prompt runs (64-token cap / forced refusal on recommendations: `73.2% @ gpt-4o`, `65.2% @ gpt-4o-mini`, `54.0% @ gpt-5-mini`) remain archived in [`bench/results/`](bench/results/) and documented in [`bench/README.md`](bench/README.md).

---

## Architecture

```mermaid
flowchart TD
    IN["Conversations · App Events · Agent Trajectories"] --> L2["L2 Immutable Event Log<br/>Session · Speaker · Timestamps · Revisions · Per-Event ACL"]
    L2 --> STORE["Zero-Dep Local Storage<br/>SQLite WAL (Node 24) · IndexedDB (Browser) · InMemory"]
    STORE --> OBS["L1 Chronological Episodic Observer<br/>Content-Hash Cache · Asymmetric Compression · L2 sourceIds"]
    STORE --> GRAPH["Bi-Temporal Entity Graph & MemCells<br/>Valid-Time (asOf) · Knowledge-Time (knownAt) · Conflict Closure"]
    STORE --> PROC["Procedural & Lesson Memory<br/>Scope Matching · Bayesian Utility · Transitive Stale Repair"]
    STORE --> RET["5-Way Session-Diversified Retrieval<br/>Lexical · Int8 Vectors · Hetero PPR · Temporal · L0/L1"]
    OBS --> PACK
    GRAPH --> RET
    PROC --> RET
    RET --> RERANK["Optional Local CUDA FP16 Cross-Encoder Reranker<br/>+ Bounded Hop-2 Bridge Expansion"]
    RERANK --> PACK["Hyper-Pack & Role-Aware Packing<br/>Layer 1: Session-Grouped L1 Timeline<br/>Layer 2: Boilerplate-Guarded Verbatim L2 Zoom-In"]
    PACK --> OUT["RecallPack · Reflect (L2-Cited) · Calibrated Abstention"]
    OUT --> API["JS/TS SDK · 10-Tool MCP · HTTP Sidecar · ulm CLI · Python"]
```

### Key Architectural Innovations

1. **Role-Aware Boilerplate Guard & User-Turn Co-Inclusion (`src/core/role-packing.mjs`)**: In real AI conversations, verbose assistant replies account for ~87% of total tokens while user facts live in ~13% concise turns. When an assistant turn matches, ULM automatically co-includes its preceding visible user turn and slices overly long secondary assistant monologues into verbatim query-focused L2 spans (`event.text.slice(start, end) === text`) so one 600-token list never evicts 10 concrete user facts.
2. **Session-Diversified Retrieval + Zero-LLM Temporal Anchors (`src/core/session-retrieval.mjs`, `src/core/anchors.mjs`)**: Two-pass session diversity quotas prevent a single verbose session from starving sessions #4/#5 on multi-session aggregation queries, while deterministic chronological headers (`2023-05-14 | 16d before ref 2023-05-30`) and relative-date annotations simplify temporal reasoning at zero LLM cost.
3. **Dual-Layer Hyper-Memory Fusion (`src/core/observer.mjs`, `src/core/hyper-pack.mjs`)**: Combines a session-grouped chronological L1 observation timeline (with asymmetric low-cost input compression and cross-DB content-hash caching) with GPU-reranked verbatim L2 zoom-in excerpts — eliminating both top-K session blindness and summary information loss while preserving strict `expand()`, ACL, branch, and tombstone invariants.
4. **Procedural Memory & Differential Stale Repair (`src/core/procedural.mjs`, `src/core/procedural-repair.mjs`)**: Turns success/failure trajectories into scoped procedures with explicit `dependsOn` links. When a depended-on fact, relation, or L2 event is superseded or invalidated, dependent procedures automatically transition to `stale` (cycle-safe transitive propagation) without disturbing coexisting rules for other versions/scopes, and `repairStaleProcedures()` repairs only stale entries.

---

## 60-Second Quickstart

Requires **Node.js 24+**.

```bash
git clone https://github.com/VidalHugo/universal-local-memory.git
cd universal-local-memory
npm ci
npm test   # Includes SQLite, IndexedDB, MCP, HTTP, CLI and strict TypeScript
```

To install as a package into another project right away:

```bash
npm pack
npm install /path/to/universal-local-memory-1.0.0.tgz
```

### 1. JS / TypeScript SDK with Fast-V3

```ts
import {createMemory, type RecallPack} from 'universal-local-memory/node';

const {engine, close} = await createMemory({
  preset: 'fast-v3',
  db: 'agent-memory.sqlite',
  // Optional: plug in Ollama or OpenAI embeddings + local CUDA Qwen3-Reranker
  // embedding: {model: 'qwen3-embedding:0.6b'},
  // reranker: {endpoint: 'http://127.0.0.1:8019/v1/rerank'},
});

try {
  await engine.ingest({
    id: 'msg-1',
    sessionId: 'ops/2026-12-03',
    speaker: 'alice',
    role: 'user',
    occurredAt: '2026-12-03T10:00:00Z',
    text: 'We migrated billing webhooks from v1 to v2 on staging; production stays on v1 until Friday.',
  });

  const pack: RecallPack = await engine.recall('Which webhook version is production using?', {
    budgetTokens: 4000,
    referenceTime: '2026-12-03T12:00:00Z',
  });

  console.log(pack.contextText, pack.ledger?.sourceIds, pack.trace.ledger);
  // Trace every answer back to immutable verbatim L2 originals:
  const originals = await engine.expand(pack.l2Evidence.map(e => e.sourceId));
  console.log(originals[0].text);
} finally {
  await close();
}
```

> Omit `db` for `InMemoryAdapter`, or pass `{indexedDB: 'agent-memory'}` in browsers via `universal-local-memory`.

### 2. JS / TypeScript SDK — Hyper-Memory (Chronological L1 Observer + Verbatim L2 Zoom-In)

```ts
import {createMemory} from 'universal-local-memory/node';

const {engine, close} = await createMemory({
  preset: 'hyper-v2',
  db: 'agent-memory.sqlite',
  cacheDb: 'observer-cache.sqlite', // content-hash cache reused across branches & runs
  observer: {
    endpoint: 'https://api.openai.com/v1', // or local Ollama http://127.0.0.1:11434/v1
    model: 'gpt-4o-mini',
    apiKey: process.env.OPENAI_API_KEY,
  },
  embedding: {model: 'qwen3-embedding:0.6b'},
  reranker: {endpoint: 'http://127.0.0.1:8019/v1/rerank'},
});

try {
  await engine.observeSessions({structured: true, preserveListSummary: true});
  while (await engine.indexPending({batchSize: 96})) {}
  await engine.warmIndexes();
  const pack = await engine.recall('Summarize all billing changes in order.', {
    budgetTokens: 16000,
  });
  console.log(pack.contextText, pack.trace.hyper, pack.trace.vectorIndex);
} finally {
  await close();
}
```

#### Vector search, restart caches and procedures

`indexPending()` persists separate HNSW graphs for passage and fact-key vectors once each exceeds 256 spans. Search applies the branch, reader and time filters before admitting hits. Use `recall(query, {ann: false})` for an exact Int8 comparison. The selected path appears in `pack.trace.vectorIndex`.

`warmIndexes(scope)` also builds small graphs, caches statistics and stores the procedure dependency graph. It uses existing embeddings and makes no encoder calls. It returns `annVectors`, `keyAnnVectors`, `statsCached` and `procedureGraphCached`. Specifying `principal` (including `null`), `branch`, `asOf` or `knownAt` limits the counts to visible spans. A maintenance call with no options or only `namespace` returns physical totals for that namespace and encoder. Statistics and procedures are scoped to the branch, principal and time interval. Pass `persistCache: false` to `stats()` or `listStaleProcedures()` to skip automatic writeback.

After upgrading an existing vector store, run the usual `indexPending()` loop for each scope to populate the branch-specific fact keys. Existing passage embeddings are reused.

Use `exportSnapshot(scope)` for a reader’s view. Reserve `exportSnapshot({namespace, full: true})` for trusted backups. It includes private data across branches and rejects any principal, branch or time restriction. Keep access to the engine and its storage under application control.

`fast-v3` and `hyper-v2` label successful procedures, failure guardrails and stale procedures in the reader context. Set `proceduralFraming` explicitly to override this behavior. `sampleCount` and the 95% Wilson lower bound use matching feedback only. A lower bound of at least 0.5 earns the `proven` tier unless the procedure is cautionary.

### 3. 10-Tool MCP Server (Claude Code · Codex · Cursor)

Expose 10 scoped, schema-validated MCP tools over stdio: `memory_ingest`, `memory_recall`, `memory_expand`, `memory_reflect`, `memory_consolidate`, `memory_invalidate`, `memory_feedback`, `memory_branch`, `memory_timeline`, and `memory_stats`.

Use `memory_consolidate` with `{"mode":"warm"}` to warm indexes, or `{"mode":"observe","structured":true,"preserveListSummary":true}` for structured observations. The corresponding HTTP endpoints are `POST /v1/warm` and `POST /v1/observe`, with the mode omitted. The host supplies the namespace and principal.

For `memory_recall` and `POST /v1/recall`, send `memoryPreset` (`fast-v2`, `fast-v3`, `hyper`, `hyper-v2`) separately from the budget `preset` (`compact`, `balanced`, `deep`). Boolean overrides include `evidenceLedger`, `l1ZoomIn`, `l1DenseRanking`, `assistantFullReveal`, `bridgeExpansion`, `calibratedAbstention`, `proceduralFraming` and `ann`.

Ready-to-paste client configs:
- [Claude Code (`examples/mcp/claude-code.json`)](examples/mcp/claude-code.json)
- [Codex (`examples/mcp/codex.toml`)](examples/mcp/codex.toml)
- [Cursor (`examples/mcp/cursor.json`)](examples/mcp/cursor.json)
- [Full MCP setup & env vars (`examples/mcp/README.md`)](examples/mcp/README.md)

### 4. CLI, Zero-Dep HTTP Sidecar & 3-Line Python Client

```bash
# CLI (local SQLite, zero servers required)
ulm ingest --db memory.sqlite --session sprint-1 --speaker alice --text "Deploy key lives in Vault."
ulm recall "Where is the deploy key?" --db memory.sqlite --preset fast-v3 --budget-tokens 2000
ulm warm --db memory.sqlite --branch main --json
ulm reflect "What changed in sprint-1?" --db memory.sqlite --json
ulm branch fork --db memory.sqlite --name experiment --from main
ulm timeline --db memory.sqlite --limit 20
ulm stats --db memory.sqlite --json

# Start zero-dependency loopback HTTP sidecar (optional --api-key Bearer auth)
ulm serve --db memory.sqlite --port 8765
```

Call it from Python using **only the standard library** ([`examples/python/client.py`](examples/python/client.py)):

```python
from client import request
request("ingest", {"id": "desk-1", "text": "My access card is in the top drawer."})
print(request("recall", {"query": "Where is my access card?"})["l2Evidence"][0]["text"])
```

### 5. Procedural Memory, Utility Feedback & Differential Stale Repair

```js
import {MemoryEngine} from 'universal-local-memory';

const memory = new MemoryEngine();
const scope = {service: 'billing', version: 'v2'};

await memory.ingest({id: 'spec-v2', text: 'Header must use X-Signature-V2'});
await memory.ingestTrajectory({
  id: 'run-1', task: 'Sign billing webhook', outcome: 'success', scope,
  steps: ['Compute HMAC-SHA256', 'Set header X-Signature-V2'],
  dependsOn: [{kind: 'source', id: 'spec-v2'}],
});

const {units} = await memory.consolidateProcedures();
await memory.recordFeedback([units[0].id], {id: 'fb-1', success: true, scope});

// Later, upstream spec changes -> dependent procedures are automatically flagged stale
await memory.ingest({id: 'spec-v2-next', replaces: 'spec-v2', text: 'Header must use X-Signature-V3'});
console.log(await memory.listStaleProcedures()); // [{ id, status: 'stale', staleReasons: [...] }]

// Minimal-budget repair touches ONLY stale procedures, leaving healthy v1 rules untouched
const repaired = await memory.repairStaleProcedures();
console.log(repaired.units[0].steps); // ['Compute HMAC-SHA256', 'Set header X-Signature-V3']
```

---

## Comprehensive Local Benchmarks & Engineering Matrix

### Wave 5 offline verification

[318/318 tests passed](bench/results/v1-wave5-verification.json) with 99.34% line coverage across 59 source modules. Strict TypeScript passed. The [52 bilingual synthetic histories](bench/results/v1-hard-archetypes.json) use the same fixtures and scoring script as Wave 4. No reader or judge ran.

| Preset | Complete L2 | Exact ledger | Ordinal | Both hops | Reject miss | Accept advice | Procedure | Safety | False abstentions | Within both budgets |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Fast-V3 | 52/52 | 32/32 | 6/6 | 6/6 | 4/4 | 4/4 | 2/2 | 2/2 | 0/48 | 62/62 |
| Hyper-V2 | 52/52 | 32/32 | 6/6 | 6/6 | 4/4 | 4/4 | 2/2 | 2/2 | 0/48 | 62/62 |

The 62 calls include six controls with hop 2 disabled and four advice requests. Each call had a limit of 900 tokens and 4,500 bytes. In all six bridge cases, enabling hop 2 brought both original turns into L2.

- [SQLite and HNSW](bench/results/v1-scale-ann.json) at 10,000 × 384 achieved 100% Recall@10 against exact Int8, with 93.26% fewer cosine comparisons. Median recall time fell from 9.946 to 5.104 ms. Across 15 reopens per condition, cached `stats()` was 191.4× faster at the median.
- [Long horizon](bench/results/v1-long-horizon.json) used S3-A. At 101,000 tokens and 10,000 turns, Recall@5 was 31/32 and warm P95 was 5.924 ms. The tables below retain [historical measurements](bench/README.md).

### Local Ablation & Long-Horizon Benchmarks (100% Local Ollama `qwen2.5:7b` + RTX 5060 GPU)

| Benchmark Suite | Metric | Baseline | ULM Result | Receipt |
| :--- | :--- | ---: | ---: | :--- |
| **Stage 6 Local 4-Arm Ablation** (314Q: LoCoMo 225 + LongMemEval 63 + Bi-Temporal 26, 2K budget) | QA Accuracy | `Fast-V1`: 63.38% | `Fast-V2`: **67.52%** · `Fast-V2+GPU`: **71.34%** · `Hyper+GPU`: **72.61%** (**+9.23 pp**) | [Release Dump](https://github.com/VidalHugo/universal-local-memory/releases/tag/v0.4.0) |
| **Stage 3 Locked Holdout** (373Q unseen: LoCoMo 225 + LongMemEval 140 + ZH 8) | QA / Complete Delivery | Raw-RAG: 57.1% / 46.0% | `Fast`: **65.1% / 73.5%** (0 write LLM, 50.4 ms P95) · `Full SOTA`: **67.8% / 70.9%** (605 tok avg) | [JSON](bench/results/stage5-final-leaderboard.json) |
| **Stage 3 100K Long-Horizon Stress** (101K tokens, 10,000 turns, 32 early needles) | Recall@5 / Hot P95 / Disk | — | **96.9% (31/32)** · **5.70 ms P95** · **12.72 MiB SQLite** | [JSON](bench/results/stage3-long-horizon.json) |
| **Stage 4 Procedural Coexistence Holdout** (multi-version rules + stale repair) | Old Non-Regression / Stale Misuse / Repair Savings | Sim-RAG: 0% / 66.7% · Overwrite: 0% / 55.6% | **100% (6/6) old non-regression** · **0% (0/9) stale misuse** · **57.9% repair token savings** | [JSON](bench/results/stage4-procedural.json) |
| **Stage 5 Local OSS Head-to-Head** (Frozen 8Q ZH subset, identical local reader & budget) | Strict Accuracy / SQLite Footprint | Raw-RAG: 4/8 · Mem0 (`infer=false`): 5/8 · Mastra (`semanticRecall`): 6/8 (670.8 MiB) | `Fast`: **6/8 (25.0 MiB)** · `Full SOTA`: **6/8 (28.3 MiB, 262 tok/QA)** | [JSON](bench/results/stage5-final-leaderboard.json) |

### Engineering Capability Matrix

Full versioned citations and source references live in [`bench/oss-capabilities.md`](bench/oss-capabilities.md).

| Engine | Zero-Server Local Storage | Branching & Per-Event ACL | Bi-Temporal Graph | Strict L0/L1/L2 Provenance | Procedural + Stale Repair | Runtime Deps | Interfaces |
| :--- | :--- | :--- | :--- | :--- | :--- | ---: | :--- |
| **ULM (Ours)** | **SQLite WAL + Browser IndexedDB** | **Sequence `fork`/`diff` + per-event ACL** | **Yes (`asOf`/`knownAt`)** | **Yes (every record cites L2 `sourceIds`)** | **Yes (utility + transitive stale repair)** | **0** | **JS/TS SDK, 10-Tool MCP, HTTP, CLI, Python** |
| Mem0 OSS | Local Qdrant + SQLite history | User/agent/run scopes | Partial / `?` | History log | Procedural memory | Many | REST, separate MCP |
| Graphiti / Zep | External graph DB (some embedded) | Partition / host auth | Yes | Episode provenance | Contradiction closure | Many | MCP, REST |
| Mastra Memory | Local libSQL | Thread clone / server auth | `?` | Observation → messages | Observational reflection | Many | SDK, MCP, HTTP |
| Letta / MemGPT | Local runtime | Conversation fork / agent ACL | `?` | MemFS | Editable memory | Many | App server, MCP |
| OpenViking | LocalFS + embedded vector | Tenant ACL / tree snapshot | `?` | Dir L0/L1, file L2 | Skills & experience | Many | MCP, HTTP |

---

## Honest Limitations & Roadmap

We publish limitations alongside our strengths:

- **Small local readers under-utilize delivered evidence**: With a local 7B reader (`qwen2.5:7b`), Stage 4 procedural execution succeeded on only 2/15 live tasks despite the engine retrieving the right procedure in 15/15 tasks (ranked #1 in 13/15) because the 7B model abstained 11 times. Stronger readers (`gpt-4o`, `gpt-5-mini`) unlock the full retrieval headroom.
- A cache miss rebuilds the branch projection. On a hit, `stats()` still lists branch names and `listStaleProcedures()` returns a copy of the stale rows. Reopening an HNSW graph reads its serialized nodes and edges. Only newer vector log entries need insertion.
- **Multi-session counting ceiling**: Even at 93.4% Overall / 94.4% Macro on LongMemEval-S, the remaining 33 misses are concentrated in `multi-session` enumeration (16/33) where an LLM must sum items scattered across 4–6 sessions; structured entity-counter materialization and higher-capacity observers can push this even further.

---

## Verification & Reproducibility

```bash
npm ci
npm test
npm run test:coverage
node test/pack-smoke.mjs # Offline tarball production install verification (0 runtime deps)
npm run bench:hard
npm run bench:scale
node bench/long-horizon.mjs
npm run bench:stage7:preflight
```

[Stage 7](bench/README.md) passed offline preflight for both presets with zero external requests. The 500-question QA run still requires the dataset, official scoring scripts, Python environment and frozen vectors. Stage 6 scores are historical.

To reproduce the older Stage 6 runs with your own `OPENAI_API_KEY`:

```powershell
# Stage 6 Fast-V2 (0-LLM write) and Hyper with optional local CUDA GPU reranker
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/stage6-public.ps1 -Track all -GpuRerank

# Stage 6 Hyper Full-L1 (reuses cached observations & frozen vectors)
node bench/stage6-public-hyper-full.mjs --readers gpt-5-mini --budget-tokens 22500 --l1-ratio 0.90 --reasoning-effort medium --gpu-rerank
```

---

## Citation

If you build upon ULM or reference these benchmark results in your paper or project, please cite it using [`CITATION.cff`](CITATION.cff) or the BibTeX entry below:

```bibtex
@software{universal_local_memory_2026,
  title   = {Universal Local-First Memory Engine (ULM)},
  author  = {Universal Local-First Memory Engine Contributors},
  year    = {2026},
  version = {1.0.0},
  url     = {https://github.com/VidalHugo/universal-local-memory},
  license = {MIT}
}
```

## License

[MIT](LICENSE)
