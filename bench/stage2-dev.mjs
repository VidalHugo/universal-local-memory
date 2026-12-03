import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {datasets, loadDataset, locomoScope, longmemScope} from './data.mjs';
import {root, sha256} from './files.mjs';

// Read pretty-printed upstream JSON by exact outer-object boundaries. Match
// allowlisted IDs in binary and deserialize only Dev records. No split discovery.
async function readObject(file, start, terminator) {
    const parts = [];
    let size = 0, overlap = Buffer.alloc(0);
    for (;;) {
        const block = Buffer.allocUnsafe(64 * 1024);
        const {bytesRead} = await file.read(block, 0, block.length, start + size);
        assert.ok(bytesRead, 'Unterminated Dev object');
        const bytes = block.subarray(0, bytesRead);
        const joined = Buffer.concat([overlap, bytes]);
        const index = joined.indexOf(terminator);
        if (index !== -1) {
            parts.push(bytes.subarray(0, index - overlap.length + terminator.length));
            const raw = Buffer.concat(parts);
            return {raw, end: start + raw.length};
        }
        parts.push(bytes);
        size += bytesRead;
        overlap = bytes.subarray(-(terminator.length - 1));
    }
}

async function longmemOffsets(path, allowed) {
    const header = Buffer.from('\n    {\n        "question_id": "');
    const ids = allowed.map(id => [id, Buffer.from(id + '"')]);
    const carry = header.length + Math.max(...ids.map(([, b]) => b.length));
    const positions = new Map();
    let offset = 0, tail = Buffer.alloc(0);
    for await (const block of createReadStream(path)) {
        const bytes = Buffer.concat([tail, block]);
        for (let index = bytes.indexOf(header); index >= 0; index = bytes.indexOf(header, index + 1)) {
            const at = index + header.length;
            const match = ids.find(([, key]) => bytes.subarray(at, at + key.length).equals(key));
            if (!match) continue;
            const position = offset - tail.length + index + 5;
            assert.ok(!positions.has(match[0]) || positions.get(match[0]) === position, 'Duplicate Dev ID');
            positions.set(match[0], position);
        }
        if (positions.size === allowed.length) break;
        offset += block.length;
        tail = bytes.subarray(-carry);
    }
    assert.equal(positions.size, allowed.length, 'Missing Dev IDs or changed upstream file format');
    return positions;
}

export async function loadStage2Dev(name, frozen, options = {}) {
    if (name !== 'locomo' && name !== 'longmemeval') return loadDataset(name, 'dev');
    const prior = frozen.datasets[name], spec = datasets[name], path = join(root, spec.file);
    assert.equal(prior.sha256, spec.sha256);
    const scopes = [], hashes = {};
    const file = await open(path, 'r');
    try {
        if (name === 'locomo') {
            let position = 4; // "[\n  {"
            for (let i = 0; i < 5; i++) {
                const {raw, end} = await readObject(file, position, Buffer.from('\n  }'));
                const scope = locomoScope(JSON.parse(raw), i);
                assert.equal(scope.id, prior.scopes[i].id);
                scopes.push(scope);
                hashes[scope.id] = sha256(raw);
                position = end + 4; // ",\n  {"
            }
        } else {
            assert.equal(prior.devIds.length, 63);
            const offsets = await longmemOffsets(path, prior.devIds);
            for (const {id} of prior.scopes) {
                const {raw} = await readObject(file, offsets.get(id), Buffer.from('\n    }'));
                const row = JSON.parse(raw);
                assert.equal(row.question_id, id);
                scopes.push(longmemScope(row, 'dev', options));
                hashes[id] = sha256(raw);
            }
        }
    } finally { await file.close(); }
    return {scopes, manifest: {file: spec.file, split: 'dev', upstreamSha256FromStage1: prior.sha256, devObjectHashes: hashes}};
}
