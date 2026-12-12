import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeQuerySignals, buildEvidenceLedger, extractQuantities, renderLedger} from '../src/core/ledger.mjs';
import {QueryPlanner} from '../src/core/planner.mjs';
import {countTokens} from '../src/core/tokenizer/count.mjs';

const referenceTime = '2024-05-31';
const turn = (sourceId, text, occurredAt = '2024-05-10', extra = {}) =>
    ({sourceId, speaker: 'user', role: 'user', sessionId: 's-' + sourceId, text, occurredAt, ...extra});
const observation = (id, content, sourceIds, sessionId, timeline = '2024-05-10') =>
    ({id, content, sourceIds, observation: {sessionId}, timeline});
const build = (query, l2Evidence, options) => buildEvidenceLedger({query, referenceTime, l2Evidence, ...options});
const compact = text => extractQuantities(text).map(({unit, value, delta}) => [unit, value, delta]);
const empty = {text: '', sourceIds: [], tokens: 0, bytes: 0, sectionsIncluded: []};

test('bilingual signal grammar does not force unrelated sections', () => {
    const groups = {
        needsCount: 'how many|number of|COUNT|how often|how many times|list all|多少|几次|几个|几种|一共|总共|列出所有',
        needsSum: 'total|how much|altogether|combined|in total|sum|spent|saved|cost|总共花|一共花|合计|累计|总计',
        needsDelta: 'now|currently|left|remaining|after adding|altogether now|current total|现在有多少|目前有|还剩',
        needsOrder: 'chronological|earliest|latest|order|first|before|after|which came first|先后|顺序|最早|最晚',
        needsDuration: 'how long|how many days|how many weeks|how many months|how many years|between|elapsed|apart|ago|多久|多少天|相隔|间隔',
        needsAssistantRecall: 'you gave|you recommended|you suggested|you listed|you wrote|parameter|rotation|recipe|schedule|table|list|code|snippet|你之前给|你推荐的|你列出的|第3个|27th',
        currencyHint: '$|€|£|¥|￥|money|spend|spent|cost|price|budget|save|saved|dollar|yen|yuan|花|钱|元|费用|省'
    };
    for (const [key, phrases] of Object.entries(groups)) for (const query of phrases.split('|')) {
        assert.equal(analyzeQuerySignals(query)[key], true, key + ' ' + query);
    }
    const simple = analyzeQuerySignals('Who owns the blue bicycle?');
    for (const key of Object.keys(groups)) assert.equal(simple[key], false);
    assert.equal(simple.chinese, false);
    const zh = analyzeQuerySignals('第3个建议、第三条和第十二项');
    assert.equal(zh.chinese, true);
    assert.deepEqual(zh.ordinals, [3,12]);
    assert.deepEqual(analyzeQuerySignals('1st 2nd 3rd 27th 27th').ordinals, [1,2,3,27]);
});

test('rolling windows use calendar arithmetic, clamp leap days, and respect explicit plan bounds', async () => {
    const at = (query, ref = referenceTime, plan) => analyzeQuerySignals(query, {referenceTime: ref, plan}).timeWindows;
    for (const [phrase, start] of [
        ['in the last month','2024-04-30'], ['past 4 months','2024-01-31'], ['last 30 days','2024-05-01'],
        ['last two weeks','2024-05-17'], ['past a year','2023-05-31'], ['past twelve months','2023-05-31'],
        ['最近一个月','2024-04-30'], ['过去四个月','2024-01-31'], ['近三个月','2024-02-29'], ['近两周','2024-05-17']
    ]) assert.deepEqual(at(phrase), [{from: Date.parse(start), to: Date.parse(referenceTime)}], phrase);
    assert.equal(at('past one year', '2024-02-29')[0].from, Date.parse('2023-02-28'));
    assert.deepEqual(at('last month'), [{from: Date.parse('2024-04-01'), to: Date.parse('2024-05-01') - 1}]);
    assert.deepEqual(at('in 2023'), at('2023年'));
    assert.deepEqual(at('in 2023'), [{from: Date.parse('2023-01-01'), to: Date.parse('2024-01-01') - 1}]);
    assert.deepEqual(analyzeQuerySignals('past two months').timeWindows, []);
    const custom = {windows: [{from:'2024-01-03', to:'2024-01-04', hint:'narrow'}]};
    assert.deepEqual(at('past 4 months', referenceTime, custom), [{from:Date.parse('2024-01-03'),to:Date.parse('2024-01-04')}]);
    for (const query of ['in the last month','yesterday']) {
        const plan = await new QueryPlanner().plan(query, {referenceTime});
        assert.deepEqual(at(query, referenceTime, plan), at(query));
    }
});

