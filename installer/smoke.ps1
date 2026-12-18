[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string] $SetupPath,
    [string] $UpgradeSetupPath = '',
    [string] $PythonPath = 'python'
)

$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path $SetupPath).Path
$upgradeSetup = if ($UpgradeSetupPath) { (Resolve-Path $UpgradeSetupPath).Path } else { $setup }
$hasUpgradeSetup = $UpgradeSetupPath -and ($upgradeSetup -ne $setup)
$uninstallRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$appRegistration = Join-Path $uninstallRoot '{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}_is1'
if (Test-Path $appRegistration) { throw 'An existing per-user Lite Cowork install is registered. Run this smoke check in a clean Windows user profile to avoid changing it.' }

$root = Join-Path ([IO.Path]::GetTempPath()) ('lile-installer-smoke-' + [guid]::NewGuid().ToString('N'))
$install = Join-Path $root 'install'
$data = Join-Path $root 'data'
$group = 'lile-installer-smoke-' + [guid]::NewGuid().ToString('N')
$startMenuGroup = Join-Path ([Environment]::GetFolderPath('Programs')) $group
$desktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'lile.lnk'
$newDesktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Lite Cowork.lnk'
$desktopBefore = if (Test-Path $desktopShortcut) { (Get-FileHash -Algorithm SHA256 $desktopShortcut).Hash } else { $null }
$newDesktopBefore = if (Test-Path $newDesktopShortcut) { (Get-FileHash -Algorithm SHA256 $newDesktopShortcut).Hash } else { $null }
$cliBackup = Join-Path $root 'lile-original.exe'
$envDataBefore = $env:LILE_DATA_DIR
$envPortBefore = $env:LILE_PORT
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
New-Item -ItemType Directory -Force -Path $root,$data | Out-Null
$env:LILE_DATA_DIR = $data
$env:LILE_PORT = [string]$port
$fixtureScript = Join-Path $root 'fixture.py'
$mockSource = Join-Path $root 'mock-stop.go'
$mockExe = Join-Path $root 'mock-stop.exe'
$cliMutated = $false
$testFailed = $false
$hostProcess = $null

$fixture = @'
import json, sqlite3, sys
mode, path = sys.argv[1], sys.argv[2]
task_id = "smoke-task-0001"
project_id = "smoke-project-0001"
marker = "controlled installer task and database fixture"
if mode == "seed":
    db = sqlite3.connect(path)
    db.executescript("""
    PRAGMA journal_mode=WAL;
    CREATE TABLE projects(id TEXT PRIMARY KEY,root TEXT UNIQUE COLLATE NOCASE);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,info TEXT);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,task TEXT,type TEXT,text TEXT);
    CREATE INDEX by_task ON events(task,seq);
    """)
    info = {"id":task_id,"workspace":project_id,"engine":"codex","prompt":marker,"created":"2026-01-01T00:00:00Z","status":"done","changes":[]}
    db.execute("INSERT INTO projects(id,root) VALUES(?,?)", (project_id, r"C:\lile-smoke-workspace"))
    db.execute("INSERT INTO tasks(id,info) VALUES(?,?)", (task_id, json.dumps(info, separators=(",", ":"))))
    db.execute("INSERT INTO events(task,type,text) VALUES(?,?,?)", (task_id, "text", marker))
    db.commit()
    db.close()
elif mode == "check":
    db = sqlite3.connect(path)
    project = db.execute("SELECT root FROM projects WHERE id=?", (project_id,)).fetchone()
    task = db.execute("SELECT info FROM tasks WHERE id=?", (task_id,)).fetchone()
    event = db.execute("SELECT text FROM events WHERE task=? ORDER BY seq", (task_id,)).fetchone()
    assert project and project[0] == r"C:\lile-smoke-workspace", "project settings/data changed"
    assert task and json.loads(task[0])["prompt"] == marker, "task row changed"
    assert event and event[0] == marker, "task event changed"
    db.close()
