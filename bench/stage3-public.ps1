param([ValidateSet('gpt-5-mini','gpt-4o')][string]$Reader = 'gpt-5-mini')

$ErrorActionPreference = 'Stop'
if (!$env:OPENAI_API_KEY) { throw 'Set OPENAI_API_KEY.' }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$cache = Join-Path $repo '.cache\bench\stage3-official'
[void][IO.Directory]::CreateDirectory($cache)
$lock = [IO.File]::Open((Join-Path $cache 'public.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
Push-Location -LiteralPath $repo
try {
    $report = Join-Path $PSScriptRoot ("results\stage3-public-" + $Reader + '.json')
    if (!(Test-Path -LiteralPath $report)) {
        & (Join-Path $PSScriptRoot 'stage3-local.ps1') -Mode public -Reader $Reader
        if ($LASTEXITCODE -ne 0) { throw 'Reader benchmark failed. Rerun this command to resume.' }
    }
    $python = Join-Path $cache 'venv\Scripts\python.exe'
    if (!(Test-Path -LiteralPath $python)) {
        $probe = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'results\gpu-probe.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $basePython = ($probe.python | Where-Object { Test-Path -LiteralPath $_.python } | Select-Object -First 1).python
        if (!$basePython) { $basePython = (Get-Command python -CommandType Application).Source }
        & $basePython -m venv (Join-Path $cache 'venv')
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the official evaluator environment.' }
    }
    & $python -m pip --disable-pip-version-check install 'openai==1.109.1' 'backoff==2.2.1' 'numpy==2.2.6' 'tqdm==4.67.1'
    if ($LASTEXITCODE -ne 0) { throw 'Official evaluator dependency installation failed.' }
    & node (Join-Path $PSScriptRoot 'stage3-official.mjs') $Reader $python
    if ($LASTEXITCODE -ne 0) { throw 'Official evaluation failed. Completed labels are cached for the next run.' }
} finally {
    Pop-Location
    $lock.Dispose()
}
