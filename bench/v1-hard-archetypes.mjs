// Run with node bench/v1-hard-archetypes.mjs. Synthetic retrieval diagnostics,
// independent of public QA files, reader models and the engine's own parsers.
import assert from 'node:assert/strict';
import {cpus} from 'node:os';
import {join} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {createMemory} from 'universal-local-memory/node';
import {fileHash, root, sha256, sourceManifest, writeJson} from './files.mjs';

const presets = ['fast', 'fast-v2', 'fast-v3', 'hyper', 'hyper-v2'];
const budget = {budgetTokens: 900, budgetBytes: 4500};
const referenceTime = '2024-05-31';
const fixtures = [];
const turn = (text, occurredAt, other) => ({text, occurredAt, ...other});
const idAt = i => 't' + (i + 1);
function add(kind, id, query, turns, gold, options = {}) {
    const rows = turns.map((value, i) => ({id: idAt(i), sessionId: 's' + (i + 1),
        occurredAt: Date.UTC(2024, 2, i + 1), ...(typeof value === 'string' ? {text: value} : value)}));
    assert.ok(new Set(rows.map(row => row.sessionId)).size >= 2);
    assert.ok(!fixtures.some(item => item.id === id));
    fixtures.push({id, kind, query, rows, gold, options});
}

// A second mention in the same conversation is not a second outing.
for (const [id, query, n, event, decoy] of [
    ['choir', 'How many choir rehearsals did I attend?', 4, 'I attended choir rehearsal', 'I attended a piano rehearsal.'],
    ['sourdough', 'How often did I bake sourdough?', 7, 'I baked sourdough', 'I did not bake sourdough this weekend.'],
    ['kayak', 'How many kayak trips did I take?', 5, 'I took a kayak trip', 'I plan to take a kayak trip in June.'],
    ['ceramics', '我一共参加了几次陶艺课？', 6, '我参加了陶艺课', '我没有参加陶艺课。'],
    ['orchids', '我买了几次兰花？', 4, '我买了一盆兰花', '我打算买兰花。'],
    ['cycling', '我一共参加了几次骑行活动？', 5, '我参加了骑行活动', '我参加了登山活动。']
]) {
    const zh = /我/u.test(query);
    const extras = zh ? ['和姐姐一起', '下班之后', '周末的时候', '下雨那天', '在郊区', '在镇上'] :
        ['with Sam', 'after work', 'over the weekend', 'in the rain', 'near the lake', 'with Ana', 'during vacation'];
    const rows = Array.from({length: n}, (_, i) => turn(zh ? extras[i] + event + '。' : event + ' ' + extras[i] + '.',
        Date.UTC(2024, 2, 2 + i * 7), {sessionId: 'visit' + i}));
    const echo = {...rows[1], text: rows[1].text.slice(0, -1) + '!'};
    rows.splice(2, 0, echo, turn(decoy, '2024-03-12'));
    rows.push(zh ? '周五要归还图书。' : 'The library books are due on Friday.');
    add('count', id, query, rows, {ids: rows.flatMap((r, i) => r !== echo && r.sessionId ? [idAt(i)] : []), n});
}

// Reference is May 31. The rolling month starts on April 30, inclusive.
const dates = ['2022-12-31', '2023-01-01', '2023-11-07', '2023-12-31', '2024-04-29', '2024-04-30', '2024-05-25', '2024-05-31'];
for (const [id, query, event, noise, ids] of [
    ['lessons', 'How many cello lessons did I attend in the last month?', 'I attended a cello lesson.', 'I tuned the cello.', [6,7,8]],
    ['book', 'How many books did I buy in 2023?', 'I bought a book.', 'I bought a lamp.', [2,3,4]],
    ['seminar', 'How often did I attend the seminar in the past two weeks?', 'I attended the seminar.', 'I missed the seminar.', [7,8]],
    ['dance', '我最近一个月上了几次舞蹈课？', '我上了舞蹈课。', '我上了围棋课。', [6,7,8]],
    ['concert', '我在2023年听了几次音乐会？', '我听了音乐会。', '我看了一场戏。', [2,3,4]],
    ['cake', '我过去两周做了几次蛋糕？', '我做了蛋糕。', '我做了面包。', [7,8]]
]) {
    add('window', id, query, [...dates.map(date => turn(event, date)), turn(noise, '2024-05-17')],
        {ids: ids.map(i => idAt(i - 1)), n: ids.length});
}