test('currency marks, suffixes and decimal values stay attached to the original substring', () => {
    const amounts = ['$1,250.50','USD 45','¥12,000','￥500','€80','£25','150 dollars','30 bucks','200元','50块'];
    const result = extractQuantities(amounts.join(', '));
    assert.deepEqual(result.map(q => q.raw), amounts);
    assert.ok(result.every(q => q.kind === 'currency' && q.delta === 0));
    assert.deepEqual(result.map(q => q.value), [1250.5,45,12000,500,80,25,150,30,200,50]);
    assert.deepEqual(result.map(q => q.unit), ['USD','USD','JPY','CNY','EUR','GBP','USD','USD','CNY','CNY']);
    assert.deepEqual(compact('I bought a $50 coat.'), [['USD',50,1]]);
});

test('duration units, fractions, word numbers and Chinese classifiers', () => {
    const durations = extractQuantities('4 years, 3 months, 2 weeks, 10 days, 1.5 hours, 30 minutes, 两年，三个月，5天，2小时，十分钟');
    assert.ok(durations.every(q => q.kind === 'duration'));
    assert.deepEqual(durations.map(q => [q.unit,q.value]), [
        ['year',4],['month',3],['week',2],['day',10],['hour',1.5],['minute',30],
        ['year',2],['month',3],['day',5],['hour',2],['minute',10]
    ]);
    assert.deepEqual(compact('one day, twenty weeks, a month, an hour, half an hour, half a year, half day'),
        [['day',1,0],['week',20,0],['month',1,0],['hour',1,0],['hour',0.5,0],['year',0.5,0],['day',0.5,0]]);
    assert.deepEqual(compact('37 coins, 1,250 followers, 2 plants, 5 books, 3 times, 5次，3个，2本'),
        [['coin',37,0],['follower',1250,0],['plant',2,0],['book',5,0],['time',3,0],['次',5,0],['个',3,0],['本',2,0]]);
});

test('absolute observations and signed updates are local to the governing phrase', () => {
    for (const verb of ['added','gained','bought','acquired','earned','received','another','extra']) {
        assert.deepEqual(compact(verb + ' 4'), [['item',4,1]]);
    }
    for (const verb of ['lost','sold','spent','gave away','returned','removed','dropped']) {
        assert.deepEqual(compact(verb + ' 3'), [['item',3,-1]]);
    }
    for (const verb of ['have','has','total','currently']) assert.deepEqual(compact(verb + ' 37 coins'), [['coin',37,0]]);
    assert.deepEqual(compact('I had 37 coins, bought 4 more coins, sold 2, now have 39 coins.'),
        [['coin',37,0],['coin',4,1],['item',2,-1],['coin',39,0]]);
    assert.deepEqual(compact('4 more coins, spent $12 and earned $20'), [['coin',4,1],['USD',12,-1],['USD',20,1]]);
    const zh = extractQuantities('有3个，共2本。新增3个、又买2本、增加了3个，多了2个、涨了4个。少了2个、卖了3本、花了4元、减少5次。');
    assert.deepEqual(zh.map(q => q.delta), [0,0,1,1,1,1,1,-1,-1,-1,-1]);
});

test('calendar dates, IDs and list ordinals do not become quantities, while academic spans do', () => {
    assert.deepEqual(extractQuantities('2023-05-14, 2023/5/14, May 14, April 15, pre-1920, 1920, 2023年5月14日, 12:30, ' +
        'ID 123 books, code 42, #517 coins, 27th parameter, 第3个建议，2018–2010, A-123, 5/12/2024'), []);
    for (const raw of ['2010–2014','2010-2014','from 2010 to 2014','2010年到2014年']) {
        assert.deepEqual(extractQuantities(raw), [{kind:'duration',unit:'year',value:4,raw,delta:0}]);
    }
});

