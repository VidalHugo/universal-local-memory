import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileHash, root, sha256} from './files.mjs';
import {crossEventCases} from './fixtures/zh-cross-event.mjs';

export const datasets = {
    locomo: {
        file: '.cache/locomo10.json',
        url: 'https://raw.githubusercontent.com/snap-research/locomo/cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc/data/locomo10.json',
        sha256: '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4'
    },
    longmemeval: {
        file: '.cache/longmemeval_s_cleaned.json',
        url: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json',
        sha256: 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442'
    },
    'zh-cross-event': {file: 'bench/fixtures/zh-cross-event.mjs'},
    'zh-paraphrases': {
        file: 'bench/fixtures/zh-paraphrases.json',
        background: 'research/upstream/REMP/data/凉宫春日的忧郁.json',
        backgroundUpstreamSha256: 'e747d5cc40a816c44d7bbcf3368e2d6b8c36788867aeae573badfb5afd64d729',
        backgroundUrl: 'https://raw.githubusercontent.com/DreamFragrance/REMP/375965475e78d44b0645938c451b17dddaa9ab31/data/' +
            encodeURIComponent('凉宫春日的忧郁.json')
    }
};

export const locomoCategories = ['Cat-1 Multi-Hop', 'Cat-2 Temporal', 'Cat-3 Open-Domain',
    'Cat-4 Single-Hop', 'Cat-5 Adversarial/Abstention'];
export const longmemCategories = ['single-session-user', 'single-session-assistant', 'single-session-preference',
    'multi-session', 'temporal-reasoning', 'knowledge-update', 'abstention'];
export const longmemSeed = 'stage0-longmemeval-s-v1';
export const longmemDevPerCategory = 9;
export const abstentionAnswer = 'Not enough information.';
export const benchmarkPrincipal = 'reader';
const matchesSplit = (mode, split) => mode === 'full' || mode === split;
const day = 86_400_000;
const syntheticStart = Date.UTC(2024, 0, 1);

function isoParts(year, month, date, hour, minute, source) {
    const stamp = new Date(Date.UTC(+year, month - 1, +date, +hour, +minute));
    assert.ok(stamp.getUTCFullYear() === +year && stamp.getUTCMonth() + 1 === month &&
        stamp.getUTCDate() === +date && stamp.getUTCHours() === +hour && stamp.getUTCMinutes() === +minute,
    'Invalid timestamp ' + source);
    return stamp.getTime();
}

const months = 'January February March April May June July August September October November December'.split(' ');
export function locomoTime(source) {
    const match = /^(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),\s*(\d{4})$/i.exec(source.trim());
    assert.ok(match && +match[1] >= 1 && +match[1] <= 12, 'Unrecognized LoCoMo timestamp ' + source);
    const [, hour, minute, half, date, month, year] = match;
    const monthNumber = months.findIndex(name => name.toLowerCase() === month.toLowerCase()) + 1;
    return isoParts(year, monthNumber, date, +hour % 12 + (half.toLowerCase() === 'pm' ? 12 : 0), minute, source);
}

export function longmemTime(source) {
    const match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+\([A-Za-z]+\)\s+(\d{1,2}):(\d{2})$/.exec(source.trim());
    assert.ok(match, 'Unrecognized LongMemEval timestamp ' + source);
    const [, year, month, date, hour, minute] = match;
    return isoParts(year, +month, date, hour, minute, source);
}

function sessionId(label, time) {
    return label + '@' + new Date(time).toISOString();
}

function locomoRefs(refs, known) {
    const found = new Set(), unresolved = new Set();
    for (const ref of refs ?? []) {
        const pattern = /\bD\s*:?\s*(\d+)\s*:\s*(\d+)\b/gi;
        for (const [, session, turn] of ref.matchAll(pattern)) {
            const id = 'D' + Number(session) + ':' + Number(turn);
            (known.has(id) ? found : unresolved).add(id);
        }
        const residue = ref.replace(pattern, '').replace(/[\s,;()[\].]+/g, '');
        if (residue) unresolved.add(ref);
    }
    return {found: [...found], unresolved: [...unresolved]};
}