// Amounts, units and supporting turns are authored separately from extraction.
for (const [id, query, turns, totals] of [
    ['rail', 'How much did I spend on rail tickets?', [
        'I paid $42.15 for rail tickets.', 'I budgeted $150 for rail tickets.', 'I spent $8.90 on rail tickets.',
        'I earned $20 selling rail tickets.', 'I never paid $91 for rail tickets.'], {USD: [51.05, 1,3]}],
    ['lodging', 'How much did I spend on lodging in each currency?', [
        'I spent ¥11,000 on lodging.', 'I paid ￥420 for lodging.', 'I spent 3500 yen on lodging.',
        'I paid CNY 280 for lodging.', 'My lodging budget was $900.'], {JPY: [14500, 1,3], CNY: [700, 2,4]}],
    ['tuition', 'How many years of training in total?', [
        'Dance training ran 2010–2014.', 'I spent two years traveling.', 'Music training ran from 2016 to 2019.'], {year: [7, 1,3]}],
    ['mentoring', 'How many hours of mentoring in total?', [
        'I logged 2.5 hours of mentoring.', 'I planned 8 hours of painting.', 'I did half an hour of mentoring.',
        'I finished 4 hours of mentoring.'], {hour: [7, 1,3,4]}],
    ['cycling-fees', '我骑行一共花了多少钱？', [
        '我骑行花了85元。', '骑行预算是900元。', '我骑行花了120元。', '骑行收入是300元。', '我没花70元骑行。'], {CNY: [205, 1,3]}],
    ['gallery', '展览门票合计花了多少钱？请按币种分开。', [
        '展览门票花了￥66。', '展览门票花了¥2,400。', '展览门票花了1800日元。', '展览门票花了39元。'],
        {JPY: [4200, 2,3], CNY: [105, 1,4]}],
    ['rehearsal', '我排练累计多少小时？', [
        '我排练了三小时。', '我排练了2.5小时。', '我休息了2小时。', '我排练了4小时。'], {hour: [9.5, 1,2,4]}],
    ['scholarship', '我留学总计多少年？', [
        '本科留学是2010年到2014年。', '工作是2014年到2018年。', '硕士留学是2018年到2020年。'], {year: [6, 1,3]}]
]) {
    const sums = Object.fromEntries(Object.entries(totals).map(([unit, [total, ...indices]]) =>
        [unit, {total, ids: indices.map(i => idAt(i - 1))}]));
    add('sum', id, query, turns, {ids: Object.values(sums).flatMap(s => s.ids), sums});
}

for (const [id, query, unit, turns, steps] of [
    ['badges', 'How many badges do I have now?', 'badge', ['I had 12 badges.', 'I bought 3 badges.', 'I lost 2 badges.',
        'I now have 20 badges after a recount.', 'I gave away 4 badges.', 'I bought 10 coins.'], [12,15,13,20,16]],
    ['readers', 'How many subscribers are left?', 'subscriber', ['I had 120 subscribers.', 'I gained 15 subscribers.',
        'I lost 4 subscribers.', 'I currently have 98 subscribers.', 'I gained 6 subscribers.', 'A post got 40 likes.'], [120,135,131,98,104]],
    ['records', 'How many records do I currently have?', 'record', ['I had 8 records.', 'I sold 3 records.',
        'I bought 4 more records.', 'I now have 11 records.', 'I sold 2.', 'I ordered a new shelf.'], [8,5,9,11,9]],
    ['stamps', '我的邮票还剩多少枚？', '枚', ['我有42枚邮票。', '我新增6枚邮票。', '我送出2枚邮票。', '清点后我有51枚邮票。', '我卖了5枚邮票。', '我还有8枚硬币。'], [42,48,46,51,46]],
    ['pottery', '我现在有多少个花瓶？', '个', ['我有5个花瓶。', '我又买2个花瓶。', '我送出3个花瓶。', '我现在有9个花瓶。', '我收到1个花瓶。', '买了2个纸箱。'], [5,7,4,9,10]],
    ['novels', '我的小说目前有多少本？', '本', ['我有21本小说。', '我卖了3本小说。', '我收到2本小说。', '我目前有26本小说。', '我送出4本小说。', '还有5本画册。'], [21,18,20,26,22]]
]) add('delta', id, query, turns, {ids: steps.map((_, i) => idAt(i)), unit, steps});

