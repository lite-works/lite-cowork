[CmdletBinding()]
param(
    [ValidatePattern('^\d+\.\d+\.\d+(\.\d+)?$')][string] $Version = '0.4.0',
    [string] $CompilerRoot = '',
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string] $PublisherPublicKey = '290334964dd92cb748bf388b61a039808fc59a0d781516c3fc9a2f0c24434ad1',
    [string] $LiteAppsDir = '',
    [switch] $UseExistingWebDist
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$out = Join-Path $PSScriptRoot 'dist'
$build = Join-Path $repo 'build'
$bundleFlags = @()
if ($LiteAppsDir) {
    # Private installers must never enter the public release directory.
    $out = Join-Path $build 'private-dist'
    $LiteAppsDir = (Resolve-Path -LiteralPath $LiteAppsDir).Path
    $bundleFlags = @('/DBundledLiteApps=1')
}
$downloadUrl = 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe'
$compilerVersion = '7.1.1'
$compilerSha256 = '8A5A6711C3766A6E5FB74F280BA0E3551E719CE94538D901FDBD1F8F9920B3F0'
# The staged core and launcher use branded names so a loose legacy lile.exe is never produced.
$stagedCore = 'Lite-Cowork.exe'
$stagedLauncher = 'Lite-Cowork-Launcher.exe'
$legacyStagedNames = @('lile.exe','lile-launcher.exe')
# The published output is the setup and its checksum. Nothing else may ship.
$publishedNames = @('Lite-Cowork-Setup.exe','Lite-Cowork-Setup.exe.sha256')
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('lile-innosetup-' + [guid]::NewGuid().ToString('N'))
$download = Join-Path $tempRoot 'innosetup.exe'
$temporaryCompiler = $false

function Get-Iscc([string] $Root) {
    if ($Root) {
        $candidate = Join-Path $Root 'ISCC.exe'
        if (Test-Path $candidate) { return (Resolve-Path $candidate).Path }
        throw "ISCC.exe was not found under -CompilerRoot '$Root'."
    }
    $paths = @(
        (Join-Path $env:ProgramFiles 'Inno Setup 7\ISCC.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 7\ISCC.exe')
    ) | Where-Object { $_ -and (Test-Path $_) }
    if ($paths.Count) { return $paths[0] }
    return $null
}

function Assert-PublishedDist {
    # The publish directory must hold only the setup and its checksum. A loose core
    # executable, under any name, must never be publishable.
    if (-not (Test-Path -LiteralPath $out)) { return }
    $unexpected = @(Get-ChildItem -LiteralPath $out -Force | Where-Object { $_.Name -notin $publishedNames })
    if ($unexpected.Count) {
        $names = ($unexpected | ForEach-Object { $_.Name }) -join ', '
        throw "The published directory contains files other than the setup and its checksum: $names"
    }
}

function Assert-StagedCores {
    foreach ($name in @($stagedCore,$stagedLauncher)) {
        $path = Join-Path $build $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "The staged core payload is missing: $name" }
    }
    foreach ($name in $legacyStagedNames) {
        $path = Join-Path $build $name
        if (Test-Path -LiteralPath $path) { throw "A legacy loose core is staged in the build directory: $name" }
    }
}

