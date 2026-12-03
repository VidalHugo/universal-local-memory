import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir, readFile, rename, rm} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {parseArgs} from 'node:util';
import {datasets} from './data.mjs';
import {fileHash, root} from './files.mjs';

const {values, positionals} = parseArgs({allowPositionals: true, options: {force: {type: 'boolean'}}});
const chosen = positionals.length ? positionals : ['locomo', 'longmemeval', 'zh-paraphrases'];

async function fetchVerified(file, url, expected, alternate) {
    const path = join(root, file), temp = path + '.' + randomUUID() + '.part';
    const current = await fileHash(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (current && (current === expected || current === alternate)) {
        console.log('Verified', file, current);
        return;
    }
    if (current && !values.force) throw new Error(file + ' failed SHA-256 verification. Use --force to replace it with a verified copy.');
    await mkdir(dirname(path), {recursive: true});
    try {
        const response = await fetch(url, {signal: AbortSignal.timeout(30 * 60_000)});
        if (!response.ok || !response.body) throw new Error('Download failed with HTTP ' + response.status + ' for ' + file);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temp, {flags: 'wx'}));
        assert.equal(await fileHash(temp), expected, 'Downloaded file failed SHA-256 verification: ' + file);
        await rename(temp, path);
        console.log('Downloaded and verified', file, expected);
    } finally {
        await rm(temp, {force: true});
    }
}

for (const name of chosen) {
    const spec = datasets[name];
    if (spec?.url) await fetchVerified(spec.file, spec.url, spec.sha256);
    else if (spec?.backgroundUrl) {
        const {backgroundSha256} = JSON.parse(await readFile(join(root, spec.file), 'utf8'));
        await fetchVerified(spec.background, spec.backgroundUrl, spec.backgroundUpstreamSha256, backgroundSha256);
    } else throw new Error('Unknown downloadable dataset: ' + name);
}
