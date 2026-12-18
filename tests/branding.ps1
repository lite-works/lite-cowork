[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $root 'build'
$dist = Join-Path $root 'installer/dist'
$setupName = 'Lite-Cowork-Setup.exe'
$checksumName = 'Lite-Cowork-Setup.exe.sha256'
$stagedCore = 'Lite-Cowork.exe'
$stagedLauncher = 'Lite-Cowork-Launcher.exe'
$legacyNames = @('lile.exe','lile-launcher.exe')
$looseNames = @('lile.exe','lile-launcher.exe','Lite-Cowork.exe','Lite-Cowork-Launcher.exe')
$installedNames = @{ 'Lite-Cowork.exe' = 'lile.exe'; 'Lite-Cowork-Launcher.exe' = 'lile-launcher.exe' }
$quote = [char]39

# The installer stages the branded pair and keeps the legacy installed file names.
$iss = Get-Content -LiteralPath (Join-Path $root 'installer/lile.iss') -Raw
foreach ($entry in $installedNames.GetEnumerator()) {
    $expected = 'Source: "{#BuildDir}\' + $entry.Key + '"; DestDir: "{app}"; DestName: "' + $entry.Value + '";'
    if (-not $iss.Contains($expected)) { throw "Installer file contract is missing: $expected" }
}
foreach ($legacy in $legacyNames) {
    if ($iss.Contains('Source: "{#BuildDir}\' + $legacy + '"')) { throw "The installer still stages a legacy loose core: $legacy" }
}
if ($iss -match 'DestName:\s*"\{app\}') { throw 'DestName must be a file name only and must not repeat the install directory.' }

# The build script stages the branded pair and never writes a legacy loose core.
$buildScript = Get-Content -LiteralPath (Join-Path $root 'installer/build.ps1') -Raw
foreach ($legacy in $legacyNames) {
    if ($buildScript.Contains('Join-Path $build ' + $quote + $legacy + $quote)) { throw "The build script still writes a legacy loose core: $legacy" }
}
if (-not $buildScript.Contains('$stagedCore = ' + $quote + 'Lite-Cowork.exe' + $quote)) { throw 'The build script must stage Lite-Cowork.exe.' }
if (-not $buildScript.Contains('$stagedLauncher = ' + $quote + 'Lite-Cowork-Launcher.exe' + $quote)) { throw 'The build script must stage Lite-Cowork-Launcher.exe.' }

# Every staged-parity consumer must map the branded staged names to the installed names.
foreach ($consumer in @('installer/smoke.ps1','tests/installed-beta.ps1')) {
    $text = Get-Content -LiteralPath (Join-Path $root $consumer) -Raw
    foreach ($entry in $installedNames.GetEnumerator()) {
        $pair = $quote + $entry.Key + $quote + ' = ' + $quote + $entry.Value + $quote
        if (-not $text.Contains($pair)) { throw "$consumer must map the staged $($entry.Key) to the installed $($entry.Value)." }
    }
}

# Build root: the branded pair is staged together and the legacy names are never present.
if (Test-Path -LiteralPath $build -PathType Container) {
    foreach ($legacy in $legacyNames) {
        if (Test-Path -LiteralPath (Join-Path $build $legacy)) { throw "A legacy loose core is staged in the build directory: $legacy" }
    }
    $present = @(@($stagedCore, $stagedLauncher) | Where-Object { Test-Path -LiteralPath (Join-Path $build $_) })
    if ($present.Count -gt 0 -and $present.Count -ne 2) {
        throw "The build directory must stage exactly the branded pair $stagedCore and $stagedLauncher, or neither."
    }
}

# Published output: only the setup and a checksum that matches it may be published.
if (Test-Path -LiteralPath $dist -PathType Container) {
    $published = @(Get-ChildItem -LiteralPath $dist -Force)
    $unexpected = @($published | Where-Object { $_.Name -ne $setupName -and $_.Name -ne $checksumName })
    if ($unexpected.Count) {
        $names = ($unexpected | ForEach-Object { $_.Name }) -join ', '
        throw "The published directory contains files other than the setup and its checksum: $names"
    }
    foreach ($loose in $looseNames) {
        if ($published.Name -contains $loose) { throw "A loose core executable is published: $loose" }
    }
    $setup = Join-Path $dist $setupName
    $checksum = Join-Path $dist $checksumName
    if (Test-Path -LiteralPath $setup -PathType Leaf) {
        if (-not (Test-Path -LiteralPath $checksum -PathType Leaf)) { throw 'The published setup has no checksum file.' }
        $actual = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
        $declared = ((((Get-Content -LiteralPath $checksum -Raw).Trim()) -split '\s+')[0]).ToUpperInvariant()
        if ($declared -ne $actual) { throw "The published checksum does not match the setup: expected $actual, got $declared" }
    }
}

# Candidate archives: a loose core is never archived beside the setup.
if (Test-Path -LiteralPath $build -PathType Container) {
    foreach ($archive in @(Get-ChildItem -LiteralPath $build -Directory -Filter 'desktop-candidate-*')) {
        foreach ($loose in $looseNames) {
            if (Test-Path -LiteralPath (Join-Path $archive.FullName $loose)) { throw "A loose core executable is archived in $($archive.Name): $loose" }
        }
    }
}

'PASS: branded staging contract holds; no legacy or branded loose core is staged, published, or archived.'