test('matching L1 and L2, same-day paraphrases and duplicate raw excerpts count once, independent sessions survive', () => {
    const observations = [
        observation('obs1','Acquired 2 plants',['t1'],'s-t1'),
        observation('obs2','I bought 2 plants!',['copy'],'s-t1'),
        observation('obs3','I bought 2 plants.',['t2'],'s-t2'),
        observation('obs4','I received a plant.',['t3'],'s-t2','2024-05-12')
    ];
    const l2 = [turn('t1','I bought 2 plants.'),turn('t1','Two plants'),turn('noise','I bought 3 books.',undefined,{score:99}),
        turn('watering','I watered my plants.'),turn('advice','Buy more plants.',undefined,{role:'assistant'})];
    const ledger = build('How many plants did I acquire?', l2, {observations});
    const {sessionTally:t,matchedItems} = ledger;
    assert.equal(t.totalDistinctItems,3);
    assert.equal(t.totalDistinctSessions,2);
    assert.equal(t.inWindowDistinctItems,3);
    assert.equal(t.bySession.find(row => row.sessionId === 's-t2').items.length,2);
    assert.deepEqual(matchedItems.find(row => row.id === 't1').sourceIds,['t1','copy']);
    assert.deepEqual(new Set(ledger.sourceIds),new Set(['t1','copy','t2','t3']));
    assert.equal(ledger.numericAggregations.sums[0].total,5);
    assert.deepEqual(JSON.parse(JSON.stringify(ledger)),ledger);
    assert.deepEqual(build('How many plants did I acquire?',l2.toReversed(),{observations:observations.toReversed()}),ledger);
    const out = renderLedger(ledger);
    assert.match(out.text,/^Layer 0 — Verified Evidence Ledger\n2 distinct sessions \/ 3 items/u);
    assert.deepEqual(out.sectionsIncluded,['count']);
    assert.match(out.text,/2024-05-10, Δ21d, s-t1, t1,copy/u);
    assert.deepEqual(observations[0].sourceIds,['t1']);
});

test('one session can span a boundary and totals distinguish a rolling month, four months and a calendar year', () => {
    const rows = ['2023-12-31','2024-01-31','2024-04-29','2024-04-30','2024-05-31','2024-06-01']
        .map((date,i) => turn('t'+i,'I bought a plant.',date,{sessionId:i < 4 ? 'early':'late'}));
    for (const [window,n,sessions] of [['in the last month',2,2],['in 2023',1,1],['past 4 months',4,2]]) {
        const ledger = build('How many plants did I acquire ' + window + '?', rows);
        assert.equal(ledger.sessionTally.totalDistinctItems,6);
        assert.equal(ledger.sessionTally.inWindowDistinctItems,n);
        assert.equal(ledger.sessionTally.inWindowDistinctSessions,sessions);
        assert.ok(renderLedger(ledger).text.includes('in-window ' + sessions + ' distinct sessions / ' + n + ' items'));
    }
    const zh = build('我最近一个月一共买了几盆植物？',rows.map(row => ({...row,text:'我买了一盆植物。'})));
    assert.equal(zh.sessionTally.inWindowDistinctItems,2);
    assert.match(renderLedger(zh).text,/第 0 层.*证据账本[\s\S]*窗口内 2 个不同会话 \/ 2 条记录/u);
});

test('only scoped nonempty source references flow to every level, including historical records and relations', () => {
    const ledger = build('How many books?', [
        turn('a','I have 3 books.',undefined,{sourceIds:['forged']}),
        turn('','I have 4 books.'),turn('bad\0id','I have 5 books.'),turn('ask','Do I own 3 books?'),
        {id:'no-source',text:'7 books'}, {sourceIds:['b'],text:'2 books'}
    ], {observations:[
        observation('fake','5 books',[]), observation('partial','7 books',['a',' ']),
        {id:'invalid',content:'4 books',sourceId:'invalid'}, {id:'bad',content:'books',sourceIds:'x'},
        observation('good','6 books',['c'],'s-c')
    ], relations:[{subject:'Alice', predicate:'owns', objectText:'9 books', sourceIds:['d'], validFrom:'2024-04-20'}],
    historicalStates:[turn('e','I had 12 books.','2023-01-01'),{content:'4 books',sourceIds:['f'],eventTime:{from:'2024-04-21',to:'2024-04-23'}}]});
    const valid = new Set(['a','b','c','d','e','f']);
    function verify(value) {
        if (!value || typeof value !== 'object') return;
        if ('sourceIds' in value) assert.ok(value.sourceIds.length && value.sourceIds.every(id => valid.has(id)));
        for (const child of Object.values(value)) verify(child);
    }
    verify(ledger);
    verify(renderLedger(ledger));
    assert.deepEqual(new Set(ledger.sourceIds),valid);
    assert.equal(ledger.matchedItems.at(-1).effectiveLabel,null);
    assert.equal(ledger.matchedItems.find(row => row.id === 'f').basis,'eventTime');
    assert.equal(ledger.chronology.ordered.length,5);
    assert.ok(!JSON.stringify(ledger).includes('forged'));
});

