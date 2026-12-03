param(
    [string]$Ollama,
    [ValidateRange(1024,65535)][int]$Port=11971,
    [switch]$Resume,
    [switch]$PeersOnly,
    [switch]$FastOnly
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (!$Ollama) {
    $Ollama = Join-Path $repo '.cache/bench/stage3/runtime-ollama-v0.40.5/ollama.exe'
    if (!(Test-Path -LiteralPath $Ollama)) { $Ollama = (Get-Command ollama -CommandType Application).Source }
}
$dir = Join-Path $repo ('.cache/bench/stage5/ollama-' + $Port)
[void][IO.Directory]::CreateDirectory($dir)
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$Port)
try { $listener.Start() } finally { $listener.Stop() }
$settings = @{
    OLLAMA_HOST = "127.0.0.1:$Port"; OLLAMA_MODELS = (Join-Path $repo '.cache/ollama')
    OLLAMA_NUM_PARALLEL = '6'; OLLAMA_CONTEXT_LENGTH = '8192'; OLLAMA_MAX_LOADED_MODELS = '1'
    OLLAMA_FLASH_ATTENTION = '1'; OLLAMA_KV_CACHE_TYPE = 'q8_0'; MEMORY_LLM_URL = "http://127.0.0.1:$Port/v1"
}
$prev = @{}
Push-Location -LiteralPath $repo
try {
    foreach ($k in $settings.Keys) {
        $prev[$k] = [Environment]::GetEnvironmentVariable($k)
        [Environment]::SetEnvironmentVariable($k,$settings[$k])
    }
    $owned = Start-Process -FilePath $Ollama -ArgumentList 'serve' -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dir 'stdout.log') -RedirectStandardError (Join-Path $dir 'stderr.log')
    try {
        $ready = $false
        for ($i=0; $i -lt 80; $i++) {
            $owned.Refresh()
            if ($owned.HasExited) { throw "Ollama exited. See $dir." }
            try { $ready = [bool](Invoke-RestMethod "http://127.0.0.1:$Port/api/tags" -TimeoutSec 1).models } catch {}
            if ($ready) { break }
            Start-Sleep -Milliseconds 250
        }
        if (!$ready) { throw "Could not read the local Ollama manifests. See $dir." }
        $benchArgs = @()
        if ($Resume) { $benchArgs += '--resume' }
        if ($PeersOnly) { $benchArgs += '--peers-only' }
        if ($FastOnly) { $benchArgs += '--fast-only' }
        & node bench/compare-oss.mjs @benchArgs
        $result = $LASTEXITCODE
    } finally {
        $owned.Refresh()
        if (!$owned.HasExited) {
            & taskkill.exe /PID $owned.Id /T /F
            if ($LASTEXITCODE -ne 0) { $owned.Refresh(); if (!$owned.HasExited) { $owned.Kill() } }
            if (!$owned.WaitForExit(10000)) { throw 'Owned Ollama did not stop.' }
        }
        try { $listener.Start() } finally { $listener.Stop() }
    }
} finally {
    foreach ($k in $prev.Keys) { [Environment]::SetEnvironmentVariable($k,$prev[$k]) }
    Pop-Location
}
exit $result
