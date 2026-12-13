# Verify Lite Cowork on Windows

Use the tools in [the build guide](build.md), Python 3.10+, and Microsoft Edge. Run these commands at the repository root with synthetic inputs.

    python -m pip install -r admin/requirements.txt
    python -m pip install playwright python-docx python-pptx reportlab pypdf pillow
    pwsh -NoProfile -File tests/check.ps1 -Desktop
    pwsh -NoProfile -File installer/build.ps1 -UseExistingWebDist
    pwsh -NoProfile -File installer/smoke.ps1 -SetupPath installer/dist/Lite-Cowork-Setup.exe

Use a clean Windows account for installer smoke tests. The desktop tests simulate the file picker and an AI response. Go tests separately exercise real file I/O through an injected dialog and a synthetic engine with updated inputs and approval. Use [G14](GOAL-G14.md) for file-first acceptance. Keep the [ten-case G01 protocol](GOAL.md) separate.

The optional Docker test runs with the local Linux container engine and a test command shim. Invoke tests/check.ps1 with -Docker to verify sandboxed execution, dependency mirrors, network boundaries and output retrieval. It incurs no model fees.

## Earlier combined builds

[The 0.3.1 verification record](https://github.com/stancsz/lite-cowork/blob/f979a7d/docs/verification.md) preserves the combined installer and Ordering tests. The [Apps suite](https://github.com/stancsz/lite-cowork-apps) owns business workflow checks and the offline transition. Run those separately.

## Paid acceptance

```powershell
python -B tests/live.py --live --exe build/lile.exe
```

This opt-in check requires a locally provisioned account with the configured AI service. The account pays for two real tasks. It copies the current Windows user's protected credential into a temporary test profile, runs the real Claude Code and Codex executables on separate copies of the CSV, checks the script verification marker and reads the staged report through the CLI. It checks both IDs, the total, unchanged input, exact applied bytes and repeated apply. Temporary directories are deleted on normal exit.

## Limits

Task-level network access uses Docker `--network none` with a local relay for model requests and npm/PyPI package downloads. Workspaces exclude selected secret and configuration filenames, dependencies, build folders, links and files outside the selected folder. Review the folder before sharing it. Plaintext credentials inside ordinary files are not automatically detected. Relevant content may reach the configured AI service. Imported scripts and package install hooks execute inside the task, and access to allowed services still has privacy and cost implications. Use trusted skills and set a spending limit.

Each task has a 15-minute timeout and up to 24 model requests. The Linux container is limited to two CPUs, 2 GiB of memory and 160 processes. Inputs are limited to 20,000 eligible files, 64 MiB per file and 256 MiB total. Snapshot copies and event history are stored locally. Disposable containers share Docker Desktop's storage budget. Monitor available disk space, especially when using large workspaces. This release supports Linux-compatible scripts and package installs, with no host command execution by agents.

## G14 standalone editor acceptance

For the split core editor, follow the synthetic direct-open, untitled-new, edit, Save As, cold/warm timing and footprint procedure in [GOAL-G14](GOAL-G14.md). Preserve all historical results above with their source-artifact boundary. Do not count these editor actions as a substitute for G01's live-engine approvals, refusal, conflict, restart, and independent rerun cases.
