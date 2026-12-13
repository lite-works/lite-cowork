# [Lite Cowork](https://github.com/stancsz/lite-cowork)

A small Windows desktop for opening and editing local files. Open a file directly, create an untitled document, or use **Save As** to choose its location. You do not need to choose a workspace folder or configure an AI service to edit a file.

- [English quickstart](docs/Quickstart.en.html) · [简体中文快速上手](docs/Quickstart.zh-CN.html)
- [Install and recover](docs/installer.md) · [Developer build](docs/build.md)
- [Product direction](docs/NORTHSTAR.md) · [Roadmap](docs/ROADMAP.md) · [Current G01 AI goal](docs/GOAL.md) · [G14 standalone editor acceptance](docs/GOAL-G14.md)

The intended repeat flow keeps the current file context visible, rereads fresh input, and shows the proposed result for review before saving. Verify that behavior with changed input before relying on it. AI is optional; file open, new, editing, and Save As work without it. Settings stay out of the main editing flow and expose only choices needed when a feature is used.

## Optional Lite Cowork Apps

If the separate **Lite Cowork Apps** suite is installed, the menu can launch it. The suite owns business workflows such as Sales and Ordering, its own launcher, and its own local service on port `17842`. Those workflows and their data are maintained separately from this editor.

### Upgrading from 0.3.0 or 0.3.1

Keep your current installation. Back up your records, close both apps, then run **Run-Transition.cmd** from the complete [Lite Cowork Offline Upgrade](https://github.com/stancsz/lite-cowork-apps/blob/main/migration/README.md) folder. The upgrade copies your data to the separate suite and checks an offline calculation before replacing the editor. Keep the folder for **Run-Rollback.cmd**. Records created in Apps stay in Apps after rollback.

## Developer notes

Windows x64 builds use PowerShell 7.4+, Go 1.26.3+, and the dependencies listed in [build.md](docs/build.md). Build the editor installer with:

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.4.0
```

Build commands and local checks are instructions; they do not prove that a distributed installer passed acceptance. See the [roadmap](docs/ROADMAP.md) for the current evidence boundary.