test('sum repeated equal prices once per distinct payment, separate currencies and retain full and windowed totals', () => {
    const rows = [
        turn('a','I spent $50 on hiking gear.'), turn('b','I paid $120 for hiking gear.'),turn('c','Hiking gear cost $50.'),
        turn('d','Hiking gear cost ¥12,000.'),turn('e','I spent $10 on hiking gear.','2023-12-20'),
        turn('f','I spent $95 on hiking tours.'),turn('g','I saved $80 on hiking gear.'),turn('h','I paid $30 for coffee.')
    ];
    const observations = [observation('a1','Hiking gear cost $50.',['a'],'s-a'),
        observation('summary','Hiking gear cost $170.',['a','b'],'s-a')];
    const ledger = build('How much did I spend on hiking gear in the past 4 months?',rows,{observations});
    const {sums} = ledger.numericAggregations;
    assert.equal(sums.length,2);
    const usd = sums.find(q => q.unit === 'USD'), jpy = sums.find(q => q.unit === 'JPY');
    assert.deepEqual([usd.total,usd.inWindowTotal,usd.count],[230,220,4]);
    assert.deepEqual(usd.sourceIds,['e','a','b','c']);
    assert.deepEqual(usd.items.map(row => row.raw),['$10','$50','$120','$50']);
    assert.deepEqual([jpy.total,jpy.inWindowTotal,jpy.count],[12000,12000,1]);
    const out = renderLedger(ledger);
    assert.match(out.text,/USD in-window sum = 220 \(3 items\).*?\$50 \[a\] \+ \$120 \[b\] \+ \$50 \[c\]/u);
    assert.match(out.text,/JPY in-window sum = 12000/u);
    assert.deepEqual(out.sourceIds,['a','b','c','d']);
    assert.deepEqual(out.sectionsIncluded,['sum']);
    assert.doesNotMatch(out.text,/\$10|\$170|12220/u);
    const simple = build('How much did I spend?',rows.slice(0,3));
    assert.equal(simple.numericAggregations.sums[0].total,220);
    assert.match(renderLedger(simple).text,/USD sum = 220/u);
});

test('only the relevant sentence contributes dates and prices, with exact decimal sums and independent shared antecedents', () => {
    const ledger = build('How much did I spend on plants?', [
        turn('a','Yesterday I bought coffee for $5. On May 14 I bought plants for $0.10.'),
        turn('b','I spent $0.20 on plants.'),turn('c','I earned $100 selling plants.'),
        turn('d','I spent 2 days watering plants.')
    ]);
    assert.equal(ledger.matchedItems.find(row => row.id === 'a').effectiveLabel,'2024-05-14');
    assert.equal(ledger.numericAggregations.sums[0].total,0.3);
    assert.equal(ledger.numericAggregations.sums.length,1);
    const shared = build('How much did I spend?',[],{observations:[
        observation('a','I paid $50.',['intro','first'],'s'), observation('b','I paid $120.',['intro','next'],'s')
    ]});
    assert.equal(shared.numericAggregations.sums[0].total,170);
    assert.deepEqual(shared.sourceIds,['intro','first','next']);
    const saved = build('How much money have I saved?',[
        turn('a','I saved $40.'),turn('b','I spent $90.'),turn('c','I earned $12.')
    ]);
    assert.deepEqual(saved.sourceIds,['a']);
    const zh = build('我一共花了多少钱？',[turn('a','花了50元'),turn('b','买菜花了30块'),turn('c','我省了20元')]);
    assert.match(renderLedger(zh).text,/CNY 合计 = 80/u);
});

test('year spans, explicit durations, counts and currency have independent typed totals', () => {
    const ledger = build('What are my total years of school?',[
        turn('a','Arcadia High School: 2010–2014'),turn('b','College: from 2014 to 2018'),
        turn('c','Summer school took 10 days, 3 books and $35.'),turn('d','I worked at the bank for 10 years.')
    ]);
    const {sums} = ledger.numericAggregations;
    assert.deepEqual(sums.map(({kind,unit,total}) => [kind,unit,total]),
        [['duration','year',8],['duration','day',10],['count','book',3],['currency','USD',35]]);
    assert.deepEqual(sums[0].sourceIds,['a','b']);
    assert.match(renderLedger(ledger).text,/year sum = 8/u);
    assert.equal(ledger.matchedItems[0].basis,'source_phrase');
    assert.equal(ledger.matchedItems[0].daysFromRef,null);
});

