[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $OutputDir
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not [IO.Path]::IsPathRooted($OutputDir)) { throw '-OutputDir must be an absolute path.' }
$output = [IO.Path]::GetFullPath($OutputDir)
New-Item -ItemType Directory -Force -Path $output | Out-Null
$distMutex = [System.Threading.Mutex]::new($false, 'Local\LiteCoworkWebDistBuild')
if (-not $distMutex.WaitOne(0)) { throw 'Another build or check is using web/dist. Wait for it to finish before starting this one.' }

function Invoke-Native {
    param([Parameter(Mandatory)][string] $Exe, [Parameter(ValueFromRemainingArguments)][string[]] $NativeArgs)
    & $Exe @NativeArgs
    if ($LASTEXITCODE -ne 0) { throw "Native command '$Exe' failed with exit code $LASTEXITCODE." }
}

Push-Location $root
try {
    Push-Location web
    try {
        Invoke-Native 'npm' 'ci'
        Invoke-Native 'npm' 'run' 'build'
    } finally { Pop-Location }
    Invoke-Native 'pwsh' '-NoProfile' '-File' (Join-Path $root 'tests/verify_web_dist.ps1') '-DistDir' (Join-Path $root 'web/dist')

    $exe = Join-Path $output 'Lite-Cowork.exe'
    Invoke-Native 'go' 'build' '-trimpath' '-o' $exe './cmd/lile'
    Invoke-Native 'pwsh' '-NoProfile' '-File' (Join-Path $root 'installer/browser/build.ps1') '-OutputDir' (Join-Path $output 'browser')

    $webIndex = Get-FileHash (Join-Path $root 'web/dist/index.html') -Algorithm SHA256
    $exeHash = Get-FileHash $exe -Algorithm SHA256
    $browserHash = Get-FileHash (Join-Path $output 'browser/lile-browser.exe') -Algorithm SHA256
    $commit = (& git rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'git rev-parse HEAD failed.' }
    $manifest = [ordered]@{
        commit = $commit
        web_index_sha256 = $webIndex.Hash
        executable = $exe
        executable_sha256 = $exeHash.Hash
        browser_host = (Join-Path $output 'browser/lile-browser.exe')
        browser_host_sha256 = $browserHash.Hash
    }
    $manifest | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $output 'build-manifest.json') -Encoding utf8
    Write-Output "Built candidate $exe"
    Write-Output "Source $commit"
    Write-Output "Web index SHA256 $($webIndex.Hash)"
    Write-Output "App SHA256 $($exeHash.Hash)"
    Write-Output "Browser SHA256 $($browserHash.Hash)"
} finally {
    Pop-Location
    $distMutex.ReleaseMutex()
    $distMutex.Dispose()
}
