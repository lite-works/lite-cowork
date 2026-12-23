$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$verify = Join-Path $PSScriptRoot 'verify_web_dist.ps1'
$temp = Join-Path ([IO.Path]::GetTempPath()) ('lile-web-dist-check-' + [guid]::NewGuid().ToString('N'))
try {
    $dist = Join-Path $temp 'dist'
    New-Item -ItemType Directory -Force -Path (Join-Path $dist 'assets') | Out-Null
    Set-Content -LiteralPath (Join-Path $dist 'index.html') -Encoding utf8 -Value '<!doctype html><html><head><script type="module" src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"></div></body></html>'
    Set-Content -LiteralPath (Join-Path $dist 'assets/app.js') -Encoding utf8 -Value '/* fixture */'
    Set-Content -LiteralPath (Join-Path $dist 'assets/app.css') -Encoding utf8 -Value '/* fixture */'
    & pwsh -NoProfile -File $verify -DistDir $dist *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Valid web build fixture was rejected.' }

    Remove-Item -LiteralPath (Join-Path $dist 'assets/app.js') -Force
    & pwsh -NoProfile -File $verify -DistDir $dist *> $null
    if ($LASTEXITCODE -eq 0) { throw 'Missing entry script was accepted.' }
    Write-Output 'PASS: valid web entry is accepted and missing referenced assets block the build.'
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
