[CmdletBinding()]
param(
    [ValidateSet('news','counter','ecommerce')][string[]] $Apps = @('news','counter','ecommerce'),
    [string] $PublisherKeyPath = (Join-Path $env:LOCALAPPDATA 'lile-publisher\private.key')
)
$ErrorActionPreference = 'Stop'
$key = (Resolve-Path -LiteralPath $PublisherKeyPath).Path
Push-Location (Join-Path $PSScriptRoot '..')
try {
    New-Item -ItemType Directory -Force -Path 'installer/dist' | Out-Null
    foreach ($id in $Apps) {
        $name = @{ news = 'News'; counter = 'Counter'; ecommerce = 'Ecommerce' }[$id]
        $out = "installer/dist/$name.lileapp"
        if (Test-Path -LiteralPath "miniapps/$id/tsconfig.json") {
            node web/node_modules/typescript/bin/tsc --noEmit -p "miniapps/$id"
            if ($LASTEXITCODE) { throw "Type check failed for $id" }
        }
        node "miniapps/$id/build.mjs"
        if ($LASTEXITCODE) { throw "Could not build $id" }
        go run ./cmd/lile-pack -key $key -root "build/$id" -manifest "miniapps/$id/manifest.json" -out $out
        if ($LASTEXITCODE) { throw "Could not package $id" }
        $hash = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash
        "$hash  $name.lileapp" | Set-Content -Encoding ascii "$out.sha256"
        Write-Output "Built $out SHA256 $hash"
    }
} finally { Pop-Location }