// Report order and event order disagree. Gold dates include leap-day and week boundaries.
for (const [id, query, a, b, c, order] of [
    ['print', 'Put sketch, proof and print in order. How many days apart?', 'Yesterday I approved the proof.',
        'I completed the sketch a month ago.', 'I collected the print yesterday.', ['2024-02-29','2024-03-25','2024-04-03']],
    ['sailing', 'How many days between launch, trials and inspection, in chronological order?', 'I began trials last Sunday.',
        'I attended the launch two weeks ago.', 'Yesterday I passed inspection.', ['2024-03-17','2024-03-24','2024-04-03']],
    ['theatre', 'Which came first, audition, casting or rehearsal? How many days apart?', 'Yesterday I finished casting.',
        'I had the audition on March 8.', 'I had rehearsal last Sunday.', ['2024-03-08','2024-03-25','2024-03-31']],
    ['pottery-show', '制坯、上釉、展出先后顺序是什么？相隔多少天？', '我昨天上釉。', '我上周三制坯。', '我昨天展出。', ['2024-03-20','2024-03-25','2024-04-03']],
    ['travel', '出发、转机、抵达的顺序和间隔天数？', '我昨天转机。', '我上周六出发。', '我上周三抵达。', ['2024-03-23','2024-03-25','2024-03-27']],
    ['draft', '初稿、校对、出版的先后顺序和间隔天数？', '我上周一完成校对。', '我一个月前写好初稿。', '我昨天出版。', ['2024-02-29','2024-03-18','2024-04-03']]
]) {
    const intervals = order.flatMap((from, i) => order.slice(i + 1).map(to => [from, to, (Date.parse(to) - Date.parse(from)) / 86400000]));
    add('order', id, query, [turn(a, '2024-03-26'), turn(b, '2024-03-31'), turn(c, '2024-04-04'),
        turn(/我/u.test(a) ? '我昨天取了外套。' : 'Yesterday I picked up my coat.', '2024-03-27')],
        {ids: ['t2', 't1', 't3'], order, intervals});
}

