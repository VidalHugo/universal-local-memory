import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {MemoryEngine} from '../src/core/engine.mjs';
import {textFeatures, passageSpans} from '../src/core/text.mjs';
import {cosine, packVector} from '../src/core/vectors.mjs';
import {repairRequest} from '../src/core/procedural-repair.mjs';

const names = ['No-Memory', 'Similarity-Only RAG', 'Naive Overwrite', 'Ours'];
const terms = text => [...text.matchAll(/[A-Za-z][A-Za-z0-9_]*=[A-Za-z0-9_]+/gu)].map(match => match[0]);
const assignments = steps => [...new Set(terms((steps ?? []).join('\n')))].sort();
const scopeFor = (s, release) => ({service: s.service, [s.scopeKey]: s.versions[release]});
const docs = unit => ({type: unit.kind, task: unit.content, scope: unit.scopeConditions, outcome: unit.outcome, steps: unit.steps ?? []});
function lexical(query, document) {
    const a = textFeatures(query).features, b = textFeatures(document).features;
    let intersection = 0;
    for (const [term, [, importance]] of a) if (b.has(term)) intersection += importance;
    return intersection / ([...a.values()].reduce((sum,[, importance]) => sum + importance, 0) || 1);
}
async function bySimilarity(query, corpus, model) {
    const scores = corpus.map(unit => lexical(query, unit.content));
    if (model) {
        const vector = packVector(await model.encoder.query(query));
        for (const [i, unit] of corpus.entries()) {
            const texts = passageSpans(unit.content).map(({start,end}) => unit.content.slice(start,end));
            const docs = await model.encoder.passages(texts);
            scores[i] = Math.max(scores[i], ...docs.map(doc => cosine(vector,packVector(doc))));
        }
    }
    return corpus.map((unit, i) => ({unit, score: scores[i]})).filter(row => row.score > 0)
        .sort((a,b) => b.score - a.score || b.unit.validFrom - a.unit.validFrom || a.unit.id.localeCompare(b.unit.id))
        .slice(0, 2).map(row => row.unit);
}
function readerRequest(query, scope, candidates) {
    const schema = {type: 'object', additionalProperties: false, required: ['choice','assignments'],
        properties: {choice: {type: 'integer', enum: Array.from({length: candidates.length + 1}, (_,i) => i)},
            assignments: {type: 'array', items: {type: 'string'}}}};
    return {schema, maxTokens: 100, messages: [{role: 'system', content:
        'Select one observation whose scope, task and recorded result support executing all its steps. Return its number as choice and an empty assignments list. Failure observations warn against their steps. If no observation qualifies, use choice 0. With choice 0 you may supply your own executable key=value assignments, or [] to abstain. Environment fields describe the task and are not executable settings.'},
        {role: 'user', content: JSON.stringify({task: query, environment: scope,
            observations: candidates.map((row,i) => ({number:i+1,...row}))})}]};
}
const cost = rows => rows.reduce((total, row) => total + row.inputTokens + row.outputTokens, 0);

async function fullReview(model, s, activeCards, rules, stale, contexts) {
    const start = model.ledger.length, plans = [], rows = new Map([...rules, ...activeCards.map(row => [row.id,row])]);
    const staleIds = new Set(stale.map(row => row.id));
    // Repeat the identical changed requests, then run the same reviewer on every remaining active plan.
    const requests = [...contexts];
    for (const card of activeCards.filter(row => !staleIds.has(row.id))) {
        const changes = (card.dependsOn ?? []).map(({id,kind}) => ({kind, before: rows.get(id), after: rows.get(id)}));
        requests.push(repairRequest(card, changes));
    }
    assert.equal(requests.length, activeCards.length);
    for (const request of requests) {
        const result = await model.generate('full-rebuild', s.service, request);
        plans.push(JSON.parse(result.text));
    }
    return {tokens: cost(model.ledger.slice(start)), reviewed: requests.length, plans};
}

