import {execFile} from 'node:child_process';
import {readdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {parseArgs, promisify} from 'node:util';
import {fileHash, root, writeJson} from './files.mjs';
import {probeReranker} from './probe-reranker.mjs';

const exec = promisify(execFile);
const {values} = parseArgs({options: {
    'ollama-url': {type: 'string', multiple: true}, python: {type: 'string', multiple: true},
    'onnx-dir': {type: 'string'}, provider: {type: 'string', multiple: true},
    'qwen-dir': {type: 'string'}, 'torch-python': {type: 'string'}, 'ollama-snapshot': {type: 'string', multiple: true},
    'download-reranker': {type: 'boolean'}, 'inventory-only': {type: 'boolean'}, output: {type: 'string'}
}});

async function command(file, args, timeout = 30_000) {
    try {
        const {stdout} = await exec(file, args, {timeout, windowsHide: true, maxBuffer: 128_000});
        return {stdout: stdout.trim()};
    } catch (error) {
        return {error: typeof error.code === 'string' ? error.code : error.stderr?.trim() || error.message};
    }
}

async function gpu() {
    const result = await command('nvidia-smi', [
        '--query-gpu=index,name,driver_version,memory.total,memory.used,compute_cap',
        '--format=csv,noheader,nounits'
    ]);
    if (result.error) return result;
    return result.stdout.split(/\r?\n/).map(line => {
        const [index, name, driver, memoryMiB, usedMiB, computeCapability] = line.split(',').map(part => part.trim());
        return {index: Number(index), name, driver, memoryMiB: Number(memoryMiB), usedMiB: Number(usedMiB), computeCapability};
    });
}

const pythonScript = [
    'import importlib.util, json, platform, sys',
    'libs = {k: importlib.util.find_spec(k) is not None for k in ("torch", "onnx", "onnxruntime", "transformers")}',
    'result = {"python": sys.executable, "version": platform.python_version(), "installed": libs}',
    'if libs["torch"]:',
    '    try:',
    '        import torch',
    '        result["torch"] = {"version": torch.__version__, "cudaBuild": torch.version.cuda, "cudaAvailable": torch.cuda.is_available()}',
    '        if torch.cuda.is_available():',
    '            result["torch"].update(device=torch.cuda.get_device_name(0), capability=torch.cuda.get_device_capability(0))',
    '            a = torch.arange(16, dtype=torch.float32, device="cuda").reshape(4, 4)',
    '            result["torch"]["cudaMatmulSum"] = (a @ a.T).sum().item()',
    '    except Exception as exc:',
    '        result["torchError"] = str(exc)',
    'if libs["onnxruntime"]:',
    '    import onnxruntime as ort',
    '    result["onnxruntime"] = {"version": ort.__version__, "providers": ort.get_available_providers()}',
    'print(json.dumps(result))'
].join('\n');

async function python(file) {
    const result = await command(file, ['-X', 'utf8', '-c', pythonScript]);
    return result.error ? {command: file, error: result.error} : JSON.parse(result.stdout);
}

async function ollama(endpoint) {
    const base = new URL(endpoint);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
        base.username || base.password || base.search || base.hash) throw new Error('Probe targets must be credential-free Ollama loopback URLs');
    const read = async (path, body) => {
        try {
            const response = await fetch(new URL(path, base), {signal: AbortSignal.timeout(3000),
                ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
            if (!response.ok) {
                await response.body?.cancel();
                return {status: response.status};
            }
            return {status: response.status, data: await response.json()};
        } catch (error) { return {error: error.cause?.code ?? error.message}; }
    };
    const [version, tags, loaded] = await Promise.all([read('/api/version'), read('/api/tags'), read('/api/ps')]);
    const rerank = {};
    if (version.status === 200) for (const path of ['/api/rerank', '/v1/rerank']) {
        rerank[path] = await read(path, {model: 'qwen3-reranker:0.6b', query: 'where is the key?', documents: ['in the drawer']});
    }
    return {endpoint: base.origin, version, tags, loaded, rerank};
}

async function modelCache(path) {
    const report = {path, manifests: []};
    for (const folders of ['manifests', 'manifests-v2']) {
        const dir = join(path, folders);
        try {
            for (const file of await readdir(dir, {recursive: true, withFileTypes: true})) {
                if (!file.isFile()) continue;
                const full = join(file.parentPath, file.name);
                const manifest = JSON.parse(await readFile(full, 'utf8'));
                report.manifests.push({path: full.slice(path.length + 1), sha256: await fileHash(full),
                    weights: manifest.layers?.filter(row => row.mediaType === 'application/vnd.ollama.image.model')
                        .map(({digest, size}) => ({digest, size})) ?? []});
            }
        } catch (error) {
            if (error.code !== 'ENOENT') (report.errors ??= []).push({dir, error: error.code ?? error.message});
        }
    }
    return report;
}

const output = resolve(values.output ?? join(root, 'bench/results/gpu-probe.json'));
const providers = values.provider ?? (process.platform === 'win32' ? ['cpu', 'dml', 'webgpu'] : ['cpu']);
const primary = values['ollama-url'] ?? [process.env.MEMORY_LLM_URL ?? 'http://127.0.0.1:11434'];
const environments = values.python ?? [process.env.MEMORY_PYTHON ?? 'python'];
const report = {version: 1, measuredAt: new Date().toISOString(), node: process.version, platform: process.platform};
[report.gpu, report.ollama, report.caches, report.python] = await Promise.all([
    gpu(), Promise.all([...new Set(['http://127.0.0.1:11434', ...primary])].map(ollama)),
    Promise.all([join(root, '.cache/ollama'), ...(process.env.USERPROFILE ? [join(process.env.USERPROFILE, '.ollama/models')] : [])]
        .map(modelCache)),
    Promise.all(environments.map(python))
]);
if (!values['inventory-only']) {
    report.reranker = await probeReranker(resolve(values['onnx-dir'] ?? join(root, '.cache/stage0-probe')),
        providers, values['download-reranker'], gpu);
    if (values['qwen-dir']) {
        const dir = resolve(values['qwen-dir']);
        const file = values['torch-python'] ?? environments.at(-1);
        const source = join(root, 'bench/probe-qwen.py');
        const probe = report.qwenReranker = {model: 'Qwen/Qwen3-Reranker-0.6B'};
        try {
            probe.digest = await fileHash(join(dir, 'model.safetensors'));
            if (probe.digest === '27cd75a405b9c1b46b59abfd88aaa209e6fed2a1972cde9b70e7659537c5e65b') {
                probe.revision = 'e61197ed45024b0ed8a2d74b80b4d909f1255473';
            }
            probe.sourceSha256 = await fileHash(source);
            const {stdout, error} = await command(file, ['-X', 'utf8', source, dir], 150_000);
            Object.assign(probe, error ? {error} : JSON.parse(stdout.trim().split(/\r?\n/).at(-1)));
        } catch (error) { probe.error = error.message; }
    }
}
if (values['ollama-snapshot']) {
    report.stage0OllamaSnapshots = await Promise.all(values['ollama-snapshot'].map(async path =>
        JSON.parse(await readFile(path, 'utf8'))));
}
await writeJson(output, report);
console.log(output);
