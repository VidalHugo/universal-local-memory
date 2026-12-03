import assert from 'node:assert/strict';
import {execFile, spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';
import pkg from '../package.json' with {type: 'json'};

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const example = fileURLToPath(new URL('../examples/python/', import.meta.url));
const invoke = async args => (await run(process.execPath, [cli, ...args], {timeout: 30000})).stdout.trim();

test('ulm persists through independent CLI processes and validates its commands', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ulm-cli-'));
    const db = ['--db', join(dir, 'nested', 'cli.sqlite')];
    const read = async (...args) => JSON.parse(await invoke([...args, ...db]));
    try {
        assert.match(await invoke(['--help']), /branch fork/);
        assert.equal(await invoke(['--version']), pkg.version);
        assert.equal((await read('ingest', '--text', 'The key is in the blue drawer', '--id', 'key', '--speaker', 'Sam',
            '--session', 'desk')).speaker, 'Sam');
        assert.equal((await read('recall', 'blue drawer', '--budget-tokens', '200', '--limit', '1', '--json')).l2Evidence[0].sourceId, 'key');
        assert.match(await invoke(['recall', 'blue drawer', ...db]), /blue drawer/i);
        assert.deepEqual((await read('reflect', 'blue drawer', '--json')).sourceIds, ['key']);
        assert.match(await invoke(['reflect', 'blue drawer', ...db]), /\[key\] The key/);
        assert.equal((await read('branch', 'fork', '--name', 'draft', '--from', 'main', '--at-seq', '1')).forkSeq, 1);
        await read('ingest', '--text', 'Check drawer tomorrow', '--branch', 'draft', '--id', 'later');
        assert.deepEqual((await read('branch', 'diff', '--left', 'main', '--right', 'draft')).right.map(x => x.id), ['later']);
        assert.equal((await read('timeline', '--branch', 'draft', '--limit', '1', '--json')).events.length, 1);
        assert.equal((await read('stats', '--branch', 'draft', '--json')).events.active, 2);
        assert.match(await invoke(['stats', ...db]), /Events 1 active/);
        assert.match(await invoke(['timeline', ...db]), /\[key\] Sam/);
        assert.match(await invoke(['timeline', '--limit', '0', ...db]), /No visible events/);
        for (const args of [['recall'], ['recall', 'blue', '--limit', '-1'], ['stats', '--typo'], ['branch', 'unknown'],
            ['ingest'], ['branch', 'fork'], ['nonsense'], ['stats', 'extra']]) {
            await assert.rejects(invoke([...args, ...db]), error => error.code === 1 && /ulm:/.test(error.stderr));
        }
    } finally { await rm(dir, {recursive: true, force: true}); }
});

test('ulm mcp serves JSON-RPC through stdio and exits on EOF', async () => {
    const child = spawn(process.execPath, [cli, 'mcp', '--db', ':memory:']);
    const exit = once(child, 'close');
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    try {
        child.stdin.end(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}) + '\n');
        assert.equal((await exit)[0], 0);
        assert.deepEqual(JSON.parse(output), {jsonrpc: '2.0', id: 1, result: {}});
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
});

function pythonRuntime() {
    const candidates = [process.env.PYTHON, 'python3', 'python', ...(process.platform === 'win32' ?
        [join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe')] : [])];
    const exe = candidates.filter(Boolean).find(path => spawnSync(path, ['-c', 'import urllib.request'], {timeout: 10000, windowsHide: true}).status === 0);
    assert.ok(exe, 'Install Python 3 or set PYTHON to its executable to run the sidecar integration.');
    return exe;
}

test('Python urllib client ingests, recalls, reflects and reads stats from a live ulm serve process', async () => {
    const python = pythonRuntime();
    const key = 'integration-key';
    // Windows child.kill() terminates immediately. Forward Ctrl+C through Node's signal handler
    // so this test also waits for the HTTP listener and database to close normally on Windows.
    const windows = process.platform === 'win32';
    const forwardInterrupt = "process.once('message', () => {process.emit('SIGINT'); process.disconnect()})";
    const bootstrap = windows ? ['--import', 'data:text/javascript,' + encodeURIComponent(forwardInterrupt)] : [];
    const child = spawn(process.execPath, [...bootstrap, cli, 'serve', '--port', '0', '--api-key', key, '--db', ':memory:'],
        {stdio: windows ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe']});
    const exit = once(child, 'close');
    const lines = createInterface({input: child.stdout});
    let url;
    try {
        [url] = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(15000)}),
            exit.then(() => { throw new Error('ulm serve exited before listening'); })]);
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
        const code = 'import json, sys, client; print(json.dumps(client.demo(sys.argv[1], sys.argv[2])))';
        const result = await run(python, ['-B', '-c', code, url, key], {cwd: example, timeout: 30000});
        const {event, evidence, sources, stats} = JSON.parse(result.stdout);
        assert.equal(event.id, 'python-key');
        assert.deepEqual(evidence.map(row => row.sourceId), [event.id]);
        assert.deepEqual(sources, [event.id]);
        assert.equal(stats.events.active, 1);
    } finally {
        lines.close();
        if (!url) child.kill();
        else if (windows && child.connected) child.send('interrupt');
        else child.kill('SIGTERM');
        const [code] = await exit;
        if (url) assert.equal(code, 0);
    }
    await assert.rejects(fetch(url + '/health', {signal: AbortSignal.timeout(2000)}));
});