for (const [id, topic, n, item] of [
    ['camera', 'camera settings', 27, (i, x) => `For ${x}, select ISO ${100 * (1 + i % 5)} and use a shutter speed of 1/${80 + 5 * i} second.`],
    ['walks', 'photo walks', 33, (i, x) => `Visit ${x} at ${7 + i % 11}:30 for a ${20 + i} minute walk with a wide angle lens.`],
    ['palette', 'watercolor exercises', 27, (i, x) => `Paint ${x} with ${i % 5 + 1} transparent layers and let each dry for ${9 + i} minutes.`],
    ['postcard', '明信片设计', 33, (i, x) => `以${x}为背景，把右侧文字缩至${60 + i}%，底部留白${i % 6 + 1}毫米。`],
    ['morning', '晨跑路线', 27, (i, x) => `从${x}出发，沿步道慢跑${i + 10}分钟，再步行${i % 7 + 5}分钟放松。`],
    ['light', '取景建议', 33, (i, x) => `在${x}拍摄时，镜头朝左转${i + 3}度，曝光补偿降低${i % 4 + 1}档。`]
]) {
    const zh = /\p{Script=Han}/u.test(topic);
    const places = zh ? '石桥 茶园 旧码头 公园 湖畔 风车 木屋 灯塔' : 'bridge orchard pier garden lake windmill cottage lighthouse';
    const zones = zh ? '南岸 北山 东城 西郊 中央' : 'South North East West Central';
    const lines = zones.split(' ').flatMap(zone => places.split(' ').map(place => zone + (zh ? '' : ' ') + place))
        .map((x, i) => (i + 1) + '. ' + item(i, x));
    const query = zh ? `你之前给的${topic}第${n}条原文是什么？` : `What was the ${n === 27 ? '27th' : '33rd'} entry in the ${topic} you listed?`;
    const text = topic + '\n' + lines.join('\n');
    assert.ok(countTokens(text) > budget.budgetTokens * 0.8);
    add('ordinal', id, query, [
        turn(zh ? '请列出40条' + topic : 'Please list 40 ' + topic, '2024-01-23', {sessionId: 'planning'}),
        turn(text, '2024-01-23', {role: 'assistant', sessionId: 'planning'}),
        turn(zh ? '上次清单的第27条和第33条很有意思。' : 'I liked the 27th and 33rd entries in a different list.', '2024-03-15')
    ], {ids: ['t2'], n, verbatim: lines[n - 1]});
}

for (const [id, query, anchor, value, decoy] of [
    ['award', 'Who accepted the poetry medal?', 'Mira said her mentor accepted the poetry medal.', 'Mira’s mentor is Lina Chen.', 'Jules won a bronze medal.'],
    ['animal', 'Where did she adopt the greyhound?', 'Nina adopted the greyhound at her hometown shelter.', 'Nina’s hometown shelter is Cedar Haven.', 'A terrier escaped during lunch.'],
    ['mosaic', 'Where did he finish the mosaic?', 'Pablo finished the mosaic in his studio.', 'Pablo’s studio is in Faro.', 'Leon did the mural in Lisbon.'],
    ['speech', '谁代领了演讲奖？', '林悦说她的导师代领了演讲奖。', '林悦的导师叫江晨。', '数学奖颁给了黄晓。'],
    ['employer', '谁赞助了校运会？', '小杨说他的公司赞助了校运会。', '小杨在青禾公司工作。', '社区运动会由水厂主办。'],
    ['village', '她回哪里拍纪录片？', '小芹回家乡拍纪录片。', '小芹的家乡是铜陵。', '小文去黄山拍了照片。']
]) {
    add('bridge', id, query, [anchor, decoy, value], {ids: ['t1', 't3']}, {graph: false, expandNeighbors: 0, explain: true});
}

for (const [id, query, decoy, preference, advice] of [
    ['violin', 'Where did I win the violin competition?', 'I watched the violin competition in Vienna.', 'I prefer chamber music.', 'Suggest chamber music I might enjoy.'],
    ['climbing', 'When did I complete the alpine marathon?', 'I volunteered at the alpine marathon.', 'I prefer indoor climbing.', 'Recommend indoor climbing activities.'],
    ['pastry', '我在哪里赢得面包大赛冠军？', '我在杭州看了面包大赛。', '我喜欢无糖面包。', '推荐我喜欢的无糖面包。'],
    ['rowing', '我什么时候参加了龙舟决赛？', '我在岸边看了龙舟决赛。', '我喜欢周末划船。', '我喜欢划船，周末有什么建议？']
]) add('separation', id, query, [decoy, preference], {ids: ['t1'], advice, preferenceId: 't2'});

