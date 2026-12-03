import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir, readFile, rename, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileHash} from './files.mjs';
import {percentiles} from './scoring.mjs';

const model = {
    base: 'BAAI/bge-reranker-v2-m3',
    artifact: 'matiboux/bge-reranker-v2-m3-onnx-int8',
    revision: '14ed0f990d8ecc4e6088942feb39ce11c1a5c7c2',
    weightsSha256: '106ccda28483fc5be51d48c3e7495a965fb05df5f2954a9e2872e8f04a469f33',
    tokenizerSha256: '69564b696052886ed0ac63fa393e928384e0f8caada38c1f4864a9bfbf379c15',
    tokenizerConfigSha256: '7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4'
};
const samples = [
    ['Where was the telescope returned?', [
        'The borrowed telescope was returned to the observatory desk after sunset.',
        'A telescope collects light using a series of mirrors.',
        'At the observatory desk they sold tickets for the evening lecture.',
        'We returned the rented canoe to the riverside shed that afternoon.'
    ]],
    ['备用钥匙放在哪里？', [
        '备用钥匙留在门口最下面那个蓝色抽屉里。',
        '蓝色抽屉旁边的架子用来放雨伞和快递。',
        '她出门以后才发现手上的钥匙开不了单位的门。',
        '我们把备用电池收进了工具箱，免得再找一遍。'
    ]]
];

async function getFile(dir, name, digest, download) {
    const path = join(dir, name);
    const actual = await fileHash(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (actual) {
        if (digest) assert.equal(actual, digest, 'Unexpected SHA-256 for ' + name);
        return path;
    }
    if (!download) throw new Error('Missing ' + path + '. Run the probe with --download-reranker.');
    const dest = path + '.' + randomUUID() + '.part';
    try {
        const url = 'https://huggingface.co/' + model.artifact + '/resolve/' + model.revision + '/' + name;
        const response = await fetch(url, {signal: AbortSignal.timeout(20 * 60_000)});
        if (!response.ok || !response.body) throw new Error('HTTP ' + response.status + ' downloading ' + name);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(dest, {flags: 'wx'}));
        if (digest) assert.equal(await fileHash(dest), digest, 'Unexpected download SHA-256 for ' + name);
        await rename(dest, path);
        return path;
    } finally { await rm(dest, {force: true}); }
}

function inputs(ort, tokenizer) {
    const rows = samples.flatMap(([query, documents]) => documents.map(text =>
        tokenizer.encode(query, {text_pair: text, add_special_tokens: true})));
    const maxLength = Math.max(...rows.map(row => row.ids.length));
    const pad = tokenizer.token_to_id('<pad>');
    const ints = (getter, padding) => BigInt64Array.from(
        rows.flatMap(row => [...getter(row), ...Array(maxLength - row.ids.length).fill(padding)]), BigInt);
    const shape = [rows.length, maxLength];
    return {
        input_ids: new ort.Tensor('int64', ints(row => row.ids, pad), shape),
        attention_mask: new ort.Tensor('int64', ints(row => row.attention_mask, 0), shape)
    };
}

async function timing(ort, path, feeds, provider, gpu, options) {
    const starts = performance.now();
    const session = await ort.InferenceSession.create(path, {
        executionProviders: [provider],
        executionMode: 'sequential',
        enableMemPattern: provider === 'cpu',
        intraOpNumThreads: 4,
        logSeverityLevel: 3,
        ...options
    });
    try {
        const loadMs = performance.now() - starts;
        let output = await session.run(feeds);
        const during = await gpu();
        const times = [];
        for (let i = 0; i < 7; i++) {
            const start = performance.now();
            output = await session.run(feeds);
            times.push(performance.now() - start);
        }
        const scores = Array.from(output.logits.data);
        assert.ok(scores.every(Number.isFinite) && scores.length === feeds.input_ids.dims[0]);
        const passesRelevanceCheck = samples.every(([, passages], i) => {
            const offset = i * passages.length;
            return scores[offset] > Math.max(...scores.slice(offset + 1, offset + passages.length));
        });
        return {loadMs, batch: feeds.input_ids.dims[0], tokensPerPairAfterPadding: feeds.input_ids.dims[1],
            ms: percentiles(times), runsMs: times, scores, passesRelevanceCheck, during};
    } finally { await session.release(); }
}

export async function probeReranker(directory, providers, download, gpu) {
    const report = {model, checks: samples.map(([query, documents]) => ({query, documents, relevantIndex: 0})), providers: {}};
    try {
        const load = createRequire(join(directory, 'package.json'));
        const ort = load('onnxruntime-node'), {Tokenizer} = load('@huggingface/tokenizers');
        report.runtime = {versions: ort.env.versions, backends: ort.listSupportedBackends()};
        const weights = join(directory, 'bge-reranker-v2-m3');
        await mkdir(weights, {recursive: true});
        const [path, tokenizerPath, configPath] = await Promise.all([
            getFile(weights, 'model_int8.onnx', model.weightsSha256, download),
            getFile(weights, 'tokenizer.json', model.tokenizerSha256, download),
            getFile(weights, 'tokenizer_config.json', model.tokenizerConfigSha256, download)
        ]);
        const tokenizer = new Tokenizer(JSON.parse(await readFile(tokenizerPath, 'utf8')),
            JSON.parse(await readFile(configPath, 'utf8')));
        const feeds = inputs(ort, tokenizer);
        for (const provider of providers) {
            const result = report.providers[provider] = {before: await gpu()};
            try {
                if (provider !== 'cpu') {
                    // ONNX Runtime fails the session when any node would land on CPU.
                    try {
                        result.exclusive = await timing(ort, path, feeds, provider, gpu, {
                            extra: {session: {disable_cpu_ep_fallback: '1'}}
                        });
                    } catch (error) { result.exclusiveError = error.message; }
                }
                if (!result.exclusive) result.withFallbackPermitted = await timing(ort, path, feeds, provider, gpu);
            } catch (error) { result.error = error.message; }
            result.after = await gpu();
        }
    } catch (error) { report.error = error.message; }
    return report;
}
