import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, realpathSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, delimiter, dirname, join, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.deepEqual(manifest.dependencies, {});
const windows = process.platform === 'win32';
const npmPaths = [process.env.npm_execpath, join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
for (const path of (process.env.PATH ?? '').split(delimiter)) {
    if (windows) npmPaths.push(join(path, 'node_modules/npm/bin/npm-cli.js'));
    else if (existsSync(join(path, 'npm'))) npmPaths.push(realpathSync(join(path, 'npm')));
}
const npm = npmPaths.find(path => path && basename(path) === 'npm-cli.js' && existsSync(path));
assert.ok(npm, 'Install Node with npm before running the offline package test');

const temp = await mkdtemp(join(tmpdir(), 'ulm-pack-'));
const consumer = join(temp, 'consumer');
const env = {...process.env, npm_config_offline: 'true', npm_config_cache: join(temp, 'empty-cache'), MEMORY_DB: ':memory:'};
function run(binary, args, cwd, input) {
    const result = spawnSync(binary, args, {cwd, input, env, encoding: 'utf8', timeout: 60_000, windowsHide: true});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout.trim();
}
const npmRun = (cwd, ...args) => run(process.execPath, [npm, ...args], cwd);
function bin(name, args, input) {
    if (windows) return run('cmd.exe', ['/d', '/c', '.\\node_modules\\.bin\\' + name + '.cmd', ...args], consumer, input);
    return run(join(consumer, 'node_modules/.bin', name), args, consumer, input);
}

try {
    await mkdir(consumer);
    await writeFile(join(consumer, 'package.json'), JSON.stringify({name: 'ulm-offline-consumer', version: '1.0.0', private: true}));
    const [packed] = JSON.parse(npmRun(root, 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', temp));
    const files = new Set(packed.files.map(entry => entry.path));
    for (const dir of ['src', 'types', 'examples']) {
        const tree = await readdir(join(root, dir), {recursive: true, withFileTypes: true});
        for (const entry of tree.filter(node => node.isFile())) {
            const name = relative(root, join(entry.parentPath, entry.name)).split(sep).join('/');
            assert.ok(files.has(name), 'Missing from tarball: ' + name);
        }
    }
    npmRun(consumer, 'install', '--offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', join(temp, packed.filename));
    const tree = JSON.parse(npmRun(consumer, 'ls', '--all', '--json', '--omit=dev'));
    assert.deepEqual(Object.keys(tree.dependencies), [manifest.name]);
    assert.deepEqual(tree.dependencies[manifest.name].dependencies ?? {}, {});
    const installed = join(consumer, 'node_modules', manifest.name);
    const pkg = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.dependencies, {});
    for (const {types, import: entry} of Object.values(pkg.exports)) {
        assert.ok((await readFile(join(installed, types), 'utf8')).trim());
        assert.ok((await readFile(join(installed, entry), 'utf8')).trim());
    }
    for (const path of ['mcp/claude-code.json', 'mcp/codex.toml', 'mcp/cursor.json', 'mcp/README.md', 'python/client.py']) {
        assert.ok((await readFile(join(installed, 'examples', path), 'utf8')).trim());
    }
    await writeFile(join(consumer, 'check.mjs'), `
import assert from 'node:assert/strict';
import {createMemory} from 'universal-local-memory';
import {createMemory as createNode, SQLiteAdapter} from 'universal-local-memory/node';
import {createOllamaEncoder} from 'universal-local-memory/ollama';
import {createOpenAIEncoder, createOpenAIExtractor} from 'universal-local-memory/openai';
import {createReranker} from 'universal-local-memory/reranker';
import {createHttpServer} from 'universal-local-memory/server';
for (const fn of [createOllamaEncoder, createOpenAIEncoder, createOpenAIExtractor, createReranker, createHttpServer]) {
    assert.equal(typeof fn, 'function');
}
assert.equal(createMemory, createNode);
const {storage, engine, close} = await createMemory({db: ':memory:'});
try {
    assert.ok(storage instanceof SQLiteAdapter);
    await engine.ingest({id: 'from-pack', text: 'The meeting is in Turin'});
    const result = await engine.recall('Where is the meeting?', {budgetTokens: 128});
    assert.ok(result.l2Evidence.some(row => row.sourceId === 'from-pack'));
    assert.equal((await engine.stats()).events.active, 1);
} finally { await close(); }
const hyper = await createMemory({preset: 'hyper', observer: {modelKey: 'offline-test',
    extract: () => ({text: JSON.stringify({observations: [{text: 'Meeting in Turin.', refs: [1]}]})})}});
try {
    await hyper.engine.ingest({id: 'location', text: 'We meet in Turin.', role: 'user', sessionId: 'calendar'});
    await hyper.engine.observeSessions();
    const result = await hyper.engine.recall('Where do we meet?');
    assert.equal(result.trace.hyper.includedObservations, 1);
    assert.deepEqual(result.l1Episodes[0].sourceIds, ['location']);
    assert.equal((await hyper.engine.expand(result.l2Evidence[0].sourceIds))[0].text, 'We meet in Turin.');
} finally { await hyper.close(); }
`);
    run(process.execPath, ['check.mjs'], consumer);
    assert.equal(bin('ulm', ['--version']), pkg.version);
    assert.match(bin('ulm', ['--help']), /recall/);
    assert.equal(JSON.parse(bin('ulm', ['stats', '--json'])).events.active, 0);
    const ping = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}) + '\n';
    const pong = {jsonrpc: '2.0', id: 1, result: {}};
    assert.deepEqual(JSON.parse(bin('memory-mcp', [], ping)), pong);
    assert.deepEqual(JSON.parse(bin('ulm', ['mcp'], ping)), pong);
    console.log(JSON.stringify({package: packed.id, bytes: packed.size, integrity: packed.integrity, files: files.size,
        platformsTested: [process.platform], entryPoints: Object.keys(pkg.exports), bins: Object.keys(pkg.bin),
        runtimeDependencies: 0, npmOffline: true}));
} finally {
    await rm(temp, {force: true, recursive: true, maxRetries: 3});
}
