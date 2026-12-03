import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {judgeVerdict, percentiles} from '../bench/scoring.mjs';

const report = async name => JSON.parse(await readFile(new URL('../bench/results/' + name + '.json', import.meta.url)));
const key = row => row.dataset + '/' + row.id;

function auditRows(rows, arm, frozen) {
    assert.equal(new Set(rows.map(key)).size, rows.length);
    for (const row of rows) {
        const original = frozen.get(key(row));
        assert.ok(original, 'Foreign question: ' + key(row));
        assert.deepEqual(row.gold, original.gold);
        assert.equal(row.qa, original.methods['S3-C'].qa !== false);
        const delivered = row.gold.length ? row.gold.every(id => row.contextIds.includes(id)) : null;
        assert.equal(row.deliveredComplete, delivered, key(row));
        assert.ok(Number.isSafeInteger(row.contextTokens) && row.contextTokens >= 0 && row.contextTokens <= 2000);
        assert.ok(Number.isFinite(row.retrievalMs) && row.retrievalMs >= 0);
        if (row.qa) {
            assert.equal(row.question, original.question);
            assert.equal(row.reference, original.reference);
            assert.ok(row.answer.trim());
            assert.equal(typeof judgeVerdict(row.judge), 'boolean');
        }
    }
    const groups = {...Object.groupBy(rows, row => row.dataset), overall: rows};
    for (const [name, items] of Object.entries(groups)) {
        const metrics = name === 'overall' ? arm.overall : arm.datasets[name];
        const answers = items.filter(row => row.qa);
        assert.equal(metrics.questions, items.length);
        assert.equal(metrics.qa, answers.length);
        assert.equal(metrics.headlineAccuracy.n, answers.filter(row => row.dataset.startsWith('zh-') ?
            row.strict === true : judgeVerdict(row.judge)).length);
        assert.equal(metrics.headlineAccuracy.total, answers.length);
        assert.equal(metrics.judgeAccuracy.n, answers.filter(row => judgeVerdict(row.judge)).length);
        assert.equal(metrics.judgeAccuracy.total, answers.length);
        assert.equal(metrics.strictAccuracy.n, answers.filter(row => row.strict === true).length);
        assert.equal(metrics.deliveredComplete.n, items.filter(row => row.deliveredComplete).length);
        assert.equal(metrics.deliveredComplete.total, items.filter(row => row.gold.length).length);
        assert.equal(metrics.meanQaContextTokens, answers.reduce((sum, row) => sum + row.contextTokens, 0) / answers.length);
        assert.deepEqual(metrics.retrievalMs, percentiles(items.map(row => row.retrievalMs)));
    }
}

test('Stage 5 metrics agree with individual receipts and the frozen exam; blocked frameworks have no score', async () => {
    const [board, locked] = await Promise.all([report('stage5-final-leaderboard'), report('stage3-locked-holdout')]);
    const frozen = new Map(locked.rows.map(row => [key(row), row]));
    assert.equal(board.fastRows.length, 1135);
    assert.equal(board.arms.Fast.overall.qa, 373);
    assert.equal(board.arms.Fast.writeLlmTokens, 0);
    auditRows(board.fastRows, board.arms.Fast, frozen);
    for (const [name, method] of [['Full SOTA', 'S3-C'], ['Raw-RAG', 'Raw-RAG']]) {
        const qa = locked.rows.map(row => row.methods[method]).filter(trial => trial.qa !== false);
        assert.equal(board.arms[name].overall.judgeAccuracy.n, qa.filter(trial => trial.judged).length);
        assert.equal(board.arms[name].overall.qa, qa.length);
    }
    for (const probe of board.upstreamProbes) {
        if (probe.status === 'measured') auditRows(probe.rows, board.arms[probe.framework], frozen);
        else {
            assert.ok(['blocked', 'importable-unscored'].includes(probe.status));
            assert.equal(probe.scores, null);
            assert.equal(board.arms[probe.framework], undefined);
        }
    }
});
