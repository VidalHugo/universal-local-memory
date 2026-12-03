param(
    [ValidateSet('gpt-5-mini','gpt-4o-mini','gpt-4o','all')][string]$Reader = 'gpt-5-mini',
    [switch]$Preflight,
    [string]$Python
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (!$Preflight -and [string]::IsNullOrWhiteSpace($env:OPENAI_API_KEY)) {
    [Console]::Error.WriteLine('Set $env:OPENAI_API_KEY before running the paid public benchmark. Use -Preflight for an offline check.')
    exit 2
}
Push-Location -LiteralPath $repo
try {
    $probe = Get-Content -Raw -Encoding UTF8 bench/results/gpu-probe.json | ConvertFrom-Json
    $venv = Join-Path $repo '.cache/bench/stage5-public/venv'
    $exe = Join-Path $venv 'Scripts/python.exe'
    $choices = @($Python, $exe)
    $choices += @(Get-Command python,python3,py -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object Source)
    $choices += @($probe.python | ForEach-Object python)
    $usable = $null
    foreach ($candidate in ($choices | Where-Object { $_ } | Select-Object -Unique)) {
        try {
            if (!(Test-Path -LiteralPath $candidate -PathType Leaf -ErrorAction SilentlyContinue)) { continue }
            $resolved = & $candidate -B -c 'import sys,venv,ensurepip; assert (3,10) <= sys.version_info[:2] <= (3,13); print(sys.executable)' 2>$null
            if ($LASTEXITCODE -eq 0 -and $resolved) { $usable = $resolved; break }
        } catch {}
    }
    if (!$usable) { throw 'Install Python 3.10-3.13 or pass -Python <python.exe> for the official evaluator.' }
    if ($Preflight) {
        "Official evaluator Python: $usable"
        & node bench/stage5-public.mjs --preflight --reader $Reader
        exit $LASTEXITCODE
    }
    & node bench/download.mjs longmemeval
    if ($LASTEXITCODE -ne 0) { throw 'Could not verify the official dataset.' }
    $cache = Join-Path $repo '.cache/bench/stage5-public'
    [void][IO.Directory]::CreateDirectory($cache)
    $lock = [IO.File]::Open((Join-Path $cache 'run.lock'), 'OpenOrCreate','ReadWrite','None')
    try {
        if ($usable -ne $exe) {
            & $usable -m venv $venv
            if ($LASTEXITCODE -ne 0) { throw 'Could not create the isolated official evaluator environment.' }
        }
        & $exe -m pip --disable-pip-version-check install 'openai==1.109.1' 'backoff==2.2.1' 'numpy==2.2.6' 'tqdm==4.67.1'
        if ($LASTEXITCODE -ne 0) { throw 'Could not install official evaluator dependencies.' }
        & node bench/stage5-public.mjs --reader $Reader --python $exe
        exit $LASTEXITCODE
    } finally { $lock.Dispose() }
} finally { Pop-Location }
