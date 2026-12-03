param(
    [ValidateSet('dev','holdout','dev-upstream','public','freeze')][string]$Mode = 'dev',
    [ValidateSet('gpt-5-mini','gpt-4o')][string]$Reader = 'gpt-5-mini',
    [string]$Ollama = (Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'),
    [string]$CudaPython = $env:STAGE2_CUDA_PYTHON
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$benchArgs = @('--mode', $Mode)
if ($Mode -in 'dev-upstream','public') { $benchArgs += '--no-future-cutoff' }
if ($Mode -eq 'public') {
    if (!$env:OPENAI_API_KEY) { throw 'Set OPENAI_API_KEY before running the public benchmark.' }
    $benchArgs += @('--reader', $Reader)
}

Push-Location -LiteralPath $repo
try {
    if ($Mode -eq 'freeze') {
        & node (Join-Path $PSScriptRoot 'stage3.mjs') @benchArgs
        exit $LASTEXITCODE
    }
    if (!$CudaPython) {
        $probe = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'results\gpu-probe.json') | ConvertFrom-Json
        $CudaPython = ($probe.python | Where-Object { $_.torch.cudaAvailable } | Select-Object -First 1).python
    }
    if (!$CudaPython) { throw 'Set STAGE2_CUDA_PYTHON to the CUDA-enabled Python executable.' }
    $settings = @('STAGE2_CUDA_PYTHON','OLLAMA_HOST','OLLAMA_MODELS','OLLAMA_NUM_PARALLEL','OLLAMA_CONTEXT_LENGTH',
        'OLLAMA_MAX_LOADED_MODELS','OLLAMA_FLASH_ATTENTION','OLLAMA_KV_CACHE_TYPE','MEMORY_LLM_URL','MEMORY_JUDGE_URL','MEMORY_EMBED_URL')
    $previous = @{}
    foreach ($setting in $settings) { $previous[$setting] = [Environment]::GetEnvironmentVariable($setting) }
    try {
        $env:STAGE2_CUDA_PYTHON = $CudaPython
        & (Join-Path $PSScriptRoot 'local-ollama.ps1') -Ollama $Ollama -Port 11971 -Parallel 6 -Context 8192 -Entrypoint stage3.mjs -BenchArgs $benchArgs
        $result = $LASTEXITCODE
    } finally {
        foreach ($setting in $settings) { [Environment]::SetEnvironmentVariable($setting, $previous[$setting]) }
    }
    exit $result
} finally {
    Pop-Location
}
