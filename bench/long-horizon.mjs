import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {cpus, platform, tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {countTokens} from 'gpt-tokenizer/encoding/o200k_base';
import {MemoryEngine, SQLiteAdapter} from '../src/core/node.mjs';
import {root, sha256, writeJson} from './files.mjs';

const sizes = [{turns: 2000, target: 10000}, {turns: 5000, target: 50000}, {turns: 10000, target: 101000}];
const seed = 39017;
const names = 'Alice Amy Anna Anne Ben Beth Bill Bob Brian Carl Carol Chen Chris Clare Colin Dan David Dawn Dean Diana Drew Eden Ella Emma Eric Eve Finn Flo Frank Gary Gina Gwen Hank Hugo Iris Jack Jade Jane Jean Jill Joan Joe Joel John Judy June Kate Kelly Kim Leo Leon Lily Lisa Luke Mark Mary Max Maya Mia Mike Nina Nora Omar Owen Paul Pete Ray Rob Rose Roy Ruth Sam Sean Tess Theo Tina Tom Will Zoe'.split(' ');
const objects = 'bag ball basket belt bike blanket board book boot bottle bowl box brush bucket button cable camera candle cap card carpet cart case chain chair chalk clock coat coin comb cord crate cup curtain cushion desk dish door dress drum fan file flag flute fork frame glove guitar hat helmet jacket jar kettle key knife ladder lamp laptop lid lock map mat mirror mug net notebook paddle pan pen pencil phone pillow pipe plate pot radio rake ring rope rug ruler scarf screen shirt shoe shovel skirt sock spoon stamp stone stool table tent tie tile towel toy tray tube vase vest wallet watch wheel whistle zipper'.split(' ');
const colors = 'red blue green gold black white silver gray brown yellow pink purple'.split(' ');
const baseTime = Date.UTC(2024, 0, 1);
const clock = () => Date.UTC(2025, 0, 1);
const options = {retrievalStage: 'S3-A', semantic: false, rerank: false, limit: 5, budgetBytes: 2300, expandNeighbors: 0};
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1];
const rounded = n => Math.round(n * 1000) / 1000;

function corpus({turns, target}) {
    let state = seed;
    const choose = values => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return values[Math.floor((state / 2 ** 32) * values.length)];
    };
    const probes = Array.from({length: 32}, (_, i) => {
        const name = names[(i * 7) % names.length], object = objects[(i * 19) % objects.length];
        const seq = 3 + i * 5;
        return {seq, id: 'turn-' + seq, name, object, question: 'Which color was ' + name + "'s " + object + '?'};
    });
    const reserved = new Set(probes.map(p => p.name + '/' + p.object));
    const needles = new Map(probes.map(probe => [probe.seq, probe]));
    const events = [];
    let tokens = 0;
    for (let seq = 1; seq <= turns; seq++) {
        let name, object;
        if (needles.has(seq)) ({name, object} = needles.get(seq));
        else do { name = choose(names); object = choose(objects); } while (reserved.has(name + '/' + object));
        const color = choose(colors);
        const variants = [
            name + ' ' + object + ' ' + color,
            name + ': ' + color + ' ' + object + '.',
            name + ' chose a ' + color + ' ' + object + ' at the shop.',
            name + ' picked a ' + color + ' ' + object + ' while shopping in town today.'
        ];
        const perTurn = (target - tokens) / (turns - seq + 1);
        const choices = variants.map(text => ({text, cost: countTokens(text)}));
        choices.sort((a, b) => Math.abs(a.cost - perTurn) - Math.abs(b.cost - perTurn));
        const {text, cost} = choices[0];
        tokens += cost;
        events.push({id: 'turn-' + seq, speaker: seq % 2 ? 'A' : 'B', role: seq % 2 ? 'user' : 'assistant',
            sessionId: 'session-' + Math.floor((seq - 1) / 64), metadata: {topic: 'Shopping'},
            occurredAt: baseTime + seq * 60000, text});
    }
    return {events, tokens, probes};
}

