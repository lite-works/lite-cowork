# Windows verification

Use PowerShell 7.4+, Go 1.26.3, Node.js 22.12+ and Python 3.10+ on Windows x64. Install Docker Desktop with its Linux engine for agent execution. Run these checks on a local machine.

```powershell
py -m pip install -r admin/requirements.txt
py -m pip install playwright python-docx python-pptx reportlab pypdf pillow
pwsh -NoProfile -File tests/check.ps1 -Docker -Desktop
```

The default check installs frontend dependencies from the lockfile, builds the platform and Ordering frontend assets, runs Go tests and vet, checks the administrator utility and validates the relay. The desktop test uses a temporary local profile, synthetic documents and an available Edge, Chrome or Playwright Chromium installation. It writes its report and screenshots under `build/desktop-qa`. With Microsoft Edge installed, run `python -B tests/credential_ui.py --exe build/lile.exe` on the installer build to check that plaintext is refused, an incorrect password leaves the cache empty, and only the protected key is persisted. It uses a synthetic key. The optional Docker check uses a test command shim to verify the real sandbox, dependency mirrors, network boundary and output retrieval. It makes no model calls.

## Ordering runtime split

On 2026-12-13 the Windows x64 0.3.1 private build produced these results in isolated per-user installations. Program directory totals sum file lengths including uninstaller metadata, excluding shared WebView2, separately installed apps and user data.

| Artifact or directory | Bytes | MiB |
| --- | ---: | ---: |
| Lite Cowork 0.3.0 setup | 32,269,807 | 30.77 |
| 0.3.0 clean program directory | 120,865,912 | 115.27 |
| Lite Cowork 0.3.1 setup | 11,804,266 | 11.26 |
| 0.3.1 clean program directory | 29,137,137 | 27.79 |
| 0.3.1 program directory upgraded in place | 122,893,673 | 117.20 |
| Optional full Ordering.lileapp | 38,264,839 | 36.49 |
| Full Ordering app directory under miniapps | 101,213,659 | 96.52 |

The setup SHA-256 was `6f8e42a41a79ae36b4c175985eea2b589253ee697cfa0a32052b941289ad1630`. The full signed Ordering package SHA-256 was `8ca15b7c2c88e0d9e77ce05e088d956785bf57628379c5ebab9e48a0da371f4e`. The setup includes a 1,990,869-byte signed compatibility update. It contains no Node binary and does not register Ordering on a fresh host.

The 0.3.0 host imported a synthetic saved workspace into its actual SQLite store. Upgrade ran with no new package supplied. On first start, a known signed 0.3.0 installation received the local compatibility update and used the unchanged host runtime. The fresh install ran Sales before adding Ordering, then used the runtime inside the signed app. Both paths checked the child executable and digest, rejected a corrupted copy, denied AI analysis without verification, calculated a transfer of four cases, exported a reviewed purchase of two cases and reopened the decision. The host PATH contained only System32. The browser test blocked non-loopback and Ordering agent requests. The machine's network adapter stayed enabled. No provider credentials or paid calls were used.

