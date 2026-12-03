import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {openSync, closeSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {once} from 'node:events';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {root} from './files.mjs';
import {connectModels} from './models.mjs';

export const directory = join(root, '.cache/bench/stage6-local');
const origin = 'http://127.0.0.1:11971';
const get = path => fetch(origin + path, {signal: AbortSignal.timeout(2500)}).then(r => r.json());
export async function unload() {
    for (const {name} of (await get('/api/ps')).models) {
        const response = await fetch(origin + '/api/generate', {method:'POST', headers:{'content-type':'application/json'},
            body: JSON.stringify({model:name,keep_alive:0}), signal:AbortSignal.timeout(30000)});
        assert.ok(response.ok); await response.body.cancel();
    }
    for (let i=0; i<80; i++) {
        if (!(await get('/api/ps')).models.length) return;
        await delay(250);
    }
    throw new Error('Could not unload the previous GPU model');
}
export async function withOllama(work,{parallel=2}={}) {
    await mkdir(directory,{recursive:true});
    assert.ok(!await get('/api/version').catch(()=>null),'Owned benchmark port 11971 already in use');
    const exe = process.env.STAGE6_OLLAMA ?? join(root,'.cache/bench/stage3/runtime-ollama-v0.40.5/ollama.exe');
    const fd = openSync(join(directory,'ollama.log'),'a');
    const child = spawn(exe,['serve'],{windowsHide:true,stdio:['ignore',fd,fd],env:{...process.env,
        OLLAMA_HOST:'127.0.0.1:11971',OLLAMA_MODELS:join(root,'.cache/ollama'),OLLAMA_NUM_PARALLEL:String(parallel),
        OLLAMA_CONTEXT_LENGTH:'6144',OLLAMA_MAX_LOADED_MODELS:'1',OLLAMA_FLASH_ATTENTION:'1',OLLAMA_KV_CACHE_TYPE:'q8_0'}});
    closeSync(fd);
    const exited = once(child,'exit');
    exited.catch(()=>{});
    const interrupt = new AbortController();
    const cancel = () => interrupt.abort(new Error('Interrupted local benchmark'));
    process.on('SIGINT',cancel);
    process.on('SIGTERM',cancel);
    try {
        let ready = false;
        for (let i=0; i<120; i++) {
            assert.ok(child.exitCode === null && child.pid, 'Ollama failed to start');
            if ((await get('/api/tags').catch(()=>null))?.models?.length) { ready=true; break; }
            await delay(250);
        }
        assert.ok(ready,'Ollama startup timed out; inspect .cache/bench/stage6-local/ollama.log');
        const localFetch = (url,init={}) => fetch(url,{...init,
            signal:AbortSignal.any([interrupt.signal,...(init.signal?[init.signal]:[])])});
        const models = await connectModels({MEMORY_LLM_URL:origin+'/v1',MEMORY_LLM_MODEL:'qwen2.5:7b',
            MEMORY_JUDGE_MODEL:'gemma3:4b',MEMORY_EMBED_MODEL:'qwen3-embedding:0.6b'},localFetch);
        models.signal = interrupt.signal;
        assert.ok(Object.values(models.metadata).every(m=>m.digest && new URL(m.url).origin===origin));
        return await work(models);
    } finally {
        process.off('SIGINT',cancel);
        process.off('SIGTERM',cancel);
        if (child.pid && child.exitCode === null && child.signalCode === null) {
            await unload().catch(()=>{});
            if (process.platform === 'win32') {
                try { execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}); }
                catch { child.kill(); }
            } else child.kill('SIGTERM');
            await exited;
        }
        assert.ok(!await get('/api/version').catch(()=>null),'Owned Ollama endpoint still open');
        console.error('Closed Ollama',child.pid);
    }
}