async function run(size) {
    const directory = await mkdtemp(join(tmpdir(), 'memory-archive-'));
    const file = join(directory, 'archive.db');
    let storage = new SQLiteAdapter(file);
    try {
        const {events, tokens, probes} = corpus(size);
        const engine = new MemoryEngine({storage, clock});
        const started = performance.now();
        for (let i = 0; i < events.length; i += 128) await engine.ingest(events.slice(i, i + 128), {rolling: {windowTurns: 64}});
        await engine.consolidate({summaries: [{id: 'profile', level: 0, topic: 'Shopping',
            sourceIds: [events[0].id], content: 'Shopping notes'}]});
        const writeMs = performance.now() - started;
        await storage.close();
        storage = new SQLiteAdapter(file);
        const reader = new MemoryEngine({storage, clock});
        const first = performance.now();
        await reader.recall(probes[0].question, options);
        const coldFirstQueryMs = performance.now() - first;
        const outcomes = [], times = [];
        for (let round = 0; round < 3; round++) for (let i = 0; i < probes.length; i++) {
            const probe = probes[(i * 11 + round * 7) % probes.length];
            const start = performance.now();
            const pack = await reader.recall(probe.question, options);
            const latencyMs = performance.now() - start;
            times.push(latencyMs);
            if (round === 0) outcomes.push({id: probe.id, question: probe.question, turn: probe.seq,
                rank: pack.l2Evidence.slice(0, 5).findIndex(row => row.sourceId === probe.id) + 1,
                prefilterSources: pack.trace.archiveCandidates ?? null});
        }
        const peakRssBytes = process.resourceUsage().maxRSS * 1024;
        const [snapshot] = (await reader.exportSnapshot()).branches;
        assert.equal(snapshot.events.length, size.turns);
        assert.equal(snapshot.summaries.filter(row => row.level === 0).length, 1);
        await storage.close();
        storage = null;
        return {targetTokens: size.target, measuredTokens: tokens, turns: size.turns, earliestProbe: probes[0].seq,
            latestProbe: probes.at(-1).seq, uniqueProbes: probes.length, timedQueries: times.length,
            recallAt1: outcomes.filter(row => row.rank === 1).length / probes.length,
            recallAt5: outcomes.filter(row => row.rank > 0).length / probes.length,
            coldFirstQueryMs: rounded(coldFirstQueryMs), p50Ms: rounded(percentile(times, 0.50)),
            p95Ms: rounded(percentile(times, 0.95)), writeMs: rounded(writeMs), peakRssBytes,
            sqliteBytes: (await stat(file)).size, l0Profiles: 1, activeL1Episodes: snapshot.summaries.filter(row => row.level === 1).length,
            archivedL2: snapshot.events.length, corpusSha256: sha256(JSON.stringify(events)), outcomes};
    } finally {
        await storage?.close();
        await rm(directory, {recursive: true, force: true});
    }
}

if (process.argv[2] === '--worker') {
    const size = sizes.find(size => String(size.turns) === process.argv[3]);
    assert.ok(size, 'Unknown benchmark size');
    console.log(JSON.stringify(await run(size)));
} else {
    const rows = sizes.map(({turns}) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url),
        '--worker', String(turns)], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']})));
    const result = {benchmark: 'BEAM-style synthetic early needle retrieval (local workload)', generatedAt: new Date().toISOString(),
        seed, tokenizer: 'o200k_base; sum of original per-turn message text token counts',
        protocol: '32 unique name/object pairs placed at turns 3..158. Distractors may share either component. Exact L2 source ID at ranks 1 and 5. No gold data supplied to retrieval.',
        timing: 'Fresh worker/SQLite per scale. First engine.recall after reopen reported separately. Three permuted rounds of 32 queries, nearest-rank percentiles. Includes planning, sparse prefilter, graph retrieval, packing. No embedding, CE, QA or LLM services.',
        resourceMeasurement: 'OS peak RSS through query completion per worker, including tokenizer, generation, writing and cold load. Database bytes after close/WAL checkpoint.',
        node: process.version, platform: platform(), processor: cpus()[0].model, options, windowTurns: 64, rows};
    // Stage 3 is frozen. Keep the current implementation's measurements separate.
    await writeJson(join(root, 'bench/results/v1-long-horizon.json'), result);
    console.table(rows.map(({outcomes, corpusSha256, ...summary}) => summary));
}
