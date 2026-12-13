# Windows verification

Use PowerShell 7.4+, Go 1.26.3, Node.js 22.12+ and Python 3.10+ on Windows x64. Install Docker Desktop with its Linux engine for agent execution. Run these checks on a local machine.

```powershell
py -m pip install -r admin/requirements.txt
py -m pip install playwright python-docx python-pptx reportlab pypdf pillow
pwsh -NoProfile -File tests/check.ps1 -Docker -Desktop
```

The default check installs frontend dependencies from the lockfile, builds the platform and Ordering frontend assets, runs Go tests and vet, checks the administrator utility and validates the relay. The desktop test uses a temporary local profile, synthetic documents and an available Edge, Chrome or Playwright Chromium installation. It writes its report and screenshots under `build/desktop-qa`. With Microsoft Edge installed, run `python -B tests/credential_ui.py --exe build/lile.exe` on the installer build to check that plaintext is refused, an incorrect password leaves the cache empty, and only the protected key is persisted. It uses a synthetic key. The optional Docker check uses a test command shim to verify the real sandbox, dependency mirrors, network boundary and output retrieval. It makes no model calls.

## Installed mini app and Ordering checks

Build the host installer and signed `Ordering.lileapp` package first. Use a Windows account with no registered Lile installation. Installer checks use isolated directories and synthetic files. The Ordering UI workflow imports a real protected credential cache into a temporary profile to verify the configured AI connection; it can incur charges. Keep the profile outside the checkout and do not run the Ordering test without an authorized credential profile. Set `$env:LILE_TEST_PROFILE` to the authorized profile directory containing `openrouter.dpapi` before running the UI check.

```powershell
$setup = 'installer/dist/lile-Setup.exe'
$package = 'installer/dist/Ordering.lileapp'
$session = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString('N')))
./tests/installed-beta.ps1 -SetupPath $setup -SessionDir $session.FullName
try {
    $exe = Join-Path $session.FullName 'install/lile.exe'
    py -B tests/beta_ui.py --exe $exe --package $package --profile $env:LILE_TEST_PROFILE --output-dir build/beta-ui
    if ($LASTEXITCODE) { throw 'Installed Ordering workflow failed' }
} finally {
    ./tests/installed-beta.ps1 -SessionDir $session.FullName -Cleanup
}
```

The UI check installs Ordering through the Mini Apps interface, verifies the preset, imports synthetic sample reports, reviews SKU `100101`, exports and independently opens the DOCX, edits and reopens the report, then removes and reinstalls Ordering to verify the saved data remains. It writes `beta-ui-result.json` and logs under the output directory. Analysis consent stays off. The preset verification may make model calls and incur charges.

For a host upgrade test, pass the earlier setup to `installed-beta.ps1 -UpgradeFrom <earlier-setup>` while installing the current setup. `smoke.ps1` also accepts `-UpgradeSetupPath <newer-setup>`. These check host data retention; installed Ordering data is under the separate per-user data directory and should remain available when the signed app is reinstalled after a host upgrade from 0.2.0. Use only trusted installers and signed mini app packages.

The smoke check refuses to run while another per-user Lile installation is registered. It uses a temporary program directory, Start Menu group, free loopback port, and isolated temporary data directory. It checks installed host files, shared runtime, browser files, CLI readiness, graceful stop, refusal behavior, and host data preservation across install, upgrade, and uninstall. It uses no real credentials and does not use the default port. A passing result starts with `PASS:`. This check does not test Ordering's paid UI flow.

### Mini app and language checks

With the signed examples in `installer/dist`, run `python -B tests/miniapps_ui.py --exe $exe` on the installed platform. It uses a fresh profile and no credentials. It checks the empty library, language defaults, live switching, the signed Counter app, rejection of a corrupt update and retained data on reinstall.

To test navigation and News Editor, run these commands before uninstalling the test host. The fixture test uses synthetic feeds and simulated AI replies. It checks the real document export and captures the clipboard argument without changing the system clipboard.