try {
    New-Item -ItemType Directory -Force -Path $build,$out | Out-Null
    & (Join-Path $PSScriptRoot 'package-native-tools.ps1') -OutputDirectory (Join-Path $build 'runtime\native-tools')
    if ($LASTEXITCODE -ne 0) { throw 'Pinned native tool packaging failed.' }
    if (-not $UseExistingWebDist) {
        Push-Location (Join-Path $repo 'web')
        try {
            npm ci
            if ($LASTEXITCODE -ne 0) { throw 'npm ci failed in web.' }
            npm run build
            if ($LASTEXITCODE -ne 0) { throw 'npm run build failed in web.' }
        } finally { Pop-Location }
    }
    if (-not (Test-Path (Join-Path $repo 'web/dist/index.html'))) { throw 'Missing web/dist/index.html.' }
    $iscc = Get-Iscc $CompilerRoot
    if (-not $iscc) {
        New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
        Invoke-WebRequest -Uri $downloadUrl -OutFile $download
        $downloadHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash
        if ($downloadHash -ne $compilerSha256) { throw "Official Inno Setup checksum mismatch: expected $compilerSha256, got $downloadHash." }
        $signature = Get-AuthenticodeSignature -FilePath $download
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=Pyrsys B\.V\.') {
            throw "Official Inno Setup signature verification failed (status: $($signature.Status), signer: $($signature.SignerCertificate.Subject))."
        }
        $compilerDir = Join-Path $tempRoot 'compiler'
        $arguments = @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/NOICONS','/CURRENTUSER',"/DIR=$compilerDir")
        $p = Start-Process -FilePath $download -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
        if ($p.ExitCode -ne 0) { throw "Inno Setup bootstrapper failed with exit code $($p.ExitCode)." }
        $iscc = Join-Path $compilerDir 'ISCC.exe'
        if (-not (Test-Path $iscc)) { throw "Inno Setup $compilerVersion installed, but ISCC.exe was not found at $iscc." }
        $temporaryCompiler = $true
    }
    $compilerReport = (& $iscc --version 2>&1 | Out-String)
    if ($compilerReport.Trim() -ne $compilerVersion -and
        $compilerReport -notmatch "Compiler engine version:\s+Inno Setup $([regex]::Escape($compilerVersion))\b") {
        throw "ISCC must be Inno Setup $compilerVersion. Compiler reported:`n$compilerReport"
    }

    # Include the supported quickstarts and demo input as locally available
    # examples in the per-user installation.
    $docsStage = Join-Path $build 'docs'
    $demoStage = Join-Path $build 'demo'
    foreach ($stage in @($docsStage,$demoStage)) {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $stage | Out-Null
    }
    foreach ($quickstart in @('Quickstart.en.html','Quickstart.zh-CN.html','installer.md')) {
        $source = Join-Path (Join-Path $repo 'docs') $quickstart
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Required quickstart is missing: $source" }
        Copy-Item -LiteralPath $source -Destination $docsStage -Force
    }
    $demoSource = Join-Path $repo 'demo'
    if (-not (Get-ChildItem -LiteralPath $demoSource -File -Recurse)) { throw 'demo/ has no files to package.' }
    Get-ChildItem -LiteralPath $demoSource | Copy-Item -Destination $demoStage -Recurse -Force

    # Browser builds are handled by the browser owner's separate script.
    $browserStage = Join-Path $build 'browser'
    if (Test-Path $browserStage) { Remove-Item -LiteralPath $browserStage -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $browserStage | Out-Null
    $browserBuild = Join-Path $PSScriptRoot 'browser\build.ps1'
    if (-not (Test-Path $browserBuild)) { throw "Browser build script is missing: $browserBuild" }
    & pwsh -NoProfile -File $browserBuild -OutputDir $browserStage
    if ($LASTEXITCODE -ne 0) { throw "Browser build failed with exit code $LASTEXITCODE." }
    foreach ($name in @('lile-browser.exe','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll','LICENSE.txt','NOTICE.txt')) {
        if (-not (Test-Path (Join-Path $browserStage $name))) { throw "Browser build output is missing $name." }
    }
    # Cache the full x64 Evergreen standalone runtime for offline installs.
    # Both the bootstrapper and the standalone installer are Microsoft-signed
    # EdgeUpdateSetup files, so reject a bootstrapper-sized payload as well.
    $runtimeName = 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
    $runtimeCache = Join-Path $build "browser-deps/$runtimeName"
    if (-not (Test-Path -LiteralPath $runtimeCache -PathType Leaf)) {
        $partial = "$runtimeCache.partial"
        Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124701' -OutFile $partial
        Move-Item -LiteralPath $partial -Destination $runtimeCache
    }
    $runtimeFile = Get-Item -LiteralPath $runtimeCache
    $signature = Get-AuthenticodeSignature -LiteralPath $runtimeCache
    if ($runtimeFile.Length -lt 100MB -or $runtimeFile.VersionInfo.OriginalFilename -ne 'MicrosoftEdgeUpdateSetup.exe' -or
        $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
        throw "Invalid offline Microsoft WebView2 Runtime installer. Remove the cached file at $runtimeCache and rebuild."
    }
    $runtimeHash = (Get-FileHash -LiteralPath $runtimeCache -Algorithm SHA256).Hash
    $runtimeStage = Join-Path $build $runtimeName
    Copy-Item -LiteralPath $runtimeCache -Destination $runtimeStage -Force
    if ((Get-FileHash -LiteralPath $runtimeStage -Algorithm SHA256).Hash -ne $runtimeHash) {
        throw 'Staged offline WebView2 installer differs from the verified cache.'
    }
    Write-Host "Offline WebView2 x64 SHA256 $runtimeHash"

    Push-Location $repo
    try {
        $hostLdflags = "-s -w -X main.version=$Version -X lile/internal/miniapp.PublicKeyHex=$PublisherPublicKey"
        if ($LiteAppsDir) {
            $stageApps = Join-Path $build 'liteapps'
            New-Item -ItemType Directory -Force -Path $stageApps | Out-Null
            foreach ($name in @('News.liteapp','Ordering.liteapp')) {
                Copy-Item -LiteralPath (Join-Path $LiteAppsDir $name) -Destination (Join-Path $stageApps $name) -Force
            }
            go run -ldflags "-X lile/internal/miniapp.PublicKeyHex=$PublisherPublicKey" ./cmd/verify-bundle $stageApps
            if ($LASTEXITCODE) { throw 'Private LiteApp verification failed.' }
            $hostLdflags += ' -X lile/internal/server.bundledLiteApps=1'
        }
        go build -trimpath -ldflags $hostLdflags -o (Join-Path $build $stagedCore) ./cmd/lile
        if ($LASTEXITCODE -ne 0) { throw "go build CLI failed with exit code $LASTEXITCODE." }
        $launcherSource = Join-Path $build 'launcher-src'
        New-Item -ItemType Directory -Force -Path $launcherSource | Out-Null
        Copy-Item (Join-Path $PSScriptRoot 'launcher.go') (Join-Path $launcherSource 'launcher.go') -Force
        $resource = Join-Path $launcherSource 'icon_windows_amd64.syso'
        go run github.com/akavel/rsrc@v0.10.2 -ico (Join-Path $PSScriptRoot 'lile.ico') -arch amd64 -o $resource
        if ($LASTEXITCODE -ne 0) { throw "Building the Windows icon resource failed with exit code $LASTEXITCODE." }
        go build -trimpath -ldflags '-s -w -H=windowsgui' -o (Join-Path $build $stagedLauncher) ./build/launcher-src
        if ($LASTEXITCODE -ne 0) { throw "go build launcher failed with exit code $LASTEXITCODE." }
    } finally { Pop-Location }

    # Drop stale legacy loose cores so they cannot recur, then require the branded pair.
    foreach ($name in $legacyStagedNames) {
        $legacy = Join-Path $build $name
        if (Test-Path -LiteralPath $legacy) { Remove-Item -LiteralPath $legacy -Force }
    }
    Assert-StagedCores
    Assert-PublishedDist
    & $iscc @bundleFlags "/DAppVersion=$Version" "/DRepoRoot=$repo" "/DBuildDir=$build" "/DOutputDir=$out" (Join-Path $PSScriptRoot 'lile.iss')
    if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE." }
    $setup = Join-Path $out 'Lite-Cowork-Setup.exe'
    if (-not (Test-Path $setup)) { throw "ISCC returned success but did not produce $setup." }
    $hash = Get-FileHash -Algorithm SHA256 -LiteralPath $setup
    "$($hash.Hash)  $([IO.Path]::GetFileName($setup))" | Set-Content -Encoding ascii (Join-Path $out 'Lite-Cowork-Setup.exe.sha256')
    Assert-PublishedDist
    $checksum = ((Get-Content -LiteralPath (Join-Path $out 'Lite-Cowork-Setup.exe.sha256') -Raw).Trim() -split '\s+')[0].ToUpperInvariant()
    if ($checksum -ne $hash.Hash) { throw "The published checksum does not match the setup: expected $($hash.Hash), got $checksum" }
    $setupBytes = (Get-Item -LiteralPath $setup).Length
    Write-Host "Built $setup ($setupBytes bytes)"
    if ($setupBytes -ge 500000000) { Write-Warning 'Setup reached the 500 MB distribution target.' }
    Write-Host "SHA256 $($hash.Hash)"
} finally {
    if ($temporaryCompiler -and (Test-Path $tempRoot)) {
        $compilerUninstaller = Join-Path (Join-Path $tempRoot 'compiler') 'unins000.exe'
        if (Test-Path $compilerUninstaller) {
            $cleanup = Start-Process -FilePath $compilerUninstaller -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-') -Wait -PassThru -WindowStyle Hidden
            if ($cleanup.ExitCode -ne 0) { throw "Temporary Inno Setup uninstall failed with exit code $($cleanup.ExitCode); cleanup directory retained at $tempRoot." }
        }
        Remove-Item -LiteralPath $tempRoot -Recurse -Force
    }
}
