# Contributing to Universal Local-First Memory Engine

Thank you for your interest in contributing to **Universal Local-First Memory Engine (ULM)**! We welcome bug reports, documentation improvements, benchmark replications, adapters, and core engine PRs.

## Core Design Principles

Before opening a pull request, please keep these invariants in mind:

1. **Zero external runtime dependencies**: `package.json` `"dependencies"` must remain `{}`. Built-in Node.js 24+ APIs (such as `node:sqlite`, `node:http`, `node:crypto`) and standard Web APIs (such as `IndexedDB`) are preferred.
2. **Strict L2 provenance & safety**: Every derived unit, summary, observation, entity, relation, and procedure must cite valid L2 `sourceIds[]`. Branch forks, per-event ACL `visibility`, bi-temporal cutoffs (`asOf` / `knownAt`), and `invalidate()` tombstones must remain 100% consistent across `InMemoryAdapter`, `SQLiteAdapter`, `IndexedDBAdapter`, and snapshot export/import.
3. **General-purpose engine, zero benchmark overfitting**: Never add dataset-specific regexes, benchmark question heuristics, or hardcoded domain rules to `src/`. All retrieval, packing, observation, and procedural mechanisms must generalize cleanly.
4. **Honest, reproducible benchmarks**: Any benchmark claim must come with verifiable scripts, SHA-256 receipts, token/cost accounting, and exact reader/judge disclosure.

## Development Setup

Requirements: **Node.js >= 24** and **Python 3** (for the stdlib HTTP client integration test).

```bash
npm ci
npm test
npm run test:coverage
node test/pack-smoke.mjs
```

## Pull Request Checklist

- [ ] `npm test` passes with zero skipped or failing tests.
- [ ] New core features are tested across `InMemoryAdapter`, `SQLiteAdapter`, `IndexedDBAdapter`, and snapshot round-trips when applicable.
- [ ] Public API changes include matching updates in `types/*.d.ts` (verified via strict `tsc` inside `npm test`).
- [ ] `node test/pack-smoke.mjs` passes cleanly offline.
- [ ] Documentation (`README.md`, `README_ZH.md`, and `bench/README.md` if relevant) is updated.

## Reporting Bugs & Feature Requests

Please use the GitHub issue templates under `.github/ISSUE_TEMPLATE/` and include your Node.js version, OS, storage adapter, and a minimal reproduction snippet.
