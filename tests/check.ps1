[CmdletBinding()]
param([switch]$Docker,[switch]$Live,[switch]$Desktop,[switch]$SkipWebBuild)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    $setup = Get-Content -LiteralPath (Join-Path $root 'installer/lile.iss') -Raw
    $setupSection = [regex]::Match($setup, '(?ms)^\[Setup\]\s*(.*?)(?=^\[|\z)').Groups[1].Value
    foreach ($setting in @(
        'AppId={{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}',
        'DefaultDirName={localappdata}\Programs\Lite Cowork',
        'UsePreviousAppDir=yes',
        'PrivilegesRequired=lowest'
    )) {
        if ($setupSection -notmatch ('(?m)^' + [regex]::Escape($setting) + '\s*$')) {
            throw "Installer setup contract is missing: $setting"
        }
    }
    & pwsh -NoProfile -File (Join-Path $root 'tests/branding.ps1')
    if ($LASTEXITCODE -ne 0) { throw "The branding and staging contract check failed with exit code $LASTEXITCODE." }
    if (-not $SkipWebBuild) {
        Push-Location web
        try {
            npm ci
            npm run build
        } finally { Pop-Location }
    }
    node web/test-word.mjs
    node web/test-report.mjs
    node web/test-report-inputs.mjs
    node web/test-css-standard.mjs
    go test -count=1 -timeout=3m ./...
    go vet ./...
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
            python -B tests/file_first.py --exe build/lile-test.exe --output-dir build/file-first
            python -B tests/credential_ui.py --exe build/lile-test.exe --output-dir build/credential-ui
            python -B tests/settings_ui.py --exe build/lile-test.exe --output-dir build/settings-ui
            python -B tests/suggest_ui.py --exe build/lile-test.exe --output-dir build/suggest-ui
            python -B tests/repeat_ui.py --exe build/lile-test.exe --output-dir build/repeat-ui
        }
        if ($Live) { python -B tests/live.py --exe build/lile-test.exe --live }
    }
} finally { Pop-Location }
