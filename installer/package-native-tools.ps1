[CmdletBinding()]
param([Parameter(Mandatory)][string] $OutputDirectory)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$buildRoot = [IO.Path]::GetFullPath((Join-Path $repo 'build'))
$output = [IO.Path]::GetFullPath($OutputDirectory)
if (-not $output.StartsWith($buildRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Native tool output must stay under the repository build directory: $output"
}
$node = Get-Command node.exe -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source
$npm = Get-Command npm.cmd -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source
$python = Get-Command python.exe -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source
$parent = Split-Path -Parent $buildRoot
$stage = Join-Path $parent ('.native-tools-stage-' + [guid]::NewGuid().ToString('N'))
$venv = Join-Path $stage 'python-env'
$chrome = Join-Path $stage 'chrome-devtools'
$pythonBuild = Join-Path $stage 'python-build'

function Remove-NativeTree([string] $Path) {
    if (Test-Path -LiteralPath $Path) {
        & $node -e "require('fs').rmSync(process.argv[1], {recursive:true, force:true, maxRetries:8, retryDelay:250})" $Path
        if ($LASTEXITCODE -ne 0) { throw "Could not remove native tools directory: $Path" }
    }
}

try {
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    Copy-Item -LiteralPath $node -Destination (Join-Path $stage 'node.exe')
    & $python -m venv $venv
    if ($LASTEXITCODE -ne 0) { throw 'Creating the pinned Windows MCP build environment failed.' }
    $pythonInVenv = Join-Path $venv 'Scripts\python.exe'
    & $pythonInVenv -m pip install --disable-pip-version-check 'windows-mcp==0.9.1' 'pyinstaller==6.18.0'
    if ($LASTEXITCODE -ne 0) { throw 'Installing windows-mcp==0.9.1 failed.' }
    $module = Join-Path $venv 'Lib\site-packages\windows_mcp\__main__.py'
    if (-not (Test-Path -LiteralPath $module -PathType Leaf)) { throw 'Pinned Windows MCP entry module is missing.' }
    $pyinstallerDist = Join-Path $pythonBuild 'dist'
    & $pythonInVenv -m PyInstaller --clean --noconfirm --onefile --name windows-mcp --collect-all windows_mcp --distpath $pyinstallerDist --workpath (Join-Path $pythonBuild 'work') --specpath (Join-Path $pythonBuild 'spec') $module
    if ($LASTEXITCODE -ne 0) { throw 'Building the self-contained Windows MCP executable failed.' }
    $windowsMcp = Join-Path $pyinstallerDist 'windows-mcp.exe'
    if (-not (Test-Path -LiteralPath $windowsMcp -PathType Leaf)) { throw 'Self-contained Windows MCP executable is missing.' }
    Copy-Item -LiteralPath $windowsMcp -Destination (Join-Path $stage 'windows-mcp.exe')
    New-Item -ItemType Directory -Force -Path $chrome | Out-Null
    & $npm install --prefix $chrome --omit=dev --no-audit --no-fund --save-exact 'chrome-devtools-mcp@1.17.0'
    if ($LASTEXITCODE -ne 0) { throw 'Installing chrome-devtools-mcp@1.17.0 failed.' }
    $package = Join-Path $chrome 'node_modules\chrome-devtools-mcp\package.json'
    $metadata = Get-Content -LiteralPath $package -Raw | ConvertFrom-Json
    if ($metadata.name -ne 'chrome-devtools-mcp' -or $metadata.version -ne '1.17.0' -or -not $metadata.bin.'chrome-devtools-mcp') {
        throw 'Installed Chrome DevTools MCP package identity, version, or bin entry did not match the pin.'
    }
    $entry = [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $package) $metadata.bin.'chrome-devtools-mcp'))
    $packageRoot = [IO.Path]::GetFullPath((Split-Path -Parent $package))
    if (-not $entry.StartsWith($packageRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $entry -PathType Leaf)) {
        throw 'Chrome DevTools MCP bin entry is missing or escapes its package directory.'
    }
    Remove-Item -LiteralPath $venv -Recurse -Force
    Remove-Item -LiteralPath $pythonBuild -Recurse -Force
    Remove-NativeTree $output
    Move-Item -LiteralPath $stage -Destination $output
    Write-Host "Packaged pinned native tools at $output"
} finally {
    Remove-NativeTree $stage
}
