[CmdletBinding()]
param(
    [string] $BrowserPath = (Join-Path $PSScriptRoot '..\..\build\browser\lile-browser.exe')
)

$ErrorActionPreference = 'Stop'
$browser = (Resolve-Path -LiteralPath $BrowserPath).Path
if (-not (Test-Path -LiteralPath $browser -PathType Leaf)) { throw "Browser executable not found: $browser" }
$python = (Get-Command py -ErrorAction Stop).Source
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$fixture = Join-Path $PSScriptRoot 'fixture.py'
$scratch = Join-Path $root 'build\browser-smoke'
New-Item -ItemType Directory -Force -Path $scratch | Out-Null
$runDir = Join-Path $scratch ([guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $runDir | Out-Null
$portsFile = Join-Path $runDir 'ports.json'
$logFile = Join-Path $runDir 'requests.jsonl'
$reportFile = Join-Path $runDir 'report.json'
$browseReportFile = Join-Path $runDir 'browse-report.json'
$fixtureProcess = $null
$priorDataDir = $env:LILE_BROWSER_DATA_DIR
$priorVoiceDryRun = $env:LILE_BROWSER_VOICE_DRYRUN
$priorVoiceDryRunFile = $env:LILE_BROWSER_VOICE_DRYRUN_FILE
$voiceDryRunFile = Join-Path $runDir 'voice-dryrun.log'

function Quote-Argument([string] $Value) {
    return '"' + $Value.Replace('"', '\"') + '"'
}

try {
    $fixtureArgs = @('-3','-B',(Quote-Argument $fixture),'--ports-file',(Quote-Argument $portsFile),'--log-file',(Quote-Argument $logFile)) -join ' '
    $fixtureProcess = Start-Process -FilePath $python -ArgumentList $fixtureArgs -WindowStyle Hidden -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while (-not (Test-Path -LiteralPath $portsFile) -and [DateTime]::UtcNow -lt $deadline) {
        if ($fixtureProcess.HasExited) { throw "Fixture server exited with code $($fixtureProcess.ExitCode)." }
        Start-Sleep -Milliseconds 100
    }
    if (-not (Test-Path -LiteralPath $portsFile)) { throw 'Fixture server did not publish its ports.' }
    $ports = Get-Content -LiteralPath $portsFile -Raw | ConvertFrom-Json
    $appUrl = "http://127.0.0.1:$($ports.app)/app"
    $externalUrl = "http://127.0.0.1:$($ports.external)/external"
    $nextUrl = "http://127.0.0.1:$($ports.external)/next"
    $env:LILE_BROWSER_DATA_DIR = Join-Path $runDir 'profiles'
    # The host records a voice intent instead of sending keys, so the smoke check can
    # prove that no request without a trusted click ever reaches the key sender.
    $env:LILE_BROWSER_VOICE_DRYRUN = '1'
    $env:LILE_BROWSER_VOICE_DRYRUN_FILE = $voiceDryRunFile

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $browser
    $psi.Arguments = @('--self-test',(Quote-Argument $appUrl),(Quote-Argument $externalUrl),(Quote-Argument $nextUrl),(Quote-Argument $reportFile)) -join ' '
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    if (-not $process.Start()) { throw 'WebView2 self-test did not start.' }
    if (-not $process.WaitForExit(60000)) {
        $process.Kill()
        throw 'WebView2 self-test timed out after 60 seconds.'
    }
    if (-not (Test-Path -LiteralPath $reportFile)) { throw "WebView2 self-test exited $($process.ExitCode) without a report." }
    $report = Get-Content -LiteralPath $reportFile -Raw | ConvertFrom-Json
    if ($process.ExitCode -ne 0 -or -not $report.ok) { throw "WebView2 self-test failed: $($report | ConvertTo-Json -Compress -Depth 5)" }

    $browsePsi = New-Object System.Diagnostics.ProcessStartInfo
    $browsePsi.FileName = $browser
    $browsePsi.Arguments = @('--self-test-browse',(Quote-Argument $externalUrl),(Quote-Argument $nextUrl),(Quote-Argument $browseReportFile)) -join ' '
    $browsePsi.UseShellExecute = $false
    $browsePsi.CreateNoWindow = $true
    $browseProcess = New-Object System.Diagnostics.Process
    $browseProcess.StartInfo = $browsePsi
    if (-not $browseProcess.Start()) { throw 'Standalone browse self-test did not start.' }
    if (-not $browseProcess.WaitForExit(60000)) {
        $browseProcess.Kill()
        throw 'Standalone browse self-test timed out after 60 seconds.'
    }
    if (-not (Test-Path -LiteralPath $browseReportFile)) { throw "Standalone browse self-test exited $($browseProcess.ExitCode) without a report." }
    $browseReport = Get-Content -LiteralPath $browseReportFile -Raw | ConvertFrom-Json
    if ($browseProcess.ExitCode -ne 0 -or -not $browseReport.ok) { throw "Standalone browse self-test failed: $($browseReport | ConvertTo-Json -Compress -Depth 5)" }

    $requests = @()
    if (Test-Path -LiteralPath $logFile) {
        $requests = @(Get-Content -LiteralPath $logFile | ForEach-Object { $_ | ConvertFrom-Json })
    }
    $cookieProbe = @($requests | Where-Object { $_.role -eq 'external' -and $_.path -eq '/cookie-check' })
    if ($cookieProbe.Count -eq 0) { throw 'External profile did not reach the controlled cookie-check endpoint.' }
    if (@($cookieProbe | Where-Object { $_.cookie -match 'lile_probe=|lile_secret=' }).Count -gt 0) {
        throw 'External profile sent a cookie set by the app profile.'
    }
    $blockedRequests = @($requests | Where-Object { $_.role -eq 'app' -and $_.path -like '/blocked*' })
    if ($blockedRequests.Count -gt 0) {
        throw "The external WebView reached the app-origin fixture endpoint: $($blockedRequests | ConvertTo-Json -Compress)."
    }
    if (@($requests | Where-Object { $_.role -eq 'external' -and $_.path -eq '/next' }).Count -lt 2) {
        throw 'Back/forward or reload did not revisit the controlled external page.'
    }
    $voiceRequests = @($requests | Where-Object { $_.path -like '*__lile/voice-type*' })
    if ($voiceRequests.Count -gt 0) {
        throw "The voice request reached the app server instead of the host: $($voiceRequests | ConvertTo-Json -Compress)."
    }
    if (Test-Path -LiteralPath $voiceDryRunFile) {
        $voiceIntents = @(Get-Content -LiteralPath $voiceDryRunFile | Where-Object { $_ -match 'voice-intent' })
        if ($voiceIntents.Count -gt 0) {
            throw "A voice shortcut was submitted without a trusted mic click: $($voiceIntents -join '; ')"
        }
    }
    Write-Output "PASS: $($report.checks -join ', '); $($browseReport.checks -join ', '); separate profiles, app-origin boundary, scheme guard, and external request log verified."
}
finally {
    if ($fixtureProcess -and -not $fixtureProcess.HasExited) {
        Stop-Process -Id $fixtureProcess.Id -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $priorDataDir) { $env:LILE_BROWSER_DATA_DIR = $priorDataDir }
    else { Remove-Item Env:LILE_BROWSER_DATA_DIR -ErrorAction SilentlyContinue }
    if ($null -ne $priorVoiceDryRun) { $env:LILE_BROWSER_VOICE_DRYRUN = $priorVoiceDryRun }
    else { Remove-Item Env:LILE_BROWSER_VOICE_DRYRUN -ErrorAction SilentlyContinue }
    if ($null -ne $priorVoiceDryRunFile) { $env:LILE_BROWSER_VOICE_DRYRUN_FILE = $priorVoiceDryRunFile }
    else { Remove-Item Env:LILE_BROWSER_VOICE_DRYRUN_FILE -ErrorAction SilentlyContinue }
    $resolvedTemp = [IO.Path]::GetFullPath($runDir)
    $resolvedScratch = [IO.Path]::GetFullPath($scratch).TrimEnd('\') + '\'
    if (-not $resolvedTemp.StartsWith($resolvedScratch, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove test directory outside build/browser-smoke: $resolvedTemp"
    }
    Remove-Item -LiteralPath $resolvedTemp -Recurse -Force -ErrorAction SilentlyContinue
}
