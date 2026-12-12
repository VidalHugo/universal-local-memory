import {abstentionThreshold, actorGap as defaultActorGap, actorSupport as defaultActorSupport} from './abstention-threshold.mjs';
import {nameKey} from './entity-graph.mjs';
import {supportedAnchors, targetPositions} from './ledger.mjs';
import {textFeatures} from './text.mjs';

const sentences = new Intl.Segmenter(undefined, {granularity: 'sentence'});
const clamp = n => Math.max(0, Math.min(1, n));
const grammatical = new Set('a an the are as at be by did do does for from has had have how i in is it me my of on or that their them there they to was were what when where which who why with would you your and tell about'.split(' '));

export function evidenceRows(pack) {
    return [...pack.l2Evidence, ...pack.historicalStates.filter(row => row.sourceId)]
        .filter(row => row.sourceId && row.text?.trim());
}

function terms(text) {
    return [...textFeatures(text).features.keys()].filter(term => !grammatical.has(term));
}

// Require word boundaries for Latin names and allow Chinese names inside unspaced text.
export function mentions(text, name) {
    const needle = nameKey(name), source = nameKey(text);
    if (!needle) return false;
    return /\p{Script=Han}/u.test(needle) ? source.includes(needle) : (' ' + source + ' ').includes(' ' + needle + ' ');
}

export function requestedSpeakers(query, pack) {
    const names = new Set([...(pack.trace?.querySpeakers ?? []), ...evidenceRows(pack).map(row => row.speaker)]);
    const named = [...names].filter(name => name && mentions(query, name));
    // A grammatical subject takes precedence over another participant named as an object.
    const subject = /(?:\b(?:did|does|will|has|had|was|is|can|could|would)\s+)(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)*)/u.exec(query)?.[1];
    if (subject && !/\b(?:and|or)\b/iu.test(query.slice(query.indexOf(subject) + subject.length).trimStart().split(/\s+/u)[0])) {
        if (named.some(name => nameKey(name) === nameKey(subject))) return [subject];
        if (!named.length && !['I','He','She','It','They','We','You'].includes(subject)) return [subject];
    }
    if (!named.length && /\b(?:I|my|mine)\b/iu.test(query) && names.has('user')) return ['user'];
    return named;
}

// Person markers delimit the attributed part of a statement. For example,
// "I am glad you finished it" contains both a reaction and an action.
const personWords = /\b(?:I|we|my|our|you|your|he|she|they|his|her|their)\b|(?:我|你|您|他|她)(?:们|們)?/giu;
const ownPerson = /^(?:I|we|my|our|我(?:们|們)?)$/iu;
const otherPerson = /^(?:you|your|[你您](?:们|們)?)$/iu;
const namePattern = name => name.replace(/[.*+?^$\{\}()|[\]\\]/gu, '\\$&');
const subjectPrefix = name => new RegExp('(?:^|[.!?。！？,，]\\s*|\\b(?:that|and|but|because)\\s+)('+ namePattern(name) +
    ')(?=(?:[’\\x27]s)?(?:\\s+[\\p{L}][\\p{L}-]*|[在是曾已会想去做说有]))', 'giu');

