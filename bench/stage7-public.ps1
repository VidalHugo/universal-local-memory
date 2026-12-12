param(
    [ValidateSet('hyper-v2','fast-v3','all')][string]$Track,
    [string[]]$Readers = @('gpt-5-mini'),
    [ValidateSet('medium','high')][string]$ReasoningEffort = 'medium',
    [ValidateRange(1,2147483647)][int]$BudgetTokens,
    [ValidateRange(0,1)][double]$L1Ratio,
    [ValidateRange(1,16)][int]$Workers = 6,
    [switch]$GpuRerank,
    [switch]$BuildVectors,
    [switch]$Preflight,
    [string]$Python,
    [string]$OfficialDir,
    [string]$PricesJson,
    [switch]$Help
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$entry = Join-Path $PSScriptRoot 'stage7-public-hyper-v2.mjs'
if ($Help) { & node $entry --help; exit $LASTEXITCODE }
if (!$Preflight -and [string]::IsNullOrWhiteSpace($env:OPENAI_API_KEY)) {
    throw 'Set OPENAI_API_KEY for the paid run or use -Preflight for offline checks.'
}
$options = @('--readers', ($Readers -join ','), '--reasoning-effort', $ReasoningEffort, '--workers', [string]$Workers)
if ($PSBoundParameters.ContainsKey('BudgetTokens')) { $options += @('--budget-tokens', [string]$BudgetTokens) }
if ($PSBoundParameters.ContainsKey('L1Ratio')) { $options += @('--l1-ratio', [string]$L1Ratio) }
if ($Python) { $options += @('--python', (Resolve-Path -LiteralPath $Python).Path) }
if ($OfficialDir) { $options += @('--official-dir', (Resolve-Path -LiteralPath $OfficialDir).Path) }
if ($PricesJson) { $options += @('--prices-json', (Resolve-Path -LiteralPath $PricesJson).Path) }
if ($GpuRerank) { $options += '--gpu-rerank' }
if ($BuildVectors) { $options += '--build-vectors' }
if ($Preflight) { $options += '--preflight' }
$lock = $null
Push-Location -LiteralPath $repo
try {
    if (!$Preflight) {
        $cache = Join-Path $repo '.cache/bench/stage7-public'
        [void][IO.Directory]::CreateDirectory($cache)
        $lock = [IO.File]::Open((Join-Path $cache 'run.lock'), 'OpenOrCreate','ReadWrite','None')
    }
    $tracks = @($Track)
    if ($Track -eq 'all' -and !$Preflight) { $tracks = @('hyper-v2', 'fast-v3') }
    foreach ($item in $tracks) {
        $runOptions = $options
        if ($item -and $item -ne 'all') { $runOptions += @('--track', $item) }
        & node $entry @runOptions
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
} finally {
    if ($lock) { $lock.Dispose() }
    Pop-Location
}