test('chronological trajectories support signed updates, newer absolute resets and arithmetic citations', () => {
    const rows = [turn('a','I have 37 coins.','2024-05-10'),turn('b','I bought 4 more coins.','2024-05-20')];
    const query = 'How many coins do I have now?';
    const ledger = build(query,rows.toReversed());
    const [trajectory] = ledger.numericAggregations.stateTrajectories;
    assert.deepEqual([trajectory.unit,trajectory.baseline,trajectory.latestAbsolute,trajectory.runningTotal],['coin',37,37,41]);
    assert.deepEqual(trajectory.steps.map(step => [step.delta,step.runningTotal,step.sourceIds]),[[0,37,['a']],[1,41,['b']]]);
    assert.match(renderLedger(ledger).text,/37 \[a\] \+ 4 \[b\] = 41/u);
    const revised = build('What is my current total of coins?',[
        ...rows,turn('c','I currently have 60 coins.','2024-05-21'),turn('d','I sold 3.','2024-05-22')
    ]);
    const [reset] = revised.numericAggregations.stateTrajectories;
    assert.deepEqual([reset.latestAbsolute,reset.runningTotal],[60,57]);
    assert.deepEqual(reset.steps.map(q => q.runningTotal),[37,41,60,57]);
    assert.deepEqual(reset.sourceIds,['a','b','c','d']);
    const out = renderLedger(revised);
    assert.deepEqual(out.sectionsIncluded,['trajectory']);
    assert.deepEqual(out.sourceIds,['c','d']);
    assert.match(out.text,/60 \[c\] − 3 \[d\] = 57/u);
});

test('bare deltas require an unambiguous preceding baseline and compatible speaker', () => {
    const query = 'How many followers do I have now?';
    const ledger = build(query,[
        turn('x','I gained 12.','2024-05-09'),turn('a','I had 1,250 followers.'),
        turn('b','I gained 150.','2024-05-12'),turn('c','I lost 20.','2024-05-13',{speaker:'Alex'}),
        turn('d','I bought 3 books.','2024-05-14')
    ]);
    assert.equal(ledger.numericAggregations.stateTrajectories[0].runningTotal,1400);
    assert.deepEqual(ledger.sourceIds,['a','b']);
    assert.match(renderLedger(ledger).text,/1,250 \[a\] \+ 150 \[b\] = 1,400/u);
    const ambiguous = build(query,[turn('a','I have 10 followers and 5 coins.'),turn('b','I gained 30.','2024-05-11')]);
    assert.deepEqual(ambiguous.numericAggregations.stateTrajectories,[]);
    assert.deepEqual(ambiguous.sourceIds,['a']);
    const zh = build('我现在有多少个硬币？',[turn('a','我有37个硬币。'),turn('b','我又买了4个硬币。','2024-05-11')]);
    assert.equal(zh.numericAggregations.stateTrajectories[0].runningTotal,41);
    assert.match(renderLedger(zh).text,/变化 37 \[a\] \+ 4 \[b\] = 41/u);
});

test('relative events use their own utterance clock and UTC calendar days across month and week boundaries', () => {
    const rows = [
        turn('jog','I completed my 10th jog last Sunday.','2024-03-18T00:05:00Z'),
        turn('recovery','I recovered a month ago.','2024-03-31T23:59:00Z')
    ];
    const ledger = build('How many days between recovery and my 10th jog?',rows,{referenceTime:'2024-03-20'});
    assert.deepEqual(ledger.chronology.ordered.map(row => [row.dateLabel,row.daysFromRef,row.basis]),
        [['2024-02-29',20,'source_phrase'],['2024-03-17',3,'source_phrase']]);
    const [pair] = ledger.chronology.pairwiseIntervals;
    assert.deepEqual([pair.minDays,pair.maxDays,pair.sourceIds],[17,17,['recovery','jog']]);
    assert.equal(ledger.alignment.nearMissRisk,'low');
    assert.match(renderLedger(ledger).text,/2024-02-29 → 2024-03-17 = 17 calendar days/u);
    assert.deepEqual(ledger.numericAggregations.sums,[]);
    const flights = build('Order my flights from earliest to latest',[
        turn('r','Flight to Zurich','2024-05-19'),turn('b','I took a flight yesterday.','2024-05-18'),
        turn('a','My flight was two weeks ago.','2024-05-20')
    ]);
    assert.deepEqual(flights.chronology.ordered.map(row => row.dateLabel),['2024-05-06','2024-05-17','2024-05-19']);
    assert.equal(flights.chronology.ordered.at(-1).basis,'report_time');
    const text = renderLedger(flights).text;
    assert.match(text,/2024-05-06[\s\S]*2024-05-17[\s\S]*2024-05-19, Δ12d reported/u);
});

