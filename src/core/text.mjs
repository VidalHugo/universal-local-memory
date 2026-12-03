const sentences = new Intl.Segmenter(undefined, {granularity: 'sentence'});
const words = new Intl.Segmenter(undefined, {granularity: 'word'});
const han = /\p{Script=Han}/u;
export const passageVersion = 2;

export function passageSpans(text, length = 320) {
    const rows = [];
    function push(start, end) {
        if (text.slice(start, end).trim()) rows.push({start, end});
    }
    let start = 0;
    for (const sentence of sentences.segment(text)) {
        const end = sentence.index + sentence.segment.length;
        if (end - start > length && start < sentence.index) {
            push(start, sentence.index);
            start = sentence.index;
        }
        while (end - start > length) {
            let edge = start + length;
            if (/[\uDC00-\uDFFF]/u.test(text[edge] ?? '')) edge++;
            push(start, edge);
            start = edge - Math.min(48, Math.floor(length / 4));
            if (/[\uDC00-\uDFFF]/u.test(text[start] ?? '')) start--;
        }
    }
    push(start, text.length);
    return rows;
}

function stem(term) {
    if (!/^[a-z]{4,}$/u.test(term)) return term;
    if (term.endsWith('ies') && term.length > 4) return term.slice(0, -3) + 'y';
    if (/(?:sses|ches|shes|xes|zes)$/u.test(term)) return term.slice(0, -2);
    if (term.length > 5 && (term.endsWith('ing') || term.endsWith('ed'))) {
        return term.slice(0, term.endsWith('ing') ? -3 : -2).replace(/([^aeiou])\1$/u, '$1');
    }
    return term.endsWith('s') && !/(?:ss|us|is)$/u.test(term) ? term.slice(0, -1) : term;
}

// Frequency counts are separate from structural importance. Exact identifiers,
// quoted spans, and script-aware phrases add features without a domain lexicon.
export function textFeatures(input) {
    const text = input.normalize('NFKC'), features = new Map(), phrases = new Map();
    let length = 0;
    const add = (token, boost = 1) => {
        const prior = features.get(token);
        features.set(token, [Math.min(12, (prior?.[0] ?? 0) + 1), Math.max(prior?.[1] ?? 0, boost)]);
    };
    const phrase = (token, boost) => phrases.set(token, Math.max(phrases.get(token) ?? 0, boost));
    let priorWord;
    for (const {segment, isWordLike} of words.segment(text)) {
        if (!isWordLike) {
            if (segment.trim()) priorWord = undefined;
            continue;
        }
        const lower = segment.toLowerCase().replace(/['’]s$/u, '');
        length++;
        const singleHan = han.test(lower) && [...lower].length === 1;
        const boost = /\p{N}/u.test(segment) ? 1.5 : /\p{Lu}.*\p{Lu}|\p{Ll}\p{Lu}/u.test(segment) ? 1.4 : 1;
        if (!singleHan || text.trim() === segment) add(lower, boost);
        const root = stem(lower);
        if (root !== lower) add(root, 0.84);
        if (!singleHan && lower.length > 1) phrase(lower, boost);
        if (priorWord && !han.test(lower) && !han.test(priorWord)) {
            const pair = priorWord + ' ' + lower;
            phrase(pair, 1.35);
        }
        priorWord = lower;
    }
    for (const [run] of text.matchAll(/\p{Script=Han}+/gu)) {
        const chars = [...run];
        for (let i = 1; i < chars.length; i++) {
            const pair = chars[i - 1] + chars[i];
            add(pair, 0.85);
            phrase(pair, 1.05);
            if (i > 1) phrase(chars[i - 2] + pair, 1.45);
        }
    }
    for (const match of text.matchAll(/"([^"\n]{2,64})"|'([^'\n]{2,64})'|[“「『`]([^”」』`\n]{2,64})[”」』`]|\b([\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)+)\b/gu)) {
        const token = (match[1] ?? match[2] ?? match[3] ?? match[4]).trim().toLowerCase();
        add(token, 2);
        phrase(token, 2.6);
    }
    return {features, phrases, length: Math.max(1, length)};
}

export function indexPassages(text) {
    return passageSpans(text).map(span => {
        const {features, phrases, length} = textFeatures(text.slice(span.start, span.end));
        return {...span, version: passageVersion, terms: [...features], phrases: [...phrases], length};
    });
}
