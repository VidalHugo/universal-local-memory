import {bytes} from './retrieval.mjs';
import {contextLine} from './context-window.mjs';

const quantity = /\bhow (?:much|many|long|old|often)\b|多少|几个|几项|总共|多久|相隔/u;

export function needsAssistedReflection(query, evidence, reflection, packing = {}) {
    if (evidence.length < 2) return false;
    const sessions = new Set(evidence.map(row => row.sessionId).filter(Boolean));
    const distinctFacets = new Set((packing.facets ?? []).filter(Boolean).map(row => row.sourceId));
    if (distinctFacets.size >= 2 || reflection.chains.length) return true;
    if (sessions.size < 2) return false;
    if (['aggregation_count','historical_evolution'].includes(reflection.intent)) return true;
    if (reflection.intent === 'temporal_order' && reflection.temporalCalculations.length > 0) return true;
    return quantity.test(query.toLowerCase()) && evidence.filter(row => /\p{N}/u.test(row.text)).length >= 2;
}

export function assistedReflectionRequest(messages, schema, maxTokens) {
    const {query, referenceDate, evidence} = JSON.parse(messages.at(-1).content);
    const system = 'Find the fact or computation required by the question using ONLY the quoted dialogue. ' +
        'Match the actor and event across sources. Separate actual events from suggestions. For counts, list distinct qualifying items. ' +
        'For arithmetic, identify the operands and units, then calculate. Resolve relative dates against the date of the statement. ' +
        'Write at most two short inferences in the question language, each with exact sourceIds supporting every premise. ' +
        'Omit any unsupported conclusion. Return JSON {"inferences":[{"statement":"...","sourceIds":["..."]}]}.';
    const rows = evidence.map(row => [row.sourceId, new Date(row.occurredAt).toISOString().slice(0,10), row.speaker, row.text]);
    return {messages: [{role:'system',content:system},{role:'user',content:JSON.stringify({query,referenceDate,
        columns:['sourceId','reportedDate','speaker','excerpt'], evidence:rows})}],
        schema:{...schema,properties:{...schema.properties,inferences:{...schema.properties.inferences,maxItems:2}}},
        maxTokens:Math.min(240,maxTokens)};
}

export function appendAssistedNotes(base, inferences, visible, countTokens, cap, budgetBytes = Infinity) {
    const lines = [];
    const baseTokens = countTokens(base);
    for (const {statement,sourceIds} of inferences) {
        if (!sourceIds?.length || !sourceIds.every(id => visible.has(id))) continue;
        const addition = contextLine(statement.replace(/\s+/gu,' ').trim() + ' [' + sourceIds.join(', ') + ']');
        const note = '\nEvidence notes:\n' + [...lines,addition].join('\n');
        if (countTokens(note) > 175 || countTokens(base+note) > Math.min(cap,baseTokens+175) || bytes(base+note) > budgetBytes) continue;
        lines.push(addition);
        if (lines.length === 2) break;
    }
    return lines.length ? base + '\nEvidence notes:\n' + lines.join('\n') : base;
}
