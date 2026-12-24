[CmdletBinding()]
param([switch]$Docker,[switch]$Live,[switch]$Desktop,[switch]$Headless,[switch]$SkipWebBuild,[switch]$SelfTestNativeFailure)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

function Invoke-Native {
    param([Parameter(Mandatory)][string]$Exe,[Parameter(ValueFromRemainingArguments)][string[]]$NativeArgs)
    & $Exe @NativeArgs
    $code = $LASTEXITCODE
    if ($code -ne 0) { throw "Native command '$Exe' failed with exit code $code." }
}

if ($SelfTestNativeFailure) { Invoke-Native 'cmd.exe' '/c' 'exit 3' }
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
    Invoke-Native 'pwsh' '-NoProfile' '-File' (Join-Path $root 'tests/branding.ps1')
    Invoke-Native 'pwsh' '-NoProfile' '-File' (Join-Path $root 'tests/verify_web_dist_test.ps1')
    if (-not $SkipWebBuild) {
        $webDistMutex = [System.Threading.Mutex]::new($false, 'Local\LiteCoworkWebDistBuild')
        if (-not $webDistMutex.WaitOne(0)) {
            $webDistMutex.Dispose()
            throw 'Another build or check is using web/dist. Wait for it to finish before starting this one.'
        }
        try {
            Push-Location web
            try {
                Invoke-Native 'npm' 'ci'
                Invoke-Native 'npm' 'run' 'build'
            } finally { Pop-Location }
            Invoke-Native 'pwsh' '-NoProfile' '-File' (Join-Path $root 'tests/verify_web_dist.ps1') '-DistDir' (Join-Path $root 'web/dist')
        } finally {
            $webDistMutex.ReleaseMutex()
            $webDistMutex.Dispose()
        }
    }
    if ($Headless) {
        Invoke-Native 'python' '-B' 'tests/missing_source_recovery.py' '--output-dir' 'build/missing-source-recovery-headless'
    }
    Invoke-Native 'node' 'web/test-word.mjs'
    Invoke-Native 'npm' '--prefix' 'web' 'run' 'test:provider-config'
    Invoke-Native 'node' '--experimental-strip-types' 'web/test-missing-source-recovery.mjs'
    Invoke-Native 'node' 'web/test-report.mjs'
    Invoke-Native 'node' 'web/test-report-inputs.mjs'
    Invoke-Native 'node' 'web/test-pdf-cmaps.mjs'
    Invoke-Native 'node' 'web/test-css-standard.mjs'
    Invoke-Native 'go' 'test' '-count=1' '-timeout=3m' './...'
    Invoke-Native 'go' 'vet' './...'
    Invoke-Native 'node' '--check' 'runtime/relay.cjs'
    Invoke-Native 'git' 'diff' '--check'
    Invoke-Native 'git' 'diff' '--cached' '--check'
    if ($Docker) {
        Invoke-Native 'docker' '--context' 'desktop-linux' 'build' '-t' 'lile-runner:r3' './runtime'
        $prev = $env:LILE_DOCKER_TEST
        try {
            $env:LILE_DOCKER_TEST = '1'
            Invoke-Native 'go' 'test' '-timeout=3m' '-count=1' '-v' './internal/sandbox' '-run' '^TestDockerRuntimeIntegration$'
        } finally { $env:LILE_DOCKER_TEST = $prev }
    }
    if ($Live -or $Desktop) {
        Invoke-Native 'go' 'build' '-trimpath' '-o' 'build/lile-test.exe' './cmd/lile'
        if ($Desktop) {
            Invoke-Native 'python' '-B' 'tests/desktop.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/desktop-qa'
            Invoke-Native 'python' '-B' 'tests/file_first.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/file-first'
            Invoke-Native 'python' '-B' 'tests/access_ui.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/access-ui'
            Invoke-Native 'python' '-B' 'tests/editing.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/editing'
            Invoke-Native 'python' '-B' 'tests/pdf_editing.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/pdf-editing'
            Invoke-Native 'python' '-B' 'tests/text_editing.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/text-editing'
            Invoke-Native 'python' '-B' 'tests/credential_ui.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/credential-ui'
            Invoke-Native 'python' '-B' 'tests/settings_ui.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/settings-ui'
            Invoke-Native 'python' '-B' 'tests/office_roundtrip.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/office-roundtrip'
            Invoke-Native 'python' '-B' 'tests/suggest_ui.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/suggest-ui'
            Invoke-Native 'python' '-B' 'tests/repeat_ui.py' '--exe' 'build/lile-test.exe' '--output-dir' 'build/repeat-ui'
            Invoke-Native 'python' '-B' 'tests/billing_ui.py' '--web-dir' 'web/dist' '--output-dir' 'build/billing-ui'
        }
        if ($Live) { Invoke-Native 'python' '-B' 'tests/live.py' '--exe' 'build/lile-test.exe' '--live' }
    }
} finally {
    Pop-Location
}
