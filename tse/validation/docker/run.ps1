param(
    [ValidateSet('tests', 'synthetic', 'smoke', 'check', 'live')][string]$Mode = 'tests',
    [ValidateSet('webkit', 'chromium', 'firefox')][string]$Engine = 'webkit',
    [ValidateSet('chrome', 'msedge', 'chromium')][string]$Channel = 'chrome',
    [ValidateSet('seleniumbase-cdp', 'playwright')][string]$LaunchMode,
    [switch]$Headless,
    [switch]$Headful,
    [switch]$Diagnostics,
    [ValidateRange(1, 10)][int]$Repeat = 2,
    [string]$HarPath,
    [string]$EnvPath,
    [string]$Image = 'tse-certidao-validation:local',
    [ValidatePattern('^tse-certidao-[a-z0-9][a-z0-9_.-]*$')][string]$ContainerName,
    [string]$OutputPath,
    [ValidateRange(10000, 600000)][int]$EmissionTimeoutMs = 240000,
    [ValidateRange(30000, 600000)][int]$CooldownMs = 30000,
    [ValidateRange(60, 14400)][int]$TimeoutSeconds = 4800,
    [switch]$PlanOnly
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
if ($Image -notmatch '^tse-certidao-') { throw 'Image must use the tse-certidao- prefix.' }
if ($Headless -and $Headful) { throw 'Choose Headless or Headful, not both.' }
if (-not $LaunchMode) { $LaunchMode = if ($Engine -eq 'chromium' -and $Channel -eq 'chrome') { 'seleniumbase-cdp' } else { 'playwright' } }
$useHeadless = if ($Headless) { $true } elseif ($Headful) { $false } else { $LaunchMode -eq 'playwright' }
if ($LaunchMode -eq 'seleniumbase-cdp' -and ($Engine -ne 'chromium' -or $Channel -ne 'chrome' -or $useHeadless)) { throw 'SeleniumBase/CDP requires chromium, chrome and headful.' }
if ($Mode -eq 'live' -and $TimeoutSeconds -lt ([math]::Ceiling(($Repeat * ($EmissionTimeoutMs + $CooldownMs + 120000)) / 1000) + 60)) { throw 'Container timeout is too short for the requested bounded batch.' }
if ($PlanOnly) {
    [pscustomobject]@{ mode = $Mode; engine = $Engine; channel = $Channel; launchMode = $LaunchMode; headless = $useHeadless; diagnostics = [bool]$Diagnostics; repeat = $Repeat; emissionTimeoutMs = $EmissionTimeoutMs; cooldownMs = $CooldownMs; timeoutSeconds = $TimeoutSeconds; cpuLimit = 4; memoryLimitGiB = 6; liveRequests = 0 } | ConvertTo-Json -Compress
    exit 0
}
if (-not $OutputPath) { $OutputPath = Join-Path $env:USERPROFILE ('.capy/work/tse-certidao-docker/' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $Mode + '-' + $Engine) }
New-Item -ItemType Directory -Force -Path $OutputPath | Out-Null
$OutputPath = (Resolve-Path $OutputPath).Path
$name = if ($ContainerName) { $ContainerName } else { 'tse-certidao-' + $Mode + '-' + [guid]::NewGuid().ToString('N').Substring(0, 10) }
$dockerArgs = @('run', '-d', '--name', $name, '--init', '--cpus', '4', '--memory', '6g', '--memory-swap', '6g', '--shm-size', '1g', '--pids-limit', '512', '-e', 'TSE_LOG_LEVEL=info', '--mount', "type=bind,source=$OutputPath,target=/results")
if ($Mode -ne 'live') { $dockerArgs += @('--network', 'none') }
if ($EnvPath) {
    $resolvedEnv = (Resolve-Path $EnvPath).Path
    $dockerArgs += @('--mount', "type=bind,source=$resolvedEnv,target=/app/.env,readonly")
}
switch ($Mode) {
    'tests' { $command = @('npm', 'test') }
    'synthetic' { $dockerArgs += @('-e', 'TSE_TEST_ENGINES=chromium,webkit'); $command = @('npm', 'run', 'test:browser') }
    'smoke' { $command = @('node', 'validation/docker/smoke.mjs') }
    { $_ -in 'check', 'live' } {
        if (-not $HarPath -or -not $EnvPath) { throw 'Live requires explicit read-only HAR and .env mounts.' }
        $resolvedHar = (Resolve-Path $HarPath).Path
        $dockerArgs += @('--mount', "type=bind,source=$resolvedHar,target=/private/input.har,readonly")
        $head = if ($useHeadless) { '--headless' } else { '--headful' }
        $command = @('node', 'validation/batch.mjs', '--engine', $Engine, '--channel', $Channel, '--launch-mode', $LaunchMode, '--emission-mode', 'browser', '--repeat', "$Repeat", '--timeout-ms', "$EmissionTimeoutMs", '--har', '/private/input.har', '--output', '/results', $head)
        if ($Diagnostics) { $command += '--diagnostics' }
        if ($Mode -eq 'live') { $command += @('--cooldown-ms', "$CooldownMs") }
        if ($Mode -eq 'check') { $command += '--check' }
    }
}
$dockerArgs += @($Image) + $command
$start = [DateTime]::UtcNow
$samples = [System.Collections.Generic.List[object]]::new()
$timedOut = $false
$created = $false
$lease = $null
$hasLease = $false
try {
    if ($Mode -eq 'live') {
        $lease = [System.Threading.Mutex]::new($false, 'Local\tse-certidao-live')
        try { $hasLease = $lease.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $hasLease = $true }
        if (-not $hasLease) { throw 'Another managed emission process is already running.' }
    }
    $id = & docker @dockerArgs
    if ($LASTEXITCODE -ne 0) { throw 'Container creation failed.' }
    $created = $true
    while ((& docker inspect --format '{{.State.Running}}' $name) -eq 'true') {
        if (([DateTime]::UtcNow - $start).TotalSeconds -gt $TimeoutSeconds) {
            $timedOut = $true
            & docker stop --time 15 $name | Out-Null
            break
        }
        $stat = & docker stats --no-stream --format '{{json .}}' $name
        if ($LASTEXITCODE -eq 0 -and $stat) {
            $parsed = $stat | ConvertFrom-Json
            $samples.Add([pscustomobject]@{ timestamp = [DateTime]::UtcNow.ToString('o'); cpuPercent = $parsed.CPUPerc; memory = $parsed.MemUsage; pids = $parsed.PIDs })
        }
        Start-Sleep -Milliseconds 500
    }
    $state = (& docker inspect --format '{{json .State}}' $name) | ConvertFrom-Json
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & docker logs $name 2>&1 | ForEach-Object { $_.ToString() } | Set-Content -Encoding utf8 (Join-Path $OutputPath 'container.log')
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    function Get-MemoryBytes([string]$usage) {
        if ($usage -match '^([\d.]+)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB)') {
            $factor = switch -CaseSensitive ($Matches[2]) { 'B' {1}; 'kB' {1000}; 'KB' {1000}; 'KiB' {1024}; 'MB' {1000000}; 'MiB' {1048576}; 'GB' {1000000000}; 'GiB' {1073741824} }
            return [double]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture) * $factor
        }
        return 0
    }
    $peakMemory = ($samples | ForEach-Object { Get-MemoryBytes $_.memory } | Measure-Object -Maximum).Maximum
    $peakCpu = ($samples | ForEach-Object { [double]::Parse(($_.cpuPercent -replace '%', ''), [Globalization.CultureInfo]::InvariantCulture) } | Measure-Object -Maximum).Maximum
    $report = [ordered]@{ mode = $Mode; engine = $Engine; channel = $Channel; launchMode = $LaunchMode; headless = $useHeadless; repeat = $Repeat; container = $name; image = $Image; durationSeconds = [math]::Round(([DateTime]::UtcNow - $start).TotalSeconds, 3); exitCode = $state.ExitCode; oomKilled = $state.OOMKilled; timedOut = $timedOut; cpuLimit = 4; memoryLimitBytes = 6442450944; shmBytes = 1073741824; sampledPeakMemoryBytes = $peakMemory; sampledPeakCpuPercent = $peakCpu; samples = @($samples.ToArray()) }
    $report | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $OutputPath 'container-metrics.json')
    Write-Output ([pscustomobject]$report | Select-Object mode, engine, durationSeconds, exitCode, oomKilled, timedOut, sampledPeakMemoryBytes, sampledPeakCpuPercent | ConvertTo-Json -Compress)
    if ($timedOut -or $state.ExitCode -ne 0) { exit 1 }
} finally {
    if ($created) { & docker rm -f $name | Out-Null }
    if ($hasLease) { $lease.ReleaseMutex() }
    if ($lease) { $lease.Dispose() }
}
