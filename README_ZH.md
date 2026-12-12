<div align="center">

# Universal Local-First Memory Engine（ULM 通用本地优先记忆引擎）

**为 AI Agent 与应用提供可追溯逐字原文的长期记忆——零外部数据库、零运行时外部依赖、全链路 L2 溯源。**

<p>
  <a href="README.md">English</a> ·
  <a href="README_ZH.md"><strong>简体中文</strong></a>
</p>

<p>
  <a href="https://github.com/VidalHugo/universal-local-memory/actions/workflows/test.yml"><img alt="CI" src="https://github.com/VidalHugo/universal-local-memory/actions/workflows/test.yml/badge.svg" /></a>
  <img alt="Node >= 24" src="https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white" />
  <img alt="零运行时外部依赖" src="https://img.shields.io/badge/dependencies-0-brightgreen" />
  <img alt="测试 318/318" src="https://img.shields.io/badge/tests-318%2F318%20passing-brightgreen" />
  <img alt="行覆盖率 99.34%" src="https://img.shields.io/badge/coverage-99.34%25-brightgreen" />
  <img alt="TypeScript Strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" />
  <img alt="10 工具 MCP" src="https://img.shields.io/badge/MCP-10%20tools-6B4FBB" />
  <img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-blue" />
</p>

<p>
  Stage 6 · LongMemEval-S（500 题官方裁判） · <code>gpt-4o</code> <strong>85.00% Overall / 87.02% Macro</strong> ·
  <code>gpt-5-mini</code> <strong>93.40% Overall / 94.36% Macro</strong> ·
  <strong>零写入 LLM 成本</strong>即达 <strong>90.00% Overall / 92.12% Macro</strong>
</p>

</div>

---

## 为什么做 Universal Local-First Memory Engine？

市面上绝大多数 AI 记忆框架，往往迫使开发者在三个痛点之间妥协：

1. **基础设施过重**：想记住对话历史，却要先部署 Neo4j、Qdrant、Postgres、Redis、Docker Compose 或绑定闭源云服务。
2. **写入端 LLM 账单失控**：每条对话都要做多轮 LLM 抽取与总结，还没开始提问就烧掉大量 token。
3. **黑盒摘要丢失原文与安全边界**：过度摘要丢失精确数字和原话，无法做逐事件权限隔离、无法像 Git 一样分叉回滚，也无法在底层事实变化后自动发现并局部修复已过期的 Agent 流程经验。

**ULM (`universal-local-memory`) 用一套轻量纯净的引擎一次性打破这三难困境：**

- **彻底本地优先、零运行时外部依赖（`dependencies: {}`）**：直接运行于 Node.js 24 内置 **SQLite WAL**、浏览器 **IndexedDB** 或 **内存存储**——免 Docker、免独立数据库、npm 生产依赖为 0。
- **六种预设**。用 `fast`、`fast-v2`、`fast-v3` 写入时无需调用大模型。`sota` 启用完整图谱流程，`hyper` 和 `hyper-v2` 结合会话观察与原文。Fast-V3 和 Hyper-V2 增加了带引用的证据账本和近似匹配拒答判断。
- **严格逐字 L2 原文溯源**：每一条观察、摘要、画像、事实边、反思结论与程序经验都绑定不可变 L2 `sourceIds[]`，随时调用 `expand(sourceIds)` 回查逐字原文。
- **Git 级分支、双时间时钟与逐事件 ACL**：原生支持 `fork({branch, from, atSeq})` / `diff()`、双时间查询（`asOf` 事实有效时间 vs `knownAt` 系统获知时间）、逐事件读者权限（`visibility`）以及 `invalidate(sourceId)` 墓碑全层同步撤销。
- **程序性记忆与依赖失效局部修复**：从成功与失败轨迹蒸馏可复用策略与避坑护栏，结合 `recordFeedback()` 贝叶斯效用排序；当依赖的底层事实或规则变更时，自动沿依赖图传递标记 `stale`（支持多版本规则共存），并通过 `repairStaleProcedures()` 以最小预算局部修复。
- **全生态开箱即用**：严格 **TypeScript / ESM SDK**、**10 工具 stdio MCP Server**（Claude Code / Codex / Cursor）、零依赖 **`node:http` REST Sidecar**、**`ulm` CLI** 以及 **3 行标准库 Python 客户端**。

---

## LongMemEval-S（500 题全量）官方榜单实测