export function locomoScope(row, ordinal) {
    const split = ordinal < 5 ? 'dev' : 'holdout';
    const sessions = Object.keys(row.conversation).filter(key => /^session_\d+$/.test(key))
        .map(key => [key, locomoTime(row.conversation[key + '_date_time'])])
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0], 'en', {numeric: true}));
    const events = sessions.flatMap(([key, occurredAt]) => row.conversation[key].flatMap(turn => {
        const text = [turn.text?.trim(), turn.blip_caption && '[Image caption: ' + turn.blip_caption + ']'].filter(Boolean).join('\n');
        return text ? [{id: turn.dia_id, sessionId: sessionId(key, occurredAt), occurredAt, role: 'user',
            speaker: turn.speaker, text, metadata: {session_date_time: row.conversation[key + '_date_time']}}] : [];
    }));
    const known = new Set(events.map(event => event.id));
    assert.equal(known.size, events.length, 'Duplicate LoCoMo dialogue id');
    const questionTime = sessions.at(-1)[1];
    const questions = row.qa.map((qa, index) => {
        const category = locomoCategories[qa.category - 1];
        assert.ok(category, 'Unknown LoCoMo category');
        const abstention = qa.category === 5 && qa.answer === undefined;
        const refs = locomoRefs(qa.evidence, known);
        return {id: row.sample_id + '/' + (index + 1), text: qa.question, category, split,
            reference: abstention ? abstentionAnswer : String(qa.answer), abstention,
            ...(abstention && {adversarialAnswer: qa.adversarial_answer}),
            gold: abstention ? [] : refs.found, decoys: abstention ? refs.found : [],
            unresolvedGold: refs.unresolved, questionTime};
    });
    return {id: row.sample_id, events, questions, unit: 'event'};
}

export const longmemCategory = row => row.question_id.endsWith('_abs') ? 'abstention' : row.question_type;

export function longmemDevIds(rows) {
    const groups = Map.groupBy(rows, longmemCategory);
    assert.equal(groups.size, longmemCategories.length);
    const selected = new Set();
    for (const category of longmemCategories) {
        const ranked = groups.get(category).map(row => {
            const id = row.question_id;
            return [sha256(longmemSeed + '\0' + id), id];
        }).sort(([a], [b]) => a.localeCompare(b));
        assert.ok(ranked.length >= longmemDevPerCategory, category + ' is too small');
        for (const [, id] of ranked.slice(0, longmemDevPerCategory)) selected.add(id);
    }
    assert.equal(selected.size, longmemCategories.length * longmemDevPerCategory);
    return selected;
}

export function longmemScope(row, split, {noFutureCutoff = false} = {}) {
    const questionTime = longmemTime(row.question_date);
    const events = [], publishedIds = new Map(), future = new Set();
    let futureSessions = 0, emptyTurns = 0;
    assert.equal(row.haystack_sessions.length, row.haystack_session_ids.length);
    assert.equal(row.haystack_sessions.length, row.haystack_dates.length);
    const sessions = row.haystack_sessions.map((turns, index) =>
        ({turns, index, occurredAt: longmemTime(row.haystack_dates[index])}))
        .sort((a, b) => a.occurredAt - b.occurredAt || a.index - b.index);
    for (const {turns, index, occurredAt} of sessions) {
        const original = row.haystack_session_ids[index];
        if (occurredAt > questionTime) {
            future.add(original);
            futureSessions++;
            if (!noFutureCutoff) continue;
        }
        const session = sessionId('session-' + (index + 1), occurredAt);
        for (const [turnIndex, turn] of turns.entries()) {
            assert.equal(typeof turn.content, 'string');
            if (!turn.content.trim()) {
                emptyTurns++;
                continue;
            }
            events.push({id: 'e' + (index + 1) + '.' + (turnIndex + 1), sessionId: session, occurredAt,
                role: turn.role, speaker: turn.role, text: turn.content});
            publishedIds.set(session, original);
        }
    }
    const eligible = new Set(publishedIds.values());
    const originalGold = [...new Set(row.answer_session_ids)];
    const category = longmemCategory(row);
    const visibilityTime = noFutureCutoff ? Math.max(questionTime, ...sessions.map(s => s.occurredAt)) : questionTime;
    return {id: row.question_id, events, publishedIds, unit: 'session', audit: {futureSessions, emptyTurns, noFutureCutoff}, questions: [{
        id: row.question_id, text: row.question, category, split, reference: row.answer, questionTime,
        ...(noFutureCutoff && {visibilityTime}), abstention: category === 'abstention', gold: category === 'abstention' ? [] : originalGold,
        unavailableGold: originalGold.filter(id => !eligible.has(id)),
        futureGold: originalGold.filter(id => future.has(id) && !eligible.has(id))
    }]};
}

function chineseScope(id, turns, questions) {
    const events = turns.flatMap(({id: key, number, user, assistant, hidden}) => {
        const occurredAt = syntheticStart + number * day;
        const session = sessionId(key, occurredAt);
        return [['user', user], ['assistant', assistant]].filter(([, text]) => typeof text === 'string' && text.trim())
            .map(([role, text]) => ({
                id: key + '/' + role, sessionId: session, occurredAt, role, speaker: role, text,
                ...(hidden && {visibility: {readers: []}})
            }));
    });
    const publishedIds = new Map(events.map(event => [event.sessionId, event.sessionId.split('@', 1)[0]]));
    const questionTime = Math.max(...events.map(event => event.occurredAt));
    return {id, events, publishedIds, unit: 'session', questions: questions.map(q => ({...q, questionTime}))};
}

