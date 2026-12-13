[CmdletBinding(DefaultParameterSetName='Install')]
param(
    [Parameter(Mandatory=$true, ParameterSetName='Install')][string] $SetupPath,
    [Parameter(ParameterSetName='Install')][string] $UpgradeFrom,
    [Parameter(ParameterSetName='Install')][scriptblock] $BeforeUpgrade,
    [Parameter(Mandatory=$true)][string] $SessionDir,
    [Parameter(Mandatory=$true, ParameterSetName='Cleanup')][switch] $Cleanup
)

$ErrorActionPreference = 'Stop'
$uninstallRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$appRegistration = Join-Path $uninstallRoot '{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}_is1'
$programs = [Environment]::GetFolderPath('Programs')
$desktop = [Environment]::GetFolderPath('Desktop')

if (-not (Test-Path -LiteralPath $SessionDir -PathType Container)) {
    throw 'SessionDir must be an existing, explicitly created empty directory.'
}
$session = (Resolve-Path -LiteralPath $SessionDir).Path
$markerPath = Join-Path $session '.lile-installed-beta.json'

if ($Cleanup) {
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { throw 'This SessionDir has no installed-beta ownership marker.' }
    $owned = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
    $expectedInstall = [IO.Path]::GetFullPath((Join-Path $session 'install')).TrimEnd('\')
    $expectedData = [IO.Path]::GetFullPath((Join-Path $session 'data')).TrimEnd('\')
    if ([IO.Path]::GetFullPath([string]$owned.Install).TrimEnd('\') -ne $expectedInstall -or
        [IO.Path]::GetFullPath([string]$owned.Data).TrimEnd('\') -ne $expectedData -or
        [string]$owned.Registration -ne $appRegistration -or
        [string]$owned.Group -notmatch '^Lite-Cowork-installed-beta-[0-9a-f]{32}$') { throw 'Ownership marker does not match this SessionDir and application registration.' }
    if (-not (Test-Path -LiteralPath $appRegistration)) { throw 'The per-user app registration is absent; refusing cleanup because this helper cannot verify ownership.' }
    $registeredLocation = [string](Get-ItemProperty -LiteralPath $appRegistration -Name InstallLocation -ErrorAction SilentlyContinue).InstallLocation
    if ([IO.Path]::GetFullPath($registeredLocation).TrimEnd('\') -ne $expectedInstall) { throw 'Registered install location does not match the owned isolated path.' }
    $uninstaller = Get-ChildItem -LiteralPath $expectedInstall -Filter 'unins*.exe' -File | Select-Object -First 1
    if (-not $uninstaller) { throw 'Owned uninstaller is missing; refusing to remove or alter the registration.' }
    $p = Start-Process -FilePath $uninstaller.FullName -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-') -Wait -PassThru -WindowStyle Hidden
    if ($p.ExitCode -ne 0) { throw "Uninstall failed with exit code $($p.ExitCode). Session retained for recovery." }
    if (Test-Path -LiteralPath (Join-Path $expectedInstall 'lile.exe')) { throw 'Uninstall left the application executable; session retained.' }
    if (Test-Path -LiteralPath $appRegistration) { throw 'Uninstall left the app registration; session retained.' }
    $groupPath = Join-Path $programs ([string]$owned.Group)
    if (Test-Path -LiteralPath $groupPath) { throw 'Uninstall left the Start Menu group behind.' }
    $desktopShortcut = Join-Path $desktop 'Lite Cowork.lnk'
    if ($owned.DesktopHash) {
        if (-not (Test-Path -LiteralPath $desktopShortcut) -or (Get-FileHash -LiteralPath $desktopShortcut -Algorithm SHA256).Hash -ne [string]$owned.DesktopHash) { throw 'The existing desktop shortcut changed; session retained.' }
    } elseif (Test-Path -LiteralPath $desktopShortcut) { throw 'An unexpected desktop shortcut remains; session retained.' }
    if (Test-Path -LiteralPath $expectedInstall) { Remove-Item -LiteralPath $expectedInstall -Recurse -Force }
    # Preserve SessionDir/data and anything else the caller placed in SessionDir.
    Remove-Item -LiteralPath $markerPath -Force
    Write-Output "PASS: isolated installation uninstalled; user data preserved at $expectedData."
    exit 0
}

if (Test-Path -LiteralPath $markerPath) { throw 'SessionDir already belongs to an installed-beta session.' }
if (@(Get-ChildItem -LiteralPath $session -Force).Count -ne 0) { throw 'SessionDir must be empty before installation.' }
if (Test-Path -LiteralPath $appRegistration) { throw 'A per-user Lite Cowork install is already registered; refusing to change it.' }
$setup = (Resolve-Path -LiteralPath $SetupPath -ErrorAction Stop).Path
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stage = Join-Path $repo 'build'
if (-not (Test-Path -LiteralPath (Join-Path $stage 'lile.exe'))) { throw 'Staged build/lile.exe is missing.' }
$install = Join-Path $session 'install'
$data = Join-Path $session 'data'
$group = 'Lite-Cowork-installed-beta-' + [guid]::NewGuid().ToString('N')
$envDataBefore = $env:LILE_DATA_DIR
$envPortBefore = $env:LILE_PORT
$desktopShortcut = Join-Path $desktop 'Lite Cowork.lnk'
$desktopBefore = if (Test-Path -LiteralPath $desktopShortcut) { (Get-FileHash -LiteralPath $desktopShortcut -Algorithm SHA256).Hash } else { $null }
New-Item -ItemType Directory -Path $install,$data | Out-Null
$ownership = [ordered]@{ Install=$install; Data=$data; Group=$group; Registration=$appRegistration; DesktopHash=$desktopBefore }
[IO.File]::WriteAllText($markerPath, ($ownership | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
try {
    $env:LILE_DATA_DIR = $data
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    $env:LILE_PORT = [string]$port
    $args = @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-',"/DIR=`"$install`"", "/GROUP=$group")
    $legacyRuntimeHashes = @{}
    if ($UpgradeFrom) {
        $previous = (Resolve-Path -LiteralPath $UpgradeFrom -ErrorAction Stop).Path
        $prior = Start-Process -FilePath $previous -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
        if ($prior.ExitCode -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $install 'lile.exe'))) {
            throw 'Previous version did not install in the isolated directory.'
        }
        if ($BeforeUpgrade) {
            & $BeforeUpgrade (Join-Path $install 'lile.exe')
            if ($LASTEXITCODE) { throw 'Pre-upgrade fixture failed.' }
        }
        foreach ($relative in @('runtime\node.exe','runtime\NODE-LICENSE.txt')) {
            $path = Join-Path $install $relative
            if (Test-Path -LiteralPath $path -PathType Leaf) { $legacyRuntimeHashes[$relative] = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
        }
        if ($legacyRuntimeHashes.Count -notin @(0,2)) { throw 'Previous setup has only one of the paired Node runtime/license files.' }
    }
    $p = Start-Process -FilePath $setup -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
    if ($p.ExitCode -ne 0) { throw "Setup failed with exit code $($p.ExitCode). Session retained for diagnosis or -Cleanup." }

    # Require byte-for-byte parity for every staged file and reject unaccounted installed files.
    $stagedRoots = @('lile.exe','lile-launcher.exe','runtime','browser','demo','docs','compat')
    $staged = @(
        foreach ($entry in $stagedRoots) {
            $source = Join-Path $stage $entry
            if (-not (Test-Path -LiteralPath $source)) { throw "Staged payload is missing: $entry" }
            if ((Get-Item -LiteralPath $source).PSIsContainer) {
                Get-ChildItem -LiteralPath $source -File -Recurse | ForEach-Object { $_.FullName.Substring($stage.Length).TrimStart('\') }
            } else { $source.Substring($stage.Length).TrimStart('\') }
        }
    )
    if (@($staged | Where-Object { [IO.Path]::GetFileName($_) -ieq 'node.exe' -or [IO.Path]::GetFileName($_) -ieq 'NODE-LICENSE.txt' }).Count) { throw 'The staged core 0.3.1 payload contains Node or its license.' }
    $installed = @(Get-ChildItem -LiteralPath $install -File -Recurse | Where-Object { $_.Name -notlike 'unins*' } | ForEach-Object { $_.FullName.Substring($install.Length).TrimStart('\') })
    foreach ($relative in $staged) {
        $dest = Join-Path $install $relative
        if (-not (Test-Path -LiteralPath $dest -PathType Leaf)) { throw "Installed staged file missing: $relative" }
        $sourceHash = (Get-FileHash -LiteralPath (Join-Path $stage $relative) -Algorithm SHA256).Hash
        $destHash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
        if ($sourceHash -ne $destHash) { throw "Installed file differs from staged build: $relative" }
    }
    $preservedLegacyRuntime = @($legacyRuntimeHashes.Keys)
    $unexpected = @($installed | Where-Object { $_ -notin $staged -and $_ -notin $preservedLegacyRuntime })
    if ($unexpected.Count) { throw "Installed files are absent from staged build: $($unexpected -join ', ')" }
    foreach ($relative in @('runtime\lile-worker.exe','compat\Ordering.lileapp')) {
        if (-not (Test-Path -LiteralPath (Join-Path $install $relative) -PathType Leaf)) { throw "Shared runtime file missing: $relative" }
    }
    foreach ($relative in @('runtime\node.exe','runtime\NODE-LICENSE.txt')) {
        $path = Join-Path $install $relative
        if ($relative -in $legacyRuntimeHashes.Keys) {
            if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $legacyRuntimeHashes[$relative]) { throw "Upgrade changed or removed the previous runtime file: $relative" }
        } elseif (Test-Path -LiteralPath $path) { throw "Fresh install unexpectedly contains a Node runtime file: $relative" }
    }
    $nodeFiles = @(Get-ChildItem -LiteralPath $install -File -Recurse | Where-Object { $_.Name -ieq 'node.exe' -or $_.Name -ieq 'NODE-LICENSE.txt' } | ForEach-Object { $_.FullName.Substring($install.Length).TrimStart('\') })
    if (@($nodeFiles | Where-Object { $_ -notin $legacyRuntimeHashes.Keys }).Count) { throw 'Core 0.3.1 app contains an unexpected Node runtime file.' }
    $shortcutPath = Join-Path (Join-Path $programs $group) 'Lite Cowork.lnk'
    if (-not (Test-Path -LiteralPath $shortcutPath)) { throw 'Start Menu shortcut was not created.' }
    if (Test-Path -LiteralPath (Join-Path (Join-Path $programs $group) 'lile.lnk')) { throw 'The legacy Start Menu shortcut was not migrated or duplicates the new shortcut.' }
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)
    $launcher = Join-Path $install 'lile-launcher.exe'
    if ($shortcut.TargetPath -ne $launcher) { throw 'Start Menu shortcut does not target the installed launcher.' }
    if ((Test-Path -LiteralPath $desktopShortcut) -and -not $desktopBefore) { throw 'Setup created an unexpected desktop shortcut.' }
    if ($desktopBefore -and (Get-FileHash -LiteralPath $desktopShortcut -Algorithm SHA256).Hash -ne $desktopBefore) { throw 'Setup changed the existing desktop shortcut.' }

    $doctorPath = Join-Path $session 'doctor.json'
    $doctor = Start-Process -FilePath (Join-Path $install 'lile.exe') -ArgumentList @('doctor','--json') -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $doctorPath
    if ($doctor.ExitCode -ne 0) { throw "Installed lile doctor failed with exit code $($doctor.ExitCode)." }
    $report = Get-Content -LiteralPath $doctorPath -Raw | ConvertFrom-Json
    if ([IO.Path]::GetFullPath([string]$report.data).TrimEnd('\') -ne [IO.Path]::GetFullPath($data).TrimEnd('\') -or $report.key -ne $false) {
        throw 'Doctor did not use isolated session data or report the expected empty credential state.'
    }
    Write-Output "PASS: installed files match staged build, shortcut targets isolated launcher, and doctor used $data."
    Write-Output "Retained for installed tests. When finished, run: pwsh -NoProfile -File `"$($MyInvocation.MyCommand.Path)`" -SessionDir `"$session`" -Cleanup"
} finally {
    if ($envDataBefore) { $env:LILE_DATA_DIR = $envDataBefore } else { Remove-Item Env:LILE_DATA_DIR -ErrorAction SilentlyContinue }
    if ($envPortBefore) { $env:LILE_PORT = $envPortBefore } else { Remove-Item Env:LILE_PORT -ErrorAction SilentlyContinue }
}
