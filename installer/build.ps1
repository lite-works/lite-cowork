[CmdletBinding()]
param(
    [string] $Version = '0.1.0',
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

    # Build the frontend before compiling Go so go:embed receives the final bundle.
    $web = Join-Path $repo 'web'
    $webDist = Join-Path $web 'dist'
    if ($UseExistingWebDist) {
        if (-not (Test-Path (Join-Path $webDist 'index.html'))) { throw '-UseExistingWebDist was requested, but web/dist/index.html is missing.' }
        Write-Host "Using existing frontend bundle at $webDist"
    } else {
        if (-not (Test-Path (Join-Path $web 'package-lock.json'))) { throw 'web/package-lock.json is missing; cannot perform reproducible npm ci.' }
        Push-Location $web
        try {
            npm ci
            if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE." }
            npm run build
            if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE." }
        } finally { Pop-Location }
    }

    New-Item -ItemType Directory -Force -Path $build,$out | Out-Null
    Push-Location $repo
    try {
        go build -trimpath -o (Join-Path $build 'lile.exe') ./cmd/lile
        if ($LASTEXITCODE -ne 0) { throw "go build CLI failed with exit code $LASTEXITCODE." }
        $launcherSource = Join-Path $build 'launcher-src'
        New-Item -ItemType Directory -Force -Path $launcherSource | Out-Null
        Copy-Item (Join-Path $PSScriptRoot 'launcher.go') (Join-Path $launcherSource 'launcher.go') -Force
        $resource = Join-Path $launcherSource 'icon_windows_amd64.syso'
        go run github.com/akavel/rsrc@v0.10.2 -ico (Join-Path $PSScriptRoot 'lile.ico') -arch amd64 -o $resource
        if ($LASTEXITCODE -ne 0) { throw "Building the Windows icon resource failed with exit code $LASTEXITCODE." }
        go build -trimpath -ldflags '-H=windowsgui' -o (Join-Path $build 'lile-launcher.exe') ./build/launcher-src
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