else:
    raise SystemExit("unknown fixture mode")
'@
[IO.File]::WriteAllText($fixtureScript, $fixture, [Text.UTF8Encoding]::new($false))

function Test-DatabaseFixture {
    & $PythonPath $fixtureScript check (Join-Path $data 'lile.sqlite')
    if ($LASTEXITCODE -ne 0) { throw 'The controlled project/task/database fixture did not survive.' }
}

function Invoke-Setup([string] $Path, [switch] $ExpectFailure) {
    $args = @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-',"/DIR=$install", "/GROUP=$group")
    $p = Start-Process -FilePath $Path -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
    if ($ExpectFailure) {
        if ($p.ExitCode -eq 0) { throw 'Setup unexpectedly accepted an unsafe upgrade state.' }
    } elseif ($p.ExitCode -ne 0) {
        throw "Setup failed with exit code $($p.ExitCode)."
    }
    return $p.ExitCode
}

function Test-PortOpen([int] $Port) {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        $pending = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $pending.AsyncWaitHandle.WaitOne(400)) { return $false }
        $client.EndConnect($pending)
        return $client.Connected
    } catch { return $false }
    finally { $client.Close() }
}

function Test-StagedPayloadHashParity {
    $stage = Join-Path (Split-Path -Parent $PSScriptRoot) 'build'
    # The build stages branded executables; the installer keeps the legacy installed
    # names for compatibility. Every other staged root keeps its relative path.
    $nameMap = @{ 'Lite-Cowork.exe' = 'lile.exe'; 'Lite-Cowork-Launcher.exe' = 'lile-launcher.exe' }
    $roots = @('Lite-Cowork.exe','Lite-Cowork-Launcher.exe','browser','demo','docs')
    $staged = @(
        foreach ($entry in $roots) {
            $source = Join-Path $stage $entry
            if (-not (Test-Path -LiteralPath $source)) { throw "Staged payload is missing: $entry" }
            if ((Get-Item -LiteralPath $source).PSIsContainer) {
                Get-ChildItem -LiteralPath $source -File -Recurse | ForEach-Object { $_.FullName.Substring($stage.Length).TrimStart('\') }
            } else { $source.Substring($stage.Length).TrimStart('\') }
        }
    )
    $expected = @(
        foreach ($relative in $staged) {
            if ($nameMap.ContainsKey($relative)) { $nameMap[$relative] } else { $relative }
        }
    )
    for ($index = 0; $index -lt $staged.Count; $index++) {
        $source = Join-Path $stage $staged[$index]
        $destination = Join-Path $install $expected[$index]
        if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) { throw "Installed staged file missing: $($expected[$index])" }
        if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash) { throw "Installed file differs from staged build: $($expected[$index])" }
    }
    $actual = @(Get-ChildItem -LiteralPath $install -File -Recurse | Where-Object { $_.Name -notlike 'unins*' } | ForEach-Object { $_.FullName.Substring($install.Length).TrimStart('\') })
    $extra = @($actual | Where-Object { $_ -notin $expected })
    if ($extra.Count) { throw "Installed files are absent from staged build: $($extra -join ', ')" }
}

function Test-PackagedAssetsAndQuickstartLinks {
    $expectedFiles = @(
        'lile.exe',
        'lile-launcher.exe',
        'browser\lile-browser.exe',
        'browser\Microsoft.Web.WebView2.Core.dll',
        'browser\Microsoft.Web.WebView2.WinForms.dll',
        'browser\WebView2Loader.dll',
        'browser\LICENSE.txt',
        'browser\NOTICE.txt',
        'docs\Quickstart.en.html',
        'docs\Quickstart.zh-CN.html',
        'docs\installer.md',
        'demo\data.csv'
    )
    foreach ($relativePath in $expectedFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $install $relativePath))) { throw "Installed file missing after candidate setup: $relativePath" }
    }
    foreach ($relative in @('runtime','ordering','workers','compat','miniapps')) {
        if (Test-Path -LiteralPath (Join-Path $install $relative)) { throw "Core install unexpectedly contains mini-app path: $relative" }
    }
    $nodeFiles = @(Get-ChildItem -LiteralPath $install -File -Recurse | Where-Object { $_.Name -ieq 'node.exe' -or $_.Name -ieq 'NODE-LICENSE.txt' -or $_.Name -ieq 'lile-worker.exe' })
    if ($nodeFiles.Count) { throw 'Core app unexpectedly contains a mini-app runtime or worker.' }
    Test-StagedPayloadHashParity

    $shell = New-Object -ComObject WScript.Shell
    $quickstarts = @(
        @{ Link = 'Quickstart (English).lnk'; Target = 'docs\Quickstart.en.html' },
        @{ Link = 'Quickstart (Simplified Chinese).lnk'; Target = 'docs\Quickstart.zh-CN.html' }
    )
    foreach ($quickstart in $quickstarts) {
        $linkPath = Join-Path $startMenuGroup $quickstart.Link
        if (-not (Test-Path -LiteralPath $linkPath)) { throw "Start Menu quickstart link was not created after candidate setup: $($quickstart.Link)" }
        $shortcut = $shell.CreateShortcut($linkPath)
        $expectedTarget = [IO.Path]::GetFullPath((Join-Path $install $quickstart.Target))
        if ([string]::IsNullOrWhiteSpace($shortcut.TargetPath) -or
            [IO.Path]::GetFullPath($shortcut.TargetPath) -ne $expectedTarget) {
            throw "Quickstart link has the wrong document target: $($shortcut.TargetPath)"
        }
    }
}

try {
    & $PythonPath $fixtureScript seed (Join-Path $data 'lile.sqlite')
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the isolated SQLite fixture.' }
    'upgrade data sentinel' | Set-Content -LiteralPath (Join-Path $data 'upgrade-sentinel.txt')

    Invoke-Setup $setup | Out-Null
    if ($hasUpgradeSetup) {
        Test-PackagedAssetsAndQuickstartLinks
        Invoke-Setup $upgradeSetup | Out-Null
    } else {
        Test-PackagedAssetsAndQuickstartLinks
        Invoke-Setup $upgradeSetup | Out-Null
    }
    Test-PackagedAssetsAndQuickstartLinks
    $shortcutPath = Join-Path $startMenuGroup 'Lite Cowork.lnk'
    if (-not (Test-Path $shortcutPath)) { throw 'Start Menu shortcut was not created.' }
    if (Test-Path (Join-Path $startMenuGroup 'lile.lnk')) { throw 'The old Start Menu shortcut was not migrated or duplicates the new shortcut.' }
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $launcherPath = Join-Path $install 'lile-launcher.exe'
    if ($shortcut.TargetPath -ne $launcherPath) { throw 'Shortcut does not launch the GUI-subsystem launcher.' }
    if (-not $shortcut.IconLocation.StartsWith($launcherPath, [StringComparison]::OrdinalIgnoreCase)) { throw 'Shortcut icon does not come from the installed launcher resource.' }
    if ((Test-Path $desktopShortcut) -and -not $desktopBefore) { throw 'Setup created a persistent desktop shortcut despite its unchecked task.' }
    if ($desktopBefore -and (Get-FileHash -Algorithm SHA256 $desktopShortcut).Hash -ne $desktopBefore) { throw 'The existing desktop shortcut changed.' }

    # Verify the normal CLI entry point with no real key material. This test must
    # report the isolated data directory and an absent key, never a real secret.
    $doctorPath = Join-Path $root 'doctor.json'
    $doctor = Start-Process -FilePath (Join-Path $install 'lile.exe') -ArgumentList @('doctor','--json') -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $doctorPath
    if ($doctor.ExitCode -ne 0) { throw "lile doctor --json failed with exit code $($doctor.ExitCode)." }
    $report = Get-Content $doctorPath -Raw | ConvertFrom-Json
    if ($report.data -ne $data -or $report.key -ne $false) { throw 'Doctor did not use isolated data or did not report the expected empty credential state.' }
    Test-DatabaseFixture

    # Start and stop a real isolated host. Stop's HTTP response is asynchronous;
    # the GUI launcher must wait until the listener and process have closed.
    $hostOut = Join-Path $root 'host.out.log'
    $hostErr = Join-Path $root 'host.err.log'
    $hostProcess = Start-Process -FilePath (Join-Path $install 'lile.exe') -ArgumentList @('serve','--port',[string]$port) -Wait:$false -PassThru -WindowStyle Hidden -RedirectStandardOutput $hostOut -RedirectStandardError $hostErr
    $hostReady = $false
    $hostDeadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $hostDeadline) {
        $hostProcess.Refresh()
        if ($hostProcess.HasExited) { throw "Isolated host exited before listening (exit $($hostProcess.ExitCode))." }
        if (Test-PortOpen $port) { $hostReady = $true; break }
        Start-Sleep -Milliseconds 100
    }
    if (-not $hostReady) { throw "Isolated host did not open port $port." }
    $stopTimer = [Diagnostics.Stopwatch]::StartNew()
    $stopProcess = Start-Process -FilePath $launcherPath -ArgumentList '--stop' -Wait -PassThru -WindowStyle Hidden
    $stopTimer.Stop()
    if ($stopProcess.ExitCode -ne 0) { throw "Graceful stop launcher returned $($stopProcess.ExitCode)." }
    $hostProcess.Refresh()
    if (-not $hostProcess.HasExited -or (Test-PortOpen $port)) { throw 'The launcher returned before the isolated host had closed.' }
    if ($stopTimer.Elapsed.TotalSeconds -gt 15) { throw 'Graceful stop exceeded the 15 second shutdown bound.' }
    $hostProcess = $null

    # A missing CLI must block replacement instead of treating the install as fresh.
    $installedCli = Join-Path $install 'lile.exe'
    $missingCliBackup = Join-Path $root 'lile-missing-test-backup.exe'
    Move-Item -LiteralPath $installedCli -Destination $missingCliBackup
    try { Invoke-Setup $upgradeSetup -ExpectFailure | Out-Null }
    finally { Move-Item -LiteralPath $missingCliBackup -Destination $installedCli }

    # Simulate a graceful stop refusal (the same non-zero contract used when
    # active jobs prevent shutdown) and confirm setup leaves the installation intact.
    Copy-Item -LiteralPath $installedCli -Destination $cliBackup
    $mockCode = @'
package main
import "os"
func main() { if len(os.Args) > 1 && os.Args[1] == "stop" { os.Exit(23) } }
'@
    [IO.File]::WriteAllText($mockSource, $mockCode, [Text.UTF8Encoding]::new($false))
    Push-Location (Split-Path -Parent $PSScriptRoot)
    try {
        go build -trimpath -o $mockExe $mockSource
        if ($LASTEXITCODE -ne 0) { throw "Could not build controlled stop-refusal mock: exit $LASTEXITCODE." }
    } finally { Pop-Location }
    Copy-Item -LiteralPath $mockExe -Destination $installedCli -Force
    $cliMutated = $true
    $mockHash = (Get-FileHash -Algorithm SHA256 $installedCli).Hash
    Invoke-Setup $upgradeSetup -ExpectFailure | Out-Null
    if ((Get-FileHash -Algorithm SHA256 $installedCli).Hash -ne $mockHash) { throw 'Failed upgrade replaced files after the stop request was refused.' }
    Copy-Item -LiteralPath $cliBackup -Destination $installedCli -Force
    $cliMutated = $false

    # Reinstall the standalone core and confirm its files and user data persist.
    Invoke-Setup $upgradeSetup | Out-Null
    Test-PackagedAssetsAndQuickstartLinks
    if (-not (Test-Path -LiteralPath $shortcutPath) -or (Test-Path -LiteralPath (Join-Path $startMenuGroup 'lile.lnk'))) { throw 'Upgrade created a missing or duplicate Start Menu app shortcut.' }
    if (-not (Test-Path (Join-Path $data 'upgrade-sentinel.txt'))) { throw 'Upgrade removed the isolated user-data sentinel.' }
    Test-DatabaseFixture

    $uninstaller = Get-ChildItem -LiteralPath $install -Filter 'unins*.exe' | Select-Object -First 1
    if (-not $uninstaller) { throw 'Uninstaller was not installed.' }
    $p = Start-Process -FilePath $uninstaller.FullName -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-') -Wait -PassThru -WindowStyle Hidden
    if ($p.ExitCode -ne 0) { throw "Uninstall failed with exit code $($p.ExitCode)." }
    if (Test-Path (Join-Path $install 'lile.exe')) { throw 'Uninstall left the application executable installed.' }
    if (-not (Test-Path (Join-Path $data 'upgrade-sentinel.txt'))) { throw 'Uninstall removed user data.' }
    Test-DatabaseFixture
    if (Test-Path $appRegistration) { throw 'Uninstall left the per-user application registration behind.' }
    if (Test-Path $startMenuGroup) { throw 'Uninstall left the temporary Start Menu group behind.' }
    if ((Test-Path $desktopShortcut) -and -not $desktopBefore) { throw 'A desktop shortcut remained after smoke cleanup.' }
    if ($newDesktopBefore) {
        if (-not (Test-Path $newDesktopShortcut) -or (Get-FileHash -Algorithm SHA256 $newDesktopShortcut).Hash -ne $newDesktopBefore) { throw 'The existing Lite Cowork desktop shortcut changed.' }
    } elseif (Test-Path $newDesktopShortcut) { throw 'Uninstall left the Lite Cowork desktop shortcut behind.' }
    if ($desktopBefore -and (Get-FileHash -Algorithm SHA256 $desktopShortcut).Hash -ne $desktopBefore) { throw 'The existing desktop shortcut changed.' }
    'PASS: standalone per-user install, shortcut icon, isolated doctor, safe stop/missing-CLI upgrade failures, task/database preservation, reinstall, uninstall, and user-state cleanup.'
} catch {
    $testFailed = $true
    throw
} finally {
    if ($hostProcess) {
        try {
            Start-Process -FilePath (Join-Path $install 'lile-launcher.exe') -ArgumentList '--stop' -Wait -PassThru -WindowStyle Hidden | Out-Null
            $hostProcess.Refresh()
        } catch { }
        if (-not $hostProcess.HasExited) { Stop-Process -Id $hostProcess.Id -Force -ErrorAction SilentlyContinue }
    }
    if ($cliMutated -and (Test-Path $cliBackup) -and (Test-Path $install)) {
        Copy-Item -LiteralPath $cliBackup -Destination (Join-Path $install 'lile.exe') -Force
    }
    if (Test-Path $install) {
        $uninstaller = Get-ChildItem -LiteralPath $install -Filter 'unins*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($uninstaller) {
            $cleanup = Start-Process -FilePath $uninstaller.FullName -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-') -Wait -PassThru -WindowStyle Hidden
            if ($cleanup.ExitCode -ne 0) { Write-Warning "Smoke cleanup uninstaller failed with exit code $($cleanup.ExitCode)." }
        }
    }
    if (Test-Path $startMenuGroup) { Remove-Item -LiteralPath $startMenuGroup -Recurse -Force -ErrorAction SilentlyContinue }
    if ($envDataBefore) { $env:LILE_DATA_DIR = $envDataBefore } else { Remove-Item Env:LILE_DATA_DIR -ErrorAction SilentlyContinue }
    if ($envPortBefore) { $env:LILE_PORT = $envPortBefore } else { Remove-Item Env:LILE_PORT -ErrorAction SilentlyContinue }
    if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
    if (-not $testFailed) {
        if (Test-Path $appRegistration) { throw 'Smoke cleanup left the per-user application registration behind.' }
    }
}
