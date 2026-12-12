# Windows verification

Use PowerShell 7.4+, Go 1.26.3, Node.js 22.12+ and Python 3.10+ on Windows x64. Install Docker Desktop with its Linux engine for agent execution. Run these checks on a local machine.

```powershell
py -m pip install -r admin/requirements.txt
py -m pip install playwright python-docx python-pptx reportlab pypdf pillow
pwsh -NoProfile -File tests/check.ps1 -Docker -Desktop
```

The default check installs frontend dependencies from the lockfile, builds the embedded assets, runs Go tests and vet, checks the administrator utility and validates the relay. The desktop test uses a temporary local profile, synthetic documents and an available Edge, Chrome or Playwright Chromium installation. It writes its report and screenshots under `build/desktop-qa`. With Microsoft Edge installed, run `python -B tests/credential_ui.py --exe build/lile.exe` on the installer build to check that plaintext is refused, an incorrect password leaves the cache empty, and only the protected key is persisted. It uses a synthetic key. The optional Docker check uses a test command shim to verify the real sandbox, dependency mirrors, network boundary and output retrieval. It makes no model calls.

## Paid acceptance

```powershell
python -B tests/live.py --live --exe build/lile.exe
```

This opt-in check requires a locally provisioned account with the OpenRouter preset `@preset/auto`. The account pays for two real tasks. It copies the current Windows user's protected credential into a temporary test profile, runs the real Claude Code and Codex executables on separate copies of the CSV, checks the script verification marker and reads the staged report through the CLI. It checks both IDs, the total, unchanged input, exact applied bytes and repeated apply. Temporary directories are deleted on normal exit.

## Limits

Task-level network access uses Docker `--network none` with a local relay for model requests and npm/PyPI package downloads. Workspaces exclude selected secret and configuration filenames, dependencies, build folders, links and files outside the selected folder. Review the folder before sharing it. Plaintext credentials inside ordinary files are not automatically detected. Relevant content may reach OpenRouter and the selected provider. Imported scripts and package install hooks execute inside the task, and access to allowed services still has privacy and cost implications. Use trusted skills and set an OpenRouter credit limit.

Each task has a 15-minute timeout and up to 24 model requests. The Linux container is limited to two CPUs, 2 GiB of memory and 160 processes. Inputs are limited to 20,000 eligible files, 64 MiB per file and 256 MiB total. Snapshot copies and event history are stored locally. Disposable containers share Docker Desktop's storage budget. Monitor available disk space, especially when using large workspaces. This release supports Linux-compatible scripts and package installs, with no host command execution by agents.
