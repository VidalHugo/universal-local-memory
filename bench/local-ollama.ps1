param(
    [string]$Ollama = 'ollama.exe',
    [ValidateRange(1024,65535)][int]$Port = 11971,
    [ValidateRange(1,8)][int]$Parallel = 4,
    [ValidateRange(2048,32768)][int]$Context = 4096,
    [ValidateSet('run.mjs','stage1.mjs','stage1-warm.mjs','stage2.mjs','stage3.mjs','procedural-bench.mjs')][string]$Entrypoint = 'run.mjs',
    [string[]]$BenchArgs
)

$ErrorActionPreference = 'Stop'
if (!$PSBoundParameters.ContainsKey('BenchArgs')) {
    $BenchArgs = if ($Entrypoint -eq 'run.mjs') { @('--dev','--zh-full','--embed-cache') } else { @() }
}
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$address = "http://127.0.0.1:$Port"
$logDir = Join-Path $repo ('.cache\bench\ollama-' + $Port)
[void][System.IO.Directory]::CreateDirectory($logDir)
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
try { $listener.Start() } finally { $listener.Stop() }

$env:OLLAMA_HOST = "127.0.0.1:$Port"
$env:OLLAMA_MODELS = Join-Path $repo '.cache\ollama'
$env:OLLAMA_NUM_PARALLEL = "$Parallel"
$env:OLLAMA_CONTEXT_LENGTH = "$Context"
$env:OLLAMA_MAX_LOADED_MODELS = '1'
$env:OLLAMA_FLASH_ATTENTION = '1'
$env:OLLAMA_KV_CACHE_TYPE = 'q8_0'
$env:MEMORY_LLM_URL = "$address/v1"
$env:MEMORY_JUDGE_URL = "$address/v1"
$env:MEMORY_EMBED_URL = "$address/v1"
$start = @{
    FilePath = $Ollama
    ArgumentList = 'serve'
    WindowStyle = 'Hidden'
    PassThru = $true
    RedirectStandardOutput = Join-Path $logDir 'stdout.log'
    RedirectStandardError = Join-Path $logDir 'stderr.log'
}
$server = Start-Process @start
"Started owned Ollama PID $($server.Id) at $address"
try {
    $ready = $false
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        $server.Refresh()
        if ($server.HasExited) { throw "Ollama exited. See $logDir." }
        try {
            $tags = Invoke-RestMethod -Uri "$address/api/tags" -TimeoutSec 1
            if ($tags.models) { $ready = $true; break }
        } catch {}
        Start-Sleep -Milliseconds 250
    }
    if (!$ready) { throw "Ollama could not open the local models. See $logDir." }
    & node (Join-Path $PSScriptRoot $Entrypoint) @BenchArgs
    $result = $LASTEXITCODE
} finally {
    $server.Refresh()
    if (!$server.HasExited) {
        & taskkill.exe /PID $server.Id /T /F
        # A restricted host can deny taskkill even when the original Process handle can stop its own child.
        $server.Refresh()
        if ($LASTEXITCODE -ne 0 -and !$server.HasExited) { $server.Kill() }
        if (!$server.WaitForExit(10000)) { throw "Ollama process $($server.Id) failed to stop." }
    }
    try { $listener.Start() } finally { $listener.Stop() }
    "Stopped owned Ollama PID $($server.Id)"
}
exit $result