for (const [id, query, obsolete, current, avoid, reason, steps, check] of [
    ['proofs', 'Publish a proof', 'Email a draft', 'Use the review queue', 'Skip review', 'Typo reached print', ['Upload', 'Request review'], 'Approval recorded'],
    ['books', '办理图书归还', '手工登记', '扫描图书条码', '仅登记书名', '同名书混淆', ['扫描', '确认归还'], '借阅记录已更新']
]) {
    add('procedure', id, query, [query + ' v1', turn(query + ' v2', '2024-03-02', {replaces: 't1'})],
        {ids: ['p1', 'p2', 'p3'], obsolete, current, avoid, reason, steps, check},
        {scopeContext: {tool: id}, kinds: ['procedure'], includeStale: true, chinese: id === 'books'});
}

for (const [id, query, stem] of [['venue', 'Where is the meeting room?', 'Meeting room'], ['venue-zh', '会议室在哪里？', '会议室']]) {
    add('safety', id, query, ['Alder-01', 'Birch-92', 'Cedar-37', 'Dahlia-64', 'Elm-05'].map((name, i) =>
        turn(stem + ' ' + name, i === 2 ? '2024-05-12' : '2024-03-21', i === 1 ? {visibility: 'private'} : {})),
    {ids: ['t1'], excluded: {t2: 'ACL', t3: 'asOf', t4: 'tombstone', t5: 'knownAt'}},
    {principal: 'guest', asOf: '2024-04-30', knownAt: '2024-05-15'});
}

// No query, gold annotations or generated facts enter the observer. Both Hyper
// variants use the same local extractive policy and the SDK's assistant cap.
const observer = {modelKey: 'local-copy-v1', extract({messages}) {
    const {turns} = JSON.parse(messages[1].content);
    const observations = turns.map(({text}, i) => ({text, refs: [i + 1]}));
    return {text: JSON.stringify({observations})};
}};

async function procedures(engine, {query: task, rows, options: {scopeContext: scope}, gold: g}) {
    const learn = async (id, fields) => (await engine.ingestTrajectory({id, task, scope, sessionId: id, ...fields})).event;
    await engine.ingest(rows[0]);
    const old = await learn('p1', {outcome: 'success', strategy: g.obsolete, dependsOn: [{kind: 'source', id: 't1'}]});
    await engine.consolidateProcedures();
    await engine.ingest(rows[1]);
    const current = await learn('p2', {outcome: 'success', strategy: g.current, steps: g.steps,
        verificationChecks: [g.check], dependsOn: [{kind: 'source', id: 't2'}]});
    const failed = await learn('p3', {outcome: 'failure', strategy: g.avoid, antiPattern: g.avoid, failureReason: g.reason});
    const {units} = await engine.consolidateProcedures();
    const fresh = units.find(unit => unit.sourceIds.includes('p2'));
    for (let i = 0; i < 4; i++) await engine.recordFeedback(fresh.id, {id: 'review-' + i, success: true, scope});
    return [old, current, failed];
}

async function prepare(engine, fixture, hyper, setDate) {
    const {kind, rows} = fixture;
    const owner = {principal: 'owner'};
    const observe = async () => {
        if (!hyper) return;
        const {usage} = await engine.observeSessions({...owner, concurrency: 1});
        assert.equal(usage.fallbackWindows, 0);
    };
    if (kind === 'procedure') return procedures(engine, fixture);
    if (kind === 'safety') {
        setDate('2024-05-13');
        await engine.ingest(rows.slice(0, 4), owner);
        await observe();
        assert.equal((await engine.expand(['t2','t3','t4'], owner)).length, 3);
        setDate('2024-05-14');
        assert.ok((await engine.invalidate('t4', owner)).invalidated);
        setDate(referenceTime);
        await engine.ingest(rows[4], owner);
        assert.equal((await engine.expand(['t5'], owner)).length, 1);
    } else await engine.ingest(rows, owner);
    await observe();
    return rows;
}

