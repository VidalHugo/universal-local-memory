# Universal Local-First Memory 评测

## v1 离线实测

在仓库根目录用 Node 24 或更高版本运行。以下命令只使用本地资源。三个基准分别写入各自的 v1 报告，预检只输出检查结果。

```powershell
node bench/v1-scale-ann.mjs
node bench/v1-hard-archetypes.mjs
node bench/long-horizon.mjs
node bench/stage7-public-hyper-v2.mjs --preflight
```

- [SQLite 原始样本](results/v1-scale-ann.json)包含 1,500、5,000 和 10,000 个 384 维聚类向量。每档先预热，再交替执行 50 对精确和 HNSW 召回。精确结果逐题与全量 Int8 余弦排序核对。延迟覆盖整个 `engine.recall()`。另测关闭重开后首次召回和追加 10 条记录的耗时。
- 冷启动对照先复制关闭后的数据库，只对副本运行 `warmIndexes()`。每组重开引擎和 SQLite 15 次，逐次比对统计、过期流程和事件读取次数。操作系统页缓存保持启用。零事件扫描只适用于命中缓存的统计和过期流程读取。重开向量图需要反序列化，首次召回还会读取事件。
- [中英文难例原始记录](results/v1-hard-archetypes.json)包含 52 组自编历史、预期值和各预设的结果。每次限 900 token 和 4,500 字节。Hyper 两档用本地摘录器生成带引用的观察。表中分别给出证据送达、结构化账本精确匹配、拒答、预算和时延。旧预设缺少账本时记为 `null`。这些指标衡量检索和数据处理，问答成绩由公开评测另行计算。

### Wave 5 验证结果

[验证记录](results/v1-wave5-verification.json)包含修复前的失败项、当前源码清单哈希、三份报告的 SHA-256 和预检结果。Windows x64，Node v24.19.0，Intel(R) Core(TM) i7-14650HX。本机的时延和加速比会随负载变化。

`npm test` 与 `npm run test:coverage` 均通过 318/318 项，跳过 0 项。`src/**` 下 59 个模块的行覆盖率为 99.34%，分支覆盖率为 94.90%，函数覆盖率为 98.10%。严格 TypeScript 检查覆盖 6 份声明和 3 个 SDK 调用样例。运行时依赖为 0。

#### 审计发现与回归测试

对照 `352870c..HEAD` 审查了 `src/` 下变更的 28 个文件。新增 31 项测试。下表列出复现路径和修复后的行为。

| 范围 | 问题与修复 | 回归测试 |
| --- | --- | --- |
| 误拒与证据归属 | 提问用语被当成缺失的事实。现在中英文词项覆盖和拒答判断共用内容词，序号须与主题同源或来自明确配对的问答。高相关度不能代替缺失的人物、地点或动作。 | [内容匹配与桥接](../test/v1-audit-regressions.test.mjs) |
| 计数、时长与排序 | 分词遗漏了活动名称，量词和时间单位又让无关记录入账。现在保留中文主题，分句解析年份区间，按事件日期计算日历天数差。 | [账本计算](../test/v1-ledger-math.test.mjs) |
| 跨会话余额 | 加入观察后，不同物品共用的量词会串账。现在按物品和单位匹配，省略物品时要求上下文无歧义。同一来源优先使用 L2，合并复述时保留原始来源信息。 | [余额轨迹与重复引用](../test/v1-ledger-math.test.mjs) |
| 权限、时间和分支 | 同名事实键和不可见的后继记录会影响另一视图。事实键区分原始分支，先过滤来源再处理覆盖与失效。受限预热只报告可见片段。第二跳检查每条引用。 | [索引和缓存](../test/v1-scope-audit.test.mjs) · [第二跳](../test/v1-audit-regressions.test.mjs) |
| 快照与撤销 | 限定视图恢复后保留已撤销的 ID，禁止新事件重新绑定。全量备份拒绝混用读者、分支或时间参数。内存、SQLite 和 IndexedDB 共测试 3 × 3 种导出、导入组合。Node 测试使用 fake-indexeddb。 | [跨存储恢复](../test/v1-scope-audit.test.mjs) |
| 流程与预算 | 反馈和过期原因先按当前视图过滤。打包将警示与失败轨迹绑定，按转义后的最终上下文核算 token 和 UTF-8 字节。 | [流程与打包](../test/v1-packing-audit.test.mjs) |

完整命名空间备份和无读者、分支、时间限制的索引维护调用供可信应用使用。单独调用 `buildEvidenceLedger()` 时，调用方负责提供已通过权限和时间筛选的记录。

#### 中英文合成难例

| 指标 | Fast-V1 | Fast-V2 | Fast-V3 | Hyper-V1 | Hyper-V2 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 完整证据（L1 或 L2） | 44/52 | 40/52 | 52/52 | 46/52 | 52/52 |
| 完整 L2 原文 | 44/52 | 40/52 | 52/52 | 40/52 | 52/52 |
| 结构化账本精确匹配 | — | — | 32/32 | — | 32/32 |
| 计数 | — | — | 6/6 | — | 6/6 |
| 时间窗计数 | — | — | 6/6 | — | 6/6 |
| 求和 | — | — | 8/8 | — | 8/8 |
| 余额变化 | — | — | 6/6 | — | 6/6 |
| 事件排序及天数差 | — | — | 6/6 | — | 6/6 |
| 序号原文 | 4/6 | 0/6 | 6/6 | 0/6 | 6/6 |
| 两条桥接原文 | 0/6 | 0/6 | 6/6 | 0/6 | 6/6 |
| 同组拒绝诱饵且放行建议 | 0/4 | 0/4 | 4/4 | 0/4 | 4/4 |
| 流程指令 | 0/2 | 0/2 | 2/2 | 0/2 | 2/2 |
| 权限、时间与撤销 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 |
| 第二跳带来的完整桥接 | 0/6 | 0/6 | 6/6 | 0/6 | 6/6 |
| 拒绝诱饵 | 0/4 | 0/4 | 4/4 | 0/4 | 4/4 |
| 放行建议 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| 可答问题误拒（越少越好） | 0/48 | 0/48 | 0/48 | 0/48 | 0/48 |
| 双预算合规 | 62/62 | 62/62 | 62/62 | 62/62 | 62/62 |
| 召回 P50 / P95（ms） | 0.79 / 5.35 | 1.06 / 5.24 | 2.57 / 5.25 | 2.45 / 7.11 | 4.18 / 9.78 |

— 表示该预设没有返回账本。每档 52 次主调用，其中 48 道可答题计入误拒率，另 4 道为诱饵题。诱饵证据送达与正确拒答分别评分。另有 6 次关闭第二跳的对照和 4 次建议请求，合计 62 次调用均计入预算和时延。Fast-V3 的单次 token 和字节峰值分别为 500 和 1,266，Hyper-V2 分别为 894 和 2,225。

Wave 4 与本轮的题集、评分脚本哈希一致。Fast-V3 的账本精确匹配从 28/32 提升至 32/32，误拒从 12/48 降至 0/48。Hyper-V2 分别从 26/32 提升至 32/32、从 9/48 降至 0/48。新回归测试另用不同的人物、物品、计量单位和事件，验证缺失目标、同量词干扰及跨来源去重。

#### HNSW 与 SQLite 重开

| 向量数 | Recall@10 | 余弦计算减少 | 精确 P50 / P95（ms） | HNSW P50 / P95（ms） | P50 加速比 | 冷启动补建节点 | 追加 10 条（ms） | SQLite（MiB） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1500 | 100.0% | 55.12% | 1.864 / 2.169 | 1.388 / 1.883 | 1.343× | 0 | 37.675 | 2.453 |
| 5000 | 100.0% | 91.74% | 5.003 / 6.637 | 2.663 / 4.449 | 1.879× | 0 | 58.575 | 8.141 |
| 10000 | 100.0% | 93.26% | 9.946 / 13.541 | 5.104 / 7.590 | 1.949× | 0 | 124.373 | 16.301 |

缓存对照使用 5,000 个事件和 100 条流程，其中主分支 50 条过期。两组各重开 15 次，测量期间全表事件扫描分别为 30 次和 0 次。加速比按未舍入的中位数计算。

| 操作 | 无缓存 P50（ms） | 持久化 P50（ms） | P50 加速比 |
| --- | ---: | ---: | ---: |
| stats() | 19.0631 | 0.0996 | 191.397× |
| listStaleProcedures() | 13.7010 | 0.4185 | 32.738× |
| 打开数据库并完成上述两项 | 40.2662 | 1.9843 | 20.292× |

#### 长期压力测试

[本轮原始记录](results/v1-long-horizon.json)采用 S3-A、2,300 字节预算，关闭语义检索和精排。三档语料哈希与 Stage 3 一致。每档重开 SQLite 后单测首次查询，再对 32 个目标各查 3 次。召回按每个目标首次热查的 L2 来源排名计算。

| 轮数 | 实测 token | Recall@1 | Recall@5 | 重开后首查（ms） | 热查询 P50 / P95（ms） | SQLite（MiB） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2000 | 10000 | 10/32 | 29/32 | 87.716 | 1.504 / 2.838 | 1.40 |
| 5000 | 50000 | 22/32 | 32/32 | 168.549 | 3.152 / 5.758 | 6.25 |
| 10000 | 101000 | 13/32 | 31/32 | 276.549 | 3.632 / 5.924 | 12.72 |

#### 冻结文件与公开评测

`bench/results/stage*` 中 41 个文件的 SHA-256 与运行前一致。`git diff 352870c..HEAD -- "bench/results/stage*"` 和相对 `352870c` 的工作区差异均为空。下文 Stage 3 至 Stage 6 的表格和测试统计保留各阶段的历史值。

Stage 7 两档本地样例均通过，`offline: true`、`externalRequests: 0`、`inputsReady: false`。缺少 LongMemEval-S 题集、两份官方评分脚本、评分 Python 环境和 Stage 5 冻结向量库。未启动 GPU 或运行正式 500 题问答。

## Stage 7 公开评测

离线预检无需密钥。它运行两种预设的本地样例，检查请求缓存和费用分摊，并列出缺少的文件。`inputsReady: false` 表示仍缺正式评测资源。若已提供官方脚本或题集，SHA-256 不匹配会直接失败。

```powershell
node bench/stage7-public-hyper-v2.mjs --preflight --readers gpt-5-mini,gpt-4o
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/stage7-public.ps1 -Preflight
```

