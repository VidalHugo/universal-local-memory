import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {fileHash, root} from './files.mjs';

// Import only. Some libraries initialize telemetry or caches on import.
const program = String.raw`
import importlib, importlib.metadata, json, os, sys
from pathlib import Path

def readonly(event, args):
    if event.startswith("socket.") or event in ("subprocess.Popen", "os.system", "os.remove", "os.rename", "os.mkdir", "os.rmdir"):
        raise PermissionError("Read-only offline probe: " + event)
    if event == "open" and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
        raise PermissionError("Read-only offline probe: write")

sys.addaudithook(readonly)

def attempt(module, symbol=None):
    target = module + (("." + symbol) if symbol else "")
    try:
        value = importlib.import_module(module)
        if symbol: getattr(value, symbol)
        return {"target": target, "ok": True, "origin": getattr(value, "__file__", None)}
    except Exception as exc:
        return {"target": target, "ok": False, "type": type(exc).__name__, "message": str(exc)}

def inspect(dist, package, targets):
    version = None
    if dist:
        try: version = importlib.metadata.version(dist)
        except importlib.metadata.PackageNotFoundError: pass
    return {"distribution": dist, "version": version, "package": attempt(package),
            "imports": {key: attempt(*target) for key, target in targets.items()}}

viking_targets = {"httpSDK": ("openviking", "SyncHTTPClient"), "context": ("openviking.core.context", "Context"),
                  "serverBootstrap": ("openviking_cli.server_bootstrap", "main")}
result = {"python": sys.executable, "version": sys.version.split()[0], "packages": {
    "OpenViking": inspect("openviking", "openviking", viking_targets),
    "Letta": inspect("letta", "letta", {"server": ("letta.server.server", "SyncServer"), "clientSDK": ("letta_client", "Letta")}),
    "Graphiti": inspect("graphiti-core", "graphiti_core", {"engine": ("graphiti_core", "Graphiti")})}}
source = Path(sys.argv[1])
if (source / "openviking/__init__.py").is_file():
    for name in list(sys.modules):
        if name.split(".")[0] in ("openviking", "openviking_cli"):
            del sys.modules[name]
    sys.path.insert(0, str(source))
    # Installed package metadata cannot identify a separate uninstalled source tree.
    result["sourceCache"] = inspect(None, "openviking", viking_targets)
print("ULM_PROBE " + json.dumps(result, ensure_ascii=True))
`;

async function candidates() {
    const probePath = join(root, 'bench/results/gpu-probe.json');
    const inventory = existsSync(probePath) ? JSON.parse(await readFile(probePath, 'utf8')).python : [];
    const windows = process.platform === 'win32';
    const inVenv = dir => join(dir, windows ? 'Scripts/python.exe' : 'bin/python');
    const optional = [process.env.VIRTUAL_ENV, join(root, '.venv'), join(root, '.cache/bench/stage5-public/venv')]
        .filter(Boolean).map(inVenv).filter(existsSync);
    const bundled = join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe');
    return [...new Set([process.env.MEMORY_BENCH_PYTHON, ...optional, 'python', ...(windows ? ['py'] : ['python3']),
        ...inventory.map(row => row.python), ...(existsSync(bundled) ? [bundled] : [])].filter(Boolean))];
}

export async function probePythonEnvironment() {
    const source = join(root, 'research/upstream/OpenViking');
    const inventory = {};
    for (const name of ['pyproject.toml', 'openviking/__init__.py', 'openviking/core/context.py',
        'openviking_cli/client/sync_http.py', 'openviking_cli/server_bootstrap.py']) {
        inventory[name] = existsSync(join(source, name)) ? await fileHash(join(source, name)) : null;
    }
    const rows = [], seen = new Set();
    for (const candidate of await candidates()) {
        const result = spawnSync(candidate, ['-B', '-X', 'utf8', '-c', program, source], {encoding: 'utf8', timeout: 20000,
            windowsHide: true, env: {...process.env, CUDA_VISIBLE_DEVICES: '-1', HF_HUB_OFFLINE: '1',
                HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true'}});
        const line = result.stdout?.split(/\r?\n/u).findLast(s => s.startsWith('ULM_PROBE '));
        if (result.status !== 0 || !line) {
            rows.push({candidate, exitCode: result.status, error: result.error?.code ?? result.stderr?.trim() ?? 'Missing probe result'});
            continue;
        }
        const details = JSON.parse(line.slice('ULM_PROBE '.length));
        if (seen.has(details.python)) continue;
        seen.add(details.python);
        rows.push({candidate, ...details});
    }
    return ['OpenViking', 'Letta', 'Graphiti'].map(framework => {
        const pythonProbes = rows.map(({packages, sourceCache, ...row}) => ({...row,
            ...(packages && {installed: packages[framework]}), ...(framework === 'OpenViking' && sourceCache && {sourceCache})}));
        const entry = {OpenViking: 'serverBootstrap', Letta: 'server', Graphiti: 'engine'}[framework];
        const available = pythonProbes.some(p => p.installed?.imports[entry].ok || p.sourceCache?.imports[entry].ok);
        return {framework, status: available ? 'importable-unscored' : 'blocked', scores: null,
            reason: available ? 'Python engine entry point imported; no retrieval run was performed by this probe.'
                : 'No engine entry point imported in the probed Python environments. See per-import errors.',
            scope: 'Read-only Python imports. No server, inference or external database was started.',
            ...(framework === 'OpenViking' && {sourceCache: {directory: 'research/upstream/OpenViking', filesSha256: inventory}}),
            pythonProbes};
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    console.log(JSON.stringify(await probePythonEnvironment(), null, 2));
}
