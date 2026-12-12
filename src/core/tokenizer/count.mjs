import vocabulary from './o200k.json' with {type: 'json'};
import categories from './unicode16.json' with {type: 'json'};

// Rank-ordered o200k_base vocabulary and Unicode 16 ranges distributed with
// gpt-tokenizer 4.1.2 (see LICENSE.gpt-tokenizer). Byte keys preserve tokens
// that end in the middle of a UTF-8 code point. Works in browsers and Node.
// Ledger helpers are public exports. Build the vocabulary map only on first tokenization.
let ranks;
const [letter, number, upper, lower] = categories;
const contraction = "'(?:[sSſ]|[dD]|[mM]|[tT]|[lL][lL]|[vV][eE]|[rR][eE])";
const prefix = '[^\\r\\n' + letter + number + ']?';
const words = new RegExp([
    prefix + '[' + upper + ']*[' + lower + ']+(?:' + contraction + ')?',
    prefix + '[' + upper + ']+[' + lower + ']*(?:' + contraction + ')?',
    '[' + number + ']{1,3}', ' ?[^\\p{White_Space}' + letter + number + ']+[\\r\\n/]*',
    '\\p{White_Space}*[\\r\\n]+', '\\p{White_Space}+(?!\\P{White_Space})', '\\p{White_Space}+'
].join('|'), 'gu');
const special = /<\|(?:endoftext|fim_prefix|fim_middle|fim_suffix|im_start|im_end|im_sep|endofprompt)\|>/u;
const utf8 = new TextEncoder();
const recent = new Map();

function pieceCount(piece) {
    ranks ??= new Map(vocabulary.split(' ').map((encoded, rank) => [atob(encoded), rank]));
    if (recent.has(piece)) return recent.get(piece);
    const bytes = Array.from(utf8.encode(piece), value => String.fromCharCode(value));
    let parts = bytes;
    if (ranks.has(bytes.join(''))) return 1;
    while (parts.length > 1) {
        let lowest = Infinity, pair;
        for (let i = 1; i < parts.length; i++) {
            const joined = parts[i - 1] + parts[i];
            const rank = ranks.get(joined);
            if (rank < lowest) { lowest = rank; pair = joined; }
        }
        if (pair === undefined) break;
        const merged = [];
        for (let i = 0; i < parts.length; i++) {
            if (i + 1 < parts.length && parts[i] + parts[i + 1] === pair) { merged.push(pair); i++; }
            else merged.push(parts[i]);
        }
        parts = merged;
    }
    if (recent.size >= 8192) recent.clear();
    if (piece.length <= 512) recent.set(piece, parts.length);
    return parts.length;
}

export function countTokens(text) {
    const reserved = text.match(special);
    if (reserved) throw new Error('Disallowed special token found: ' + reserved[0]);
    let total = 0;
    for (const piece of text.match(words) ?? []) total += pieceCount(piece);
    return total;
}