<p align="center">
  <img src="docs/assets/longmemeval-benchmark.svg" alt="LongMemEval-S 500 题官方榜单对比" width="100%" />
</p>

以下 ULM 公开成绩均由**完全未修改的官方 [`xiaowu0162/LongMemEval`](https://github.com/xiaowu0162/LongMemEval) 评测脚本**（`evaluate_qa.py` + `print_qa_metrics.py`，SHA-256 严格校验）配合官方指定 **`gpt-4o-2024-08-06`** 裁判完成全量 500 题评分（单题历史约 115K tokens）。每一组运行的原始回答、官方裁判标签、SHA-256 摘要与 USD 成本账本全部公开存放在 [`bench/results/`](bench/results/)。

### 1. `gpt-4o` 同口径横评（官方 `gpt-4o` 裁判）

| 系统 | 写入端 LLM 成本 | 外部数据库 | LongMemEval-S (500 题) | 验证凭证 |
| :--- | :--- | :--- | ---: | :--- |
| **ULM · `Hyper + GPU`（8K 上下文）** | 单轮 `gpt-4o-mini`（共 \$5.53） | **无（单文件 SQLite）** | **85.00% Overall**（87.02% Macro） | [JSON 凭证](bench/results/stage6-public-hyper-gpt-4o-scores.json) |
| Mastra Observational Memory | 多轮后台观察+反思 | libSQL | 84.23% | 上游公开报道 |
| **ULM · `Fast-V2 + GPU`（4K 上下文）** | **无（\$0 写入 LLM）** | **无（单文件 SQLite）** | **81.80% Overall**（82.53% Macro） | [JSON 凭证](bench/results/stage6-public-fast-v2-gpt-4o-scores.json) |
| Supermemory | 云端 / LLM 抽取 | 托管 / DB | 81.60% | 上游公开报道 |
| Mastra RAG (topK 20) | 无 | libSQL | 80.05% | 上游公开报道 |
| **ULM · `Fast-V1`（2K 上下文）** | **无（\$0 写入 LLM）** | **无（单文件 SQLite）** | **80.00% Overall**（81.08% Macro） | [JSON 凭证](bench/results/stage5-public-standard-gpt-4o-scores.json) |
| Zep / Graphiti | 重度 LLM 建图抽取 | 图数据库 | 71.20% | 上游公开报道 |
| Mem0（基础配置） | LLM 抽取 | 向量数据库 | ~65%–68% | 第三方实测 |
| GPT-4o 原生全上下文（115K） | 无 | 无 | 60.20% | 官方基线 |

### 2. `gpt-5-mini` / 强阅读器横评（官方 `gpt-4o` 裁判）

| 系统 | 阅读器 | 写入端 LLM | Overall (500 题) | 任务宏平均 (Macro) | 拒答准确率 (30 题) | 验证凭证 |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| Mastra Observational Memory | `gpt-5-mini` | 多轮观察+反思 | — | 94.87%\* | — | 上游公开报道 |
| **ULM · `Hyper Full-L1 + GPU`** | `gpt-5-mini` (`high`) | 单轮 `gpt-4o-mini`（\$5.53） | **93.20% (466/500)** | **94.40%** | **90.0% (27/30)** | [JSON 凭证](bench/results/stage6-public-hyper-full-gpt-5-mini-high-scores.json) |
| **ULM · `Hyper Full-L1 + GPU`** | `gpt-5-mini` (`medium`) | 单轮 `gpt-4o-mini`（\$5.53） | **93.40% (467/500)** | **94.36%** | **90.0% (27/30)** | [JSON 凭证](bench/results/stage6-public-hyper-full-gpt-5-mini-medium-scores.json) |
| Mastra Observational Memory | `gemini-3-pro-preview` | 多轮观察+反思 | — | 93.27%\* | — | 上游公开报道 |
| Hindsight | `gemini-3-pro-preview` | 重度 LLM + 并行反思 | 91.40% | — | — | 上游公开报道 |
| **ULM · `Fast-V2 + GPU`（4K）** | `gpt-5-mini` (`low`) | **无（\$0 写入 LLM）** | **90.00% (450/500)** | **92.12%** | 86.7% (26/30) | [JSON 凭证](bench/results/stage6-public-fast-v2-gpt-5-mini-scores.json) |
| Hindsight | `GPT-OSS 120B` | 重度 LLM + 并行反思 | 89.00% | — | — | 上游公开报道 |
| **ULM · `Fast-V1`（2K）** | `gpt-5-mini` (`low`) | **无（\$0 写入 LLM）** | **87.20% (436/500)** | **90.03%** | **93.3% (28/30)** | [JSON 凭证](bench/results/stage5-public-standard-gpt-5-mini-scores.json) |
| Supermemory | `gpt-5` / `gemini-3-pro` | 云端 / LLM 抽取 | 84.60%–85.20% | — | — | 上游公开报道 |

> **`Hyper Full-L1 + GPU`（`gpt-5-mini`）六大子项细目**：
> - `medium`（**93.40% Overall / 94.36% Macro**，阅读+裁判仅 \$3.85）：`single-session-user` **98.6%**（69/70）· `single-session-preference` **96.7%**（29/30）· `temporal-reasoning` **94.7%**（126/133）· `single-session-assistant` **94.6%**（53/56）· `knowledge-update` **93.6%**（73/78）· `multi-session` **88.0%**（117/133）。
> - `high`（**93.20% Overall / 94.40% Macro**）：`single-session-preference` **100.0%**（30/30）· `single-session-user` **98.6%**（69/70）· `temporal-reasoning` **95.5%**（127/133）· `single-session-assistant` **94.6%**（53/56）· `knowledge-update` **89.7%**（70/78）· `multi-session` **88.0%**（117/133）。
>
> \* 上游竞品分数引自公开榜单，各系统阅读器配置、上下文长度与写入成本各有不同。为保持 100% 透明，我们更早的严格抽取轨实测（64 token 上限导致推荐题大量拒答：`gpt-4o` 73.2%、`gpt-4o-mini` 65.2%、`gpt-5-mini` 54.0%）均完整保留在 [`bench/results/`](bench/results/) 与 [`bench/README.md`](bench/README.md)。

---

## 系统架构

```mermaid
flowchart TD
    IN["对话 · 应用事件 · Agent 执行轨迹"] --> L2["L2 不可变原文日志<br/>会话 · 说话人 · 时间戳 · 修订链 · 逐事件 ACL"]
    L2 --> STORE["零外部依赖本地存储<br/>SQLite WAL (Node 24) · IndexedDB (浏览器) · InMemory"]
    STORE --> OBS["L1 编年体情景观察层<br/>内容哈希缓存 · 非对称压缩 · 绑定 L2 sourceIds"]
    STORE --> GRAPH["双时间实体关系图 & MemCell<br/>有效时间 (asOf) · 获知时间 (knownAt) · 冲突闭合"]
    STORE --> PROC["程序性 / 经验记忆<br/>Scope 匹配 · 贝叶斯效用 · 依赖失效局部修复"]
    STORE --> RET["五路会话多样化混合检索<br/>词法 · Int8 向量 · 异构图 PPR · 时间窗 · L0/L1"]
    OBS --> PACK
    GRAPH --> RET
    PROC --> RET
    RET --> RERANK["可选本机 CUDA FP16 Cross-Encoder 重排<br/>+ 有界二跳桥接扩展"]
    RERANK --> PACK["Hyper-Pack & 角色感知防挤占打包<br/>Layer 1：按会话分组的 L1 编年体观察<br/>Layer 2：防助手废话挤占的 L2 原文缩放"]
    PACK --> OUT["RecallPack · L2 引文 Reflect · 校准拒答"]
    OUT --> API["JS/TS SDK · 10 工具 MCP · HTTP Sidecar · ulm CLI · Python"]
```

### 四大核心机制

1. **角色感知防挤占打包与用户前提共生（`src/core/role-packing.mjs`）**：真实人机对话中约 87% 的 token 来自冗长助手回复，而用户核心事实集中在 13% 的短轮次中。命中助手轮次时引擎自动拉入紧邻可见的用户原话，并对超长次级助手废话做合法 L2 原文多段切片（严格保证 `event.text.slice(start, end) === text`），避免一条 600 token 清单挤掉 10 条用户事实。
2. **两阶段会话多样性召回 + 零 LLM 时间差锚点（`src/core/session-retrieval.mjs`、`src/core/anchors.mjs`）**：防止单个话唠会话在多会话聚合查询中饿死尾部会话；同时零 LLM 成本附带相对参考时间的天数差会话头与相对日期解析。
3. **双层 Hyper-Memory 融合（`src/core/observer.mjs`、`src/core/hyper-pack.mjs`）**：把按会话分组的 L1 编年体观察（覆盖全历史时间线，支持非对称低成本输入与跨库内容哈希缓存）与 GPU 重排后的 L2 原文缩放叠加融合，同时解决“Top-K 漏会话”和“摘要丢细节”两大顽疾，且 100% 保持 `expand()`、ACL、分支与墓碑一致性。
4. **程序性记忆与依赖失效局部修复（`src/core/procedural.mjs`、`src/core/procedural-repair.mjs`）**：从成功/失败轨迹提炼带 `scopeConditions` 与 `dependsOn` 的程序经验，配合 `recordFeedback()` 贝叶斯效用更新；上游事实变更或撤销时自动传递标脏（支持多版本共存），`repairStaleProcedures()` 仅最小预算修复失效条目。

---

## 60 秒快速上手

需要 **Node.js 24+**。

```bash
git clone https://github.com/VidalHugo/universal-local-memory.git
cd universal-local-memory
npm ci
npm test   # 包含 SQLite、IndexedDB、MCP、HTTP、CLI 和严格 TypeScript 测试
```

打包并安装到其他项目：

```bash
npm pack
npm install /path/to/universal-local-memory-1.0.0.tgz
```

### 1. JS / TypeScript SDK 使用 `fast-v3`

```ts
import {createMemory, type RecallPack} from 'universal-local-memory/node';

const {engine, close} = await createMemory({
  preset: 'fast-v3',
  db: 'agent-memory.sqlite',
});

try {
  await engine.ingest({
    id: 'msg-1',
    sessionId: 'ops/2026-12-03',
    speaker: '小陈',
    role: 'user',
    occurredAt: '2026-12-03T10:00:00Z',
    text: '预发环境的账单回调已切到 v2，生产环境周五前继续保留 v1。',
  });

  const pack: RecallPack = await engine.recall('生产环境现在用哪个版本的回调？', {
    budgetTokens: 4000,
    referenceTime: '2026-12-03T12:00:00Z',
  });

  console.log(pack.contextText, pack.ledger?.sourceIds, pack.trace.ledger);
  // 随时按 sourceIds 回查不可变逐字 L2 原文：
  const originals = await engine.expand(pack.l2Evidence.map(e => e.sourceId));
  console.log(originals[0].text);
} finally {
  await close();
}
```

### 2. JS / TypeScript SDK 使用 `hyper-v2`

```ts
import {createMemory} from 'universal-local-memory/node';

const {engine, close} = await createMemory({
  preset: 'hyper-v2',
  db: 'agent-memory.sqlite',
  cacheDb: 'observer-cache.sqlite',
  observer: {
    endpoint: 'https://api.openai.com/v1', // 或本机 Ollama http://127.0.0.1:11434/v1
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
  const pack = await engine.recall('按时间顺序总结账单系统的所有变更。', {budgetTokens: 16000});
  console.log(pack.contextText, pack.trace.hyper, pack.trace.vectorIndex);
} finally {
  await close();
}
```

#### 向量检索、重启缓存和程序记忆

`indexPending()` 分别统计原文和事实键的向量片段。单个索引超过 256 个片段后，自动构建并保存 HNSW 图。候选结果受分支、读者权限和时间范围限制。用 `recall(query, {ann: false})` 做精确 Int8 对照，实际检索路径见 `pack.trace.vectorIndex`。

`warmIndexes(scope)` 也会为小语料建图，同时保存分支统计和程序依赖图。它只使用已有向量，不调用编码器。返回值中的 `annVectors` 和 `keyAnnVectors` 在显式传入 `principal`（含 `null`）、`branch`、`asOf` 或 `knownAt` 时只统计可见片段。无参数或只传 `namespace` 的维护调用返回该命名空间和编码器下的物理片段总数。`statsCached` 和 `procedureGraphCached` 表示当前分支、读者和时间视图的缓存状态。调用 `stats()` 或 `listStaleProcedures()` 时传入 `persistCache: false` 可关闭自动回写。

已有向量库升级后，按原来的方式在各个可见范围内循环调用 `indexPending()`，补齐区分分支的事实键向量。原文向量可以复用。

按读者权限导出时用 `exportSnapshot(scope)`。仅在可信备份流程中使用 `exportSnapshot({namespace, full: true})`，它包含各分支的私有数据，禁止同时指定读者、分支或时间限制。应用应控制对引擎和底层存储的访问。

`fast-v3` 和 `hyper-v2` 默认在阅读上下文中区分成功步骤、失败警示和过期流程。可用 `proceduralFraming` 显式开关。样本数 `sampleCount` 和 95% Wilson 下界只计入适用范围匹配的反馈。除需警示的流程外，下界达到 0.5 时，置信等级为 `proven`。

### 3. 10 工具 MCP Server（Claude Code · Codex · Cursor）

通过 stdio 暴露 10 个带严格 Schema 校验与宿主权限绑定的 MCP 工具：`memory_ingest`、`memory_recall`、`memory_expand`、`memory_reflect`、`memory_consolidate`、`memory_invalidate`、`memory_feedback`、`memory_branch`、`memory_timeline`、`memory_stats`。

调用 `memory_consolidate` 时传入 `{"mode":"warm"}` 可预热索引，传入 `{"mode":"observe","structured":true,"preserveListSummary":true}` 可生成结构化观察。HTTP 对应 `POST /v1/warm` 和 `POST /v1/observe`，请求体省略 `mode`。命名空间和读者身份由宿主指定。

`memory_recall` 和 `POST /v1/recall` 用 `memoryPreset` 选择召回策略（`fast-v2`、`fast-v3`、`hyper`、`hyper-v2`），用 `preset` 选择预算（`compact`、`balanced`、`deep`）。可单独设置 `evidenceLedger`、`l1ZoomIn`、`l1DenseRanking`、`assistantFullReveal`、`bridgeExpansion`、`calibratedAbstention`、`proceduralFraming` 和 `ann`。

客户端配置见以下示例。
- [Claude Code (`examples/mcp/claude-code.json`)](examples/mcp/claude-code.json)
- [Codex (`examples/mcp/codex.toml`)](examples/mcp/codex.toml)
- [Cursor (`examples/mcp/cursor.json`)](examples/mcp/cursor.json)
- [完整配置与环境变量说明 (`examples/mcp/README.md`)](examples/mcp/README.md)

### 4. CLI、零依赖 HTTP Sidecar 与 3 行 Python 客户端

```bash
ulm ingest --db memory.sqlite --session sprint-1 --speaker alice --text "部署密钥存放在 Vault 中。"
ulm recall "部署密钥在哪里？" --db memory.sqlite --preset fast-v3 --budget-tokens 2000
ulm warm --db memory.sqlite --branch main --json
ulm reflect "sprint-1 发生了哪些变更？" --db memory.sqlite --json
ulm branch fork --db memory.sqlite --name experiment --from main
ulm timeline --db memory.sqlite --limit 20
ulm stats --db memory.sqlite --json

# 启动零依赖回环 HTTP Sidecar（可选 --api-key Bearer 鉴权）
ulm serve --db memory.sqlite --port 8765
```

零第三方 pip 依赖的 Python 标准库调用（[`examples/python/client.py`](examples/python/client.py)）：

```python
from client import request
request("ingest", {"id": "desk-1", "text": "门禁卡放在最上面的抽屉里。"})
print(request("recall", {"query": "我的门禁卡在哪？"})["l2Evidence"][0]["text"])
```

---

## 历史本地评测与能力矩阵

完整评测方法与复现命令见 [`bench/README.md`](bench/README.md) 及逐项源码依据 [`bench/oss-capabilities.md`](bench/oss-capabilities.md)：

| 评测套件（本机 Ollama `qwen2.5:7b` + RTX 5060 GPU） | 核心指标 | 基线 | ULM 实测结果 | 凭证 |
| :--- | :--- | ---: | ---: | :--- |
| **Stage 6 本地四路消融**（314 题：LoCoMo 225 + LongMemEval 63 + 双时间 26，2K 预算） | 问答正确率 | `Fast-V1`：63.38% | `Fast-V2`：**67.52%** · `Fast-V2+GPU`：**71.34%** · `Hyper+GPU`：**72.61%**（**+9.23 pp**） | [Release 归档](https://github.com/VidalHugo/universal-local-memory/releases/tag/v0.4.0) |
| **Stage 3 锁定 Holdout**（373 题未见集：LoCoMo 225 + LongMemEval 140 + 中文 8） | 正确率 / 完整送达率 | Raw-RAG：57.1% / 46.0% | `Fast`：**65.1% / 73.5%**（0 写入 LLM，P95 50.4 ms）· `Full SOTA`：**67.8% / 70.9%**（均值 605 tok） | [JSON](bench/results/stage5-final-leaderboard.json) |
| **Stage 3 100K 长期压力测试**（101K tokens，10,000 轮，32 个早期针） | Recall@5 / 热查 P95 / 体积 | — | **96.9%（31/32）** · **5.70 ms P95** · **12.72 MiB SQLite** | [JSON](bench/results/stage3-long-horizon.json) |
| **Stage 4 程序性多版本共存 Holdout** | 旧版非回归 / 陈旧误用 / 修复省费 | Sim-RAG：0% / 66.7% · Overwrite：0% / 55.6% | **旧版 100%（6/6）** · **陈旧误用 0%（0/9）** · **局部修复省 57.9% token** | [JSON](bench/results/stage4-procedural.json) |
| **Stage 5 同机开源竞品实测**（中文冻结 8 题，同本机阅读器与预算） | 严格答对 / SQLite 占用 | Raw-RAG：4/8 · Mem0：5/8 · Mastra：6/8（670.8 MiB） | `Fast`：**6/8（25.0 MiB）** · `Full SOTA`：**6/8（28.3 MiB，262 tok/QA）** | [JSON](bench/results/stage5-final-leaderboard.json) |

---

## Wave 5 本地验证与 Stage 7

[318/318 项测试通过](bench/results/v1-wave5-verification.json)，59 个源码模块行覆盖率 99.34%，TypeScript 严格检查通过。[52 组中英文合成历史](bench/results/v1-hard-archetypes.json)沿用 Wave 4 题集和评分脚本，未调用阅读器或裁判。

| 预设 | L2 完整送达 | 账本精确匹配 | 序号 | 两跳 | 拒绝诱饵 | 放行建议 | 流程 | 安全 | 误拒 | 双预算合规 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Fast-V3 | 52/52 | 32/32 | 6/6 | 6/6 | 4/4 | 4/4 | 2/2 | 2/2 | 0/48 | 62/62 |
| Hyper-V2 | 52/52 | 32/32 | 6/6 | 6/6 | 4/4 | 4/4 | 2/2 | 2/2 | 0/48 | 62/62 |

每档 62 次调用包含 6 次关闭第二跳的对照和 4 次建议请求，每次上限为 900 token 和 4,500 字节。6 道桥接题都在开启第二跳后才集齐两条 L2 原文。

- [SQLite 规模测试](bench/results/v1-scale-ann.json)在 10,000 × 384 下，HNSW 相对精确 Int8 检索的 Recall@10 为 100%，余弦计算减少 93.26%，召回 P50 从 9.946 ms 降至 5.104 ms。每组重开 15 次，缓存使 `stats()` 的 P50 加速 191.4 倍。
- [长期压力测试](bench/results/v1-long-horizon.json)使用 S3-A。101,000 token、10,000 轮时 Recall@5 为 31/32，热查询 P95 为 5.924 ms。
- [Stage 7 离线预检](bench/README.md)两档均通过，外部请求为 0。正式 500 题问答仍缺题集、官方评分脚本、Python 环境和冻结向量库。Stage 6 分数沿用历史记录。

## 诚实局限与下一步路线

- **本地 7B 小阅读器尚未吃满检索上限**：例如 Stage 4 程序性实测中引擎 15/15 命中正确方案（13/15 排首位），但本地 7B 阅读器过于保守弃答 11 次；搭配强阅读器后检索上限才能充分释放。
- 缓存未命中时仍需重算分支视图。命中后，`stats()` 仍会读取最新分支名，`listStaleProcedures()` 会复制返回的过期条目。重开 HNSW 图需要反序列化节点和边，只有新增向量日志需要重新插入。
- **多会话计数与汇总天花板**：即使 LongMemEval-S 已达 93.4% Overall / 94.4% Macro，剩余 33 道错题中仍有 16 道集中在跨 4–6 会话的 `multi-session` 计数汇总，引入结构化实体计数器与更强观察器仍有进一步拔高空间。

---

## 学术引用（Citation）

如果你的论文、开源项目或评测报告使用了 ULM，可通过 GitHub 右侧 **Cite this repository**（基于 [`CITATION.cff`](CITATION.cff)）或下方 BibTeX 引用：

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

## 开源许可

[MIT](LICENSE)
