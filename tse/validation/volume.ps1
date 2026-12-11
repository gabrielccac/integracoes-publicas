param(
    [string]$HarPath,
    [string]$EnvPath,
    [string]$OutputPath = (Join-Path $env:USERPROFILE '.capy/work/tse-certidao-volume'),
    [string]$Image = 'tse-certidao-validation:local',
    [ValidateRange(4200, 14400)][int]$TimeoutSeconds = 4800,
    [switch]$ValidateOnly
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\')
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath).TrimEnd('\')
if ($OutputPath -eq $root -or $OutputPath.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Volume results must stay outside the repository.' }
if ($Image -notmatch '^tse-certidao-') { throw 'Image must use the tse-certidao- prefix.' }
$variants = @(
    [pscustomobject]@{ id = 'docker-chrome-sbase-headful'; runtime = 'docker'; engine = 'chromium'; channel = 'chrome'; launchMode = 'seleniumbase-cdp'; headless = $false },
    [pscustomobject]@{ id = 'docker-chromium-playwright-headless'; runtime = 'docker'; engine = 'chromium'; channel = 'chromium'; launchMode = 'playwright'; headless = $true },
    [pscustomobject]@{ id = 'docker-firefox-playwright-headless'; runtime = 'docker'; engine = 'firefox'; channel = 'chromium'; launchMode = 'playwright'; headless = $true },
    [pscustomobject]@{ id = 'docker-webkit-playwright-headless'; runtime = 'docker'; engine = 'webkit'; channel = 'chromium'; launchMode = 'playwright'; headless = $true },
    [pscustomobject]@{ id = 'windows-chrome-sbase-headful'; runtime = 'windows'; engine = 'chromium'; channel = 'chrome'; launchMode = 'seleniumbase-cdp'; headless = $false }
)
$statePath = Join-Path $OutputPath 'volume-state.json'
$state = $null
if (Test-Path -LiteralPath $statePath) {
    $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
    if ($state.schemaVersion -ne 1 -or $state.maximumAttempts -ne 50 -or $state.attemptsPerVariant -ne 10 -or $state.variants.Count -ne 5 -or $state.image -ne $Image) { throw 'Existing journal does not match this fixed 50-attempt plan.' }
    for ($i = 0; $i -lt 5; $i++) {
        if ($state.variants[$i].id -ne $variants[$i].id -or $state.variants[$i].status -notin @('pending', 'running', 'completed', 'interrupted', 'halted')) { throw 'Existing journal is invalid.' }
    }
    if (($state.variants | Where-Object status -ne 'pending').Count * 10 -gt 50) { throw 'Attempt reservation exceeds the authorized budget.' }
}
if ($ValidateOnly) {
    [pscustomobject]@{ maximumAttempts = 50; attemptsPerVariant = 10; cooldownMs = 30000; sequential = $true; liveRequests = 0; completedVariants = @($state.variants | Where-Object status -eq 'completed').Count; variants = $variants } | ConvertTo-Json -Depth 5
    exit 0
}
if (-not $HarPath -or -not $EnvPath) { throw 'Explicit private HAR and .env paths are required.' }
$HarPath = (Resolve-Path -LiteralPath $HarPath).Path
$EnvPath = (Resolve-Path -LiteralPath $EnvPath).Path
if ($EnvPath -ne (Join-Path $root '.env')) { throw 'The Windows batch reads only the application root .env; use that same file for Docker mounts.' }
if (-not (Test-Path -LiteralPath $HarPath -PathType Leaf) -or -not (Test-Path -LiteralPath $EnvPath -PathType Leaf)) { throw 'Private input mounts must be files.' }

function Save-State {
    $temp = $statePath + '.new'
    [System.IO.File]::WriteAllText($temp, ($state | ConvertTo-Json -Depth 8), [System.Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $statePath) { [System.IO.File]::Replace($temp, $statePath, [NullString]::Value) } else { [System.IO.File]::Move($temp, $statePath) }
}
function Read-Runs([string]$directory) {
    $path = Join-Path $directory 'runs.jsonl'
    if (-not (Test-Path -LiteralPath $path)) { return }
    Get-Content -LiteralPath $path | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json }
}
function Test-RateLimit([string]$directory) {
    if (-not (Test-Path -LiteralPath $directory)) { return $false }
    $pattern = '"(?:http|auth_http|vision_http|pdf_http|authHttp|pdfHttp|statusCode|httpStatus)"\s*:\s*429\b|"stopReason"\s*:\s*"rate_limited"|"rateLimited"\s*:\s*true'
    foreach ($file in (Get-ChildItem -LiteralPath $directory -Recurse -File | Where-Object { $_.Extension -in '.json', '.jsonl', '.log' })) {
        if (Select-String -LiteralPath $file.FullName -Pattern $pattern -Quiet) { return $true }
    }
    return $false
}
function Invoke-BoundedProcess([string]$executable, [string[]]$arguments, [string]$directory) {
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $executable
    $info.Arguments = (($arguments | ForEach-Object { '"' + (($_ -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"' }) -join ' ')
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $info.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    $info.EnvironmentVariables['TSE_LOG_LEVEL'] = 'info'
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        if (-not $process.Start()) { throw 'Could not start the bounded validation process.' }
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(($TimeoutSeconds + 60) * 1000)) {
            & taskkill.exe /PID $process.Id /T /F 2>&1 | Out-Null
            $process.WaitForExit()
            throw 'Bounded validation process timed out; do not retry uncertain attempts.'
        }
        [System.IO.File]::WriteAllText((Join-Path $directory 'executor.stdout.log'), $stdout.GetAwaiter().GetResult(), [System.Text.UTF8Encoding]::new($false))
        [System.IO.File]::WriteAllText((Join-Path $directory 'executor.stderr.log'), $stderr.GetAwaiter().GetResult(), [System.Text.UTF8Encoding]::new($false))
        return $process.ExitCode
    } finally { $process.Dispose() }
}

$lease = [System.Threading.Mutex]::new($false, 'Local\tse-certidao-volume-executor')
$hasLease = $false
try {
    try { $hasLease = $lease.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $hasLease = $true }
    if (-not $hasLease) { throw 'Another volume executor is already running.' }
    New-Item -ItemType Directory -Force -Path $OutputPath | Out-Null
    $imageId = & docker image inspect $Image --format '{{.Id}}'
    if ($LASTEXITCODE -ne 0 -or $imageId -notmatch '^sha256:') { throw 'The frozen validation image is unavailable.' }
    if (-not $state) {
        if (@(Get-ChildItem -LiteralPath $OutputPath -Force).Count -gt 0) { throw 'Refusing to adopt a nonempty output directory without a journal.' }
        $state = [pscustomobject]@{ schemaVersion = 1; maximumAttempts = 50; attemptsPerVariant = 10; image = $Image; imageId = $imageId; halted = $false; stopReason = $null; variants = @($variants | ForEach-Object { [pscustomobject]@{ id = $_.id; status = 'pending'; startedAt = $null; completedAt = $null; recordedAttempts = 0; successes = 0; exitCode = $null; containerName = $null } }) }
        Save-State
    }
    if ($state.imageId -ne $imageId) { throw 'The frozen image changed; existing attempts must not be replayed.' }
    if ($state.halted -or @($state.variants | Where-Object status -in 'running', 'interrupted', 'halted').Count) { throw 'The journal contains a halted or uncertain batch; automatic replay is forbidden.' }
    foreach ($variant in $variants) {
        $entry = $state.variants | Where-Object id -eq $variant.id
        $directory = Join-Path $OutputPath $variant.id
        $runs = @(Read-Runs $directory)
        if (Test-RateLimit $directory) { $state.halted = $true; $state.stopReason = 'rate_limited'; Save-State; throw 'Rate limiting was recorded; the whole volume is stopped.' }
        if ($entry.status -eq 'completed') {
            if ($runs.Count -ne 10 -or @($runs.runId | Select-Object -Unique).Count -ne 10) { throw 'Completed variant artifacts are incomplete; replay is forbidden.' }
            continue
        }
        if ($runs.Count -or (Test-Path -LiteralPath $directory)) { throw 'Unjournaled variant artifacts exist; replay is forbidden.' }
        $previous = @($state.variants | Where-Object completedAt | Sort-Object completedAt -Descending | Select-Object -First 1)
        if ($previous.Count) {
            $remaining = 30000 - ([DateTime]::UtcNow - [DateTime]::Parse($previous[0].completedAt).ToUniversalTime()).TotalMilliseconds
            if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int][math]::Ceiling($remaining)) }
        }
        New-Item -ItemType Directory -Path $directory | Out-Null
        $entry.status = 'running'
        $entry.startedAt = [DateTime]::UtcNow.ToString('o')
        if ($variant.runtime -eq 'docker') { $entry.containerName = 'tse-certidao-volume-' + [guid]::NewGuid().ToString('N').Substring(0, 12) }
        Save-State
        try {
            $head = if ($variant.headless) { '-Headless' } else { '-Headful' }
            if ($variant.runtime -eq 'docker') {
                $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'docker/run.ps1'), '-Mode', 'live', '-Engine', $variant.engine, '-Channel', $variant.channel, '-LaunchMode', $variant.launchMode, $head, '-Repeat', '10', '-CooldownMs', '30000', '-TimeoutSeconds', "$TimeoutSeconds", '-HarPath', $HarPath, '-EnvPath', $EnvPath, '-OutputPath', $directory, '-Image', $Image, '-ContainerName', $entry.containerName)
                try { $entry.exitCode = Invoke-BoundedProcess 'powershell.exe' $arguments $directory }
                finally {
                    $previousErrorAction = $ErrorActionPreference
                    $ErrorActionPreference = 'Continue'
                    try {
                        & docker inspect $entry.containerName 2>$null | Out-Null
                        if ($LASTEXITCODE -eq 0) { & docker rm -f $entry.containerName 2>$null | Out-Null }
                    } finally { $ErrorActionPreference = $previousErrorAction }
                }
            } else {
                $emissionLease = [System.Threading.Mutex]::new($false, 'Local\tse-certidao-live')
                $hasEmissionLease = $false
                try {
                    try { $hasEmissionLease = $emissionLease.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $hasEmissionLease = $true }
                    if (-not $hasEmissionLease) { throw 'Another managed emission process is already running.' }
                    $nodeHead = if ($variant.headless) { '--headless' } else { '--headful' }
                    $arguments = @('validation/batch.mjs', '--engine', $variant.engine, '--channel', $variant.channel, '--launch-mode', $variant.launchMode, '--emission-mode', 'browser', $nodeHead, '--repeat', '10', '--cooldown-ms', '30000', '--har', $HarPath, '--output', $directory)
                    $entry.exitCode = Invoke-BoundedProcess 'node.exe' $arguments $directory
                } finally {
                    if ($hasEmissionLease) { $emissionLease.ReleaseMutex() }
                    $emissionLease.Dispose()
                }
            }
            $runs = @(Read-Runs $directory)
            $entry.recordedAttempts = $runs.Count
            $entry.successes = @($runs | Where-Object result -eq 'concluido').Count
            $stop = @($runs | Where-Object { $_.stopReason -or $_.sourceChangedDuringRun -or $_.moduleSnapshotMayDiffer -or $_.cleanupOk -ne $true })
            if ((Test-RateLimit $directory) -or $stop.Count) {
                $entry.status = 'halted'; $state.halted = $true
                $state.stopReason = if (Test-RateLimit $directory) { 'rate_limited' } else { 'harness_circuit_breaker' }
                Save-State
                throw 'A circuit breaker stopped the entire volume; automatic replay is forbidden.'
            }
            if ($runs.Count -ne 10 -or @($runs.runId | Select-Object -Unique).Count -ne 10 -or @($runs | Where-Object { $_.engine -ne $variant.engine -or $_.channel -ne $variant.channel -or $_.launchMode -ne $variant.launchMode -or $_.headless -ne $variant.headless -or $_.emissionMode -ne 'browser' }).Count) { throw 'The reserved variant did not produce ten matching distinct results; automatic replay is forbidden.' }
            $entry.status = 'completed'
            $entry.completedAt = [DateTime]::UtcNow.ToString('o')
            Save-State
            [pscustomobject]@{ variant = $variant.id; attempts = $entry.recordedAttempts; successes = $entry.successes; status = $entry.status } | ConvertTo-Json -Compress | Write-Output
        } catch {
            if ($entry.status -eq 'running') { $entry.status = 'interrupted'; Save-State }
            throw
        }
    }
} finally {
    if ($hasLease) { $lease.ReleaseMutex() }
    $lease.Dispose()
}
