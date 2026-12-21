# Run from PowerShell 7 on an isolated Windows account without an existing install.
[CmdletBinding()]
param(
    [string]$UpgradeFrom,
    [switch]$Wps,
    [ValidateRange(0,86400)][int]$Seconds = 0,
    [string]$OutputDir,
    [switch]$UseExistingBuild
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    if (-not $OutputDir) { $OutputDir = "build/office-$(Get-Date -Format yyyyMMdd-HHmmss)" }
    $out = (New-Item -ItemType Directory -Path $OutputDir).FullName
    if (-not $UseExistingBuild) {
        pwsh -NoProfile -File tests/check.ps1 -Desktop
        pwsh -NoProfile -File installer/build.ps1 -UseExistingWebDist -Version 0.4.1
    }
    $setup = (Resolve-Path installer/dist/Lite-Cowork-Setup.exe).Path
    $session = (New-Item -ItemType Directory -Path "$out/session").FullName
    $params = @{SetupPath=$setup; SessionDir=$session}
    if ($UpgradeFrom) {
        $params.UpgradeFrom = $UpgradeFrom
        $params.BeforeUpgrade = {
            param($previousExe)
            Set-Content -LiteralPath (Join-Path $env:LILE_DATA_DIR 'fixture.txt') -Value 'offline fixture'
            # Simulate an incomplete payload inside our new scratch install.
            if ((Split-Path $previousExe) -ne (Join-Path $session 'install')) { throw 'Unexpected install target' }
            $backup = Join-Path $session 'previous-core.bin'
            $installPath = Split-Path $previousExe
            [IO.File]::Move($previousExe, $backup)
            try {
                $probe = Start-Process -FilePath $setup -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-',"/DIR=`"$installPath`"") -WindowStyle Hidden -Wait -PassThru
                if ($probe.ExitCode -ne 7 -or (Test-Path -LiteralPath $previousExe)) { throw 'Unsafe partial upgrade was not refused' }
                if ((Get-Content (Join-Path $env:LILE_DATA_DIR 'fixture.txt')) -ne 'offline fixture') { throw 'Failed upgrade changed data' }
                Write-Output 'PASS: incomplete installation refused safely. Restoring the owned fixture and retrying.'
            } finally {
                [IO.File]::Move($backup, $previousExe)
            }
        }
    }
    & ./tests/installed-beta.ps1 @params
    $exe = "$session/install/lile.exe"
    try {
        $core = (Get-ChildItem "$session/install" -File -Recurse | Where-Object Name -NotLike 'unins*' | Measure-Object Length -Sum).Sum
        $info = [ordered]@{
            setupBytes=(Get-Item $setup).Length; installedCoreBytes=$core
            setupSHA256=(Get-FileHash $setup).Hash; exeSHA256=(Get-FileHash $exe).Hash
            windows=[Environment]::OSVersion.VersionString; processors=[Environment]::ProcessorCount
            upgradeFrom=if ($UpgradeFrom) { (Get-FileHash $UpgradeFrom).Hash } else { $null }
        }
        $info | ConvertTo-Json | Set-Content "$out/package.json"
        if ($info.setupBytes -gt 25MB -or $core -gt 100MB) { throw 'Size limit exceeded' }
        python -B tests/native_startup.py --exe $exe --cold-samples 20 --warm-samples 20 --output-dir "$out/native" > "$out/native.log"
        foreach ($test in 'file_first','editing','text_editing','pdf_editing','office_roundtrip','suggest_ui','repeat_ui') {
            python -B "tests/$test.py" --exe $exe --output-dir "$out/$test"
        }
        python -B tests/credential_ui.py --exe $exe
        Copy-Item "$out/office_roundtrip/sample-edited.docx","$out/office_roundtrip/sample-edited.pptx" -Destination "$out/suggest_ui"
        Copy-Item "$out/suggest_ui/suggestion-edited.xlsx" -Destination "$out/suggest_ui/sample-edited.xlsx"
        foreach ($test in 'office_roundtrip','suggest_ui') {
            python -B tests/office_suites.py --input-dir "$out/$test" --output "$out/$test-suites.json"
            if ($Wps) { python -B tests/wps_roundtrip.py --input-dir "$out/$test" --output "$out/$test-wps.json" }
        }
        python -B tests/office_soak.py --exe $exe --output-dir "$out/soak" --seconds $Seconds
        Copy-Item "$out/office_roundtrip/sample-edited.docx","$out/office_roundtrip/sample-edited.pptx" -Destination "$out/soak"
        python -B tests/office_suites.py --input-dir "$out/soak" --output "$out/soak-suites.json"
        if ($Wps) { python -B tests/wps_roundtrip.py --input-dir "$out/soak" --output "$out/soak-wps.json" }
        $startup = Get-Content "$out/native/summary.json" -Raw | ConvertFrom-Json
        $soak = Get-Content "$out/soak/office-soak-result.json" -Raw | ConvertFrom-Json
        if ($soak.input_feedback.p95_ms -gt 100 -or $startup.coldCombinedP95Ms -gt 3000 -or $startup.warmP95Ms -gt 1500) {
            throw 'Latency target missed. See native and soak reports.'
        }
    } finally {
        pwsh -NoProfile -File tests/installed-beta.ps1 -SessionDir $session -Cleanup
    }
    if ($UpgradeFrom -and (Get-Content "$session/data/fixture.txt") -ne 'offline fixture') { throw 'Upgrade or uninstall lost user data' }
    $fresh = (New-Item -ItemType Directory -Path "$out/reinstall").FullName
    pwsh -NoProfile -File tests/installed-beta.ps1 -SetupPath $setup -SessionDir $fresh
    pwsh -NoProfile -File tests/installed-beta.ps1 -SessionDir $fresh -Cleanup
    Write-Output "Checked isolated Windows build. Reports in $out"
} finally { Pop-Location }