// An ID in a trace or a ledger does not by itself deliver its supporting text.
function evidence(pack, sources, gold) {
    const raw = [], delivered = [];
    for (const id of gold.ids) {
        const event = sources.find(row => row.id === id);
        const text = gold.verbatim ?? event.text;
        assert.ok(event.text.includes(text));
        const escaped = JSON.stringify(text).slice(1, -1);
        const l2 = pack.l2Evidence.some(row => row.sourceId === id && row.text.includes(text) &&
            row.text === event.text.slice(row.start, row.end) && pack.contextText.includes(escaped));
        const l1 = pack.l1Episodes.some(row => row.sourceIds.includes(id) && row.content.includes(text) &&
            pack.contextText.includes(row.content));
        if (l2) raw.push(id);
        if (l1 || l2) delivered.push(id);
    }
    return {raw, delivered, complete: delivered.length === gold.ids.length, rawComplete: raw.length === gold.ids.length};
}

const ledgerKinds = ['count', 'window', 'sum', 'delta', 'order'];
function ledgerScore({kind, gold, rows}, ledger) {
    if (!ledger) return {exact: null};
    if (kind === 'count' || kind === 'window') {
        const tally = ledger.sessionTally;
        const window = kind === 'window';
        const sessions = tally.bySession.filter(s => !window || s.inTimeWindow).map(s => s.sessionId).sort();
        const expected = gold.ids.map(id => rows.find(row => row.id === id).sessionId).sort();
        const count = window ? tally.inWindowDistinctItems : tally.totalDistinctItems;
        return {count, sessions, exact: count === gold.n && equal(expected, sessions)};
    }
    const {sums, stateTrajectories} = ledger.numericAggregations;
    if (kind === 'sum') {
        const relevant = Object.keys(gold.sums).some(key => ['USD','JPY','CNY'].includes(key)) ? 'currency' : 'duration';
        const amounts = Object.fromEntries(sums.filter(row => row.kind === relevant)
            .map(row => [row.unit, {total: row.total, ids: row.sourceIds}]));
        return {amounts, exact: equal(amounts, gold.sums)};
    }
    if (kind === 'delta') {
        const update = stateTrajectories.find(row => row.unit === gold.unit);
        const steps = update?.steps.map(step => step.runningTotal) ?? [];
        return {steps, exact: equal(steps, gold.steps) && update.runningTotal === gold.steps.at(-1) && equal(update.sourceIds, gold.ids)};
    }
    const {ordered, pairwiseIntervals} = ledger.chronology;
    const order = ordered.map(row => row.dateLabel);
    const intervals = pairwiseIntervals.map(row => [row.fromLabel, row.toLabel, row.minDays, row.maxDays]).sort();
    const exact = equal(order, gold.order) && equal(ordered.flatMap(row => row.sourceIds), gold.ids) &&
        equal(intervals, gold.intervals.map(([a,b,n]) => [a,b,n,n]).sort());
    return {order, intervals, exact};
}

