[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $OutputDir
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$version = '1.0.4370.26'
$packageUrl = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
$packageSha512 = 'EB2FAF9A00433FFD5879266242DF494528F7C397DF7622FFBAEFD2C08437852832BEA727446BA784EBF01861B958EAC3A75E741BA30FF098D11BC02D5B9159E7'
$compiler = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$deps = Join-Path $repo 'build\browser-deps'
$download = Join-Path $deps "microsoft.web.webview2.$version.nupkg"
$expanded = Join-Path $deps "microsoft.web.webview2.$version"

if (-not [IO.Path]::IsPathRooted($OutputDir)) {
    throw '-OutputDir must be an absolute path.'
}
$output = [IO.Path]::GetFullPath($OutputDir)
New-Item -ItemType Directory -Force -Path $output | Out-Null
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw "The in-box .NET Framework compiler was not found: $compiler"
}
New-Item -ItemType Directory -Force -Path $deps | Out-Null

if (-not (Test-Path -LiteralPath $download -PathType Leaf)) {
    Invoke-WebRequest -Uri $packageUrl -OutFile $download
}
$actualHash = (Get-FileHash -LiteralPath $download -Algorithm SHA512).Hash
if ($actualHash -ne $packageSha512) {
    Remove-Item -LiteralPath $download -Force
    throw "Microsoft.Web.WebView2 $version SHA512 mismatch: expected $packageSha512, got $actualHash."
}

$core = Join-Path $expanded 'lib\net462\Microsoft.Web.WebView2.Core.dll'
$winforms = Join-Path $expanded 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'
$loader = Join-Path $expanded 'runtimes\win-x64\native\WebView2Loader.dll'
if (-not (Test-Path -LiteralPath $core) -or -not (Test-Path -LiteralPath $winforms) -or -not (Test-Path -LiteralPath $loader)) {
    Expand-Archive -LiteralPath $download -DestinationPath $expanded -Force
}
foreach ($required in @($core, $winforms, $loader)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Pinned WebView2 package is missing $required" }
}

$source = Join-Path $PSScriptRoot 'Browser.cs'
$manifest = Join-Path $PSScriptRoot 'app.manifest'
$exe = Join-Path $output 'lile-browser.exe'
$icon = Join-Path $PSScriptRoot '..\lile.ico'
if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw "Browser DPI manifest is missing: $manifest" }
if (-not (Test-Path -LiteralPath $icon -PathType Leaf)) { throw "Browser icon is missing: $icon" }
& $compiler /nologo /target:winexe /platform:x64 "/win32icon:$icon" "/win32manifest:$manifest" "/resource:$icon,LileBrowser.lile.ico" "/out:$exe" "/reference:$core" "/reference:$winforms" $source
if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE." }
Copy-Item -LiteralPath $core -Destination $output -Force
Copy-Item -LiteralPath $winforms -Destination $output -Force
Copy-Item -LiteralPath $loader -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $expanded 'LICENSE.txt') -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $expanded 'NOTICE.txt') -Destination $output -Force

$files = @('lile-browser.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'LICENSE.txt', 'NOTICE.txt')
foreach ($name in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $output $name) -PathType Leaf)) { throw "Browser build output is missing $name" }
}
Write-Output "Built WebView2 browser files to $output (Microsoft.Web.WebView2 $version; SHA512 verified)."
