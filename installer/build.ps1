[CmdletBinding()]
param(
    [ValidatePattern('^\d+\.\d+\.\d+(\.\d+)?$')][string] $Version = '0.2.0',
    [string] $CompilerRoot = '',
    [switch] $UseExistingWebDist
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$out = Join-Path $PSScriptRoot 'dist'
$build = Join-Path $repo 'build'
$downloadUrl = 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe'
$compilerVersion = '7.1.1'
$compilerSha256 = '8A5A6711C3766A6E5FB74F280BA0E3551E719CE94538D901FDBD1F8F9920B3F0'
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

try {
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
        $arguments = @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/NOICONS',"/DIR=$compilerDir")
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

    # Build both frontend projects before compiling Go so go:embed and the
    # ordering runtime files receive their final bundles.
    $web = Join-Path $repo 'web'
    $webDist = Join-Path $web 'dist'
    $ordering = Join-Path $repo 'ordering'
    $orderingDist = Join-Path $ordering 'dist'
    $orderingBundle = Join-Path $ordering 'bundle'
    if ($UseExistingWebDist) {
        if (-not (Test-Path (Join-Path $webDist 'index.html'))) { throw '-UseExistingWebDist was requested, but web/dist/index.html is missing.' }
        if (-not (Test-Path (Join-Path $orderingDist 'index.html'))) { throw '-UseExistingWebDist was requested, but ordering/dist/index.html is missing.' }
        if (-not (Get-ChildItem -LiteralPath $orderingBundle -Filter '*.mjs' -File -ErrorAction SilentlyContinue)) { throw '-UseExistingWebDist was requested, but ordering/bundle has no .mjs files.' }
        Write-Host "Using existing frontend bundles at $webDist and $orderingDist"
    } else {
        if (-not (Test-Path (Join-Path $web 'package-lock.json'))) { throw 'web/package-lock.json is missing; cannot perform reproducible npm ci.' }
        if (-not (Test-Path (Join-Path $ordering 'package-lock.json'))) { throw 'ordering/package-lock.json is missing; cannot perform reproducible npm ci.' }
        foreach ($project in @(
            @{ Name = 'web'; Path = $web },
            @{ Name = 'ordering'; Path = $ordering }
        )) {
            Push-Location $project.Path
            try {
                npm ci
                if ($LASTEXITCODE -ne 0) { throw "npm ci failed in $($project.Name) with exit code $LASTEXITCODE." }
                npm run build
                if ($LASTEXITCODE -ne 0) { throw "npm run build failed in $($project.Name) with exit code $LASTEXITCODE." }
            } finally { Pop-Location }
        }
    }

    New-Item -ItemType Directory -Force -Path $build,$out | Out-Null
    # Stage exactly the runtime trees consumed by the Go server and worker.
    $orderingStage = Join-Path $build 'ordering'
    if (Test-Path $orderingStage) { Remove-Item -LiteralPath $orderingStage -Recurse -Force }
    $orderingStageDist = Join-Path $orderingStage 'dist'
    $orderingStageWorkers = Join-Path $orderingStage 'workers'
    New-Item -ItemType Directory -Force -Path $orderingStageDist,$orderingStageWorkers | Out-Null
    # Stage the official Node.js binary and its license from a SHA-checked
    # archive. The ignored build cache avoids another download on rebuilds.
    $nodeVersion = '24.21.0'
    $nodeArchiveName = "node-v$nodeVersion-win-x64.zip"
    $nodeArchiveUrl = "https://nodejs.org/dist/v$nodeVersion/$nodeArchiveName"
    $nodeArchiveSha256 = '158F7685B44DE51F6C0DF1D153526CBCD3E1BC739A8DFC607721CEF75DE9E541'
    $nodeExecutableSha256 = 'BA4E6D110E8C1592A1ECD390F6B05F3DA124B13871A5BE62B341A07A853C6C32'
    $nodeCache = Join-Path $build 'node-runtime-cache'
    $nodeArchive = Join-Path $nodeCache $nodeArchiveName
    $nodeExtract = Join-Path $nodeCache "node-v$nodeVersion-win-x64"
    New-Item -ItemType Directory -Force -Path $nodeCache | Out-Null
    if (-not (Test-Path -LiteralPath $nodeArchive -PathType Leaf) -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeArchive).Hash -ne $nodeArchiveSha256) {
        Remove-Item -LiteralPath $nodeArchive -Force -ErrorAction SilentlyContinue
        Invoke-WebRequest -Uri $nodeArchiveUrl -OutFile $nodeArchive
    }
    $actualArchiveHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeArchive).Hash
    if ($actualArchiveHash -ne $nodeArchiveSha256) { throw "Official Node.js archive SHA-256 mismatch: expected $nodeArchiveSha256, got $actualArchiveHash." }
    $nodeSource = Join-Path $nodeExtract 'node.exe'
    $nodeLicense = Join-Path $nodeExtract 'LICENSE'
    if (-not (Test-Path -LiteralPath $nodeSource -PathType Leaf) -or -not (Test-Path -LiteralPath $nodeLicense -PathType Leaf)) {
        if (Test-Path -LiteralPath $nodeExtract) { Remove-Item -LiteralPath $nodeExtract -Recurse -Force }
        Expand-Archive -LiteralPath $nodeArchive -DestinationPath $nodeCache -Force
    }
    foreach ($required in @($nodeSource,$nodeLicense)) {
        if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Pinned Node.js archive is missing $required." }
    }
    $actualNodeHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeSource).Hash
    if ($actualNodeHash -ne $nodeExecutableSha256) { throw "Node.js executable SHA-256 mismatch: expected $nodeExecutableSha256, got $actualNodeHash." }
    Copy-Item -LiteralPath $nodeSource -Destination (Join-Path $orderingStage 'node.exe') -Force
    Copy-Item -LiteralPath $nodeLicense -Destination (Join-Path $orderingStage 'NODE-LICENSE.txt') -Force
    Copy-Item (Join-Path $orderingDist '*') $orderingStageDist -Recurse -Force
    $bundles = @(Get-ChildItem -LiteralPath $orderingBundle -Filter '*.mjs' -File)
    if ($bundles.Count -eq 0) { throw 'ordering/bundle contains no .mjs runtime files.' }
    foreach ($bundleFile in $bundles) { Copy-Item -LiteralPath $bundleFile.FullName -Destination $orderingStage -Force }
    foreach ($workerFile in @(Get-ChildItem -LiteralPath (Join-Path $ordering 'workers') -File | Where-Object {
        $_.Name -eq 'Dockerfile' -or $_.Extension -eq '.py' -or $_.Name -like 'requirements*.txt'
    })) {
        Copy-Item -LiteralPath $workerFile.FullName -Destination $orderingStageWorkers -Force
    }
    if (-not (Test-Path (Join-Path $orderingStageWorkers 'Dockerfile'))) { throw 'ordering/workers/Dockerfile is missing.' }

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
    $webViewBootstrapper = Join-Path $build 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
    Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $webViewBootstrapper
    $webViewSignature = Get-AuthenticodeSignature -FilePath $webViewBootstrapper
    if ($webViewSignature.Status -ne 'Valid' -or $webViewSignature.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation') {
        throw "Microsoft WebView2 bootstrapper signature verification failed (status: $($webViewSignature.Status), signer: $($webViewSignature.SignerCertificate.Subject))."
    }

    Push-Location $repo
    try {
        go build -trimpath -ldflags "-s -w -X main.version=$Version" -o (Join-Path $build 'lile.exe') ./cmd/lile
        if ($LASTEXITCODE -ne 0) { throw "go build CLI failed with exit code $LASTEXITCODE." }
        go build -trimpath -ldflags '-s -w' -o (Join-Path $orderingStageWorkers 'lile-worker.exe') ./ordering/workers/runner
        if ($LASTEXITCODE -ne 0) { throw "go build ordering worker failed with exit code $LASTEXITCODE." }
        $launcherSource = Join-Path $build 'launcher-src'
        New-Item -ItemType Directory -Force -Path $launcherSource | Out-Null
        Copy-Item (Join-Path $PSScriptRoot 'launcher.go') (Join-Path $launcherSource 'launcher.go') -Force
        $resource = Join-Path $launcherSource 'icon_windows_amd64.syso'
        go run github.com/akavel/rsrc@v0.10.2 -ico (Join-Path $PSScriptRoot 'lile.ico') -arch amd64 -o $resource
        if ($LASTEXITCODE -ne 0) { throw "Building the Windows icon resource failed with exit code $LASTEXITCODE." }
        go build -trimpath -ldflags '-s -w -H=windowsgui' -o (Join-Path $build 'lile-launcher.exe') ./build/launcher-src
        if ($LASTEXITCODE -ne 0) { throw "go build launcher failed with exit code $LASTEXITCODE." }
    } finally { Pop-Location }

    & $iscc "/DAppVersion=$Version" "/DRepoRoot=$repo" "/DBuildDir=$build" "/DOutputDir=$out" (Join-Path $PSScriptRoot 'lile.iss')
    if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE." }
    $setup = Join-Path $out 'lile-Setup.exe'
    if (-not (Test-Path $setup)) { throw "ISCC returned success but did not produce $setup." }
    $hash = Get-FileHash -Algorithm SHA256 -LiteralPath $setup
    "$($hash.Hash)  $([IO.Path]::GetFileName($setup))" | Set-Content -Encoding ascii (Join-Path $out 'lile-Setup.exe.sha256')
    Write-Host "Built $setup"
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