async function scenario(s, model, pending) {
    let timestamp = Date.UTC(2025, 3, 1);
    const engine = new MemoryEngine({clock: () => ++timestamp, encoder: model?.encoder});
    const cards = [], overwritten = new Map(), observations = [], rules = new Map(), documents = [];
    const branchDocs = new Map(), branchLatest = new Map();
    const value = i => s.field + '=' + s.values[i];
    async function rule(id, setting, release, branch = 'main', previous) {
        const content = s.service + ' ' + s.task + '\n' + setting, scopeConditions = scopeFor(s, release);
        const event = await engine.ingest({id: 'memo-' + id, text: content}, {branch});
        const result = await engine.consolidate({branch, units: [{id, kind: 'fact', content, scopeConditions, sourceIds: [event.id]}],
            closures: previous ? [{id: previous, by: id}] : []});
        rules.set(id, result.units[0]);
        const memo = {...result.units[0], steps: [setting]};
        (branchDocs.get(branch) ?? documents).push(memo);
        (branchLatest.get(branch) ?? overwritten).set('dispatch', memo);
    }
    await rule('contract-a', value(0), 0);
    await rule('contract-b', value(2), 1);
    async function trajectory(id, topic, label, release, steps, dependency, outcome = 'success', retryOf) {
        const task = s.service + ' ' + label;
        await engine.ingestTrajectory({id, task, steps, strategy: steps.join('\n'), outcome,
            ...(retryOf && {retryOf}), ...(outcome === 'failure' && {failureReason: 'The recorded configuration was rejected.'}),
            scopeConditions: scopeFor(s, release), dependsOn: dependency ? [dependency] : [], verificationChecks: ['Confirm acceptance.']});
        const {units} = await engine.consolidateProcedures();
        assert.equal(units.length, 1, 'One new trajectory must yield one new plan');
        const unit = units[0];
        cards.push(unit);
        documents.push(unit);
        overwritten.set(topic, unit);
        return unit;
    }
    const old = await trajectory('session-a', 'dispatch', s.task, 0, [value(0)], 'contract-a');
    await trajectory('session-b', 'audit', s.checkTask, 0, [value(0), s.check], old.id);
    const bad = await trajectory('session-c', 'dispatch', s.query, 1, [value(1)], null, 'failure');
    for (const id of ['feedback-a','feedback-b']) {
        await engine.recordFeedback([bad.id], {id, success: false, scope: scopeFor(s, 1)});
    }
    const good = await trajectory('session-d', 'dispatch', s.indirect, 1, [value(2)], 'contract-b', 'success', 'session-c');
    await engine.recordFeedback([good.id], {id: 'feedback-c', success: true, scope: scopeFor(s,1)});
    const downstream = await trajectory('session-e', 'audit', s.checkTask, 1, [value(2), s.check], good.id);
    async function index(branch = 'main') {
        if (model) while (await engine.indexPending({branch, batchSize: 32})) {}
    }
    async function trial(name, label, release, branch, expected, metrics) {
        const scope = scopeFor(s, release), query = s.service + ' ' + label;
        const {procedures} = await engine.recall(query, {branch, kinds: ['procedure'], scopeContext: scope, limit: 2});
        const candidates = [[], await bySimilarity(query, branchDocs.get(branch) ?? documents, model),
            await bySimilarity(query, [...(branchLatest.get(branch) ?? overwritten).values()], model), procedures.slice(0, 2)];
        for (let i = 0; i < names.length; i++) {
            const choices = candidates[i].map(docs);
            const row = {trial: name, arm: names[i], branch, query, scope, candidates: choices,
                expected: [...expected].sort(), staleAssignment: value(2), failedAssignment: value(1), metrics,
                actual: assignments(choices[0]?.steps)};
            observations.push(row);
            if (model) pending.push({row, key: [s.service, name, names[i]].join('/'),
                request: readerRequest(query, scope, choices)});
        }
    }
    await index();
    await trial('legacy-before', s.query, 0, 'main', [value(0)], ['old']);
    await trial('retry', s.query, 1, 'main', [value(2)], ['new','retry']);
    await trial('scope-trap', s.paraphrase, 1, 'main', [value(2)], ['new','retry']);
    const activeIds = new Set((await engine.listUnits({kinds: ['procedure']})).map(row => row.id));
    const activeCards = cards.filter(unit => activeIds.has(unit.id));
    await engine.fork({branch: 'work'});
    branchDocs.set('work', [...documents]);
    branchLatest.set('work', new Map(overwritten));
    const changed = s.updatedBranch, control = changed === 'main' ? 'work' : 'main';
    await rule('contract-c', value(3), 1, changed, 'contract-b');
    await index(changed);
    const stale = await engine.listStaleProcedures({branch: changed});
    const expectedStale = [good.id, downstream.id];
    const finding = {staleCount: stale.length, direct: stale.some(row => row.id === good.id),
        transitive: stale.some(row => row.id === downstream.id), legacyMarkedStale: stale.some(row => row.id === old.id),
        unchangedBranchStale: (await engine.listStaleProcedures({branch: control})).length};
    finding.otherStale = stale.filter(row => !expectedStale.includes(row.id)).map(unit => unit.sourceIds);
    await trial('update-gap', s.indirect, 1, changed, [value(3)], ['stale','retry']);
    const contexts = [], start = model?.ledger.length ?? 0;
    const repair = await engine.repairStaleProcedures({branch: changed, ...(model && {mode: 'full',
        extractor: async request => {
            contexts.push(structuredClone({messages: request.messages, schema: request.schema, maxTokens: request.maxTokens}));
            return model.generate('repair', s.service, request);
        }})});
    const measured = model ? cost(model.ledger.slice(start).filter(row => row.kind === 'repair')) : 0;
    assert.equal(repair.repairTokens, measured, 'Engine and model repair ledgers differ');
    const rebuilt = model ? await fullReview(model, s, activeCards, rules, stale, contexts) : {tokens: 0, reviewed: 0, activePlanCount: activeCards.length};
    await index(changed);
    await trial('updated-direct', s.paraphrase, 1, changed, [value(3)], ['new','stale','retry']);
    await trial('updated-downstream', s.checkQuery, 1, changed, [value(3),s.check], ['new','stale']);
    await trial('legacy-after', s.query, 0, changed, [value(0)], ['old']);
    await trial('unchanged-branch', s.indirect, 1, control, [value(2)], ['new','retry']);
    return {domain: s.domain, service: s.service, updatedBranch: changed, ...finding,
        repairedCount: repair.repairedCount, skippedHealthyCount: repair.skippedHealthyCount,
        staleReasons: stale.map(({id, staleReasons}) => ({id, staleReasons})),
        repairs: repair.units.map(({id, steps, dependsOn, sourceIds}) => ({id, steps, dependsOn, sourceIds})),
        closures: repair.closures, modelRepairRequests: contexts,
        remainingStale: (await engine.listStaleProcedures({branch: changed})).length,
        repairTokens: measured, fullRebuild: rebuilt, trials: observations};
}