To reproduce, build the current installer and packages. Set `$previous` to a directory containing the original 0.3.0 Lite-Cowork-Setup.exe and its four signed packages with SHA-256 sidecars. Use PowerShell 7.4+ in a Windows account without an existing registered install.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$setup = 'installer/dist/Lite-Cowork-Setup.exe'
foreach ($phase in 'upgrade','fresh') {
    $session = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory $session | Out-Null
    $options = @{}
    if ($phase -eq 'upgrade') {
        $options.UpgradeFrom = "$previous/Lite-Cowork-Setup.exe"
        $options.BeforeUpgrade = {
            param($oldExe)
            python -B tests/brand_upgrade.py seed --session $session --packages $previous
            python -B tests/ordering_offline.py seed --session $session
        }
    }
    & ./tests/installed-beta.ps1 -SetupPath $setup -SessionDir $session @options
    try {
        $exe = "$session/install/lile.exe"
        if ($phase -eq 'fresh') {
            python -B tests/sales_ui.py --exe $exe --output-dir "$session/sales"
        }
        python -B tests/ordering_offline.py $phase --session $session
        if ($phase -eq 'upgrade') {
            python -B tests/brand_upgrade.py verify --session $session --packages installer/dist
        } else {
            python -B tests/ordering_offline_ui.py --exe $exe --output-dir "$session/ui"
        }
    } finally { & ./tests/installed-beta.ps1 -SessionDir $session -Cleanup }
}
```

## Lite Cowork local baseline

Historical measurements below describe 0.3.0. Use the preceding section for the current setup.

On 2026-12-13, Windows 11 Home x64, Intel i5-12400F, headless Edge 159.0.4402.55, 20 trials per build. Each trial starts an isolated host with fresh data and waits for the visible enabled composer. Warm timing reloads the page on that host. Edge is already running. These measurements exclude native launcher and WebView2 startup, human discovery time and model latency.

| Local artifact | Setup bytes | Program directory bytes | Fresh host P95 | Reload P95 |
| --- | ---: | ---: | ---: | ---: |
| Previous setup, clean install | 32,255,281 | 120,776,006 | 249.31 ms | 64.73 ms |
| Lite Cowork 0.3.0 after upgrade | 32,269,807 | 120,879,061 | 273.57 ms | 60.63 ms |

The candidate setup SHA-256 was `2f18ebc53980b823afb8cdf9d374dffad39956a6a06297e7c7c1d77ecf8516ce`. Both size budgets are missed. The program directory includes uninstall metadata and 95,805,555 bytes of runtime files, including 93,580,104 bytes for Node used by Ordering. It excludes app data, separate packages, shared WebView2 and Docker. The prior setup digest is recorded in [GOAL](GOAL.md). Rebuilds may produce different hashes.

Use the isolated install below. To test an upgrade, keep the previous setup and its four matching packages and hash sidecars in `$previous`. Use a fresh session directory and always run cleanup after a successful install.

```powershell
$setup = 'installer/dist/Lite-Cowork-Setup.exe'
$session = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
New-Item -ItemType Directory $session | Out-Null
& ./tests/installed-beta.ps1 -SetupPath $setup -UpgradeFrom "$previous/lile-Setup.exe" -SessionDir $session -BeforeUpgrade {
    param($oldExe)
    python -B tests/brand_upgrade.py seed --session $session --packages $previous
    if ($LASTEXITCODE) { throw 'previous host seed failed' }
    python -B tests/footprint.py --exe $oldExe --setup "$previous/lile-Setup.exe" --output "$session/before.json"
    if ($LASTEXITCODE) { throw 'previous timing failed' }
}
try {
    $exe = "$session/install/lile.exe"
    python -B tests/brand_upgrade.py verify --session $session --packages installer/dist
    if ($LASTEXITCODE) { throw 'upgrade check failed' }
    python -B tests/footprint.py --exe $exe --setup $setup --output "$session/after.json"
    if ($LASTEXITCODE) { throw 'candidate timing failed' }
    python -B tests/sales_ui.py --exe $exe --output-dir "$session/sales"
    if ($LASTEXITCODE) { throw 'sales check failed' }
} finally { & ./tests/installed-beta.ps1 -SessionDir $session -Cleanup }
```

The installed test preserved an ordinary task and the four signed apps with their data. The offline sales check verified 30, then 35 with a different CSV and 37 with changed bytes after restart. It checks earlier reports against their original bytes and verifies rejection. Python independently checks the Markdown. The host itself uses Go. The G01 regression injects synthetic post-engine tasks for both engine labels. Real engine accuracy, paid calls, the 30-second onboarding goal and the 90% labor-saving goal remain unmeasured.

## Installed mini app and Ordering checks

Build the host installer and signed `Ordering.lileapp` package first. Use a Windows account with no registered Lite Cowork installation. Installer checks use isolated directories and synthetic files. The Ordering UI workflow imports a real protected credential cache into a temporary profile to verify the configured AI connection; it can incur charges. Keep the profile outside the checkout and do not run the Ordering test without an authorized credential profile. Set `$env:LILE_TEST_PROFILE` to the authorized profile directory containing `openrouter.dpapi` before running the UI check.

```powershell
$setup = 'installer/dist/Lite-Cowork-Setup.exe'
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

The smoke check refuses to run while another per-user Lite Cowork installation is registered. It uses a temporary program directory, Start Menu group, free loopback port, and isolated temporary data directory. It checks installed host files, shared runtime, browser files, CLI readiness, graceful stop, refusal behavior, and host data preservation across install, upgrade, and uninstall. It uses no real credentials and does not use the default port. A passing result starts with `PASS:`. This check does not test Ordering's paid UI flow.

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
    ./tests/installed-beta.ps1 -SetupPath installer/dist/Lite-Cowork-Setup.exe -SessionDir $session.FullName -UpgradeFrom $previous -BeforeUpgrade {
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
