[CmdletBinding()]
param([switch]$Docker,[switch]$Live,[switch]$Desktop,[switch]$SkipWebBuild)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    if (-not $SkipWebBuild) {
        Push-Location web
        try {
            npm ci
            npm run build
        } finally { Pop-Location }
        Push-Location ordering
        try {
            npm ci
            npm run build
        } finally { Pop-Location }
    }
    node web/node_modules/typescript/bin/tsc -p miniapps/news
    node miniapps/news/build.mjs
    node web/node_modules/typescript/bin/tsc -p miniapps/ecommerce
    node miniapps/ecommerce/build.mjs
    node miniapps/ecommerce/test.mjs
    node web/test-word.mjs
    go test -count=1 -timeout=3m ./...
    go vet ./...
    python -B -m unittest discover -s admin -p "test_*.py"
    node --check runtime/relay.cjs
    git diff --check
    git diff --cached --check
    if ($Docker) {
        docker --context desktop-linux build -t lile-runner:r3 ./runtime
        $prev = $env:LILE_DOCKER_TEST
        try {
            $env:LILE_DOCKER_TEST = '1'
            go test -timeout=3m -count=1 -v ./internal/sandbox -run '^TestDockerRuntimeIntegration$'
        } finally { $env:LILE_DOCKER_TEST = $prev }
    }
    if ($Live -or $Desktop) {
        go build -trimpath -o build/lile-test.exe ./cmd/lile
        if ($Desktop) {
            python -B tests/desktop.py --exe build/lile-test.exe --output-dir build/desktop-qa
            python -B tests/sales_ui.py --exe build/lile-test.exe --output-dir build/sales-ui
        }
        if ($Live) { python -B tests/live.py --exe build/lile-test.exe --live }
    }
} finally { Pop-Location }