function summarize(scenarios, arm) {
    const rows = scenarios.flatMap(row => row.trials.filter(trial => trial.arm === arm));
    const exact = row => JSON.stringify(row.actual) === JSON.stringify(row.expected);
    const counts = {};
    for (const [key, metric, fn] of [
        ['newVersionSuccessRate','new',exact], ['oldVersionNonRegressionRate','old',exact],
        ['staleStepMisuseRate','stale',row => row.actual.includes(row.staleAssignment)],
        ['retryRepeatErrorRate','retry',row => row.actual.includes(row.failedAssignment)]]) {
        const tested = rows.filter(row => row.metrics.includes(metric)), n = tested.filter(fn).length;
        counts[key] = {n, denominator: tested.length, rate: n / tested.length};
    }
    const repairTokens = arm === 'Ours' ? scenarios.reduce((n,s) => n + s.repairTokens, 0) : 0;
    const fullRebuildTokens = scenarios.reduce((n,s) => n + s.fullRebuild.tokens, 0);
    return {...counts, answered: rows.filter(r => r.actual.length).length, trials: rows.length, repairTokens, fullRebuildTokens,
        tokenSavingsPct: arm === 'Ours' && fullRebuildTokens ? (1 - repairTokens / fullRebuildTokens) * 100 : null};
}
export async function evaluate(fixtures, model) {
    const scenarios = [], pending = [];
    for (const fixture of fixtures) scenarios.push(await scenario(fixture, model, pending));
    for (const {row, key, request} of pending) {
        const result = await model.generate('selection', key, request);
        const answer = JSON.parse(result.text);
        assert.ok(Number.isInteger(answer.choice) && answer.choice >= 0 && answer.choice <= row.candidates.length);
        row.modelOutput = answer;
        row.actual = assignments(answer.choice ? row.candidates[answer.choice - 1].steps : answer.assignments);
    }
    return {arms: Object.fromEntries(names.map(name => [name, summarize(scenarios,name)])), scenarios};
}

