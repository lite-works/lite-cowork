# Lite Cowork · private beta 0.3.1

**A Windows workspace for getting useful work done with local files.** Open a folder, run a task, review the Markdown result, and save it when it looks right. Lite Cowork keeps existing files in place and gives you a new result to review when you repeat a task.

Start with the [English quickstart](docs/Quickstart.en.html), [简体中文快速上手](docs/Quickstart.zh-CN.html), or [installation and recovery guide](docs/installer.md).

## Quickstart

1. Install `Lite-Cowork-Setup.exe` for your Windows account and open Lite Cowork from Start. Compare the supplied `.sha256` file with the installer if one is provided.
2. Choose a Windows folder as your workspace and start **Sales report** with a CSV containing `id,amount` rows `A01,10` and `B02,20`.
3. Review the Markdown report and save it in the workspace. Change B02 to 25, choose **Do it again**, and check that the total changes from 30 to 35.

This report works offline without credentials or Docker. Try the installed `demo/sales.csv` in a small folder. Choose the report filename to preview the rows. **Save** creates a new Markdown file. **Reject** leaves the folder alone. If the folder changes before approval, generate a fresh report.

## Mini apps

Open existing mini apps from the sidebar. Mini apps are optional and can have their own data and requirements. Some mini apps and AI features need configured service credentials. Coding-agent tasks need Docker Desktop with its Linux engine. The offline Sales report quickstart needs neither.

Install signed packages in **Mini Apps** only from publishers you trust. Mini apps run with host access.

- **News Editor** (`News.lileapp`) refreshes 23 Canadian sources on request. Search saved articles locally. Approve the current source and exact draft before copying or exporting to Word.
- **Ecommerce** (`Ecommerce.lileapp`) checks listing claims against product records. Review history stays local. Approval unlocks copy and Word export. See the [English guide](miniapps/ecommerce/Guide.en.md) or [简体中文指南](miniapps/ecommerce/Guide.zh-CN.md).
- **Ordering** (`Ordering.lileapp`) prepares drafts for review. It never submits supplier orders. The full signed package supplies its own Node runtime. Import reports, calculate and review drafts offline. A standard 0.3.0 upgrade reuses the existing runtime and updates Ordering locally. See [offline upgrade and recovery](docs/installer.md#ordering).
- **Counter** (`Counter.lileapp`) is a small example with separate local storage.

## Data and support

News generation, Ecommerce AI review and Ordering analysis require separate consent. Selected content goes to the configured service and may incur charges. Check results against source material. For agent tasks, use a folder without sensitive content. Review [access and runtime limits](docs/verification.md#limits).

Use **Settings** to import an encrypted credential packet from your administrator. Keep the password separate and leave credentials, recovery material and customer data out of support messages. See the [administrator guide](admin/README.md).

The installer is per-user and does not require administrator access. Saved workspaces and app data are kept separately; uninstalling Lite Cowork retains user data. Back up important files and see [installation, data, and troubleshooting](docs/installer.md) before uninstalling or manually changing app data.

## Developer notes

The source tree contains the Go host and CLI, shared platform UI in `web`, and separate mini apps in `miniapps` and `ordering`. A Windows x64 development build uses PowerShell 7.4+, Go 1.26.3+, Node.js 22.12+, and Python 3 for the installer smoke check. Locked frontend dependencies and pinned build tools require network access.

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.3.1
```

The build emits `installer\dist\Lite-Cowork-Setup.exe` and signed mini app packages with SHA-256 sidecars. Hashes check integrity; they do not identify the publisher. See [build notes](docs/build.md) and [verification notes](docs/verification.md). Instructions alone do not prove a particular artifact passed its checks.

The installed console CLI remains `%LOCALAPPDATA%\Programs\lile\lile.exe`. Core document browsing and editing work without Docker; running coding-agent tasks requires Docker Desktop with its Linux engine. Use synthetic workspaces while learning the CLI.