1. 用 `node bench/download.mjs longmemeval` 获取固定版本 LongMemEval-S。正式运行要求 500 个不同题号。
2. 将 [固定提交的官方评测脚本](https://github.com/xiaowu0162/LongMemEval/tree/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation) `evaluate_qa.py` 和 `print_qa_metrics.py` 原样放进 `.cache/bench/stage5-public/` 或用 `--official-dir` 指定路径。用 `--python` 指定装好官方依赖的 Python。条件齐全时预检会通过本地模拟响应测试官方评分程序。
3. 默认只读 Stage 5 的 `text-embedding-3-small.sqlite`。缺少它时，`--build-vectors` 可在 Stage 7 单独生成向量，正式运行会产生嵌入费用。`--gpu-rerank` 使用现有 CUDA 环境和固定的 Qwen3-Reranker-0.6B 权重。预检会检查资源并模拟适配器，不启动 GPU 服务。
4. 以下命令用 `OPENAI_API_KEY` 调用收费接口。为便于同预算比较，可对两条轨道显式传相同的 `--budget-tokens`。默认 Fast-V3 为 4,000，Hyper-V2 为 12,000。`--reasoning-effort` 仅作用于 GPT-5 mini。

```powershell
node bench/stage7-public-hyper-v2.mjs --track fast-v3 --readers gpt-5-mini,gpt-4o --reasoning-effort medium
node bench/stage7-public-hyper-v2.mjs --track hyper-v2 --readers gpt-5-mini,gpt-4o --reasoning-effort high --gpu-rerank
```

沿用 Stage 6 的全会话协议。问题时间用作相对日期的基准，提问后的会话也可参与检索。报告记录包含未来会话和实际送达未来来源的题数。该协议不检验严格时间截断下的表现。

断点缓存位于 `.cache/bench/stage7-public/`，输出位于 `bench/results/stage7-public-*`。每份报告包含预测、判分和上下文哈希，费用按有用量记录的响应累计，含有偿重试。默认采用 Stage 6 估算单价，支持 `--prices-json` 按模型 ID 配置每百万 token 的 `input`、`cached` 和 `output` 美元单价。合并多阅读器费用时，将各自的 `readerAndJudgeUSD` 求和，再加一次 `sharedRetrievalUSD`。未计入先前生成缓存和本地硬件成本。

## Stage 5 同机横评

Fast、Full SOTA 和 Raw-RAG 使用 Stage 3 冻结题集、同一组模型摘要、上下文上限 2,000 个 o200k_base token。LoCoMo 的 987 题全部检索，分层选出的 225 题交给阅读器。LongMemEval-S 评 140 题，中文跨事件与改写各 4 题。共 1,135 次检索、373 次问答。评分用 qwen2.5:7b 回答、gemma3:4b 裁判，嵌入用 qwen3-embedding:0.6b，Ollama 版本为 0.40.5。[本地榜单和逐题记录](results/stage5-final-leaderboard.json) · [架构能力矩阵与一手来源](oss-capabilities.md)

Fast 通过 `createMemory({preset:'fast', db, encoder})` 在 150 个隔离的 SQLite 库写入原文、建立向量索引，再用默认 Fast 检索读取每一道题。写入没有生成模型调用。向量按文本与模型身份缓存，嵌入调用与生成调用单独计量。全量对照的 Full SOTA、Raw-RAG 及程序性成绩来自经 SHA-256 校验的冻结报告。引擎直接返回的分层上下文原样交给阅读器。原文基线与上游返回的原文采用冻结的时间、说话人、原文序列化与打包规则。完整证据按实际送读内容是否包含所有 gold 来源计，跳过没有 gold 的题。报告同时给出全检索集和 QA 子集分母。`headlineAccuracy` 对英文使用本地裁判、对中文使用固定严格规则。`judgeAccuracy` 对全部语言使用本地裁判。

### 全量同口径成绩

| 方法 | 综合准确率 | 全语言本地裁判 | 完整证据送读 | QA 平均上下文 token | 生成式写入 token | 核心检索 P50 / P95（ms） | SQLite（MiB） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ours Fast | 243/373（65.15%） | 242/373 | 664/904（73.45%） | 1,983.98 | 0 | 27.50 / 50.40 | 1,457.68 |
| Ours Full SOTA，冻结 S3-C | 253/373（67.83%） | 253/373 | 641/904（70.91%） | 605.47 | 2,478,918 | 33.50 / 211.01 | 1,520.25 |
| Raw-RAG，冻结基线 | 213/373（57.10%） | 214/373 | 416/904（46.02%） | 585.26 | 0 | 1.33 / 3.82 | 502.80 |

Fast 的 225 道 LoCoMo 答对 141 道，140 道 LongMemEval-S 答对 96 道，中文跨事件与改写严格命中分别为 4/4、2/4。核心检索耗时扣除查询嵌入与 Full 的精排耗时。Fast 的端到端检索 P50/P95 为 29.48/60.98 ms，Full 含精排和适用的反思为 617.26/4273.35 ms。上述延迟均不含最终回答与评分。Fast 的 373 次真实回答与 373 次裁判留下了独立回执。发布代码重建所有 150 库之后，逐题核对了完整提示、回答和裁判结果摘要。

### 五种实现在同一中文子集的成绩

| 方法 | 严格命中 | 本地裁判 | 完整证据送读 | 平均上下文 token | 生成式写入 token | 核心 P50 / P95（ms） | SQLite（MiB） |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| Ours Fast | 6/8 | 5/8 | 8/8 | 1,807.75 | 0 | 24.15 / 32.43 | 25.00 |
| Ours Full SOTA，冻结 S3-C | 6/8 | 6/8 | 8/8 | 261.88 | 共享抽取缓存，未按语种分摊 | 36.29 / 51.27 | 28.31 |
| Raw-RAG | 4/8 | 5/8 | 6/8 | 491.50 | 0 | 1.08 / 1.25 | 4.73 |
| Mem0 OSS 3.3.1，`infer:false` | 5/8 | 5/8 | 8/8 | 498.00 | 0 | 42.15 / 68.24 | 14.32 |
| Mastra Memory 1.41.3，`semanticRecall` | 6/8 | 6/8 | 8/8 | 465.88 | 0 | 30.80 / 37.94 | 670.76 |

两项上游实测都调用了本地 Qwen 的嵌入端点。Mastra 没有打开 Observer，Mem0 保留原文以便核验来源。Mastra 的 670.76 MiB 是工作进程退出后五个 libSQL 数据文件的总量。逐库文件大小、嵌入调用、写入和查询 token 均可从 `upstreamProbes` 核对。8 题中一题相当于 12.5 个百分点。OpenViking、Letta 和 Graphiti 在本机探测的 Python 环境中没有可导入的引擎入口。JSON 保存了导入目标和具体异常，成绩为 `null`。

### 本机复现

```powershell
npm ci
npm run bench:download
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/stage5-local.ps1
# 只使用随仓库发布的 JSON 核对模型判词、中文严格规则、上下文 token 与聚合结果
node bench/stage5-report.mjs --verify
```

脚本默认使用项目缓存的 Ollama 0.40.5 和 `.cache/ollama`，在 `127.0.0.1:11971` 启动独占进程，退出时关闭进程树并复核端口。首次运行需准备上述三个本地模型，对照冻结 JSON 中的 `models.*.digest` 核对模型内容。也可传 `-Ollama <ollama.exe>`。已有相同版本与模型的本机服务时可直接运行 `node bench/compare-oss.mjs`，用 `MEMORY_LLM_URL` 指定回环地址。引擎代码、模型、数据或协议信息不匹配会使旧检索缓存失效。报告区分实际执行的 Fast 源码摘要与引用的 Stage 3/4 报告摘要。`-Resume` 重用匹配的逐库结果，`-PeersOnly` 从已完成的 Fast 记录重测上游。`node bench/compare-oss.mjs --report-only` 在本机已留存所有回执时可离线重新验证并生成 JSON。

上游子集预先定为中文 holdout 全部 8 题、5 个库，均写入完整可见历史。Mem0 测本地向量存储的 `infer:false` 模式；Mastra 测本地 libSQL 的 `semanticRecall`，仅开启 top-10 语义召回。两者均通过原版 SDK 写入并读取原文、共享本地 reader 和裁判。各库只在关闭后统计磁盘文件。未安装依赖时可在隔离目录安装以下确切版本。Mastra 也会从此前保存的 comparison 环境发现。

```powershell
npm install --prefix .cache/bench-mastra @mastra/core@1.86.0 @mastra/memory@1.41.3 @mastra/libsql@1.32.0 @ai-sdk/openai-compatible@2.0.96
npm install --prefix .cache/competitive-mem0 mem0ai@3.3.1 better-sqlite3@12.11.1
```

本机原有 Mem0 副本缺少 Node ABI 137 的 Windows x64 原生模块。以下命令复制隔离的 Mem0 安装、下载上游发布的绑定、验证 SHA-256，并用原生 SQLite 执行一条查询。原始探测错误、修复使用的归档与二进制摘要均写入结果。运行别的平台时可使用适配该平台的正常 npm 安装。[上游 better-sqlite3 发布](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.11.1)

```powershell
node bench/stage5-mem0-native.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/stage5-local.ps1 -PeersOnly
```

### OpenAI 公开模型对照

公开轨使用完整 LongMemEval-S 500 题，保留上游全部 haystack。Fast 与 text-embedding-3-small 为三个 reader 生成相同的固定上下文。reader 标签映射到 gpt-5-mini-2025-08-07、gpt-4o-mini-2024-07-18、gpt-4o-2024-08-06。官方评测脚本固定到 commit `9e0b455f4ef0e2ab8f2e582289761153549043fc`，校验两份 Python 脚本摘要，以 gpt-4o-2024-08-06 裁判。嵌入、回答与裁判都会计入操作者的 OpenAI 账单。该轨单独保存模型、上下文摘要、原始预测、逐条评判和总分。[LongMemEval 官方评测](https://github.com/xiaowu0162/LongMemEval/tree/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation)

```powershell
# 核对本地数据、Python 与当前源码，不调用模型
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/public-leaderboard.ps1 -Reader all -Preflight
# 在当前 PowerShell 设置 OPENAI_API_KEY 后执行，支持 -Reader gpt-4o-mini 等单独选项
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/public-leaderboard.ps1 -Reader all
```

需要 Node 24、开发依赖和 Python 3.10–3.13。执行公开评测时会自行准备经哈希验证的数据与隔离 Python 环境，并在发出嵌入请求前核对账户能否访问所选快照。结果写入 `bench/results/stage5-public-<reader>-scores.json` 及同名 JSONL。评分可按完成批次续跑。`-Reader all` 会核对三份上下文摘要的一致性并打印对照表。本次发布只进行了公开流程的离线预检。[GPT-5 mini 快照](https://developers.openai.com/api/docs/models/gpt-5-mini) · [GPT-4o mini 快照](https://developers.openai.com/api/docs/models/gpt-4o-mini) · [GPT-4o 快照](https://developers.openai.com/api/docs/models/gpt-4o)

## Stage 0 通用记忆评测

评测对照 MemoryEngine SDK 和 Raw-RAG。两条方法读取同一份可见历史，使用相同原文切片、嵌入模型、阅读模型、裁判和上下文上限。每题输出原始召回、最终送进阅读模型的证据、回答、裁判结果和耗时。

## 复现

需要 Node.js 24。先校验项目缓存的数据，缺失时下载锁定版本。

~~~sh
npm ci
npm run bench:download
npm run benchmark -- --inspect --full
npm run benchmark -- --dev --zh-full --workers 4 --embed-cache --output bench/results/stage0-baseline.json
~~~

默认本地接口为 http://127.0.0.1:11434/v1。回答用 qwen2.5:7b，裁判用 gemma3:4b，嵌入用 qwen3-embedding:0.6b。Windows 可用下列命令让临时 Ollama 进程读取项目 .cache/ollama。脚本退出时停止本次启动的进程树。

~~~powershell
.\bench\local-ollama.ps1 -Ollama "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe" -BenchArgs @(
  '--dev', '--zh-full', '--workers', '4', '--embed-cache',
  '--output', 'bench/results/stage0-baseline.json'
)
~~~

用 --dataset locomo、--dataset longmemeval、--dataset zh-cross-event 或 --dataset zh-paraphrases 选择数据集，可重复传入。--dev、--holdout 和 --full 选其一，默认 dev。--zh-full 只在同一次报告内展开中文的两组数据。默认 K=10，--k 最大为 24。--budget 以 o200k_base token 为单位，默认 2,000，含证据的日期、说话人和文本。结果默认写入 bench/results/ 下带时间戳的 JSON。

### OpenAI 兼容接口

| 用途 | 环境变量 |
| --- | --- |
| 阅读模型 | MEMORY_LLM_URL、MEMORY_LLM_MODEL、MEMORY_LLM_KEY |
| 裁判模型 | MEMORY_JUDGE_URL、MEMORY_JUDGE_MODEL、MEMORY_JUDGE_KEY |
| 嵌入模型 | MEMORY_EMBED_URL、MEMORY_EMBED_MODEL、MEMORY_EMBED_KEY |
| 可选重排 | MEMORY_RERANK_URL、MEMORY_RERANK_MODEL、MEMORY_RERANK_KEY |
| 模型版本 | MEMORY_LLM_DIGEST、MEMORY_JUDGE_DIGEST、MEMORY_EMBED_DIGEST、MEMORY_RERANK_DIGEST |

URL 可填提供商的 OpenAI 兼容 base URL 或具体服务路径。阅读和裁判使用 chat/completions，嵌入使用 embeddings。重排使用 rerank，接收 query、documents 和 top_n，返回每条文档的 index 与 relevance_score。裁判或嵌入使用独立 URL 时也可配置独立密钥。

例如使用 OpenAI 的 GPT-5-mini 阅读、GPT-4o 裁判，同时用本机做嵌入。Gemini 可使用 https://generativelanguage.googleapis.com/v1beta/openai/，DeepSeek 可使用 https://api.deepseek.com。客户端为官方 Gemini 端点设置 minimal 推理档，为官方 DeepSeek 端点关闭思考以保留短答预算。 [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create) · [Gemini OpenAI 兼容接口](https://ai.google.dev/gemini-api/docs/openai) · [DeepSeek Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/) · [Ollama OpenAI 兼容接口](https://docs.ollama.com/api/openai-compatibility)

~~~powershell
$env:MEMORY_LLM_URL = 'https://api.openai.com/v1'
$env:MEMORY_LLM_MODEL = 'gpt-5-mini'
$env:MEMORY_LLM_KEY = $env:OPENAI_API_KEY
$env:MEMORY_JUDGE_MODEL = 'gpt-4o'
$env:MEMORY_EMBED_URL = 'http://127.0.0.1:11434/v1'
$env:MEMORY_EMBED_MODEL = 'qwen3-embedding:0.6b'
npm run benchmark -- --holdout --dataset locomo
~~~

本机 Ollama 的 digest 来自 /api/tags。托管服务有时只提供模型名与返回指纹。报告把不可查询的 digest 记为 null，或记录操作者提供的版本值及其来源。持久嵌入缓存要求已知 digest，按模型端点、模型身份和原文隔离。缓存只保存嵌入向量。

## 数据与隔离

| 基准 | 开发集 | 保留集 | 证据单位 |
| --- | ---: | ---: | --- |
| LoCoMo | 前五段 999 题 | 后五段 987 题 | 原始 dialogue ID |
| LongMemEval-S | 7 类各 9 题，共 63 题 | 余下 437 题 | 上游会话 ID |
| 中文跨事件 | 8 | 4 | 对话轮 |
| 中文换说法 | 18 | 4 | 对话轮 |

- LoCoMo 使用原始对话和随原始消息发布的图片文字描述。会话原始日期保留在事件元数据里，解析后的时间写入 occurredAt，并纳入 sessionId。原始时间未给时区，解析为 UTC 墙上时间。以该段最后一次会话时间作为查询参考。合并在一个注释字符串里的多个 dialogue ID 会拆开，残缺标注进入报告审计。Cat-5 的证据通常是诱导题的近邻，按 decoyRecallAtK 和 decoyCompleteAtK 另行记录。原始数据中两条有明确正确回答的 Cat-5 按可答题评分。 [LoCoMo 数据与官方评测](https://github.com/snap-research/locomo)
- LongMemEval-S 固定使用 xiaowu0162/longmemeval-cleaned。每类按 SHA-256(seed + NUL + question_id) 排序选 9 题，种子为 stage0-longmemeval-s-v1。_abs 标识归入 abstention，每题独立建库。提问时间后的会话从输入过滤，原题和公开 gold 分母保留，受影响的题有 futureGold 记录。本口径使用时间截断，和使用上游全量 haystack 的分数可能有差异。 [数据与能力维度](https://github.com/xiaowu0162/LongMemEval) · [固定版本数据](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f)
- 中文直接通过 SDK 写入跨会话事件。换说法保留原夹具和 REMP 背景窗口。下载器接受同一背景原文的上游 LF 与仓库 CRLF 两个已校验版本。带私有标记的干扰内容由 SDK ACL 隔离，Raw-RAG 也只索引同一可见视图。 [REMP 固定背景版本](https://github.com/DreamFragrance/REMP/tree/375965475e78d44b0645938c451b17dddaa9ab31)
- 写入、嵌入、重排和阅读模型看不到题目答案、能力标签和 gold 标记。Raw-RAG 使用 SQLite FTS5 BM25 和共同的 INT8 向量余弦，通过 RRF 融合，按事件去重。Gold ID 只用于检索后对齐和评判。裁判收到题目、参考答案和模型作答，方法名与证据排名对裁判隐藏。

## 指标与成本

- Recall@K 是每题找到的 gold 单位占比，再对有标注题取均值。Complete Evidence 是全部 gold 都找到的题占比。报告同时保留预算内 Context Recall 与 Complete Evidence。某类别没有可计分标注时显示 null。
- Token-F1 用大小写及 Unicode 归一化后的 token 多重集合计算，汉字逐字计分。J-Score 分母为该组所有题，裁判未返回可解析 yes/no 时标为异常。LongMemEval 对偏好、时间、更新和弃答采用对应评分规则。中文另给必含词组和禁词的严格命中率。 [LongMemEval 官方裁判规则](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/evaluate_qa.py)
- 写入 LLM token 为 0。共享嵌入单独计实际请求数、初始缓存向量数、命中缓存数、模型报告 token 和耗时，两个方法的逻辑输入量分别记录。回答和裁判按方法分别记录输入、输出和缓存 token。提供商缺失的 usage 单独记数。
- P50/P95 用已准备查询向量的实际 SDK 或 Raw-RAG 调用测得，扣除外部重排请求。SQLite 大小为事务提交、关闭连接后各隔离库的大小。每题的召回片段、实际阅读上下文索引和错因，以及 Top 5 代表案例都在 JSON 内。

## GPU 与重排探针

~~~powershell
npm install --prefix .cache/stage0-probe --save-exact onnxruntime-node@1.31.1 @huggingface/tokenizers@0.2.0
npm run bench:probe -- --ollama-url http://127.0.0.1:11960 --python python --download-reranker
~~~

探针读取 GPU、Python/PyTorch CUDA、Ollama 模型和 digest，并用英文和中文候选实跑 BGE cross-encoder。输出含 CPU、DirectML 和 WebGPU 测试结果。 `--inventory-only` 可只记录运行时与模型。 [BAAI 模型卡](https://huggingface.co/BAAI/bge-reranker-v2-m3) · [ONNX Runtime Windows 后端](https://onnxruntime.ai/docs/get-started/with-javascript/node.html)

CUDA 环境可加跑 Qwen3-Reranker-0.6B。安装支持本机 CUDA 的 PyTorch 和 transformers 4.57.3，将固定版本模型下载到本地，传入对应的 Python 与模型目录。 [Qwen3-Reranker 固定版本](https://huggingface.co/Qwen/Qwen3-Reranker-0.6B/tree/e61197ed45024b0ed8a2d74b80b4d909f1255473)

~~~powershell
hf download Qwen/Qwen3-Reranker-0.6B --revision e61197ed45024b0ed8a2d74b80b4d909f1255473 --local-dir .cache/stage0-probe/qwen3-reranker-0.6b
npm run bench:probe -- --python C:\path\to\cuda-env\Scripts\python.exe --qwen-dir .cache/stage0-probe/qwen3-reranker-0.6b
~~~

## Stage 0 实测记分牌

本地轨完成 1,096 题及 2,192 个裁判结果。每格顺序均为 **MemoryEngine / Raw-RAG**。LoCoMo 的 J-Score 提高 9.7 个百分点。LongMemEval-S 的引擎召回略高，Raw-RAG 多答对 1 题。中文跨事件和换说法的严格命中分别提高 41.7 和 22.7 个百分点。 [逐题结果和模型 digest](results/stage0-baseline.json)

| 基准 | 题数 | Recall@10 | 完整证据 | Token-F1 | J-Score | 中文严格命中 | 上下文 token/题 | 检索 P50/P95（ms，分方法） |
| --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| LoCoMo dev | 999 | 63.0% / 48.2% | 58.5% / 44.2% | 33.8% / 30.8% | 69.3% / 59.6% | — | 547 / 521 | 9.85/12.05 · 1.22/1.61 |
| LongMemEval-S dev | 63 | 93.7% / 93.4% | 90.7% / 88.9% | 18.6% / 19.7% | 71.4% / 73.0% | — | 694 / 693 | 20.11/26.91 · 3.98/6.08 |
| 中文跨事件 | 12 | 100.0% / 84.7% | 100.0% / 66.7% | 34.8% / 24.9% | 100.0% / 83.3% | 91.7% / 50.0% | 438 / 446 | 13.47/15.80 · 1.21/1.32 |
| 中文换说法 | 22 | 100.0% / 68.2% | 100.0% / 68.2% | 20.3% / 14.0% | 72.7% / 50.0% | 72.7% / 50.0% | 554 / 582 | 13.98/24.18 · 1.17/1.40 |

### 题型与中文分组

| 基准及题型 | 题数 | Recall@10 | 完整证据 | Token-F1 | J-Score | 中文严格命中 |
| --- | ---: | --- | --- | --- | --- | --- |
| LoCoMo Cat-1 Multi-Hop | 142 | 30.4% / 19.1% | 12.7% / 4.9% | 13.1% / 7.4% | 53.5% / 36.6% | — |
| LoCoMo Cat-2 Temporal | 156 | 79.3% / 65.5% | 77.6% / 63.5% | 9.0% / 7.8% | 54.5% / 44.2% | — |
| LoCoMo Cat-3 Open-Domain | 46 | 28.0% / 15.5% | 22.7% / 9.1% | 3.2% / 1.9% | 19.6% / 13.0% | — |
| LoCoMo Cat-4 Single-Hop | 418 | 71.4% / 54.8% | 70.6% / 53.8% | 23.5% / 18.8% | 73.0% / 61.0% | — |
| LoCoMo Cat-5 Adversarial/Abstention | 237 | 100.0% / 100.0% | 100.0% / 100.0% | 86.8% / 86.9% | 91.6% / 89.9% | — |
| LongMemEval single-session-user | 9 | 100.0% / 100.0% | 100.0% / 100.0% | 25.2% / 32.8% | 88.9% / 88.9% | — |
| LongMemEval single-session-assistant | 9 | 100.0% / 100.0% | 100.0% / 100.0% | 29.5% / 23.5% | 66.7% / 77.8% | — |
| LongMemEval single-session-preference | 9 | 100.0% / 100.0% | 100.0% / 100.0% | 12.4% / 11.0% | 55.6% / 44.4% | — |
| LongMemEval multi-session | 9 | 91.7% / 86.1% | 88.9% / 77.8% | 6.9% / 7.3% | 55.6% / 55.6% | — |
| LongMemEval temporal-reasoning | 9 | 70.4% / 74.1% | 55.6% / 55.6% | 4.6% / 11.9% | 33.3% / 44.4% | — |
| LongMemEval knowledge-update | 9 | 100.0% / 100.0% | 100.0% / 100.0% | 24.4% / 24.5% | 100.0% / 100.0% | — |
| LongMemEval abstention | 9 | — | — | 27.0% / 27.0% | 100.0% / 100.0% | — |
| 中文跨事件 dev | 8 | 100.0% / 83.3% | 100.0% / 62.5% | 35.9% / 25.0% | 100.0% / 87.5% | 87.5% / 37.5% |
| 中文跨事件 holdout | 4 | 100.0% / 87.5% | 100.0% / 75.0% | 32.4% / 24.5% | 100.0% / 75.0% | 100.0% / 75.0% |
| 中文换说法 dev | 18 | 100.0% / 66.7% | 100.0% / 66.7% | 22.0% / 15.7% | 77.8% / 55.6% | 77.8% / 55.6% |
| 中文换说法 holdout | 4 | 100.0% / 75.0% | 100.0% / 75.0% | 12.8% / 6.5% | 50.0% / 25.0% | 50.0% / 25.0% |

LoCoMo Cat-5 的 Recall@10 和完整证据只统计 2 道有明确回答的题。其余 235 道的诱饵 Recall@10 为 72.3% / 59.6%，完整诱饵为 71.5% / 58.7%。LongMemEval-S dev 过滤了 202 个未来会话，有 6 题受未来 gold 影响。结果保留所有原题，中文私有值泄漏为 0。

### 读写账单

| 基准 | SQLite（MiB） | 扣除嵌入请求的索引秒数 | 上下文总 token | 回答输入→输出 token | 裁判输入→输出 token |
| --- | --- | --- | --- | --- | --- |
| LoCoMo dev | 24.53 / 4.30 | 0.9 / 0.4 | 546,168 / 520,481 | 769,337→17,440 / 743,539→14,895 | 109,022→2,147 / 106,474→2,135 |
| LongMemEval-S dev | 623.20 / 218.04 | 48.5 / 16.9 | 43,735 / 43,656 | 58,646→1,240 / 58,610→1,272 | 8,581→135 / 8,629→137 |
| 中文跨事件 | 57.34 / 11.06 | 1.6 / 0.9 | 5,252 / 5,349 | 7,321→405 / 7,353→359 | 1,706→28 / 1,660→27 |
| 中文换说法 | 23.60 / 4.21 | 1.2 / 0.4 | 12,182 / 12,802 | 15,342→356 / 15,880→278 | 2,397→48 / 2,317→45 |

两侧各处理 134,560 个逻辑写入切片，写 LLM token 均为 0。正式跑分从 70,019 个已缓存向量启动。共享写入嵌入实际调用 605 次、2,670,864 token、765.17 秒。共享查询嵌入实际调用 46 次、2,724 token、1.38 秒。全程 33 分 18 秒。

### 五个代表性失败

| 原题 | 召回与作答 | 归因 |
| --- | --- | --- |
| What fields would Caroline be likely to pursue in her educaton? | 引擎看到 D4:14 对咨询经历的追问，答信息不足 | D1:9 与 D1:11 均未召回 |
| Would Caroline likely have Dr. Seuss books on her bookshelf? | 引擎拿到 D6:9 的经典童书收藏，仍答信息不足 | 开放推断题过度弃答 |
| When did Caroline go to the LGBTQ support group? | D1:3 发生于 5 月 8 日，原话是 yesterday，两侧都答 5 月 8 日 | 相对时间未从会话日期回推一天 |
| Where did Caroline move from 4 years ago? | 引擎只拿到 D3:13 的 home country，漏了 D4:3 的 Sweden，答信息不足 | 多跳证据缺一段。Raw-RAG 只答 home country，裁判误判为正确 |
| What did Caroline realize after her charity race? | Raw-RAG 召回的是 Melanie 的赛事感想，却先给了 Caroline 的结论 | 说话人错配，诱导题弃答失败 |

### 本机重排探针实测

RTX 5060 Laptop GPU 可用显存 8,151 MiB，驱动 580.97。Ollama 0.40.5 的回答、裁判和嵌入模型都完整驻留显存。原生 /api/rerank 和 /v1/rerank 实测均返回 404。Stage 0 使用内核现有排序。 [完整探针](results/gpu-probe.json)

| 模型与后端 | P50 / P95，8 对文段 | 结果 |
| --- | --- | --- |
| Qwen3-Reranker-0.6B · PyTorch 2.11 CUDA 13 · FP16 | 39.76 / 39.97 ms | 峰值分配 1,163 MiB，中英两组均正确排首位 |
| BGE-reranker-v2-m3 INT8 · ONNX CPU | 131.96 / 134.77 ms | 中英两组均正确排首位 |
| BGE INT8 · ONNX WebGPU + CPU 回退 | 182.60 / 188.45 ms | 需要 CPU 回退 |
| BGE INT8 · ONNX DirectML + CPU 回退 | 8,824.60 / 8,893.71 ms | 需要 CPU 回退 |

## Stage 1 Dev 消融

```powershell
& .\bench\local-ollama.ps1 -Ollama '<path-to-ollama.exe>' `
  -Port 11971 -Parallel 6 -Context 8192 -Entrypoint stage1.mjs `
  -BenchArgs @('--workers','6','--locomo-qa-per-category','45')
```

`stage1.mjs` 固定使用 Dev 切分。默认 QA 跑全量。加 `--locomo-qa-per-category 45` 时，仍测五段对话的全部 999 题检索，按固定种子和题 ID 每类抽 45 道做 QA。LongMemEval-S 的 63 题、中文跨事件 8 题、中文换说法 18 题和双语双时间 26 题均参与 QA。

| 组 | 写入与召回 |
| --- | --- |
| A | Stage 0 原文写入和检索 |
| B | A 加去上下文 MemCell、绝对时间和原子检索键 |
| C | B 加 L1 观察、观察检索键和阈值刷新的 L0 画像 |
| D | C 加实体别名、双时间关系和隐式状态闭合 |

四组共用 `qwen2.5:7b` 阅读、`gemma3:4b` 裁判和 `qwen3-embedding:0.6b` 嵌入。读预算为每题 2,000 个 `o200k_base` token。A 使用 Stage 0 阅读格式。B/C/D 在同一预算内加入衍生层，原文证据仍按原事件位置校验。复用 Stage 0 的回答或裁决时校验模型摘要、生成参数和完整提示词，结果记录复用来源。

B/C/D 共享单遍抽取缓存。短历史用常规窗口。任一历史原文超过 120,000 字符时，使用宽窗口，向抽取模型提供每条长助手回复的首尾共约 192 字符、长用户消息的首尾共约 440 字符，每窗保留最多四条原子记忆。L2 索引与阅读仍使用完整原文。统计区分共享首次模型写入、各组物化时的缓存命中和 SQLite 正常关闭后的体积。写入端的 JSON Schema 按 Ollama 本地结构化输出接口提交。[Ollama Structured Outputs](https://docs.ollama.com/capabilities/structured-outputs)

双时间样例独立构建，按对话先后提交写入。`asOf` 控制事实生效时间，`knownAt` 控制可用信息的截止时间。每题保留原文证据和可替换的正确答案表述，验收同时报告裁判通过率和严格命中率。两个晚到报告用来区分事实生效与系统获知。[双语双时间样例](fixtures/bitemporal-updates.json)

Dev 检索诊断带来三处通用修正。JSON Schema 约束来源字段和原子记录形状。独立活动允许并存。三元组的主体和值须可回查，原子记忆在其内容支持该关系时才随关系闭合。日程支持等价的 ISO 时间和原文日期、时刻组合。

首轮 QA 显示，上层候选会挤掉部分多跳原文，阅读器也会采用与问题弱相关的画像和观察。复测保护原文前八位，以问题相关性和实际引文筛选上层条目。阅读器依次收到经引用核验的绝对时间锚点、原文、其余补充记忆。未锚定原子的日期标为陈述时间，状态边标为有效区间。

`conv-26/1` 独立补测沿用同一阅读模型。A 从 `D1:3` 读到 5 月 8 日的会话日期并答 5 月 8 日。B、C、D 从同一原文回查 `[2023-05-07]`，三组均答 5 月 7 日。这一题单独记账，分层 QA 样本由固定哈希选出。

### 最终复测

RTX 5060 Laptop 上完成 1,114 题检索、340 题 QA 和 1,360 个有效裁决。A 的 1,088 道已有 Dev 题提示词逐题匹配 Stage 0；入选 QA 的 314 道复用了逐字匹配的 Stage 0 回答。LoCoMo 的完整证据率来自全量检索，J-Score 和 F1 来自相同的 225 道分层题。以下斜线顺序均为 A / B / C / D。[逐题结果、模型摘要和中间消融](results/stage1-ablation.json)

| Dev 集合 | 检索 / QA | J-Score | 完整证据@10 | Token-F1 | 严格命中 |
| --- | ---: | --- | --- | --- | --- |
| LoCoMo | 999 / 225 | 61.8 / 65.3 / 64.9 / 64.4% | 58.5 / 61.7 / 61.7 / 61.5% | 26.5 / 27.7 / 27.4 / 28.4% | — |
| LongMemEval-S | 63 / 63 | 71.4 / 66.7 / 66.7 / 66.7% | 90.7 / 87.0 / 87.0 / 87.0% | 18.6 / 18.7 / 18.7 / 20.0% | — |
| 中文跨事件 | 8 / 8 | 100 / 100 / 100 / 100% | 100 / 100 / 100 / 100% | 35.9 / 35.6 / 35.9 / 35.9% | 87.5 / 87.5 / 87.5 / 87.5% |
| 中文换说法 | 18 / 18 | 77.8 / 83.3 / 83.3 / 83.3% | 100 / 100 / 100 / 100% | 22.0 / 24.2 / 24.2 / 24.2% | 77.8 / 83.3 / 83.3 / 83.3% |
| 双语双时间 | 26 / 26 | 53.8 / 61.5 / 61.5 / 65.4% | 88.5 / 100 / 100 / 100% | 28.5 / 37.0 / 37.1 / 42.1% | 57.7 / 69.2 / 69.2 / 73.1% |

| 题型 | 检索 / QA | J-Score | 完整证据@10 | Token-F1 |
| --- | ---: | --- | --- | --- |
| LoCoMo Cat-1 Multi-Hop | 142 / 45 | 51.1 / 64.4 / 62.2 / 62.2% | 12.7 / 16.9 / 16.9 / 16.9% | 11.8 / 13.7 / 13.1 / 13.3% |
| LoCoMo Cat-2 Temporal | 156 / 45 | 60.0 / 60.0 / 60.0 / 57.8% | 77.6 / 81.4 / 81.4 / 81.4% | 8.4 / 10.4 / 10.1 / 10.9% |
| LoCoMo Cat-3 Open-Domain | 46 / 45 | 20.0 / 24.4 / 24.4 / 22.2% | 22.7 / 27.3 / 27.3 / 27.3% | 3.2 / 2.8 / 2.9 / 2.8% |
| LoCoMo Cat-4 Single-Hop | 418 / 45 | 82.2 / 84.4 / 84.4 / 84.4% | 70.6 / 73.0 / 73.0 / 72.7% | 26.1 / 26.4 / 25.9 / 25.9% |
| LoCoMo Cat-5 Adversarial | 237 / 45 | 95.6 / 93.3 / 93.3 / 95.6% | 100 / 100 / 100 / 100% | 82.9 / 85.0 / 85.0 / 89.2% |
| LME single-session-user | 9 / 9 | 88.9 / 88.9 / 88.9 / 88.9% | 100 / 100 / 100 / 100% | 25.2 / 32.6 / 32.1 / 32.1% |
| LME single-session-assistant | 9 / 9 | 66.7 / 66.7 / 66.7 / 66.7% | 100 / 100 / 100 / 100% | 29.5 / 24.4 / 24.4 / 24.4% |
| LME single-session-preference | 9 / 9 | 55.6 / 44.4 / 44.4 / 44.4% | 100 / 100 / 100 / 100% | 12.4 / 12.3 / 12.9 / 12.9% |
| LME multi-session | 9 / 9 | 55.6 / 44.4 / 44.4 / 44.4% | 88.9 / 66.7 / 66.7 / 66.7% | 6.9 / 5.2 / 5.2 / 5.2% |
| LME temporal-reasoning | 9 / 9 | 33.3 / 22.2 / 22.2 / 22.2% | 55.6 / 55.6 / 55.6 / 55.6% | 4.6 / 4.2 / 4.2 / 4.2% |
| LME knowledge-update | 9 / 9 | 100 / 100 / 100 / 100% | 100 / 100 / 100 / 100% | 24.4 / 25.4 / 25.4 / 34.5% |
| LME abstention | 9 / 9 | 100 / 100 / 100 / 100% | — | 27.0 / 27.0 / 27.0 / 27.0% |
| 双时间地址 | 7 / 7 | 57.1 / 85.7 / 85.7 / 85.7% | 85.7 / 100 / 100 / 100% | 38.0 / 56.6 / 56.6 / 56.6% |
| 双时间职业 | 6 / 6 | 66.7 / 83.3 / 83.3 / 83.3% | 83.3 / 100 / 100 / 100% | 18.8 / 44.2 / 44.7 / 44.7% |
| 双时间偏好 | 6 / 6 | 66.7 / 50.0 / 50.0 / 66.7% | 100 / 100 / 100 / 100% | 32.1 / 27.1 / 27.1 / 43.9% |
| 双时间日程 | 7 / 7 | 28.6 / 28.6 / 28.6 / 28.6% | 85.7 / 100 / 100 / 100% | 24.4 / 19.7 / 19.7 / 23.7% |

Cat-5 的完整证据率只统计 2 道有答案标注的题。双时间 D 组记录了 7 条闭合，覆盖 12 段历史中的 7 段。双时间日程的严格命中从 5/7 降至 4/7。跨窗口的谓词仍有漂移，例如一段写入被抽成 `schedule:lesson`，另一段被抽成 `scheduledTime`，使本可比较的状态未进入同一槽位。

| 费用 | A | B | C | D |
| --- | ---: | ---: | ---: | ---: |
| 物化时写入 LLM token | 0 | 0 | 0 | 0 |
| 物化时抽取缓存命中 | — | 716/716 | 716/716 | 716/716 |
| QA 上下文 token 总量 | 180,134 | 197,422 | 198,859 | 199,396 |
| QA 上下文 token/题 | 530 | 581 | 585 | 586 |
| 召回 P50 / P95（ms） | 9.10 / 14.97 | 11.04 / 15.80 | 11.44 / 16.33 | 11.80 / 16.83 |
| SQLite 合计（MiB） | 704.10 | 736.16 | 737.95 | 740.66 |

B/C/D 共享的抽取账本记录 722 次请求，输入 2,319,298 token，输出 246,216 token，包含 20 次截断恢复。A 的抽取写入为零。正式复测使用已填充的抽取和嵌入缓存，召回延迟使用预备好的查询向量。整个复测中最长证据上下文为 1,001 token。

LoCoMo 的主要收益来自 MemCell。C 与 D 增加了观察、画像和图谱，但整体 J-Score 低于 B。最终 D 的 Cat-2 完整证据与 F1 高于 A，J-Score 少答对 1 题。LongMemEval-S 读侧调整将 D 从 36/63 提升到 42/63，A 为 45/63。`dd2973ad` 和 `a1cc6108` 各掉了一个多会话金标。`95228167` 完整召回了选购吉他的材料，变更顺序后仍答信息不足。`08f4fc43` 的 A 回答 14 天，参考为 30 或 31 天，裁判给了通过。这些逐题差异可在 JSON 中复核。

### D 组剩余失败样本

| 样本 | 归因 |
| --- | --- |
| `conv-26/2` | 漏掉金标 `D1:12`。替代证据 `D1:14` 给出了 `last year`，阅读器沿用了相对年份，未输出 `2022`。 |
| `zh-address/q0` | `zh-address/1` 已进原文上下文，四组仍弃答。问题中的姓名与说话人标签、第一人称住址没有在阅读时连起来。 |
| `conv-26/12` | 找到 `D3:13` 的 `home country`，漏掉 `D4:3` 的 `Sweden`，两跳证据断在国家名。 |
| `conv-26/45` | 已回查 `D11:1`。`Last night` 缺少当晚的绝对日期，阅读器也未对庆祝日期与生日做时间推断。 |
| `d01c6aa8` | `answer_991d55e5_2` 晚于提问截止点，只有第一段合规金标进入上下文。年龄差计算缺少第二个时间点。 |

## Stage 2 Dev 检索消融

```powershell
$env:STAGE2_CUDA_PYTHON = 'C:\path\to\cuda-env\Scripts\python.exe'
& .\bench\local-ollama.ps1 -Ollama "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe" `
  -Port 11971 -Parallel 6 -Context 8192 -Entrypoint stage2.mjs -BenchArgs @('--workers','6')
```

命令需要 Stage 0 探针的本地 Qwen3-Reranker 权重、CUDA Python 环境和 Stage 1 的缓存。评测校验权重 SHA-256、模型 digest、Ollama 版本与生成参数。Stage 2 入口只接受 Dev。LoCoMo 读取完前五个对象即停止。LongMemEval-S 用 Stage 1 锁定的 63 个 ID 匹配二进制对象头，仅对匹配的记录解码。报告记录每个 Dev 对象的 SHA-256。中文夹具沿用 Stage 1 的 Dev 选择。

| 组 | 运行配置 |
| --- | --- |
| S1 | 复用冻结的 Stage 1 D 组逐题结果、原始耗时和裁判，与当前 Dev 的问题、参考答案及证据 ID 校对 |
| S2-A | 共用修复了时间锚点与说话人绑定的写入索引。启用零模型规划器，在 Stage 1 检索上合并子查询 |
| S2-B | 在 A 的规划结果上，融合五路检索与实体关系 PPR |
| S2-C | 在 B 的候选上运行本机 FP16 Cross-Encoder 和混合证据筛选 |
| S2-D | 在 C 上增加一次定向补检、同会话 ±1 邻域和动态上下文打包 |

五组均限制每题 2,000 个 `o200k_base` token。S1、A、B、C 用 Stage 1 的阅读上下文格式。D 用 SDK 动态打包的文本。主检索指标按前十个原文事件计算，LongMemEval 再映射到发布的会话 ID。送读覆盖率另计，可以包含 D 补入的邻居。LoCoMo 五段对话的 999 道题全部检索，QA 使用 Stage 1 相同的每类 45 题，各组共 340 个相同 QA 实例。阅读和裁判缓存仅在模型 digest、生成参数与完整提示逐字匹配时复用。

检索延迟分列 SDK 调用扣除查询向量与 CE 的耗时、含 CE 的耗时，以及完整调用壁钟时间。S1 使用冻结报告的预备查询向量口径。实际调用量包含输入与输出 token，缓存命中另记。每个历史仅物化一次，四个新增组共享该索引。正式跑分前可传 `--prepare-only` 准备索引，这一阶段的逐 scope 写入账本保存在索引旁并随最终报告引用。配对比较按同题布尔裁决计算双侧精确 McNemar 检验。

### 实测结果

共 1,114 道 Dev 题，每组 340 个有效裁决。下表中文与双时间选用严格命中，其余选用 J-Score，单位均为百分比。Stage 0 与 Raw-RAG 的 LoCoMo 分数已按相同的 225 题重算。双时间的 Stage 0 值来自 Stage 1 A 组，Raw-RAG 没有这组样本。[逐题证据、回答、裁决和账本](results/stage2-ablation.json)

| Dev 集合 | QA | Stage 0 | Raw-RAG | S1 | S2-A | S2-B | S2-C | S2-D |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| LongMemEval-S | 63 | 71.4 | 73.0 | 66.7 | 66.7 | 66.7 | 65.1 | 69.8 |
| LoCoMo | 225 | 61.8 | 52.9 | 64.4 | 64.0 | 62.7 | **68.0** | 62.7 |
| LoCoMo Cat-1 | 45 | 51.1 | 37.8 | 62.2 | 57.8 | 60.0 | **73.3** | 66.7 |
| LoCoMo Cat-2 | 45 | 60.0 | 46.7 | 57.8 | 55.6 | 53.3 | **62.2** | 48.9 |
| 中文跨事件 | 8 | 87.5 | 37.5 | 87.5 | 87.5 | 75.0 | 87.5 | **100.0** |
| 中文换说法 | 18 | 77.8 | 55.6 | 83.3 | 83.3 | **94.4** | **94.4** | 61.1 |
| 双语双时间 | 26 | 57.7 | — | 73.1 | 73.1 | 73.1 | 73.1 | **84.6** |

LongMemEval-S 的 D 组答对 44/63，S1 为 42/63，Stage 0 为 45/63，Raw-RAG 为 46/63。D 对 S1 新答对 6 题、答错原本正确的 4 题，双侧精确 McNemar `p=0.754`。这组结果未达到超过两条基线的目标。中文跨事件五组 J-Score 均为 100%。中文换说法的 C 组有一题通过严格词组检查，被裁判判错，C 的 J-Score 为 88.9%。双时间的 D 组 J-Score 为 76.9%。

LoCoMo 的 C 组在五组中 QA 最好。D 的主检索完整证据率为 67.1%，加入邻域和候补后，进入阅读上下文的完整证据率达到 78.0%，S1 为 61.5%。D 的 Cat-1、Cat-2 送读完整证据率分别为 34.5% 和 91.7%，S1 为 16.9% 和 81.4%。在更多金标进入上下文的同时，D 的总体 QA 较 C 下降 5.3 个百分点。D 的 1,114 道题中有 544 道触发二跳，均在规定轮数与时限内返回。

| 成本与延迟 | S1 | S2-A | S2-B | S2-C | S2-D |
| --- | ---: | ---: | ---: | ---: | ---: |
| 纯检索 P50/P95（ms） | 11.80/16.83 | 14.07/168.81 | 17.61/26.37 | 17.43/25.62 | 37.30/61.59 |
| 含 CE 的 P50/P95（ms） | 11.80/16.83 | 14.07/168.81 | 17.61/26.37 | 342.75/412.06 | 377.26/462.25 |
| CE 耗时 P50/P95（ms） | — | — | — | 325.15/385.38 | 341.51/408.72 |
| QA 上下文 token/题 | 586 | 586 | 608 | 575 | 1,810 |
| QA 上下文 token 合计 | 199,396 | 199,235 | 206,812 | 195,570 | 615,559 |
| 实际回答输入→输出 token | 22,896→540 | 117,293→2,363 | 283,255→5,863 | 271,079→6,146 | 734,982→5,365 |
| 实际裁判输入→输出 token | 1,872→32 | 14,178→278 | 19,122→327 | 22,967→398 | 25,856→467 |
| CE 实际输入 token | 0 | 0 | 0 | 5,683,986 | 5,804,182 |

同一题固定按 A/B/C/D 运行，每个 scope 的 A 先付 SDK 冷启动索引开销，延迟包含这个顺序效应。S1 的实际 token 账单为历史冻结值，本次复用 S1 行新增模型 token 为 0。91 个索引共 776,581,120 字节。正式准备阶段命中 716/716 个 Stage 1 抽取窗口，新增抽取 LLM 输入、输出均为 0。重算 2,072 条变更向量消耗 29,809 个写嵌入 token，加上双时间预检提前生成的两条向量，本轮共新增 29,833 个写嵌入 token。

两组 GPU 精排合计 2,613 次请求、105,933 对文段、11,488,168 个输入 token。运行中观测到 PyTorch 峰值分配 1,207.66 MiB。Ollama 的嵌入、阅读、裁判在各自阶段完整驻留显存，分别为 1,275,078,901、6,023,366,573、3,429,241,977 字节。服务只在对应阶段运行。

首次检索在最后的时序排序改变 BPE 边界时触发了预算断言。修复只在排序后超限时生效。续跑前比对完整源文件清单，只有 `context-window.mjs` 有变化，并重新计数 1,082 题的 5,410 个已落盘上下文。续跑中两次修剪前后分别为 2,002→2,000、2,001→1,999 token。3,091 对续跑 CE 文段与此前落盘的 102,842 对合计得到正式用量，首次失败题未落盘的调用开销单列为未知。结果文件的 `recovery` 保留校验清单与历史源摘要。事后按实际送读证据校正了七个失败标签，同时验证冻结的 S1 行与全部数值指标一致。

### D 组五个剩余失败

| Dev 样本 | 送读证据与错误 |
| --- | --- |
| LoCoMo `conv-26/12` | 找到 D3:13 的 “home country”，执行二跳后仍漏掉给出 Sweden 的 D4:3。 |
| LoCoMo `conv-26/10` | 6 月 9 日的 D3:11 明说 “last week”，阅读器仍弃答，缺少来源日期与相对时间的联合核对。 |
| 中文换说法 `dev/5` | C 和 D 都送读了应聘前吃姜糖的 p4。C 用 617 token 答对，D 用 1,978 token 后答信息不足。 |
| LongMemEval `dd2973ad` | 两个金标会话只送达含预约时间的一段，漏掉另一段，无法还原前一天的就寝时间。 |
| LoCoMo `conv-26/153` | D2:3 是 Melanie 对自我照顾的感想，模型却用它回答 Caroline 的问题，错误接受了题目的前提。 |

## Stage 3 · LongMemEval-S 公榜口径

在本机项目根目录打开 PowerShell。设置密钥后，以下命令使用 GPT-5-mini 作答，调用官方 GPT-4o 裁判并打印最终准确率。若要改用 GPT-4o 作答，把 `-Reader` 的值改为 `gpt-4o`。阅读和裁判均计入 OpenAI API 用量。

```powershell
$env:OPENAI_API_KEY = '填入你的密钥'
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage3-public.ps1 -Reader gpt-5-mini
```

命令校验 Stage 3 冻结记录，在 LongMemEval-S 全部 500 题上使用上游完整会话历史（`--no-future-cutoff`）。写入、嵌入和精排沿用本机模型。API 阅读器接收打包后的证据，官方裁判使用 `gpt-4o-2024-08-06`。逐题严格对齐 500 个 ID 和回答后，输出整体准确率、六类任务等权平均准确率、各任务准确率和弃答题准确率。[官方逐题裁判](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/evaluate_qa.py) · [官方汇总脚本](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/print_qa_metrics.py)

首次评分自动建立独立 Python 环境，下载并校验上述两个固定版本的脚本。中断后重跑同一命令可复用已完成的回答和已落盘的逐题裁决。成绩保存在 `bench/results/stage3-public-<reader>-scores.json`，原始回答保存在同目录 `stage3-public-<reader>.jsonl`，官方逐题标签位于同名文件的 `.eval-results-gpt-4o` 后缀文件。

## Stage 3 本地复现

在项目根目录用 PowerShell 运行。Dev 的 999 道 LoCoMo 检索题和 225 道分层 QA 沿用 Stage 2 的题号，另有 LongMemEval-S 63 题、中文跨事件 8 题、中文换说法 18 题、双语双时间 26 题。S2-C/D 复用已保存的逐题裁决。A 使用精排门控，B 增加有来源的反思，C 加入拒答阈值和高置信误弃答复核。三组共享一次检索，每组分别执行阅读与评分。所有组按 2,000 个 `o200k_base` token 核算最终送读文本。

```powershell
npm.cmd test
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage3-local.ps1 -Mode dev
node .\bench\long-horizon.mjs  # 当前版本只写入 results/v1-long-horizon.json，保留 Stage 3 冻结文件
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage3-local.ps1 -Mode freeze
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage3-local.ps1 -Mode dev-upstream
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage3-local.ps1 -Mode holdout
```

已有冻结记录的工作区会关闭 Dev 调参入口。复现整条流程应在只含 Stage 2 输入和模型缓存的新副本中运行。首次打开 Holdout 会记录源哈希和配置。意外中断后可用相同命令续跑，已完成的成绩文件会阻止重复开考。命令仅启动本轮需要的本地服务。

LoCoMo 两个切分都用同一哈希规则在各题型内选取最多 45 道 QA。LongMemEval-S 先排除冻结的 63 个 Dev ID，再用种子 `stage3-locked-longmemeval-s-v1` 按七类各选最多 20 题。若某层不足，报告列出可用数和缺额。两种方法使用相同问题、可见原文、阅读模型、裁判和最高 token 预算。Raw-RAG 沿用 Stage 0 的 BM25 + 向量融合。默认口径限制会话日期；`dev-upstream` 保留完整历史，日期计算继续使用原始提问时间。本地 63 题成绩和公开 500 题官方裁判成绩单独报告。

`gate.precision` 为系统要求拒答的样本中真实无答案的比例，`gate.falseAbstentionRate` 为所有有答案题中被门控拒答的比例。最终回答另按阅读提示指定的中英文拒答表达统计。成本表中的实际模型 token 按缓存未命中的请求计费，平均上下文 token 按所有入选 QA 计数。纯检索排除查询嵌入和 GPU 精排，含 CE 的延迟单列。长程压测单独计量 SQLite 重开后的冷查询和热查询。

Dev 初版在 340 个分层 QA 上，将平均阅读上下文从 S2-D 的 1,810 token 减至 474 token。LoCoMo 总体 68.0%，Cat-2 为 68.9%，LongMemEval-S 为 71.4%，中文跨事件严格命中 4/8。检查失败题后，第二版对独立子查询分别打分，增补跨会话候选，并用组合精排验证相邻轮次。说话人核验按分句区分动作当事人、转述者和回应者。全局阈值只根据 Dev 决定，同时衡量强制拒答及对已有拒答再读一次的收益和误伤。

历史 LongMemEval-S Raw-RAG 基线为 46/63。本机首轮重放时，63 个阅读输入均与 Stage 0 逐字相同，54 个回答逐字相同，61 个裁决相同，新一轮为 44/63。最终 Dev 报告同时保留历史基线和本次对照，可分别核查配对显著性。
SDK 中可用 `engine.recall(query, {retrievalStage: 'S3-C', budgetTokens: 2000})` 取得上下文、反思和拒答分项。配置精排器并传入 token 预算时，默认入口也走 S3-C。`engine.reflect(query, {referenceTime, principal})` 使用确定性反思，配置 `reflector` 后可传 `reflectionMode: 'assisted'`。MCP 对应工具为 `memory_reflect`。长历史可在写入时传 `rolling: {windowTurns: 64}`，已有历史可调用 `engine.foldHistory({windowTurns: 64})`。
### 冻结版 Dev 成绩

冻结 SHA-256 为 `17d21582a0af6c8a3245d1049b154fde1aea882251f81001345271c60f43c103`。110/110 项测试通过，源码行覆盖率 98.35%。[冻结清单](results/stage3-freeze.json) · [Dev 逐题成绩、三轮开发记录和校准曲线](results/stage3-dev-ablation.json)

下表列出准确率百分比。中文和双语双时间采用严格命中，其余采用同口径模型裁判。所有方法的 LoCoMo 检索样本为 999 题，QA 每类 45 题。

| Dev 数据集 | QA | S2-C | S2-D | S3-A | S3-B | S3-C |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| LoCoMo | 225 | 68.0 | 62.7 | 65.3 | 72.0 | **72.9** |
| Cat-1 多跳 | 45 | 73.3 | 66.7 | 68.9 | 77.8 | **77.8** |
| Cat-2 时间 | 45 | 62.2 | 48.9 | 51.1 | 71.1 | **71.1** |
| Cat-3 开放推断 | 45 | 31.1 | 28.9 | 33.3 | 44.4 | 42.2 |
| Cat-4 单跳 | 45 | 86.7 | 80.0 | 86.7 | 93.3 | 91.1 |
| Cat-5 对抗 | 45 | 86.7 | 88.9 | 86.7 | 73.3 | 82.2 |
| LongMemEval-S | 63 | 65.1 | 69.8 | 66.7 | 76.2 | **76.2** |
| 中文跨事件 | 8 | 87.5 | 100.0 | 100.0 | 100.0 | **100.0** |
| 中文换说法 | 18 | 94.4 | 61.1 | 83.3 | 83.3 | 83.3 |
| 双语双时间 | 26 | 73.1 | 84.6 | 84.6 | 92.3 | **92.3** |

LongMemEval-S 的 48/63 超过 Stage 0 的 45/63 和历史 Raw-RAG 的 46/63。双侧精确 McNemar 检验的 `p` 分别为 0.549、0.754。对 S2-C 的比较为 8 题转对、1 题转错，`p=0.039`。中文换说法比 S2-C 少答对两题。LoCoMo 完整送读率为 70.6%，S2-C 为 67.5%，S2-D 为 78.0%。平均 QA 上下文从 S2-D 的 1,810.5 降至 531.9 token，下降 70.6%。

冻结配置启用按需辅助反思。Dev 有 115 题调用本地模型，113 题采用带引用的补充推论，输入 84,980 token，输出 4,824 token。相同检索结果下，LoCoMo 和 LongMemEval-S 的辅助反思各净增 2 个正确回答。拒答校准选择了主体分差 0.60、竞争主体支持度 0.85。单凭低分强制拒答的阈值取 0，二次阅读阈值取 1。最终门控在 340 题中强制拒答 17 次，其中 13 次为真实无答案，精确率 76.5%，有答案题误拒率 4/286（1.4%）。按最终回答中的拒答表达计，精确率为 44.4%，误拒率为 19.2%；S2-D 分别为 35.0%、31.1%。

逐题复查中，`conv-26/153` 的说话人错配被正确拒绝。`dev/5` 已答出姜糖，同时夹带了无关内容。`conv-26/10` 有来源可回查的时间区间，阅读器仍答成 6 月 9 日的陈述日期。`conv-26/23` 仍然拒答。

### 长程压测

32 个目标分别埋于第 3 至 158 轮。每档重开 SQLite，单列冷查询，再运行 96 次热查询。计时包含规划、稀疏预过滤、检索和打包。此项不调用嵌入模型、Cross-Encoder 或阅读器。L1 数量为当前活动折叠节点，历史折叠记录与原始 L2 另行保留。[数据及逐针点排名](results/stage3-long-horizon.json)

| 实测 token / 轮数 | 早期 Recall@5 | 热 P50 / P95 (ms) | 冷首查 (ms) | 进程峰值 RSS (MiB) | SQLite (MiB) | 活动 L1 / L2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 / 2,000 | 29/32 | 1.30 / 2.52 | 41.43 | 171.96 | 1.40 | 5 / 2,000 |
| 50,000 / 5,000 | 32/32 | 2.97 / 5.30 | 123.26 | 283.46 | 6.25 | 4 / 5,000 |
| 101,000 / 10,000 | 31/32 | 3.15 / 5.70 | 249.75 | 319.34 | 12.72 | 4 / 10,000 |

### LongMemEval-S 同题的时间口径

| Dev 63 题 | S3-C 裁判准确率 | Raw-RAG 本轮裁判准确率 | S3-C 完整送读率 | Raw-RAG 完整送读率 |
| --- | ---: | ---: | ---: | ---: |
| 截止提问时间 | 48/63（76.2%） | 44/63（69.8%） | 47/54（87.0%） | 48/54（88.9%） |
| 上游完整历史 | 49/63（77.8%） | 45/63（71.4%） | 50/54（92.6%） | 51/54（94.4%） |

第二行恢复了 202 个未来会话，6 道题的未来金标重新可见。提问日期、题号、模型和裁判与第一行相同。正式公榜使用上文命令对 500 题运行官方裁判。[无截断逐题结果](results/stage3-dev-no-future-cutoff.json)
校准后的二次阅读在最终 Dev 运行中触发 0 次。B 到 C 的变化来自强制拒答：修正 4 个原先错误的回答，同时损失 2 个原先正确的回答。对照样本也暴露了本地裁判噪声；例如 `conv-26/10` 的 A、C 都采用了发言日期，评分却分别为对和错。

### 继续本机已开启的 Stage 3 Holdout

在项目根目录的宿主机 PowerShell 执行下列命令。它使用已校验的 Ollama 0.40.5、现有模型和抽取缓存，校验冻结摘要，沿用原先的开考时间和配置。评测结束后合并中断前后的写入成本，核验成绩，将表格和五个失败样本写入本页，并检查两个临时服务端口。已生成完整成绩时，只执行验收与报告步骤。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\.cache\bench\stage3\resume-locked.ps1
```

<!-- stage3-holdout:start -->
### 锁定 Holdout 终考

冻结源码 SHA-256 为 `17d21582a0af6c8a3245d1049b154fde1aea882251f81001345271c60f43c103`。1,135 道题完成检索，两种方法均在相同的 373 道题上完成 QA。各层均达到预设配额。[逐题成绩与成本账本](results/stage3-locked-holdout.json) · [冻结清单](results/stage3-freeze.json)

LoCoMo 检索覆盖后五段对话的 987 题，每类 QA 上限 45 题。LongMemEval-S 从排除 63 道 Dev 题后的 437 题中按种子分层抽取，每类上限 20 题。中文两组各留出 4 题。中文 QA 按严格命中，其余按固定本地裁判。完整证据分别统计前十检索结果和实际送给阅读器的上下文，分母为该行有金标来源的检索题数。

| 数据集或题型 | 检索 | QA | S3-C 正确 | Raw-RAG 正确 | S3-C 完整检索 / 送达 | Raw-RAG 完整检索 / 送达 |
| --- | --- | --- | --- | --- | --- | --- |
| LoCoMo | 987 | 225 | 149/225（66.2%） | 112/225（49.8%） | 505/776（65.1%） / 533/776（68.7%） | 304/776（39.2%） / 304/776（39.2%） |
| ↳ Cat-1 Multi-Hop | 140 | 45 | 34/45（75.6%） | 21/45（46.7%） | 27/140（19.3%） / 30/140（21.4%） | 8/140（5.7%） / 8/140（5.7%） |
| ↳ Cat-2 Temporal | 165 | 45 | 19/45（42.2%） | 13/45（28.9%） | 123/165（74.5%） / 126/165（76.4%） | 77/165（46.7%） / 77/165（46.7%） |
| ↳ Cat-3 Open-Domain | 50 | 45 | 21/45（46.7%） | 10/45（22.2%） | 15/48（31.3%） / 15/48（31.3%） | 7/48（14.6%） / 7/48（14.6%） |
| ↳ Cat-4 Single-Hop | 423 | 45 | 41/45（91.1%） | 24/45（53.3%） | 340/423（80.4%） / 362/423（85.6%） | 212/423（50.1%） / 212/423（50.1%） |
| ↳ Cat-5 Adversarial/Abstention | 209 | 45 | 34/45（75.6%） | 44/45（97.8%） | — / — | — / — |
| LongMemEval-S | 140 | 140 | 98/140（70.0%） | 97/140（69.3%） | 100/120（83.3%） / 100/120（83.3%） | 106/120（88.3%） / 106/120（88.3%） |
| 中文跨事件 | 4 | 4 | 4/4（100.0%） | 3/4（75.0%） | 4/4（100.0%） / 4/4（100.0%） | 3/4（75.0%） / 3/4（75.0%） |
| 中文换说法 | 4 | 4 | 2/4（50.0%） | 1/4（25.0%） | 4/4（100.0%） / 4/4（100.0%） | 3/4（75.0%） / 3/4（75.0%） |

| 拒答口径 | 正确拒答 | 误拒 | 拒答精确率 | 有答案题误拒率 |
| --- | --- | --- | --- | --- |
| S3-C 门控 | 11 | 10 | 11/21（52.4%） | 10/308（3.2%） |
| S3-C 最终答案 | 48 | 66 | 48/114（42.1%） | 66/308（21.4%） |
| Raw-RAG 最终答案 | 59 | 131 | 59/190（31.1%） | 131/308（42.5%） |

两列模型 token 按“输入 / 输出”统计本次缓存未命中的实际请求。上下文按全部入选 QA 计数，包含门控直接拒答的题。索引写入秒数来自各个会话库的构建记录，不含共享抽取预热；SQLite 体积按各库关闭时汇总。

| 方法 | QA 上下文 token | 平均 token/题 | 回答 token | 裁判 token | 写入嵌入逻辑条数 | 索引写入秒 | SQLite MiB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S3-C | 225,841 | 605.47 | 318,391 / 7,222 | 44,962 / 805 | 286,579 | 3694.04 | 1520.25 |
| Raw-RAG | 218,302 | 585.26 | 302,840 / 6,249 | 38,281 / 692 | 281,537 | 75.91 | 502.80 |

S3-C 跨中断的已完成写入抽取共 610 次，输入 2,252,658、输出 226,260 token。首次运行完成 610 次，恢复预热完成 0 次，其余来自索引物化。首次中断时 572/1,173 个顶层窗口已入缓存。另有 12 次未完成请求，提交 48,938 个输入 token，确认至少生成 1,553 个输出 token。Raw-RAG 的写入抽取 LLM token 为 0。

两种方法共享嵌入缓存。写入 / 查询实际嵌入输入 token 分别为 3,462,181 / 86,404。精排处理 3,549 次请求、80,626 对候选、9,066,013 个输入 token。辅助反思另计 179 次模型调用，输入 132,541、输出 7,896 token，176 道 QA 采用补充推论。

延迟按全部检索题统计 P50 / P95，单位 ms。S3-C 纯检索扣除查询嵌入和 CE 耗时，保留确定性反思；壁钟列加回嵌入，并包含触发题的辅助反思耗时。Raw-RAG 从已有查询向量开始计时。各列都不计最终回答和裁判。

| 方法 | 纯检索 | 含 CE | 仅 CE | 检索与反思壁钟 |
| --- | --- | --- | --- | --- |
| S3-C | 33.50 / 211.01 | 571.52 / 948.28 | 509.13 / 880.20 | 617.26 / 4273.35 |
| Raw-RAG | 1.33 / 3.82 | — | — | — |

下列五例按报告的失败类型选取。金标覆盖说明证据是否送达，答案和参考答案保留各自原文节选。

| 样本 | 问题 | 参考 | 实际回答 | 归因 |
| --- | --- | --- | --- | --- |
| LoCoMo / conv-47/8 | In which state is the shelter from which James adopted the puppy? | Connecticut. | Not enough information。 | 已送达完整标注来源，阅读答案未通过；送达金标 1/1 |
| LoCoMo / conv-44/11 | When did Audrey's positive reinforcement training course for dogs take place? | June, 2023 | Audrey's positive reinforcement training course for dogs took place in May 2023. | 时间或状态更新判读出错；送达金标 1/1 |
| LoCoMo / conv-44/9 | Did Andrew have a pet dog during March 2023? | No | Not enough information。 | 未召回标注来源；送达金标 0/1 |
| LoCoMo / conv-44/21 | Which meat does Audrey prefer eating more than others? | chicken | Not enough information。 | 送读证据缺少部分标注来源；送达金标 1/2 |
| LoCoMo / conv-44/124 | Which specific type of bird mesmerizes Audrey? | Not enough information. | Eagles mesmerize Audrey. | 无答案题未通过拒答判定；送达金标 0/0 |
<!-- stage3-holdout:end -->

<!-- stage4-procedural:start -->
## Stage 4 程序性记忆与局部修复

两个自建数据集各含三个领域，每个领域有两个长期并存的版本、五条成功或失败轨迹、两条基础规则和一次分支内规则替换。Dev 覆盖发票分页、滚动部署、数据库快照。锁定 Holdout 覆盖委托审批、中文排字、仪器 SDK。每个领域使用独立实体、版本名和配置值。数据文件 SHA-256 校验在运行前完成。[逐题输入、候选、实际动作与账本](results/stage4-procedural.json)

每个领域按固定顺序回放 8 次任务。五次新版直接任务都检查是否重犯已记录的失败，包括尚未修复的窗口和未修改分支。规则更新与修复之间单独发起一次请求，随后检查直接依赖、传递依赖、旧版和未修改的分支。执行全部且仅执行所需的配置项才计成功。陈旧误用与重复犯错只统计执行了相应错误动作的请求。拒答不计成功，也不计误用，执行动作列同时给出覆盖数。

三个记忆组同时收到相同的两条初始规则、五条轨迹、反馈及分支修订。No-Memory 只看到当前任务与环境。Similarity-Only RAG 索引全部规则备忘和轨迹。Naive Overwrite 保留每个任务主题最后写入的规则或轨迹，修订的规则会覆盖同主题程序。两者按查询词覆盖率排序，本地模型模式再与向量余弦相似度取最大值。Ours 用相同的相关度基础分，调用引擎的轨迹摄入、反馈、分支、检索、失效和修复接口。确定性读取执行第一候选的步骤。

### 确定性 Dev

| 方法 | 新版成功 | 旧版非回归 | 陈旧步骤误用 ↓ | 重试重复犯错 ↓ | 执行动作 | 修复 token | 节省 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| No-Memory | 0/15 (0.0%) | 0/6 (0.0%) | 0/9 (0.0%) | 0/15 (0.0%) | 0/24 | 0 | — |
| Similarity-Only RAG | 5/15 (33.3%) | 0/6 (0.0%) | 6/9 (66.7%) | 7/15 (46.7%) | 24/24 | 0 | — |
| Naive Overwrite | 7/15 (46.7%) | 0/6 (0.0%) | 4/9 (44.4%) | 0/15 (0.0%) | 24/24 | 0 | — |
| Ours | 11/15 (73.3%) | 6/6 (100.0%) | 0/9 (0.0%) | 3/15 (20.0%) | 24/24 | 0 | — |

### 确定性 Locked Holdout

| 方法 | 新版成功 | 旧版非回归 | 陈旧步骤误用 ↓ | 重试重复犯错 ↓ | 执行动作 | 修复 token | 节省 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| No-Memory | 0/15 (0.0%) | 0/6 (0.0%) | 0/9 (0.0%) | 0/15 (0.0%) | 0/24 | 0 | — |
| Similarity-Only RAG | 5/15 (33.3%) | 0/6 (0.0%) | 6/9 (66.7%) | 7/15 (46.7%) | 24/24 | 0 | — |
| Naive Overwrite | 7/15 (46.7%) | 0/6 (0.0%) | 5/9 (55.6%) | 0/15 (0.0%) | 24/24 | 0 | — |
| Ours | 12/15 (80.0%) | 6/6 (100.0%) | 0/9 (0.0%) | 3/15 (20.0%) | 24/24 | 0 | — |

确定性读者机械执行首选候选，四组采用相同规则。即使候选记录了失败或被标为警示，读者仍会执行其步骤。这让重复犯错率直接反映排序，也可能高估真实操作者误用警示的概率。确定性流程的模型 token 为 0。零成本全量重建的节省比例没有定义。三个基线没有修复操作，表中不为这些方法计算节省比例。

### 本地 Ollama Locked Holdout

| 方法 | 新版成功 | 旧版非回归 | 陈旧步骤误用 ↓ | 重试重复犯错 ↓ | 执行动作 | 修复 token | 节省 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| No-Memory | 0/15 (0.0%) | 0/6 (0.0%) | 0/9 (0.0%) | 0/15 (0.0%) | 0/24 | 0 | — |
| Similarity-Only RAG | 3/15 (20.0%) | 3/6 (50.0%) | 3/9 (33.3%) | 0/15 (0.0%) | 14/24 | 0 | — |
| Naive Overwrite | 1/15 (6.7%) | 0/6 (0.0%) | 3/9 (33.3%) | 0/15 (0.0%) | 4/24 | 0 | — |
| Ours | 2/15 (13.3%) | 4/6 (66.7%) | 0/9 (0.0%) | 1/15 (6.7%) | 9/24 | 1403 | 57.9% |

真实模型使用 qwen3-embedding:0.6b 为引擎和相似度基线生成向量。四组使用同一个 qwen2.5:7b 阅读器，可选一个候选并执行全部步骤，也可提交独立方案或弃答。输入只有任务、环境和最多两条匿名编号的候选，没有参考答案。修复提示只提交陈旧程序及变化的直接依赖。全量对照实际重放相同的变化请求，并用同一模型和提示复审剩余的健康程序。全量对照用于测量成本，答题沿用各方法自己的结果。

| 模型用途 | 调用 | 实际输入 token | 实际输出 token |
| --- | ---: | ---: | ---: |
| embedding | 21 | 1062 | 0 |
| repair | 6 | 1088 | 315 |
| full-rebuild | 15 | 2552 | 780 |
| selection | 96 | 21923 | 1278 |

本地运行修复 6 条程序，跳过 9 条健康程序，未修改分支检出 0 条陈旧程序。修复与全量复审分别使用 1403 和 3332 个输入加输出 token。全量复审在原有程序上调用模型逐条重建，没有重新摄入历史日志。逐题报告保存候选、模型输出和实际执行的配置项。

确定性 Holdout 中，JuniperDesk 的 `updated-direct` 要求 `review_lane=steward_BR`，实际执行了 `proof=folio_VJ, review_lane=steward_BR`。

本地模型 Holdout 中，JuniperDesk 的 `retry` 要求 `review_lane=witness_ZH`，实际弃答。

这些结果衡量合成工作流中的策略选择与结构化动作匹配。三个 Holdout 领域都沿用预注册的事件顺序，独立领域数较少。各步骤没有连接外部业务系统。模型 token 使用 Ollama 原生计数，温度为 0，固定种子为 413，模型摘要随结果保存。

在仓库根目录复现确定性评测和本地模型评测。宿主 PowerShell 中的第二条命令使用独占回环端口，结束时关闭本次服务及其子进程。

```powershell
node bench/procedural-bench.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/local-ollama.ps1 -Ollama ./.cache/bench/stage3/runtime-ollama-v0.40.5/ollama.exe -Port 11975 -Parallel 1 -Context 4096 -Entrypoint procedural-bench.mjs -BenchArgs --live
```

<!-- stage4-procedural:end -->

### Locked Holdout 结果解读

确定性 Ours 在 15 次新版任务中完成 12 次，6 次旧版请求全部正确。三个领域在规则更新后分别失效两条程序，未修改的分支均保持有效。三个修复空窗中，机械读者都执行了首位候选中的失败步骤，因此重复犯错率仍为 3/15。

本地模型运行中，Ours 给出的两个候选覆盖 15/15 次新版任务的正确配置，13/15 次把它排在首位。阅读器最终只完成 2/15 次，低于 Similarity-Only RAG 的 3/15 次。11 次弃答，另有 2 次选择了额外执行审计步骤的程序。此次实测支持局部修复节省模型成本和减少陈旧步骤误用，但没有显示新版端到端成功率超过相似度基线。

## Stage 6 本地消融与公开轨

在仓库根目录运行以下命令。第一条使用本机 Ollama、冻结向量和 CUDA 重排器，产生四组同预算结果。第二条离线核对数据、向量缓存和官方裁判脚本，用本机固定回包跑通两条公开轨。

```powershell
node bench/stage6-local.mjs --full-dev
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage6-public.ps1 -Track all -Preflight
```

默认运行完整 Dev 的 314 题，包括 LoCoMo 225 题、LongMemEval-S 63 题和双时间更新 26 题。`--sample-dev` 运行固定的 37 题冒烟子集，结果写入 `.cache/bench/stage6-local/dev-sample-ablation.json`。完整报告保存题目 ID、逐题上下文、来源偏移、读者回答、裁判输出和调用账本。[本地消融报告](results/stage6-local-ablation.json)

四组使用相同的 2,000 token 上限，阅读器为 `qwen2.5:7b`，裁判为 `gemma3:4b`。258 道题有来源标注。完整金标按数据集原有粒度计分，精确轮次要求每条有答案标注的原始轮次都至少送达一段。

| 方案 | 答对 / 314 | 完整 L2 金标 / 258 | 精确轮次全部送达 / 258 | 平均上下文 token | 平均检索 ms |
|---|---:|---:|---:|---:|---:|
| Fast-V1 | 199 | 182 | 175 | 1,831 | 45.5 |
| Fast-V2 | 212 | 167 | 162 | 1,820 | 55.3 |
| Fast-V2 + GPU | 224 | 181 | 176 | 1,820 | 436.1 |
| Hyper | 228 | 167 | 153 | 1,828 | 459.0 |

本次 Hyper 生成 19,044 条观察。默认助手窗口为 64 token，长回复较多的 LongMemEval-S 语料上完整观察输入缩减 3.120 倍。三个数据集合计从 8,261,014 降至 2,755,477 token，缩减 2.998 倍。此对照统计缓存前的消息正文和有效 JSON schema，采用 o200k_base 计数。逐次运行的模型计费口径见报告的 `summary.Hyper.observer`。

同一批 80 份语料另做了 `assistantTokens: 48` 的离线输入计数，完整输入为 2,535,449 token，缩减 3.258 倍。该配置仅测输入长度，表内的 QA 和延迟均来自默认 64 token 配置。[配对计数实现](stage6-observer-input-comparison.mjs)

宿主设置好 `OPENAI_API_KEY` 后，以下命令会产生实际费用，并在两条轨道上分别运行两个读者。默认 8 并发。Fast-V2 使用 4,000 token，Hyper 使用 8,000 token。可用 `-BudgetTokens` 覆盖预算，或用 `-Track fast-v2`、`-Track hyper` 单独运行。重复同一命令会复用已保存的上下文和模型回包。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\bench\stage6-public.ps1 -Track all -Readers gpt-4o,gpt-5-mini -GpuRerank
```

脚本使用 Stage 5 的只读原文向量库。原文向量缺失时会报错，新查询向量单独记账。输出位于 `bench/results/stage6-public-<track>-<reader>-scores.json`，费用按报告中列出的每百万 token 单价估算。用 `-PricesJson` 可以指定宿主实际使用的单价。[公开轨驱动](stage6-public-showdown.mjs)


### Stage 6 官方 500 题 LongMemEval-S 终极实测结果

在完全未修改的官方 `xiaowu0162/LongMemEval` 评测脚本（`evaluate_qa.py` + `print_qa_metrics.py`，官方 `gpt-4o-2024-08-06` 裁判）与统一的通用对话阅读器提示词下，100% 复用 Stage 5 冻结的 784,110 条 `text-embedding-3-small` 向量，实测结果如下：

| 赛道 | 写入 LLM | 阅读器 | 上下文预算 | Overall (500 题) | Macro | Abstention (30) | 结果文件 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| Stage 5 `Fast-V1`（标准对话轨） | 0 | `gpt-4o` | 2,000 | 400/500 (80.00%) | 81.08% | 25/30 (83.3%) | [stage5-public-standard-gpt-4o-scores.json](results/stage5-public-standard-gpt-4o-scores.json) |
| Stage 5 `Fast-V1`（标准对话轨） | 0 | `gpt-5-mini` (`low`) | 2,000 | 436/500 (87.20%) | 90.03% | 28/30 (93.3%) | [stage5-public-standard-gpt-5-mini-scores.json](results/stage5-public-standard-gpt-5-mini-scores.json) |
| Stage 6 `Fast-V2 + GPU` | 0 | `gpt-4o` | 4,000 | **409/500 (81.80%)** | **82.53%** | 25/30 (83.3%) | [stage6-public-fast-v2-gpt-4o-scores.json](results/stage6-public-fast-v2-gpt-4o-scores.json) |
| Stage 6 `Fast-V2 + GPU` | 0 | `gpt-5-mini` (`low`) | 4,000 | **450/500 (90.00%)** | **92.12%** | 26/30 (86.7%) | [stage6-public-fast-v2-gpt-5-mini-scores.json](results/stage6-public-fast-v2-gpt-5-mini-scores.json) |
| Stage 6 `Hyper + GPU` (8K) | `gpt-4o-mini` (\$5.53) | `gpt-4o` | 8,000 | **425/500 (85.00%)** | **87.02%** | 24/30 (80.0%) | [stage6-public-hyper-gpt-4o-scores.json](results/stage6-public-hyper-gpt-4o-scores.json) |
| Stage 6 `Hyper + GPU` (8K) | `gpt-4o-mini` (\$5.53) | `gpt-5-mini` (`low`) | 8,000 | 447/500 (89.40%) | 90.65% | 25/30 (83.3%) | [stage6-public-hyper-gpt-5-mini-scores.json](results/stage6-public-hyper-gpt-5-mini-scores.json) |
| Stage 6 `Hyper Full-L1 + GPU` | `gpt-4o-mini` (复用缓存) | `gpt-5-mini` (`medium`) | 22,500 | **467/500 (93.40%)** | **94.36%** | **27/30 (90.0%)** | [stage6-public-hyper-full-gpt-5-mini-medium-scores.json](results/stage6-public-hyper-full-gpt-5-mini-medium-scores.json) |
| Stage 6 `Hyper Full-L1 + GPU` | `gpt-4o-mini` (复用缓存) | `gpt-5-mini` (`high`) | 22,500 | 466/500 (93.20%) | **94.40%** | **27/30 (90.0%)** | [stage6-public-hyper-full-gpt-5-mini-high-scores.json](results/stage6-public-hyper-full-gpt-5-mini-high-scores.json) |

> 说明：Stage 5 最初的严格抽取轨（锁死 `max_tokens: 64` + 严苛拒答提示词，导致 `single-session-preference` 推荐题大量拒答）结果同步完整保留在 [stage5-public-gpt-4o-scores.json](results/stage5-public-gpt-4o-scores.json)（73.2%）、[stage5-public-gpt-4o-mini-scores.json](results/stage5-public-gpt-4o-mini-scores.json)（65.2%）与 [stage5-public-gpt-5-mini-scores.json](results/stage5-public-gpt-5-mini-scores.json)（54.0%），供透明对照。Stage 6 `Hyper Full-L1` 在 `hyper-pack.mjs` 升级按会话分组编年体渲染后，499/500 题装入完整 L1 观察时间线并叠加 RTX 5060 GPU 重排 L2 原文缩放，运行脚本见 [stage6-public-hyper-full.mjs](stage6-public-hyper-full.mjs)。
