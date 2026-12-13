# Windows verification

Use PowerShell 7.4+, Go 1.26.3, Node.js 22.12+ and Python 3.10+ on Windows x64. Install Docker Desktop with its Linux engine for agent execution. Run these checks on a local machine.

```powershell
py -m pip install -r admin/requirements.txt
py -m pip install playwright python-docx python-pptx reportlab pypdf pillow
pwsh -NoProfile -File tests/check.ps1 -Docker -Desktop
```

The default check installs frontend dependencies from the lockfile, builds the embedded assets, runs Go tests and vet, checks the administrator utility and validates the relay. The desktop test uses a temporary local profile, synthetic documents and an available Edge, Chrome or Playwright Chromium installation. It writes its report and screenshots under `build/desktop-qa`. With Microsoft Edge installed, run `python -B tests/credential_ui.py --exe build/lile.exe` on the installer build to check that plaintext is refused, an incorrect password leaves the cache empty, and only the protected key is persisted. It uses a synthetic key. The optional Docker check uses a test command shim to verify the real sandbox, dependency mirrors, network boundary and output retrieval. It makes no model calls.

## Installed weekly workflow

Build the installer first. Use a Windows account with no registered lile installation. The checks below use isolated directories and synthetic files. The weekly comparator needs the original, clean Cellar checkout at `../liquor-ordering-poc`, commit `7d666c0682c2b88f94319b540a636fe03e569152`. It runs the original importer and rules on the same two weeks of CSV and XLSX input. The UI test can run independently of that checkout.

Set `$env:LILE_TEST_PROFILE` to an authorized profile directory with an existing Windows-protected `openrouter.dpapi` file. Both ordering checks verify the OpenRouter preset and may incur charges. They leave report analysis off. Keep credentials outside the checkout and distribution.

```powershell
py -m pip install openpyxl python-docx playwright
node web/test-word.mjs
$setup = 'installer/dist/lile-Setup.exe'
pwsh -NoProfile -File installer/smoke.ps1 -SetupPath $setup
$session = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString('N')))
./tests/installed-beta.ps1 -SetupPath $setup -SessionDir $session.FullName
try {
    $exe = Join-Path $session.FullName 'install/lile.exe'
    py -B tests/weekly.py --exe $exe --profile $env:LILE_TEST_PROFILE
    if ($LASTEXITCODE) { throw 'Weekly comparison failed' }
    py -B tests/beta_ui.py --exe $exe --profile $env:LILE_TEST_PROFILE --output-dir build/beta-ui
    if ($LASTEXITCODE) { throw 'Desktop workflow failed' }
} finally {
    ./tests/installed-beta.ps1 -SessionDir $session.FullName -Cleanup
}
```

To verify an upgrade, pass the earlier setup to `smoke.ps1 -SetupPath` and the new one to `-UpgradeSetupPath`. Add `-UpgradeFrom <earlier-setup>` to the install step of `installed-beta.ps1` to exercise the same application checks after an upgrade. Use only trusted installers. The browser test uses the installed host and headless Edge or Chromium. Native startup, a clean Windows machine, and opening in Microsoft Word require separate verification.

## Paid acceptance

```powershell
python -B tests/live.py --live --exe build/lile.exe
```

This opt-in check requires a locally provisioned account with the OpenRouter preset `@preset/auto`. The account pays for two real tasks. It copies the current Windows user's protected credential into a temporary test profile, runs the real Claude Code and Codex executables on separate copies of the CSV, checks the script verification marker and reads the staged report through the CLI. It checks both IDs, the total, unchanged input, exact applied bytes and repeated apply. Temporary directories are deleted on normal exit.

## Limits

Task-level network access uses Docker `--network none` with a local relay for model requests and npm/PyPI package downloads. Workspaces exclude selected secret and configuration filenames, dependencies, build folders, links and files outside the selected folder. Review the folder before sharing it. Plaintext credentials inside ordinary files are not automatically detected. Relevant content may reach OpenRouter and the selected provider. Imported scripts and package install hooks execute inside the task, and access to allowed services still has privacy and cost implications. Use trusted skills and set an OpenRouter credit limit.

Each task has a 15-minute timeout and up to 24 model requests. The Linux container is limited to two CPUs, 2 GiB of memory and 160 processes. Inputs are limited to 20,000 eligible files, 64 MiB per file and 256 MiB total. Snapshot copies and event history are stored locally. Disposable containers share Docker Desktop's storage budget. Monitor available disk space, especially when using large workspaces. This release supports Linux-compatible scripts and package installs, with no host command execution by agents.
