import assert from 'node:assert/strict';
import test from 'node:test';
import {assessAbstention, decision} from '../src/core/abstention.mjs';

const limits = {threshold: 0, actorGap: 0.55, actorSupport: 0.8};
const match = (gap, competing, ids = ['s']) => ({gap, competing, competingSourceIds: ids});
const observed = (...matches) => ({confidence: 0.88, features: {visibleSourceCount: 2, subjectMatches: matches}});

test('subject gate requires both cutoffs on one sourced mismatch independently of scalar confidence', () => {
    assert.equal(decision(observed(match(0.55, 0.8)), limits), true);
    assert.equal(decision(observed(match(0.54, 0.97), match(0.57, 0.79)), limits), false);
    assert.equal(decision(observed(match(0.63, 0.87, [])), limits), false);
    assert.equal(decision(observed(), limits), false);
    assert.equal(decision(observed(match(1, 1)), {...limits, actorGap: Infinity}), false);
    assert.equal(decision(observed(match(1, 1)), {...limits, actorSupport: 1.01}), false);
    assert.equal(decision({...observed(), confidence: 0.2}, {...limits, threshold: 0.3}), true);
    assert.equal(decision({confidence: 0, features: {visibleSourceCount: 0}}, limits), true);
    assert.throws(() => decision(observed(), {...limits, actorSupport: NaN}), /threshold/);
});

test('SDK and recorded-feature replay give the same actor-based refusal with a zero scalar cutoff', () => {
    const rows = [['p', 'Sam', 'You grew the largest pumpkin in our district!'], ['q', 'Val', 'I grew the largest pumpkin.']]
        .map(([sourceId, speaker, text]) => ({sourceId, sourceIds: [sourceId], speaker, text, sessionId: 'fair'}));
    const pack = {l2Evidence: rows, historicalStates: [], relations: [],
        trace: {packing: {primaryScores: rows.map(row => ({sourceId: row.sourceId, relevance: 0.97}))}}};
    const gate = assessAbstention('Which pumpkin did Sam grow?', pack, limits);
    assert.ok(gate.confidence > 0);
    assert.equal(gate.shouldAbstain, true);
    assert.ok(gate.reasons.includes('competing_actor_gate'));
    assert.equal(gate.shouldAbstain, decision(gate, limits));
    assert.equal(assessAbstention('Which pumpkin did Val grow?', pack, limits).shouldAbstain, false);
});
