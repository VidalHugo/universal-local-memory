param(
    [ValidateSet('fast-v2','hyper','all')][string]$Track = 'all',
    [string]$Readers = 'gpt-4o,gpt-5-mini',
    [ValidateRange(1,2147483647)][int]$BudgetTokens,
    [ValidateRange(6,8)][int]$Workers = 8,
    [switch]$GpuRerank,
    [switch]$Preflight,
    [string]$Python,
    [string]$PricesJson
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (!$Preflight -and [string]::IsNullOrWhiteSpace($env:OPENAI_API_KEY)) {
    throw 'Set OPENAI_API_KEY for the paid run, or specify -Preflight for the offline checks.'
}
$benchArgs = @('--readers', $Readers, '--workers', [string]$Workers)
if ($PSBoundParameters.ContainsKey('BudgetTokens')) { $benchArgs += @('--budget-tokens', [string]$BudgetTokens) }
if ($Python) { $benchArgs += @('--python', (Resolve-Path -LiteralPath $Python).Path) }
if ($PricesJson) { $benchArgs += @('--prices-json', (Resolve-Path -LiteralPath $PricesJson).Path) }
if ($GpuRerank) { $benchArgs += '--gpu-rerank' }
if ($Preflight) { $benchArgs += '--preflight' }
Push-Location -LiteralPath $repo
$lock = $null
try {
    if (!$Preflight) {
        $cache = Join-Path $repo '.cache/bench/stage6-public'
        [void][IO.Directory]::CreateDirectory($cache)
        $lock = [IO.File]::Open((Join-Path $cache 'run.lock'), 'OpenOrCreate','ReadWrite','None')
    }
    $tracks = @($Track)
    if ($Track -eq 'all' -and !$Preflight) { $tracks = @('fast-v2','hyper') }
    foreach ($item in $tracks) {
        $options = $benchArgs
        if ($item -ne 'all') { $options += @('--track',$item) }
        & node (Join-Path $PSScriptRoot 'stage6-public-showdown.mjs') @options
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
} finally {
    if ($lock) { $lock.Dispose() }
    Pop-Location
}
