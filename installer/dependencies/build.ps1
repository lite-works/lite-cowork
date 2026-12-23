[CmdletBinding()]
param([string]$CompilerRoot = '')
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$repo=(Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$build=Join-Path $repo 'build\dependency-installer'; $payload=Join-Path $build 'payload'
$work=Join-Path ([IO.Path]::GetTempPath()) ('lc-dep-build-'+[guid]::NewGuid().ToString('N'))
$nodeVersion='26.15.1'; $nodeHash='D2547F11D5F9B9D227C73AE32CE7C47EA9ACFDF1FE77421268909C5E0C37DE1E'
$windowsVersion='0.9.1'; $chromeVersion='1.17.0'; $pyinstallerVersion='6.22.3'
$runtime=Join-Path $repo 'build\dependency-installer-input\MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
function Verify-Microsoft([string]$Path){$s=Get-AuthenticodeSignature -LiteralPath $Path; if($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,'){throw 'Microsoft Authenticode verification failed.'}}
try {
 New-Item -ItemType Directory -Force -Path $build,$work | Out-Null
 if(Test-Path $payload){Remove-Item -LiteralPath $payload -Recurse -Force}; New-Item -ItemType Directory -Force -Path $payload | Out-Null
 if(-not (Test-Path $runtime -PathType Leaf)){throw "Missing verified WebView2 x64 input: $runtime"}; Verify-Microsoft $runtime
 if((Get-Item $runtime).Length -lt 100MB){throw 'WebView2 standalone input is unexpectedly small.'}
 Copy-Item $runtime (Join-Path $payload 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe')
 $nodeZip=Join-Path $work "node-v$nodeVersion-win-x64.zip"
 Invoke-WebRequest "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-win-x64.zip" -OutFile $nodeZip
 if((Get-FileHash $nodeZip -Algorithm SHA256).Hash -ne $nodeHash){throw 'Node official archive SHA-256 mismatch.'}
 Expand-Archive $nodeZip (Join-Path $work 'node')
 Copy-Item (Join-Path $work "node\node-v$nodeVersion-win-x64\node.exe") (Join-Path $payload 'node.exe')
 Copy-Item (Join-Path $work "node\node-v$nodeVersion-win-x64\LICENSE") (Join-Path $payload 'NODE-LICENSE.txt')
 $npm=Invoke-RestMethod "https://registry.npmjs.org/chrome-devtools-mcp/$chromeVersion"
 if($npm.name -ne 'chrome-devtools-mcp' -or $npm.version -ne $chromeVersion -or $npm.license -ne 'BSD-3-Clause'){throw 'Chrome MCP package identity check failed.'}
 $tgz=Join-Path $work 'chrome-mcp.tgz'; Invoke-WebRequest $npm.dist.tarball -OutFile $tgz
 $actual=[Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes($tgz)))
 if(('sha512-'+$actual) -ne $npm.dist.integrity){throw 'Chrome MCP npm integrity check failed.'}
 $chrome=Join-Path $payload 'chrome-devtools\node_modules\chrome-devtools-mcp'; New-Item -ItemType Directory -Force -Path $chrome | Out-Null
 tar -xzf $tgz -C $chrome --strip-components=1
 $python=(Get-Command python.exe -ErrorAction Stop).Source; $venv=Join-Path $work 'venv'; & $python -m venv $venv
 if($LASTEXITCODE){throw 'Python build environment creation failed.'}; $py=Join-Path $venv 'Scripts\python.exe'
 $pyVersion=(& $py --version 2>&1 | Out-String).Trim(); if($pyVersion -notmatch '^Python 3\.14\.') {throw "Python 3.14 is required; got $pyVersion"}
 & $py -m pip install --disable-pip-version-check "windows-mcp==$windowsVersion" "pyinstaller==$pyinstallerVersion"
 if($LASTEXITCODE){throw 'Pinned Python build dependencies could not be installed.'}
 $module=Join-Path $venv 'Lib\site-packages\windows_mcp\__main__.py'
 & $py -m PyInstaller --clean --noconfirm --onefile --name windows-mcp --collect-all windows_mcp --distpath (Join-Path $work 'dist') --workpath (Join-Path $work 'pyinstaller-work') --specpath $work $module
 if($LASTEXITCODE){throw 'PyInstaller build failed.'}; Copy-Item (Join-Path $work 'dist\windows-mcp.exe') (Join-Path $payload 'windows-mcp.exe')
 & $py -m pip freeze | Set-Content -LiteralPath (Join-Path $payload 'python-dependency-versions.txt') -Encoding utf8
 if($LASTEXITCODE){throw 'Python dependency inventory failed.'}
$env:LC_DEP_PAYLOAD=$payload
$env:LC_DEP_VENV=$venv
& $py (Join-Path $PSScriptRoot 'write-notices.py')
if($LASTEXITCODE){throw 'Notice generation failed.'}
$wheel=(Invoke-RestMethod "https://pypi.org/pypi/windows-mcp/$windowsVersion/json").urls | Where-Object filename -like '*.whl' | Select-Object -Last 1
$runtimeHash=(Get-FileHash $runtime -Algorithm SHA256).Hash
@"
Lite Cowork dependency package 1.0.0
Windows MCP: $windowsVersion (MIT; wheel SHA256 $($wheel.digests.sha256))
Chrome DevTools MCP: $chromeVersion (BSD-3-Clause; npm SRI $($npm.dist.integrity))
Node.js: v$nodeVersion LTS (win-x64 archive SHA256 $nodeHash)
PyInstaller: $pyinstallerVersion (build-time; GPLv2 with bootloader exception)
WebView2 standalone: Microsoft-signed x64 Evergreen installer; SHA256 $runtimeHash
"@ | Set-Content -LiteralPath (Join-Path $payload 'VERSIONS.txt') -Encoding utf8
Push-Location $repo
try { go build -trimpath -o (Join-Path $payload 'lite-dependency-check.exe') ./cmd/lile-dependency-check; if($LASTEXITCODE){throw 'Building dependency checker failed.'} } finally { Pop-Location }
if(-not $CompilerRoot){throw 'Pass -CompilerRoot pointing to an isolated Inno Setup 7.1.1 compiler directory.'}
$iscc=Join-Path $CompilerRoot 'ISCC.exe'
if(-not (Test-Path $iscc)){throw "ISCC missing under $CompilerRoot"}
$out=Join-Path $build 'dist'
if(Test-Path $out){Remove-Item -LiteralPath $out -Recurse -Force}
New-Item -ItemType Directory -Force -Path $out | Out-Null
& $iscc "/DAppVersion=1.0.0" "/DPayloadDir=$payload" "/DOutputDir=$out" (Join-Path $PSScriptRoot 'dependencies.iss')
if($LASTEXITCODE){throw "Inno Setup compilation failed ($LASTEXITCODE)."}
$exe=Join-Path $out 'Lite-Cowork-Dependencies-Setup.exe'
$hash=(Get-FileHash $exe -Algorithm SHA256).Hash
"$hash  Lite-Cowork-Dependencies-Setup.exe" | Set-Content (Join-Path $out 'Lite-Cowork-Dependencies-Setup.exe.sha256') -Encoding ascii
Write-Output "Built $exe SHA256 $hash"
} finally {
Remove-Item Env:LC_DEP_PAYLOAD -ErrorAction SilentlyContinue
Remove-Item Env:LC_DEP_VENV -ErrorAction SilentlyContinue
if(Test-Path $work){Remove-Item -LiteralPath $work -Recurse -Force}
}