function claimsIn(row, participants, pair) {
    const claims = [];
    const addressed = participants.filter(name => nameKey(name) !== nameKey(row.speaker) &&
        new RegExp('(?:^|[,，]\\s*)' + namePattern(name) + '\\s*[,，!！:]|[,，]\\s*' + namePattern(name) + '\\s*[.!?。！？]$', 'iu').test(row.text));
    const recipient = addressed.length === 1 ? addressed[0] : pair.length === 2 ? pair.find(name => name !== row.speaker) : null;
    for (const {segment} of sentences.segment(row.text)) {
        if (/[?？][”"’']?$/u.test(segment.trim())) continue;
        for (const part of segment.split(/[,，;；]|\b(?:because|although|whereas|but|that|and)\s+(?=(?:I|we|you|he|she|they)\b)|(?:但是|不过|不過|因为|因為)/iu)) {
            const clause = part.trim();
            if (!clause) continue;
            const markers = [...clause.matchAll(personWords)].map(person => {
                const own = ownPerson.test(person[0]), other = otherPerson.test(person[0]);
                return {at: person.index, owner: own ? row.speaker : other ? recipient : null,
                    kind: own ? 'self' : other ? 'addressee' : 'third_person'};
            });
            for (const name of participants) for (const match of clause.matchAll(subjectPrefix(name))) {
                markers.push({at: match.index + match[0].length - match[1].length, owner: name, kind: 'named'});
            }
            markers.sort((a,b) => a.at - b.at);
            for (const [i, marker] of markers.entries()) {
                claims.push({owner: marker.owner, kind: marker.kind, text: clause.slice(marker.at, markers[i+1]?.at ?? clause.length)});
            }
            if (!markers.length) claims.push({owner: row.speaker, kind: 'unassigned', text: clause});
        }
    }
    return claims;
}

function premiseFor(subject, evidence, relations, visible, overlap) {
    let direct = 0, localized = 0, indirect = 0, competing = 0;
    const sourceIds = new Set(), competingSourceIds = new Set();
    for (const {row, claims, ce, turnOverlap} of evidence) {
        const owners = new Set(claims.map(claim => claim.owner ?? claim.kind));
        for (const claim of claims) {
            const own = claim.owner && nameKey(claim.owner) === nameKey(subject);
            const lexical = overlap(claim.text);
            // Cross-encoder relevance belongs to the whole turn. An unrelated
            // first-person clause in a mixed turn cannot inherit its full score.
            const local = turnOverlap > 0 ? Math.min(1, lexical / turnOverlap) : 0;
            const weight = owners.size === 1 ? 0.78 : 0.12;
            const support = Math.max(lexical, ce * (weight + (1 - weight) * local));
            if (own && claim.kind !== 'unassigned') {
                const value = support * (claim.kind === 'addressee' ? 0.85 : 1);
                if (value > 0) {
                    direct = Math.max(direct, value);
                    if (lexical > 0) localized = Math.max(localized, value);
                    sourceIds.add(row.sourceId);
                }
            } else if (own) {
                // Elliptical answers and languages without explicit person markers
                // can provide topic evidence. They do not establish exclusive ownership.
                if (support > 0) { indirect = Math.max(indirect, 0.7 * support); sourceIds.add(row.sourceId); }
            } else if (lexical > 0 && (claim.owner || (claim.kind === 'addressee' && nameKey(row.speaker) === nameKey(subject)))) {
                if (claim.kind !== 'unassigned') {
                    competing = Math.max(competing, support);
                    competingSourceIds.add(row.sourceId);
                }
            }
        }
    }
    for (const edge of relations) {
        if (!edge.sourceIds?.length || !edge.sourceIds.every(id => visible.has(id))) continue;
        const support = overlap(edge.content);
        if (nameKey(edge.subject) === nameKey(subject) && support > 0) {
            direct = Math.max(direct, support);
            localized = Math.max(localized, support);
            edge.sourceIds.forEach(id => sourceIds.add(id));
        }
    }
    // A rival personal claim matters only when its support exceeds the
    // requested actor's best direct claim. Two corroborated actors may both qualify.
    const gap = Math.max(0, competing - Math.max(localized, 0.4 * direct));
    return {subject, direct, indirect, competing, gap, support: Math.max(direct, indirect * (1 - gap)),
        sourceIds: [...sourceIds], competingSourceIds: [...competingSourceIds]};
}

function normalizedEntropy(values) {
    const total = values.reduce((sum, n) => sum + n, 0);
    if (!total || values.length < 2) return 0;
    return -values.reduce((sum, n) => n ? sum + n / total * Math.log(n / total) : sum, 0) / Math.log(values.length);
}

function competingActor(gate, gap, support) {
    return gate.features?.subjectMatches?.some(match =>
        match.competingSourceIds?.length > 0 && match.gap > 0 && match.competing > 0 &&
        match.gap >= gap && match.competing >= support) ?? false;
}

// Replay the exact SDK decision over recorded features during Dev calibration.
export function decision(gate, {threshold = abstentionThreshold, actorGap = defaultActorGap, actorSupport = defaultActorSupport} = {}) {
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new RangeError('Invalid abstention threshold');
    if (!(typeof actorGap === 'number' && actorGap >= 0 && typeof actorSupport === 'number' && actorSupport >= 0)) {
        throw new RangeError('Invalid competing-actor threshold');
    }
    return gate.features?.visibleSourceCount === 0 || gate.confidence < threshold || competingActor(gate, actorGap, actorSupport);
}

// A ranking score after reciprocal rank fusion has no probabilistic meaning.
// Use term support when a cross encoder is unavailable.
export function assessAbstention(query, pack, options = {}) {
    return assessSupport(query, pack, options);
}

function assessSupport(query, pack, {threshold = abstentionThreshold, actorGap = defaultActorGap, actorSupport = defaultActorSupport}, alignment) {
    const rows = evidenceRows(pack).map(row => row.speaker ? row : {...row, speaker: row.role ?? ''});
    const visible = new Set(rows.map(row => row.sourceId));
    const packing = pack.trace?.packing ?? {};
    const scores = new Map((packing.primaryScores ?? []).filter(row => visible.has(row.sourceId) && Number.isFinite(row.relevance))
        .map(row => [row.sourceId, clamp(row.relevance)]));
    const subjects = requestedSpeakers(query, pack);
    const participants = [...new Set([...rows.map(row => row.speaker).filter(Boolean), ...subjects])];
    const anchors = !scores.size && alignment?.queryTerms.length ? alignment.queryTerms : null;
    const q = (anchors ?? terms(query)).filter(term => !subjects.some(name => mentions(name, term)));
    const overlap = text => {
        if (anchors && q.length) return supportedAnchors(text, q).length / q.length;
        const words = new Set(terms(text));
        return q.length ? q.filter(term => words.has(term)).length / q.length : 0;
    };
    const top = scores.size ? Math.max(...scores.values()) : null;
    const entropy = normalizedEntropy((packing.scoreDistribution ?? [...scores.values()]).filter(Number.isFinite).map(clamp));
    const coverage = clamp(packing.subQueryCount ? packing.subQueryCoverage ?? 0 : 1);
    let lexical = 0;
    for (const row of rows) lexical = Math.max(lexical, overlap(row.text));
    // A timeline can cover the question across several turns, while actor
    // attribution below must still be measured on each individual clause.
    if (anchors && alignment.nearMissRisk === 'low') lexical = Math.max(lexical, alignment.coverageRatio);
    const sessions = Map.groupBy(rows.filter(row => row.sessionId), row => row.sessionId);
    const evidence = subjects.length ? rows.map(row => {
        const speakers = [...new Set(sessions.get(row.sessionId)?.map(turn => turn.speaker) ?? [])];
        return {row, claims: claimsIn(row, participants, speakers), ce: scores.get(row.sourceId) ?? 0, turnOverlap: overlap(row.text)};
    }) : [];
    const matches = subjects.map(subject => premiseFor(subject, evidence, pack.relations ?? [], visible, overlap));
    const premise = matches.length ? Math.min(...matches.map(match => match.support)) : null;
    const semantic = top === null ? lexical : 0.82 * top + 0.18 * lexical;
    let confidence = rows.length ? semantic * (0.84 + 0.16 * coverage) * (1 - 0.055 * entropy) : 0;
    const conflict = Math.max(0, ...matches.map(match => match.gap));
    if (premise !== null) confidence *= (0.22 + 0.78 * Math.sqrt(premise)) * (1 - 0.84 * conflict);
    confidence = clamp(confidence);
    const reasons = [];
    if (!rows.length) reasons.push('no_visible_L2');
    if (rows.length && top === null) reasons.push('lexical_fallback');
    if (top !== null && top < threshold) reasons.push('weak_cross_encoder_support');
    if (coverage < 1) reasons.push('incomplete_subquery_coverage');
    if (premise !== null && premise < threshold) reasons.push('weak_subject_support');
    if (conflict >= 0.35) reasons.push('competing_subject_evidence');
    const gate = {confidence, threshold, actorGap, actorSupport, reasons,
        features: {topScore: top, normalizedEntropy: entropy, subQueryCoverage: coverage, lexicalCoverage: lexical,
            subjectMatches: matches, visibleSourceCount: visible.size}};
    gate.shouldAbstain = decision(gate, {threshold, actorGap, actorSupport});
    if (competingActor(gate, actorGap, actorSupport)) reasons.push('competing_actor_gate');
    return gate;
}

function openAdvice(query, intent, ordinals) {
    // A request for new advice has no historical premise. Recalling advice
    // already given ("what did you suggest?") still requires a source.
    if (/(?:^|[,;.]\s*|\b(?:can|could|would) you\s+)(?:please\s+)?(?:suggest|recommend|brainstorm|advise)\b|^(?:请)?(?:再)?推荐(?:给)?我/iu.test(query)) return true;
    if (ordinals.length) return false;
    if (intent === 'profile_preference' || /\b(?:prefer\w*|favou?rites?|enjoy\w*|do I like)\b|偏好|喜好|喜欢/iu.test(query)) return true;
    if (/\b(?:did|was|were|had|previously|last time|you (?:suggested|recommended|gave))\b|之前|上次|曾经/iu.test(query)) return false;
    return /\b(?:suggest|recommend|brainstorm|advise|ideas?|suggestions?|recommendations?|advice|tips|should I|could I)\b|推荐|建议|主意|我该/iu.test(query);
}

// An assistant's actual answer need not repeat "you recommended". Similarly,
// a cited "moved" can support "move" even when the exact word is absent.
function supportedWording(missing, items) {
    if (!missing.length) return false;
    const attribution = /^(?:recommend|suggest|give|provide|share|show|write|之前|曾经|列出|写|给|分享|推荐|提供)$/u;
    if (missing.every(term => attribution.test(term)) && items.some(item => item.role === 'assistant')) return true;
    if (!missing.every(term => /^[a-z]{3,}$/u.test(term))) return false;
    const words = new Set(items.flatMap(item => terms(item.text)));
    return missing.every(term => words.has(term + (term.endsWith('e') ? 'd' : 'ed')));
}

export function ordinalAnchors(text, ordinals) {
    const targets = targetPositions(text);
    return ordinals.map(n => targets.get(n)).filter(Number.isFinite);
}

// A heading may exist only in the immediately preceding user request. Require
// the complete topic there and every requested item in its own packed reply.
function pairedOrdinal(rows, {alignment, signals}) {
    for (const row of rows) {
        if (row.role !== 'user' || !row.premiseOf) continue;
        if (supportedAnchors(row.text, alignment.queryTerms).length !== alignment.queryTerms.length) continue;
        const answers = rows.filter(other => other.sourceId === row.premiseOf && other.role === 'assistant');
        if (signals.ordinals.every(n => answers.some(answer => targetPositions(answer.text).has(n)))) {
            return [row.sourceId, row.premiseOf];
        }
    }
}

export function assessNearMissAbstention(query, pack, ledger, options = {}) {
    const {primaryScores, plan} = options;
    const input = primaryScores ? {...pack, trace: {...pack.trace, packing: {...pack.trace?.packing, primaryScores}}} : pack;
    const gate = assessSupport(query, input, options, ledger.alignment);
    const {nearMissRisk, coverageRatio, ordinalTargetFound, missingSalientTerms} = ledger.alignment;
    const {features, reasons} = gate;
    Object.assign(features, {nearMissRisk, coverageRatio, ordinalTargetFound});
    const intent = plan?.intent ?? pack.trace?.queryPlan?.intent;
    if (openAdvice(query, intent, ledger.signals.ordinals)) {
        reasons.push('open_advice_or_preference');
        return {...gate, shouldAbstain: false, confidence: Math.max(0.8, gate.confidence)};
    }
    const ordinalPair = !ordinalTargetFound && pairedOrdinal(pack.l2Evidence, ledger);
    if (ordinalPair) {
        reasons.push('paired_ordinal');
        features.ordinalPair = ordinalPair;
        const confidence = Math.max(0.8, gate.confidence);
        return {...gate, shouldAbstain: confidence < gate.threshold, confidence};
    }
    const {ordinals, needsCount, needsSum, needsOrder, needsDuration} = ledger.signals;
    const factual = ordinals.length || needsCount || needsSum || needsOrder || needsDuration ||
        /\b(?:who|what|when|where|which|why|whose|did|my|our|how (?:much|many|long|often|old)|remind me)\b|我|谁|什么|哪[个天里家儿]|何时|何处|多久|多少/iu.test(query);
    // High similarity to a different entity or action cannot supply the
    // missing target. Require a grounded ordinal, a direct match or an
    // independently checkable wording variant.
    const wording = supportedWording(missingSalientTerms, ledger.matchedItems.length ? ledger.matchedItems : evidenceRows(pack));
    const split = ledger.alignment.reasons.includes('terms_in_separate_items') && intent !== 'multi_hop';
    const supported = ordinals.length ? ordinalTargetFound : !split && (nearMissRisk !== 'high' || wording);
    if (factual && !supported) {
        reasons.push('near_miss_missing_target');
        if (!ordinalTargetFound) reasons.push('missing_ordinal_target');
        return {...gate, shouldAbstain: true, confidence: Math.min(gate.confidence, 0.2 * coverageRatio)};
    }
    // A cited timeline item can cover the question even when its L2 didn't
    // fit. Keep the existing competing-actor veto and caller's threshold.
    if (supported && (ledger.sourceIds.length || wording) && !reasons.includes('competing_actor_gate')) {
        if (wording) reasons.push('supported_wording');
        const confidence = Math.max(gate.confidence, 0.8);
        return {...gate, confidence, shouldAbstain: confidence < gate.threshold};
    }
    return gate;
}