function crossEventScopes(mode) {
    return ['dev', 'holdout'].filter(split => matchesSplit(mode, split)).flatMap(split =>
        crossEventCases({holdout: split === 'holdout'}).map(entry => chineseScope(entry.id, entry.turns, [{
            id: entry.id, text: entry.question, category: 'cross-event', split,
            reference: entry.expected.join('、'), expected: entry.expected.map(value => [value]),
            forbidden: entry.forbidden, privateValues: entry.privateValues, gold: entry.gold.map(n => 'round-' + n)
        }])));
}

function paraphraseScopes(fixture, background, mode) {
    const name = background.profile.character_profile.basic_info.name;
    const user = background.profile.user_profile.basic_info.name;
    const rows = background.dialogues.scenes.flatMap(scene => scene.main).filter(turn => turn.turn);
    return fixture.cohorts.filter(cohort => matchesSplit(mode, cohort.split)).map(cohort => {
        const boundary = rows.find(row => row.turn >= cohort.cutoff && row.event === true);
        const history = rows.filter(row => row.turn < boundary.turn).slice(cohort.start, cohort.start + 320);
        assert.equal(history.length, 320, 'Paraphrase background window changed');
        const turns = history.map((row, index) => ({id: 'd' + index, number: index + 1, user: row[user], assistant: row[name]}));
        for (const {index, ...turn} of cohort.replacements) turns[index] = turn;
        return chineseScope(cohort.id, turns, cohort.questions.map(q => ({
            id: q.id, text: q.question, category: 'paraphrase', split: cohort.split, cohort: cohort.id,
            reference: q.expected.map(group => group[0]).join('、'), expected: q.expected, gold: q.gold,
            privateValues: cohort.replacements.filter(turn => turn.hidden).map(turn => turn.user)
        })));
    });
}

export async function loadDataset(name, split) {
    if (name === 'bitemporal-updates') {
        assert.equal(split, 'dev', 'The bitemporal fixture is Dev only');
        const file = 'bench/fixtures/bitemporal-updates.json', path = join(root, file);
        const {histories} = JSON.parse(await readFile(path, 'utf8'));
        const scopes = histories.map(({id, speaker, category, events, questions}) => ({id, unit: 'event', stagedWrites: true,
            events: events.map(([date, text], index) => ({id: id + '/' + index, sessionId: id + '/' + index,
                speaker, role: 'user', occurredAt: Date.parse(date), text})),
            questions: questions.map(([text, date, known, gold, expected, forbidden], index) => ({id: id + '/q' + index, text,
                category, split, reference: expected.map(group => group[0]).join(' / '), expected, forbidden,
                questionTime: Date.parse(date) + day - 1, knownAt: Date.parse(known) + day - 1, gold: gold.map(i => id + '/' + i)}))}));
        return {manifest: {file, sha256: await fileHash(path), split}, scopes};
    }
    const spec = datasets[name], path = join(root, spec.file);
    const digest = await fileHash(path).catch(error => {
        if (error.code === 'ENOENT') throw new Error('Missing ' + spec.file + '. Run npm run bench:download.');
        throw error;
    });
    if (spec.sha256) assert.equal(digest, spec.sha256, 'Dataset checksum mismatch: ' + spec.file);
    const manifest = {file: spec.file, sha256: digest, ...(spec.url && {url: spec.url}), split};
    if (name === 'zh-cross-event') {
        const scopes = crossEventScopes(split);
        return {manifest, scopes};
    }
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (name === 'locomo') {
        assert.equal(data.length, 10, 'LoCoMo must contain all 10 conversations');
        return {manifest, scopes: data.map((row, index) => ({row, index}))
            .filter(({index}) => matchesSplit(split, index < 5 ? 'dev' : 'holdout'))
            .map(({row, index}) => locomoScope(row, index))};
    }
    if (name === 'longmemeval') {
        assert.equal(data.length, 500, 'LongMemEval-S must contain 500 questions');
        assert.equal(new Set(data.map(row => row.question_id)).size, 500, 'Duplicate LongMemEval question id');
        const dev = longmemDevIds(data);
        manifest.seed = longmemSeed;
        manifest.devPerCategory = longmemDevPerCategory;
        manifest.devIds = [...dev];
        return {manifest, scopes: (function* () {
            for (const row of data) {
                const cohort = dev.has(row.question_id) ? 'dev' : 'holdout';
                if (matchesSplit(split, cohort)) yield longmemScope(row, cohort);
            }
        })()};
    }
    const backgroundPath = join(root, spec.background);
    const background = await readFile(backgroundPath);
    const backgroundHash = sha256(background);
    assert.ok([data.backgroundSha256, spec.backgroundUpstreamSha256].includes(backgroundHash),
        'Paraphrase background checksum mismatch');
    manifest.background = {file: spec.background, sha256: backgroundHash, url: spec.backgroundUrl};
    return {manifest, scopes: paraphraseScopes(data, JSON.parse(background), split)};
}
