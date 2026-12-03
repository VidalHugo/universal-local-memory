import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {root, fileHash} from './files.mjs';

const rerankPort = 11975;
export const rerankUrl = 'http://127.0.0.1:' + rerankPort;
export const health = () => fetch(rerankUrl + '/health', {signal: AbortSignal.timeout(3000)}).then(r => r.json());
export async function startReranker(report) {
    if (await health().catch(() => null)) throw new Error('Benchmark reranker port in use');
    const python = process.env.STAGE2_CUDA_PYTHON;
    assert.ok(python, 'Set STAGE2_CUDA_PYTHON to the local CUDA-enabled Python executable');
    const model = join(root, '.cache/stage0-probe/qwen3-reranker-0.6b');
    const metadata = (await readFile(join(model, '.cache/huggingface/download/model.safetensors.metadata'), 'utf8')).trim().split(/\r?\n/);
    assert.equal(metadata[0], 'e61197ed45024b0ed8a2d74b80b4d909f1255473');
    assert.equal(await fileHash(join(model, 'model.safetensors')), metadata[1], 'Model weights changed');
    const args = ['src/adapters/qwen-reranker-server.py', '--model', model, '--port', String(rerankPort)];
    const child = spawn(python, args, {windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
        env: {...process.env, PYTHONPATH: join(root, '.cache/stage0-probe/python-deps'), HF_HUB_OFFLINE: '1'}});
    let launchError;
    child.once('error', e => { launchError = e; });
    const stop = async () => {
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
        const stopped = once(child, 'exit');
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true});
        else child.kill('SIGTERM');
        await stopped;
        assert.equal(await health().catch(() => null), null, 'Owned reranker is still accepting requests');
    };
    try {
        for (let i = 0; i < 160; i++) {
            if (launchError || child.exitCode !== null) throw launchError ?? new Error('Reranker exited at startup');
            const data = await health().catch(() => null);
            if (data) {
                assert.match(data.device, /RTX 5060/);
                assert.equal(data.dtype, 'torch.float16');
                report.reranker = {model: data.model, revision: metadata[0], weightsSha256: metadata[1], start: data};
                return stop;
            }
            await delay(250);
        }
        throw new Error('CUDA reranker startup timed out');
    } catch (e) { await stop(); throw e; }
}