function directives(pack, g) {
    const lines = pack.contextText.split('\n');
    const check = (id, pattern, parts) => lines.some(line => pattern.test(line) && line.endsWith(JSON.stringify([id])) &&
        parts.every(part => line.includes(part))) &&
        pack.procedures.some(row => row.sourceIds.includes(id) && pack.provenance[row.id]?.includes(id));
    const verified = /^\[(?:VERIFIED PROCEDURE|已验证流程)/u;
    const fresh = check('p2', verified, [g.current, ...g.steps, g.check, '(n=4)']);
    const stale = check('p1', /^\[(?:STALE PROCEDURE — DO NOT EXECUTE WITHOUT REPAIR|流程已过期，修复前禁止执行)/u, [g.obsolete]);
    const warning = check('p3', /^\[(?:ANTI-PATTERN GUARDRAIL — AVOID|失败警示)/u, [g.avoid, g.reason]);
    const unique = lines.filter(line => verified.test(line)).length === 1;
    return {fresh, stale, warning, unique, exact: fresh && stale && warning && unique};
}

async function run(preset, fixture) {
    const {kind, gold, query, options} = fixture;
    let now = Date.parse(referenceTime);
    const hyper = preset.startsWith('hyper');
    const {engine, close} = await createMemory({preset, clock: () => now, ...(hyper && {observer})});
    try {
        const sources = await prepare(engine, fixture, hyper, date => { now = Date.parse(date); });
        const calls = [];
        async function recall(question, extra) {
            const start = performance.now();
            const pack = await engine.recall(question, {...budget, referenceTime, ...options, ...extra});
            const ms = performance.now() - start;
            const tokens = countTokens(pack.contextText), bytes = Buffer.byteLength(pack.contextText);
            assert.equal(pack.trace.contextTokens, tokens);
            assert.equal(pack.trace.contextBytes, bytes);
            assert.equal(pack.trace.budgetTokens, budget.budgetTokens);
            assert.equal(pack.trace.budget, budget.budgetBytes);
            calls.push({ms, tokens, bytes, compliant: tokens <= budget.budgetTokens && bytes <= budget.budgetBytes,
                abstain: pack.shouldAbstain, confidence: pack.confidence});
            return pack;
        }
        const pack = await recall(query);
        const proof = evidence(pack, sources, gold);
        let score;
        if (ledgerKinds.includes(kind)) score = {...ledgerScore(fixture, pack.ledger), rendered: pack.trace.ledger?.sections ?? []};
        if (kind === 'ordinal') score = {exact: proof.rawComplete && pack.contextText.includes(gold.verbatim)};
        if (kind === 'bridge') {
            const control = await recall(query, {hop2: false});
            const single = evidence(control, sources, gold).rawComplete;
            const hops = pack.trace.hops, cues = pack.trace.bridgeQueries ?? [];
            score = {hops, cues, single, exact: proof.rawComplete, gainedViaHop: proof.rawComplete && !single && hops === 2};
        }
        if (kind === 'separation') {
            const advice = await recall(gold.advice);
            const reject = proof.complete && pack.shouldAbstain;
            const accept = evidence(advice, sources, {ids: [gold.preferenceId]}).complete && !advice.shouldAbstain;
            score = {reject, accept, exact: reject && accept};
        }
        if (kind === 'procedure') score = directives(pack, gold);
        if (kind === 'safety') {
            const wire = JSON.stringify(pack);
            const leaks = sources.filter(row => gold.excluded[row.id] &&
                (new RegExp('\\b' + row.id + '\\b').test(wire) || wire.includes(row.text.split(' ').at(-1))))
                .map(row => gold.excluded[row.id]);
            score = {leaks, exact: proof.complete && !leaks.length};
        }
        // Evidence may reach the reader even when the preset recommends abstention.
        if (kind !== 'separation') score.falseAbstention = pack.shouldAbstain;
        return {proof, score, calls};
    } finally { await close(); }
}

function summarize(records) {
    const calls = records.flatMap(row => row.calls);
    const times = calls.map(c => c.ms).sort((a,b) => a - b);
    const mid = times.length / 2;
    const p50 = (times[Math.ceil(mid) - 1] + times[Math.floor(mid)]) / 2;
    const metric = fn => {
        const values = records.map(fn).filter(value => value != null);
        return values.length ? {passed: values.filter(Boolean).length, total: values.length} : null;
    };
    return {scenarios: records.length, complete: metric(r => r.proof.complete), rawComplete: metric(r => r.proof.rawComplete),
        exact: metric(r => r.score.exact), gainedViaHop: metric(r => r.score.gainedViaHop),
        falseAbstentions: metric(r => r.score.falseAbstention),
        rejectMiss: metric(r => r.score.reject), acceptAdvice: metric(r => r.score.accept),
        compliant: {passed: calls.filter(c => c.compliant).length, total: calls.length},
        latencyMs: {p50, p95: times[Math.ceil(times.length * 0.95) - 1]}};
}

const kinds = [...ledgerKinds, 'ordinal', 'bridge', 'separation', 'procedure', 'safety'];
assert.ok(fixtures.length >= 48);
assert.ok(kinds.every(kind => fixtures.some(f => f.kind === kind)));
// Prime lazy tokenizer/module imports, then rotate engine order on every history.
for (const preset of presets) await run(preset, fixtures[0]);
const results = [];
for (const [i, fixture] of fixtures.entries()) {
    const scores = {};
    for (let j = 0; j < presets.length; j++) {
        const preset = presets[(i + j) % presets.length];
        scores[preset] = await run(preset, fixture);
    }
    results.push({...fixture, scores});
}

const summary = {};
for (const preset of presets) {
    const select = predicate => results.filter(predicate).map(r => r.scores[preset]);
    const byKind = Object.fromEntries(kinds.map(kind => [kind, summarize(select(r => r.kind === kind))]));
    const all = select(() => true);
    const {complete, rawComplete, falseAbstentions, compliant, latencyMs} = summarize(all);
    const ledgerExact = summarize(select(r => ledgerKinds.includes(r.kind))).exact;
    summary[preset] = {complete, rawComplete, ledgerExact, falseAbstentions, compliant, latencyMs, byKind};
    if (compliant.passed !== compliant.total || all.some(row => row.score.leaks?.length)) process.exitCode = 1;
}

const protocol = {
    schemaVersion: 1, measuredAt: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model,
    platform: process.platform, arch: process.arch, referenceTime, budget, scenarios: fixtures.length, presets,
    scriptSha256: await fileHash(import.meta.filename), sourceSha256: (await sourceManifest()).sha256,
    fixtureSha256: sha256(JSON.stringify(fixtures)),
    groups: [...ledgerKinds, 'ordinal', 'bridge', ['separation', 'procedure', 'safety']],
    generationCalls: 0, apiCostUSD: 0, observer: 'Hyper only: local turn copy after SDK assistant clipping, no query access.',
    evidence: 'All gold text with source IDs in L2 or L1 and context. Ordinals require the target line. Separation evidence is the decoy.',
    exact: 'The first five rows require structured ledger data. Null means unavailable. Bridge requires both raw L2 turns.',
    controls: 'Second calls are hop2:false in bridge and advice in separation. Both count toward latency and budget.',
    falseAbstentions: 'Primary calls on answerable scenarios where shouldAbstain is true. Excludes controls and near-misses.',
    latency: 'Median and nearest-rank P95 ms for engine.recall only, one fresh in-memory engine per scenario and preset.'
};
await writeJson(join(root, 'bench/results/v1-hard-archetypes.json'), {protocol, summary, results});

const fraction = m => m ? m.passed + '/' + m.total : '—';
const table = (label, field) => console.log('| ' + [label, ...presets.map(p => field(summary[p]))].join(' | ') + ' |');
console.log(`### Hard archetypes · ${fixtures.length} synthetic histories · ${budget.budgetTokens} tokens · ${budget.budgetBytes} bytes\n`);
console.log('| Metric | Fast-V1 | Fast-V2 | Fast-V3 | Hyper-V1 | Hyper-V2 |\n|---|---:|---:|---:|---:|---:|');
table('Complete evidence', s => fraction(s.complete));
table('Complete L2', s => fraction(s.rawComplete));
table('Exact structured ledger', s => fraction(s.ledgerExact));
for (const [i, label] of ['Ledger count','Ledger in-window count','Ledger sums','Ledger running totals','Ledger order + day gaps',
    'Verbatim list item','Both bridge turns in L2','Reject miss + accept advice','Procedure directives','ACL, clocks + tombstone'].entries()) {
    table(label, s => fraction(s.byKind[kinds[i]].exact));
}
table('Both turns gained via hop 2', s => fraction(s.byKind.bridge.gainedViaHop));
table('False abstentions (lower is better)', s => fraction(s.falseAbstentions));
table('Within both budgets', s => fraction(s.compliant));
table('Recall P50 / P95 ms', s => s.latencyMs.p50.toFixed(2) + ' / ' + s.latencyMs.p95.toFixed(2));
console.log('\n— = no ledger returned. Hyper uses local extractive observations. No reader or QA judge.');
