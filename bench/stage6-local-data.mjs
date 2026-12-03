import assert from 'node:assert/strict';
import {join} from 'node:path';
import {datasets, loadDataset, locomoCategories, longmemDevIds, longmemScope} from './data.mjs';
import {fileHash, root, sha256} from './files.mjs';
import {protocol, qaSeed, read, stratify} from './stage3-protocol.mjs';

export const sampleSeed = 'stage6-local-dev-v1';
function ranked(values, id) {
    const hash = row => sha256(sampleSeed + '/' + id(row));
    return values.toSorted((a,b) => hash(a).localeCompare(hash(b)));
}

export async function localScopes(full) {
    const scopes = [];
    const bitemporal = await loadDataset('bitemporal-updates','dev');
    const locomo = await loadDataset('locomo','dev');
    const allowed = new Set(stratify(locomo.scopes.flatMap(scope => scope.questions), locomoCategories,
        q => q.category, q => q.id, qaSeed, protocol.locomoQaPerCategory).selected.map(q => q.id));
    const conversations = ranked(locomo.scopes, scope => scope.id);
    for (const scope of full ? conversations : conversations.slice(0,1)) {
        const eligible = scope.questions.filter(q => allowed.has(q.id));
        const questions = full ? eligible : [...Map.groupBy(eligible, q => q.category).values()]
            .flatMap(group => ranked(group, q => q.id).slice(0,2));
        scopes.push({name:'locomo', ...scope, questions});
    }
    const spec = datasets.longmemeval, path = join(root, spec.file);
    assert.equal(await fileHash(path), spec.sha256);
    const raw = await read(path);
    const allowedIds = longmemDevIds(raw);
    const selected = ranked(raw.filter(row => allowedIds.has(row.question_id)), row => row.question_id);
    for (const original of full ? selected : selected.slice(0,1)) {
        const scope = longmemScope(original,'dev');
        // These labels are used only for scoring, outside ingest/observe/recall.
        const exactGold = original.haystack_sessions.flatMap((turns,s) => turns.flatMap((turn,t) =>
            turn.has_answer === true ? ['e' + (s + 1) + '.' + (t + 1)] : []));
        scope.questions[0].exactGold = scope.questions[0].abstention ? [] : exactGold;
        scopes.push({name:'longmemeval', ...scope});
    }
    scopes.push(...bitemporal.scopes.map(scope => ({name:'bitemporal-updates', ...scope})));
    return {scopes, manifests: {locomo:locomo.manifest.sha256, longmemeval:spec.sha256,
        'bitemporal-updates':bitemporal.manifest.sha256}};
}

export function coverage(expected, ids) {
    const gold = [...new Set(expected)], found = new Set(ids);
    if (!gold.length) return {expected: gold, hits: [], any: null, all: null, recall: null};
    const hits = gold.filter(id => found.has(id));
    return {expected: gold, hits, any: hits.length > 0, all: hits.length === gold.length, recall: hits.length / gold.length};
}

export function delivery(scope, question, evidence, summaries, events) {
    const ids = new Set(evidence.map(e => e.sourceId));
    const exactIds = question.exactGold ?? question.gold;
    const sessionOf = id => {
        const sid = events.get(id)?.sessionId;
        return scope.unit === 'session' ? scope.publishedIds.get(sid) : sid;
    };
    const sessions = scope.unit === 'session' ? question.gold : exactIds.map(sessionOf).filter(Boolean);
    const fullTurns = [...ids].filter(id => {
        let end = 0;
        for (const span of evidence.filter(e => e.sourceId === id).sort((a,b) => a.start - b.start)) {
            if (span.start > end) return false;
            end = Math.max(end, span.end);
        }
        return end === events.get(id).text.length;
    });
    const l1 = new Set(summaries.flatMap(row => row.sourceIds));
    return {gold: coverage(question.gold, scope.unit === 'session' ? [...ids].map(sessionOf) : ids),
        exactTurn: coverage(exactIds, ids), fullExactTurn: coverage(exactIds, fullTurns),
        sessions: coverage(sessions, [...ids].map(sessionOf)), l1CitedTurns: coverage(exactIds, l1),
        l1OrL2Sessions: coverage(sessions,[...ids,...l1].map(sessionOf))};
}