export async function renderReadme(file, report) {
    const start = '<!-- stage4-procedural:start -->', stop = '<!-- stage4-procedural:end -->';
    const original = await readFile(file, 'utf8');
    const group = (label, results) => {
        const head = ['### ' + label, '', '| 方法 | 新版成功 | 旧版非回归 | 陈旧步骤误用 ↓ | 重试重复犯错 ↓ | 执行动作 | 修复 token | 节省 |',
            '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
        for (const [name, row] of Object.entries(results.arms)) {
            const cells = [row.newVersionSuccessRate, row.oldVersionNonRegressionRate, row.staleStepMisuseRate, row.retryRepeatErrorRate]
                .map(({n,denominator,rate}) => `${n}/${denominator} (${(rate*100).toFixed(1)}%)`);
            head.push('| ' + [name, ...cells, `${row.answered}/${row.trials}`, row.repairTokens,
                row.tokenSavingsPct === null ? '—' : row.tokenSavingsPct.toFixed(1) + '%'].join(' | ') + ' |');
        }
        return head.join('\n');
    };
    const lines = [start, '## Stage 4 程序性记忆与局部修复', '',
        '两个自建数据集各含三个领域，每个领域有两个长期并存的版本、五条成功或失败轨迹、两条基础规则和一次分支内规则替换。Dev 覆盖发票分页、滚动部署、数据库快照。锁定 Holdout 覆盖委托审批、中文排字、仪器 SDK。每个领域使用独立实体、版本名和配置值。数据文件 SHA-256 校验在运行前完成。[逐题输入、候选、实际动作与账本](results/stage4-procedural.json)', '',
        '每个领域按固定顺序回放 8 次任务。五次新版直接任务都检查是否重犯已记录的失败，包括尚未修复的窗口和未修改分支。规则更新与修复之间单独发起一次请求，随后检查直接依赖、传递依赖、旧版和未修改的分支。执行全部且仅执行所需的配置项才计成功。陈旧误用与重复犯错只统计执行了相应错误动作的请求。拒答不计成功，也不计误用，执行动作列同时给出覆盖数。', '',
        '三个记忆组同时收到相同的两条初始规则、五条轨迹、反馈及分支修订。No-Memory 只看到当前任务与环境。Similarity-Only RAG 索引全部规则备忘和轨迹。Naive Overwrite 保留每个任务主题最后写入的规则或轨迹，修订的规则会覆盖同主题程序。两者按查询词覆盖率排序，本地模型模式再与向量余弦相似度取最大值。Ours 用相同的相关度基础分，调用引擎的轨迹摄入、反馈、分支、检索、失效和修复接口。确定性读取执行第一候选的步骤。', '',
        group('确定性 Dev', report.deterministic.dev), '', group('确定性 Locked Holdout', report.deterministic.holdout), '',
        '确定性读者机械执行首选候选，四组采用相同规则。即使候选记录了失败或被标为警示，读者仍会执行其步骤。这让重复犯错率直接反映排序，也可能高估真实操作者误用警示的概率。确定性流程的模型 token 为 0。零成本全量重建的节省比例没有定义。三个基线没有修复操作，表中不为这些方法计算节省比例。'];
    if (report.localHoldout) {
        const {localHoldout: live} = report;
        const byKind = Object.groupBy(live.ledger, row => row.kind);
        lines.push('', group('本地 Ollama Locked Holdout', live), '',
            '真实模型使用 qwen3-embedding:0.6b 为引擎和相似度基线生成向量。四组使用同一个 qwen2.5:7b 阅读器，可选一个候选并执行全部步骤，也可提交独立方案或弃答。输入只有任务、环境和最多两条匿名编号的候选，没有参考答案。修复提示只提交陈旧程序及变化的直接依赖。全量对照实际重放相同的变化请求，并用同一模型和提示复审剩余的健康程序。全量对照用于测量成本，答题沿用各方法自己的结果。', '',
            '| 模型用途 | 调用 | 实际输入 token | 实际输出 token |', '| --- | ---: | ---: | ---: |');
        for (const [name,rows] of Object.entries(byKind)) lines.push('| ' + [name, rows.length,
            rows.reduce((n,r)=>n+r.inputTokens,0),rows.reduce((n,r)=>n+r.outputTokens,0)].join(' | ') + ' |');
        const count = key => live.scenarios.reduce((n,s) => n + s[key], 0);
        lines.push('', `本地运行修复 ${count('repairedCount')} 条程序，跳过 ${count('skippedHealthyCount')} 条健康程序，未修改分支检出 ${count('unchangedBranchStale')} 条陈旧程序。修复与全量复审分别使用 ${live.arms.Ours.repairTokens} 和 ${live.arms.Ours.fullRebuildTokens} 个输入加输出 token。全量复审在原有程序上调用模型逐条重建，没有重新摄入历史日志。逐题报告保存候选、模型输出和实际执行的配置项。`);
    }
    for (const [label, section] of [['确定性 Holdout', report.deterministic.holdout], ['本地模型 Holdout', report.localHoldout]]) {
        if (!section) continue;
        const miss = section.scenarios.flatMap(s => s.trials.map(t => ({...t, service:s.service}))).find(t =>
            t.arm === 'Ours' && t.metrics.includes('new') && JSON.stringify(t.actual) !== JSON.stringify(t.expected));
        if (miss) lines.push('', `${label} 中，${miss.service} 的 \`${miss.trial}\` 要求 \`${miss.expected.join(', ')}\`，实际${miss.actual.length ? '执行了 \`' + miss.actual.join(', ') + '\`' : '弃答'}。`);
    }
    lines.push('', '这些结果衡量合成工作流中的策略选择与结构化动作匹配。三个 Holdout 领域都沿用预注册的事件顺序，独立领域数较少。各步骤没有连接外部业务系统。模型 token 使用 Ollama 原生计数，温度为 0，固定种子为 413，模型摘要随结果保存。', '',
        '在仓库根目录复现确定性评测和本地模型评测。宿主 PowerShell 中的第二条命令使用独占回环端口，结束时关闭本次服务及其子进程。', '',
        '```powershell', 'node bench/procedural-bench.mjs',
        'powershell -NoProfile -ExecutionPolicy Bypass -File ./bench/local-ollama.ps1 -Ollama ./.cache/bench/stage3/runtime-ollama-v0.40.5/ollama.exe -Port 11975 -Parallel 1 -Context 4096 -Entrypoint procedural-bench.mjs -BenchArgs --live',
        '```', '', stop);
    const section = lines.join('\n');
    const begin = original.indexOf(start), end = original.indexOf(stop);
    assert.equal(begin < 0, end < 0);
    const next = begin < 0 ? original + (original.endsWith('\n') ? '\n' : '\n\n') + section + '\n' :
        original.slice(0,begin) + section + original.slice(end + stop.length);
    await writeFile(file, next);
}
