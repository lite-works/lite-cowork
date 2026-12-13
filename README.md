# lile · private beta 0.3.0

**A lightweight Windows desktop workspace for signed, focused mini apps.** Lile keeps mini apps in one library and opens them in an immersive capsule. Start with the [English quickstart](docs/Quickstart.en.html), [简体中文快速上手](docs/Quickstart.zh-CN.html), or [installation and recovery guide](docs/installer.md).

## Start here

1. Install `lile-Setup.exe` for your Windows account; administrator access is not required.
2. In **Mini Apps**, choose **Choose package**, select a signed package from a publisher you trust, and choose **Install → Open**. The platform installer and mini app packages are separate.
3. Open **News Editor (新闻采编)** and refresh its 23 Canadian sources. Review source status, then search by keyword, date, or region.
4. Open an article and create a draft when ready. Article data and drafts are stored locally in News Editor. AI generation requires your explicit consent for that request; the default output language is Simplified Chinese, with English available per story.
5. Review and edit the draft. Approve the exact article and draft before using **Copy** or exporting a Word document. Leaving the capsule preserves saved work.

## Mini apps and workspace navigation

- **News Editor** (`News.lileapp`, 新闻采编) is an independent mini app with its own local articles and drafts. It does not share or replace Ordering's data. Source refresh is manual; launching the app does not refresh sources or generate AI content.
- **Ecommerce** (`Ecommerce.lileapp`) checks product listing claims against source facts. Product records and review history stay local; AI review requires consent for each use. Copy and Word report actions require approval, and the app does not publish to a store. See the [English guide](miniapps/ecommerce/Guide.en.md) or [简体中文指南](miniapps/ecommerce/Guide.zh-CN.md).
- **Ordering** (`Ordering.lileapp`) is installed independently. To upgrade it, select and install the new signed package in **Mini Apps**; its existing data is preserved.
- **Counter** (`Counter.lileapp`) is an optional example mini app.
- Mini apps open in an immersive capsule. **Back** at the app's root returns to the mini app library. **Close** restores the workspace that was open before the capsule.
- Open app options and **Settings** from the app-title dropdown. Choose **English** or **简体中文** there.
- Mini apps are signed publisher code running with host access, not an untrusted-code sandbox. Install only packages from publishers you trust.

## Privacy, consent, and review

Source refresh retrieves items from the listed publishers and saves them in News Editor's local data; search uses that collected data. The selected article text is sent to the configured AI service only after you consent to generation. AI requests can incur charges. Generated content can be inaccurate or incomplete. Review the source and every draft; approval applies only to the current article, source snapshot, and draft. Copy and Word export require approval and do not publish or send an article.

Ordering's configured connection and its separate consent for report analysis remain independent. Requests can incur charges, and report data is sent to the configured service only after consent. Ordering creates drafts; it does not submit supplier orders. Keep a copy of important source files and make backups. See [installation, data, and troubleshooting](docs/installer.md).

## Administrator setup

Administrators provision and distribute encrypted credentials separately from the installer through an approved secure channel. Protect the encrypted packet, recovery materials, and password separately. Users import the packet in **Settings**. Never send credentials, recovery materials, or report or customer data in a support message. The [administrator guide](admin/README.md) documents the provisioning utility.

## Developer notes

The source tree contains the Go host and CLI, shared platform UI in `web`, and separate mini apps in `miniapps` and `ordering`. A Windows x64 development build uses PowerShell 7.4+, Go 1.26.3+, Node.js 22.12+, and Python 3 for the installer smoke check. Locked frontend dependencies and pinned build tools require network access.

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.3.0
```

The build emits `installer\dist\lile-Setup.exe` and signed mini app packages with SHA-256 files. Hashes check integrity; they do not identify the publisher. See [build notes](docs/build.md) and [verification notes](docs/verification.md). Instructions alone do not prove a particular artifact passed its checks.

The installed console CLI is `%LOCALAPPDATA%\Programs\lile\lile.exe`. Core document browsing and editing work without Docker; running coding-agent tasks requires Docker Desktop with its Linux engine. Use synthetic workspaces while learning the CLI.
