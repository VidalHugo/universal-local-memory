import assert from 'node:assert/strict';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import {proceduralModels, hash} from './procedural-models.mjs';

const locks = {dev: '986e5f919f69ee57c043a7c9e35dfd2fa6edf36571cec1c1cfebe6ef748a4103',
    holdout: 'f89ebe05bf41234aca909d289d8b6c0d48ec4f8b8b59618456d4f1a50b0f40c2'};
const location = name => new URL(name, import.meta.url);
const path = location('results/stage4-procedural.json');
const args = process.argv.slice(2);
assert.ok(args.length <= 1 && args.every(arg => ['--probe','--live','--dev-only','--smoke','--freeze'].includes(arg)));
const manifest = location('results/stage4-procedural-freeze.json');
async function fingerprints() {
    const scoring = ['procedural-bench.mjs', 'procedural-evaluation.mjs', 'procedural-models.mjs', 'local-ollama.ps1'];
    const engine = (await readdir(location('../src/core/'))).filter(name => name.endsWith('.mjs')).sort()
        .map(name => '../src/core/' + name);
    const digest = async names => hash((await Promise.all(names.map(async name =>
        [name, hash((await readFile(location(name),'utf8')).replaceAll('\r\n','\n'))])))
        .map(row => row.join('\t')).join('\n'));
    return {fixtureSha256: locks, scoringSha256: await digest(scoring), engineSha256: await digest(engine)};
}
async function fixtures(split) {
    const raw = await readFile(location('fixtures/procedural-' + split + '.json'), 'utf8');
    assert.equal(hash(raw.replaceAll('\r\n', '\n')), locks[split], split + ' fixture lock mismatch');
    return JSON.parse(raw);
}
if (args.includes('--probe')) {
    const model = await proceduralModels(process.env.MEMORY_LLM_URL);
    const vectors = await model.encoder.passages(['Validate a local benchmark installation.']);
    const sample = await model.generate('probe', 'native', {messages: [{role: 'user', content: 'Return {"ok":true} as JSON.'}]});
    console.log(JSON.stringify({models: model.metadata, dims: vectors[0].length, sample, ledger: model.ledger}));
} else if (args.includes('--freeze')) {
    const frozen = await fingerprints();
    try { await writeFile(manifest, JSON.stringify(frozen, null, 2) + '\n', {flag: 'wx'}); }
    catch (error) {
        if (error.code !== 'EEXIST') throw error;
        assert.deepEqual(JSON.parse(await readFile(manifest)), frozen, 'Stage 4 lock already exists and differs');
    }
    console.log(JSON.stringify(frozen));
} else {
    const {evaluate, renderReadme} = await import('./procedural-evaluation.mjs');
    const dev = await fixtures('dev');
    const smoke = args.includes('--smoke');
    const devResult = smoke ? await evaluate(dev.slice(0, 1), await proceduralModels(process.env.MEMORY_LLM_URL)) : await evaluate(dev);
    if (smoke || args.includes('--dev-only')) {
        console.log(JSON.stringify(devResult.arms, null, 2));
    } else {
        const frozen = JSON.parse(await readFile(manifest, 'utf8'));
        assert.deepEqual(await fingerprints(), frozen, 'Holdout requires the locked engine, protocol, and fixtures');
        const holdout = await fixtures('holdout');
        for (const key of ['domain', 'service', 'versions', 'scopeKey']) {
            const values = new Set(dev.flatMap(row => row[key]));
            assert.ok(holdout.flatMap(row => row[key]).every(item => !values.has(item)), 'Split leak: ' + key);
        }
        const report = {protocol: 1, ...frozen, deterministic: {dev: devResult, holdout: await evaluate(holdout)}};
        if (args.includes('--live')) {
            const model = await proceduralModels(process.env.MEMORY_LLM_URL);
            const results = await evaluate(holdout, model);
            report.localHoldout = {...results, models: model.metadata, ledger: model.ledger};
        } else {
            const previous = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
            // Retain an existing live measurement only when it matches this protocol, corpus and deterministic replay.
            if (previous?.scoringSha256 === frozen.scoringSha256 && previous.engineSha256 === frozen.engineSha256 &&
                JSON.stringify(previous.deterministic) === JSON.stringify(report.deterministic)) report.localHoldout = previous.localHoldout;
        }
        assert.deepEqual(await fingerprints(), frozen, 'Source changed during the locked run');
        await writeFile(path, JSON.stringify(report, null, 2) + '\n');
        await renderReadme(location('README.md'), report);
        console.log(JSON.stringify({dev: devResult.arms, holdout: report.deterministic.holdout.arms, live: report.localHoldout?.arms}));
    }
}
