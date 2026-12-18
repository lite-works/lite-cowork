# [Lite Cowork](https://github.com/stancsz/lite-cowork)

A small Windows desktop for opening and editing local files. Open a file directly, create an untitled document, or use **Save As** to choose its location. You do not need to choose a workspace folder or configure an AI service to edit a file.

- [English quickstart](docs/Quickstart.en.html) · [简体中文快速上手](docs/Quickstart.zh-CN.html)
- [Install and recover](docs/installer.md) · [Developer build](docs/build.md)
- [Product direction](docs/NORTHSTAR.md) · [Roadmap](docs/ROADMAP.md) · [Current G01 AI goal](docs/GOAL.md) · [G14 standalone editor acceptance](docs/GOAL-G14.md)

The intended repeat flow keeps the current file context visible, rereads fresh input, and shows the proposed result for review before saving. Verify that behavior with changed input before relying on it. AI is optional; file open, new, editing, and Save As work without it. Settings stay out of the main editing flow and expose only choices needed when a feature is used.

## Use LiteApps

Lite Cowork runs on its own. LiteApps are optional. Once installed, each LiteApp appears in the left sidebar with its own name and icon. Select it to open it, or choose **Manage apps** to open the library. Xiao E Commerce is one such LiteApp.

Opening a LiteApp and using its manual controls requires no language model or AI service key. If you want AI to operate a LiteApp, configure an AI service first and grant the necessary tool access. Opening an app does not start an AI task or grant AI access.

## Local weekly reports

The Windows host can review a registered folder without an AI service. For example, create `Weekly-Ledger/2026-12-07.csv`:

```csv
id,date,type,description,amount,currency
INV-1001,2026-12-07,charge,Workshop venue,240.00,USD
REF-1002,2026-12-07,refund,Cancelled booking,35.00,USD
INV-1003,2026-12-08,charge,Catering,92.50,USD
```

Register or select `Weekly-Ledger`, choose **Local weekly report**, then **Scan folder**. Review the issue list, file coverage, row references and totals. This sample should total **USD 297.50** if all three rows are read as shown: the $35 refund is subtracted. Choose **Save XLSX** or **Save Word brief**, check the proposed name and verification summary, and confirm. The file goes in `Weekly-Ledger/Lite Reports`; an existing name is never overwritten. **Undo save** can withdraw an unchanged report created by this app, not change the source CSV.

An example for the separate general AI Task Entry (uses your configured AI service; it is not sent to the local report engine): “Compare the December exports, keep each currency separate, explain refunds and cite the source file and row. Do not save changes.” See the [local reports guide](docs/local-reports.md) for supported inputs, limits, privacy, undo and the unrun comparison protocol.

## Configure an AI service

AI is optional. Edit and save local files without it. When you want help, open **Settings** and configure the service yourself:

1. Choose the service: **OpenRouter**, **OpenAI** or **Anthropic**.
2. Enter the base URL. OpenRouter uses a fixed address that is not editable; OpenAI and Anthropic need one.
3. Choose the protocol and the authentication style the service expects, and enter the model to use.
4. Paste your own API key and select **Save settings**. Use **Test connection** to check the saved settings; the check may cost the provider a small amount.

The key is yours and is entered directly. There is no administrator-encrypted credential, no recovery file and no separate provisioning step. Leaving **Remember this key on this computer** off still saves the service settings to `provider.json` in the Lite Cowork application data folder, but the key then stays in the running app only and is gone when the app closes. Turning it on also writes the key to that same file as plain text, so only do that on a machine you trust; turning it off again and saving removes the stored key from the file. A saved key belongs to one destination; change the service or base URL and you enter the key again for the new destination. Settings from an earlier version are not migrated automatically, and an old encrypted key cannot be reused, so type the key again once.

The service and its protocol decide which agent engine can be used. Anthropic serves Claude tasks over Claude Messages. OpenAI serves Codex tasks over its native Responses endpoint, and a Chat Completions address serves the same Codex tasks through the built-in adapter. OpenRouter serves both. Anthropic sends the key in the `x-api-key` header by default and can also use a bearer token; OpenAI and OpenRouter use bearer tokens. A service running on this computer may run with authentication turned off, but only at a loopback address such as `http://127.0.0.1:1234`.

For OpenRouter the address is fixed and the model defaults to `@preset/auto`, the preset named `auto` in your workspace. That path needs a preset configured in the workspace; if there is none, enter a specific model instead. To use OpenRouter's own general-purpose router, enter `openrouter/auto`. Any other model id works as well. A custom base URL always needs an explicit model.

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