test('Chinese week ranges preserve uncertainty instead of manufacturing a precise interval', () => {
    const ledger = build('两次跑步相隔多少天？',[
        turn('a','上周我跑步了。','2024-05-15'),turn('b','昨天跑步。','2024-05-15')
    ]);
    assert.deepEqual(ledger.matchedItems.map(row => [row.effectiveLabel,row.daysFromRef]),[
        ['2024-05-06–2024-05-12',null],['2024-05-14',17]
    ]);
    const [pair] = ledger.chronology.pairwiseIntervals;
    assert.deepEqual([pair.minDays,pair.maxDays],[2,8]);
    assert.match(renderLedger(ledger).text,/2–8 天/u);
    const same = build('Order flights', [turn('z','Flight to Paris.'),turn('a','Flight to London.')]);
    assert.deepEqual(same.sourceIds,['a','z']);
    assert.equal(same.chronology.pairwiseIntervals[0].minDays,0);
});

test('chronology retains the top twelve dated events and eight relevant intervals before chronological display', () => {
    const turns = Array.from({length:16},(_,i) => turn('f'+i,'Flight to city '+i,Date.UTC(2024,0,i+1),{score:i/16}));
    const ledger = build('Order flights',turns.toReversed());
    assert.equal(ledger.matchedItems.length,16);
    assert.deepEqual(ledger.chronology.ordered.map(row => row.sourceIds[0]),turns.slice(4).map(row => row.sourceId));
    assert.equal(ledger.chronology.pairwiseIntervals.length,8);
    assert.deepEqual(ledger.chronology.pairwiseIntervals[0].sourceIds,['f14','f15']);
});

