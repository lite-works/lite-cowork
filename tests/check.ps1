[CmdletBinding()]
param(
    [switch]$Docker,
    [switch]$Live,
    [switch]$Desktop,
    [switch]$SkipWebBuild,
    # SelfTestNativeFailure runs one native command that fails on purpose. The
    # script has to stop on it and to report a failing exit code. The
    # regression test of the script uses this seam.
    [switch]$SelfTestNativeFailure
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot

# Invoke-Native runs a native command and stops the script when the command
# fails. The exit code is checked here and not only through a preference
# variable, because Windows PowerShell does not turn a failing native command
# into an error on its own.
function Invoke-Native {
    $executable = $args[0]
    $arguments = @()
    if ($args.Count -gt 1) {
        $arguments = $args[1..($args.Count - 1)]
    }
    & $executable @arguments
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        throw "The native command '$executable' failed with exit code $code."
    }
}

try {
    Push-Location $root
    try {
        if ($SelfTestNativeFailure) {
            Invoke-Native 'cmd.exe' '/c' 'exit 3'
            throw 'the self test did not stop on the failing native command'
        }
        if (-not $SkipWebBuild) {
            Push-Location web
            try {
                Invoke-Native 'npm' 'ci'
                Invoke-Native 'npm' 'run' 'build'
            } finally { Pop-Location }
        }
        Invoke-Native 'node' 'web/test-word.mjs'
        Invoke-Native 'node' 'web/test-office-safety.mjs'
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
    } finally { Pop-Location }
    exit 0
} catch {
    [Console]::Error.WriteLine(('check failed: ' + $_.Exception.Message))
    exit 1
}
