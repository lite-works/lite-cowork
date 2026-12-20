# [Lite Cowork](https://github.com/stancsz/lite-cowork)

A small Windows desktop for opening and editing local files. Open a file directly, create an untitled document, or use **Save As** to choose its location. You do not need to choose a workspace folder or configure an AI service to edit a file.

- [English quickstart](docs/Quickstart.en.html) · [简体中文快速上手](docs/Quickstart.zh-CN.html)
- [Install and recover](docs/installer.md) · [Developer build](docs/build.md) · [Windows 安装包制作与验收](docs/windows-installer.zh-CN.md)
- [Product direction](docs/NORTHSTAR.md) · [Roadmap](docs/ROADMAP.md) · [Current G01 AI goal](docs/GOAL.md) · [G14 standalone editor acceptance](docs/GOAL-G14.md)

## Use LiteApps

Lite Cowork runs on its own. LiteApps are optional. Once installed, each LiteApp appears in the left sidebar with its own name and icon. Select it to open it, or choose **Manage apps** to open the library. Xiao E Commerce is one such LiteApp.

Opening a LiteApp and using its manual controls requires no language model or AI service key. If you want AI to operate a LiteApp, configure an AI service first and grant the necessary tool access. Opening an app does not start an AI task or grant AI access.

## Edit a document

Open a DOCX, XLSX, PPTX, PDF, UTF-8 text, Markdown or CSV file. Choose **Edit**, make your changes and press **Ctrl+S** to save a new copy. For a spreadsheet, use **Search workbook** to find values across sheets or type a cell address in the name box. Formula cells require an explicit edit. Reopen saved formulas in a spreadsheet application to calculate their results.

For optional help, open a saved file directly, select a text fragment or cell and choose **Suggest an edit** or **Explain formula**. Check the selection before sending. A request can incur charges from the configured AI service. Review the reply, then reject it or apply it to your draft. Saving remains a separate action. These requests use the configured model without starting Docker.

See the [Office checks and limitations](docs/verification.md) for supported edits, safety limits and a reproducible local check.

## Configure an AI service

AI is optional. Edit and save local files without it. When you want help, open **Settings** and configure the service yourself:

1. Choose the service: **OpenRouter**, **OpenAI** or **Anthropic**.
2. Enter the base URL. OpenRouter uses a fixed address that is not editable; OpenAI and Anthropic need one.
3. Choose the protocol and the authentication style the service expects, and enter the model to use.
4. Paste your own API key and select **Save settings**. Use **Test connection** to check the saved settings; the check may cost the provider a small amount.

The key is yours and is entered directly. There is no administrator-encrypted credential, no recovery file and no separate provisioning step. Leaving **Remember this key on this computer** off still saves the service settings to `provider.json` in the Lite Cowork application data folder, but the key then stays in the running app only and is gone when the app closes. Turning it on also writes the key to that same file as plain text, so only do that on a machine you trust; turning it off again and saving removes the stored key from the file. A saved key belongs to one destination; change the service or base URL and you enter the key again for the new destination. Settings from an earlier version are not migrated automatically, and an old encrypted key cannot be reused, so type the key again once.

The service and its protocol decide which agent engine can be used. Anthropic serves Claude tasks over Claude Messages. OpenAI serves Codex tasks over its native Responses endpoint, and a Chat Completions address serves the same Codex tasks through the built-in adapter. OpenRouter serves both. Anthropic sends the key in the `x-api-key` header by default and can also use a bearer token; OpenAI and OpenRouter use bearer tokens. A service running on this computer may run with authentication turned off, but only at a loopback address such as `http://127.0.0.1:1234`.

For OpenRouter the address is fixed and the model defaults to `@preset/auto`, the preset named `auto` in your workspace. That path needs a preset configured in the workspace; if there is none, enter a specific model instead. To use OpenRouter's own general-purpose router, enter `openrouter/auto`. Any other model id works as well. A custom base URL always needs an explicit model.

## Optional Lite IO

Lite IO is an optional local capability. When it is installed and enabled, a task may read one window or one Chrome tab you selected and may request one action at a time. Every action needs your approval in the app, and one approval covers exactly one action. The capability is off until you install a reviewed local package and turn a surface on, and it never contacts a remote service. See [Lite IO](docs/lite-io.md) for the install rules, the host routes and the safety limits.

## Use LiteApps

Lite Cowork runs on its own. LiteApps are optional. Once installed, each LiteApp appears in the left sidebar with its own name and icon. Select it to open it, or choose **Manage apps** to open the library. Xiao E Commerce is one such LiteApp.

Opening a LiteApp and using its manual controls requires no language model or AI service key. If you want AI to operate a LiteApp, configure an AI service first and grant the necessary tool access. Opening an app does not start an AI task or grant AI access.

[Scheduled tasks](docs/scheduled-tasks.md) can run a prompt or collect and draft news in an installed News Editor. Keep Cowork open at the scheduled time.

An installed LiteApp can also run a turn of the Lite Cowork composer of this host. Core sends the request of the app and the attached files to the AI service you configured and returns the answer to the app, so the app needs no key of its own. See the [application host](docs/liteapp-v1.md) for the bridge.

## Connect on this computer

Open the Lite Cowork desktop app to connect automatically. If a local window asks for an API key, enter the current OpenRouter, OpenAI, or Anthropic key already configured for that workspace. The app compares it locally. Anyone on this computer with that key can use it to start a workspace session. Keep it private.

If you have no key or want to configure a new one, reopen the desktop app and go to **Settings → AI services**. A new provider key cannot unlock a workspace until you configure it there.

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
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.4.1
```

Build commands and local checks are instructions; they do not prove that a distributed installer passed acceptance. See the [roadmap](docs/ROADMAP.md) for the current evidence boundary.