test('assistant recall selects the exact ordinal window, even late in a numbered list, and rejects user echoes', () => {
    const query = 'What was the 27th parameter you listed?';
    const assistant = {role:'assistant',speaker:'assistant'};
    const decoys = [turn('echo','You listed the 27th parameter.'),turn('answer','The 26th parameter was contrast.',undefined,assistant)];
    const miss = build(query,decoys);
    assert.equal(miss.alignment.ordinalTargetFound,false);
    assert.equal(miss.alignment.nearMissRisk,'high');
    assert.match(renderLedger(miss).text,/Caution.*#27/u);
    const list = 'Parameters\n' + Array.from({length:26},(_,i) => (i+1) + '. setting').join('\n') + '\n27. opacity';
    const hit = build(query,[...decoys,turn('answer',list,undefined,assistant)]);
    assert.deepEqual(hit.sourceIds,['answer']);
    assert.equal(hit.alignment.ordinalTargetFound,true);
    assert.equal(hit.alignment.nearMissRisk,'low');
    assert.match(renderLedger(hit).text,/Assistant \[answer\].*27\. opacity/u);
    const zh = build('你之前给我的第3个建议是什么？',[turn('reply','第3个建议是早睡。',undefined,assistant)]);
    assert.equal(zh.alignment.ordinalTargetFound,true);
    assert.match(renderLedger(zh).text,/助手 \[reply\] 第3个建议是早睡/u);
    const recipe = build('Which recipe did you recommend?', [turn('r','The recipe was plum cake.',undefined,assistant)]);
    assert.match(renderLedger(recipe).text,/plum cake/u);
});

test('missing attributes, names, and specific numbers warn on decoys without inventing unsupported answers', () => {
    const query = 'What was the title of my Harvard poster?';
    const partial = build(query,[turn('p','I presented my Harvard poster.')]);
    assert.equal(partial.alignment.nearMissRisk,'high');
    assert.deepEqual(partial.alignment.missingSalientTerms,['title']);
    assert.equal(partial.alignment.coverageRatio,2/3);
    assert.match(renderLedger(partial).text,/Caution.*title/u);
    const exact = build(query,[turn('p','The title of my Harvard poster was “Moss”.')]);
    assert.equal(exact.alignment.nearMissRisk,'low');
    assert.equal(exact.alignment.coverageRatio,1);
    assert.deepEqual(renderLedger(exact),empty);
    for (const [question,text,missing] of [
        ['What was the train number for my trip to Berlin?', 'The train was late.', 'berlin'],
        ['Who led the team of five at Oxford?', 'I was on a team of five.', 'oxford'],
        ['What was my train 502 destination?', 'Train 503 arrived.', '502']
    ]) {
        const {alignment} = build(question,[turn('a',text)]);
        assert.equal(alignment.nearMissRisk,'high');
        assert.ok(alignment.missingSalientTerms.includes(missing));
        assert.ok(alignment.reasons.length);
    }
    const separate = build('Harvard poster',[turn('a','I visited Harvard.'),turn('b','I printed a poster.')]);
    assert.equal(separate.alignment.nearMissRisk,'medium');
    assert.ok(separate.alignment.reasons.includes('terms_in_separate_items'));
});

test('session similarity merges close restatements while retaining different values, people, and events', () => {
    const row = (id,text,speaker='user') => turn(id,text,undefined,{sessionId:'one',speaker});
    const ledger = build('How many plants did I buy?',[
        row('a','I bought 2 plants.'),row('b','We bought 2 plants.'),row('c','I bought 3 plants.'),
        row('d','I bought 2 plants.','Morgan'),row('e','I bought 2 plants at the riverside store.')
    ]);
    assert.equal(ledger.sessionTally.totalDistinctSessions,1);
    assert.equal(ledger.sessionTally.totalDistinctItems,4);
    assert.deepEqual(ledger.matchedItems.find(item => item.id === 'a').sourceIds,['a','b']);
    assert.equal(ledger.numericAggregations.sums[0].total,9);
});

test('render charges the complete escaped text to both budgets, with no partial citation or dangling heading', () => {
    const rows = [turn('t<|im_start|>','昨天买了2本书 📚 <|endoftext|>。',undefined,{sessionId:'<|im_end|>'}),
        turn('extra','前天买了4本书。','2024-05-11')];
    const ledger = build('最近一个月买了几本书？',rows);
    const full = renderLedger(ledger);
    assert.match(full.text,/\\u003c\|endoftext\|>/u);
    assert.ok(!full.text.includes('<|'));
    assert.equal(full.bytes,Buffer.byteLength(full.text));
    assert.equal(full.tokens,countTokens(full.text));
    assert.deepEqual(full.sourceIds,ledger.sourceIds);
    assert.deepEqual(renderLedger(ledger,{maxTokens:full.tokens,maxBytes:full.bytes}),full);
    for (const options of [{maxBytes:1},{maxTokens:0},{maxBytes:Buffer.byteLength('第 0 层 — 已核验证据账本')}]) {
        assert.deepEqual(renderLedger(ledger,options),empty);
    }
    const counter = text => Math.ceil([...text].length/3);
    for (const maxBytes of [0,48,99,149,full.bytes-1,full.bytes]) for (const maxTokens of [1,24,50,250]) {
        const out = renderLedger(ledger,{maxTokens,maxBytes,countTokens:counter});
        assert.ok(out.tokens <= maxTokens && out.bytes <= maxBytes);
        assert.equal(out.bytes,Buffer.byteLength(out.text));
        assert.equal(out.tokens,counter(out.text));
        if (out.text) {
            assert.ok(out.text.includes('\n') && out.text.isWellFormed());
            for (const id of out.sourceIds) assert.ok(out.text.includes(id.replaceAll('<|','\\u003c|')));
        } else assert.deepEqual(out,empty);
    }
});

test('tight arithmetic budget keeps a complete sourced total and excludes unrendered groups', () => {
    const ledger = build('How much did I spend?',[
        turn('a','I spent $50.'),turn('b','I spent $120.'),turn('c','I spent $50.'),turn('d','I spent ¥500.')
    ]);
    const expected = 'Layer 0 — Verified Evidence Ledger\nUSD sum = 220 (3 items) [a,b,c]';
    const out = renderLedger(ledger,{maxTokens:expected.length,countTokens:text => text.length});
    assert.equal(out.text,expected);
    assert.deepEqual(out.sourceIds,['a','b','c']);
    assert.equal(out.tokens,expected.length);
    assert.match(renderLedger(ledger,{chinese:true}).text,/第 0 层.*\nUSD 合计 = 220/u);
    const old = build('How much did I spend in 2023?', [turn('a','I spent $30.')]);
    assert.equal(old.numericAggregations.sums[0].inWindowTotal,0);
    assert.deepEqual(renderLedger(old),empty);
});

test('empty, unrelated and ungrounded inputs never produce a ledger block', () => {
    const rows = [turn('a','I baked bread.',undefined,{score:1})];
    for (const ledger of [build('', rows),build('Who is Alice?',rows),build('How many projects?',rows),
        build('How many times did I bake?',[]),build('How many books?',[],{observations:[{id:'x',content:'7 books'}]})]) {
        assert.deepEqual(ledger.matchedItems,[]);
        assert.deepEqual(ledger.sourceIds,[]);
        assert.deepEqual(renderLedger(ledger),empty);
    }
    const undated = buildEvidenceLedger({query:'Order flights',l2Evidence:[{sourceId:'x',text:'A flight to Rome.'}]});
    assert.deepEqual(undated.chronology.ordered,[]);
    assert.deepEqual(renderLedger(undated),empty);
});

test('spending excludes budgets, plans, negation, income and savings even in the same turn', () => {
    const ledger = build('How much did I spend?',[
        turn('a','I spent $50. I saved $70.'),turn('b','My budget was $2,000.'),
        turn('c','I plan to spend $500.'),turn('d','I did not spend $100.'),
        turn('e','I spent $50, earned $25 and saved $10.')
    ]);
    assert.deepEqual(ledger.sourceIds,['a','e']);
    assert.equal(ledger.numericAggregations.sums[0].total,100);
    assert.doesNotMatch(renderLedger(ledger).text,/\$(?:500|10|70|25)/u);
    const count = build('How many times did I bake?',[
        turn('a','I did not bake.'),turn('b','I will bake tomorrow.'),turn('c','I baked one loaf yesterday.')
    ]);
    assert.deepEqual(count.sourceIds,['c']);
    const premise = build('How many weddings did I attend in 2023?', [turn('a','I saw the wedding on TV in 2023.')]);
    assert.equal(premise.alignment.nearMissRisk,'high');
    assert.deepEqual(premise.alignment.missingSalientTerms,['attend']);
    assert.match(renderLedger(premise).text,/Caution.*attend/u);
});

test('a list header supports another excerpt of the same source only, and a cardinal is not an ordinal', () => {
    const query = 'What was the 27th parameter you gave me?';
    const answer = (id,text) => turn(id,text,undefined,{role:'assistant',speaker:'assistant'});
    const header = answer('list','Parameters\n1. first');
    const miss = build(query,[header,answer('age','I turned 27.'),answer('recipe','Recipe\n27. Add flour.')]);
    assert.equal(miss.alignment.ordinalTargetFound,false);
    assert.deepEqual(miss.sourceIds,['list']);
    const hit = build(query,[header,answer('list','27. opacity')]);
    assert.equal(hit.alignment.ordinalTargetFound,true);
    assert.equal(hit.alignment.nearMissRisk,'low');
    assert.deepEqual(hit.sourceIds,['list']);
    assert.match(renderLedger(hit).text,/27\. opacity/u);
});

test('mixed Chinese expense clauses, reconciled subtotals and quantity modifiers retain only the grounded contributions', () => {
    const zh = build('我最近一个月一共花了多少钱？', [turn('a','我买书花了30元，省了20元。'),turn('b','我没花100元。')]);
    assert.equal(zh.numericAggregations.sums[0].total,30);
    const receipt = build('How much did I spend in total?', [
        turn('receipt','I spent $50 and $70. The total was $120.'),turn('separate','I paid $120.')
    ]);
    const [usd] = receipt.numericAggregations.sums;
    assert.deepEqual(usd.items.map(q => q.value),[50,70,120]);
    assert.deepEqual(usd.items.map(q => q.delta),[-1,-1,-1]);
    assert.equal(usd.total,240);
    assert.deepEqual(compact('I gained 150 new followers.'),[['follower',150,1]]);
    assert.deepEqual(compact('3 movies, two boxes, 5 stories. 第十个建议'),[['movie',3,0],['box',2,0],['story',5,0]]);
});