```powershell
node web/node_modules/typescript/bin/tsc -p miniapps/news
node tests/build-probe.mjs "$env:LOCALAPPDATA/lile-publisher/private.key"
python -B tests/miniapps_ui.py --exe $exe --probes
python -B tests/news_ui.py --exe $exe
node web/test-word.mjs
```

For Ecommerce, sign Ecommerce and News with the matching publisher key. Run both tests against the built or installed host.

```powershell
python -B tests/ecommerce_ui.py --exe $exe
python -B tests/ecommerce_install.py --exe $exe
```

The workflow uses the bundled synthetic sample and checks the product facts, language controls, local checks, claim evidence selection, approval invalidation after edits, gated copy and Word report actions, local persistence, and retention after reinstall. The UI test intercepts AI responses and clipboard writes and parses the saved file with `python-docx`. The install test verifies isolation from News with distinct values, rejects a tampered package and restarts the host. Neither requires service credentials.

For an opt-in network check, run `python -B tests/news_sources.py --exe $exe`. It requests 23 public indexes and up to one article detail per host, reports counts and checks offline search after reopening. Some publishers may block requests or have no current stories. No article is sent to an AI service in this check.

For the optional upgrade check, use a fresh session and a disposable profile with a Windows-protected test credential. This makes preset verification calls on both versions. Set `$previous` to the trusted 0.2.1 installer and `$previousApp` to its signed Ordering package. For a 0.2.0 baseline omit the `--previous-package` option. Keep the test directory private as it contains local session data.

```powershell
$root = Join-Path $env:TEMP ("lile-upgrade-" + [guid]::NewGuid().ToString("N"))
$session = New-Item -ItemType Directory -Path "$root-install"
try {
    ./tests/installed-beta.ps1 -SetupPath installer/dist/lile-Setup.exe -SessionDir $session.FullName -UpgradeFrom $previous -BeforeUpgrade {
        param($old)
        python -B tests/language_upgrade.py --exe $old --profile $env:LILE_TEST_PROFILE --root $root --seed --previous-package $previousApp
    }
    if ($LASTEXITCODE) { throw "Upgrade installation failed" }
    python -B tests/language_upgrade.py --exe (Join-Path $session.FullName "install/lile.exe") --profile $env:LILE_TEST_PROFILE --root $root
    if ($LASTEXITCODE) { throw "Upgrade profile check failed" }
} finally {
    Remove-Item -LiteralPath (Join-Path $root "data/openrouter.dpapi") -ErrorAction SilentlyContinue
    ./tests/installed-beta.ps1 -SessionDir $session.FullName -Cleanup
}
```

## Paid acceptance

```powershell
python -B tests/live.py --live --exe build/lile.exe
```

This opt-in check requires a locally provisioned account with the configured AI service. The account pays for two real tasks. It copies the current Windows user's protected credential into a temporary test profile, runs the real Claude Code and Codex executables on separate copies of the CSV, checks the script verification marker and reads the staged report through the CLI. It checks both IDs, the total, unchanged input, exact applied bytes and repeated apply. Temporary directories are deleted on normal exit.

## Limits

Task-level network access uses Docker `--network none` with a local relay for model requests and npm/PyPI package downloads. Workspaces exclude selected secret and configuration filenames, dependencies, build folders, links and files outside the selected folder. Review the folder before sharing it. Plaintext credentials inside ordinary files are not automatically detected. Relevant content may reach the configured AI service. Imported scripts and package install hooks execute inside the task, and access to allowed services still has privacy and cost implications. Use trusted skills and set a spending limit.

Each task has a 15-minute timeout and up to 24 model requests. The Linux container is limited to two CPUs, 2 GiB of memory and 160 processes. Inputs are limited to 20,000 eligible files, 64 MiB per file and 256 MiB total. Snapshot copies and event history are stored locally. Disposable containers share Docker Desktop's storage budget. Monitor available disk space, especially when using large workspaces. This release supports Linux-compatible scripts and package installs, with no host command execution by agents.
