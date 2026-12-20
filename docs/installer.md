# Install, save, and recover

Lite Cowork is a per-user Windows x64 desktop editor. Install the setup package for your Windows account and open Lite Cowork from Start. The core editor does not require administrator access, a workspace folder, an AI account, or the Lite Cowork Apps suite.

The standard installer includes the complete Microsoft WebView2 x64 runtime installer. If Windows does not already have the runtime, Setup installs it locally. You can install, launch, and edit local documents without internet access. Keep the single setup executable if you need to reinstall offline.

Fresh installs default to `%LOCALAPPDATA%\Programs\Lite Cowork`. Upgrades reuse the existing installation directory, including a custom location.

For a first check, open a copy of a local text or Markdown file. Create an untitled document from **New**. Use **Save As** to choose a destination; verify the original stays unchanged when saving a copy.

## Windows prerequisites

Use a Windows x64 system with .NET Framework 4.6.2 or newer. Setup checks this Windows component before upgrading. The included WebView2 runtime supports offline installation. You do not need Node.js, Go or developer tools on the target PC.

Local editing, Composer report previews and LiteApp file imports work without Docker. The private installer includes signed News and Cellar packages. Existing installations are preserved. For an older Cellar, import the new signed Ordering.liteapp in the app manager. The public installer does not contain private packages.

## Work with multiple files

1. Select files together and drag them onto the message box or use the paperclip. Each batch can contain up to 20 files and 16 MiB in total. Expand the count to review or remove individual files.
2. Enter an instruction and press Enter. Review the selection before sending. The combined request sends filenames and all extracted worksheets, including hidden sheets. To limit the data to one sheet, open one file and filter rows locally.
3. **Ask AI** sends up to 256 KiB of report text and an 8 KiB question to the configured service. A file without readable text can remain attached. Uncheck it for analysis.
4. **Preview edits** proposes up to 100 cell changes across CSV, TSV and XLSX files. Review the original and proposed values. **Create copies** lets you download a ZIP or put the changed copies back in Composer. Source files remain unchanged.
5. In Cellar, add reports or drop them into Cowork. Enter a request, press Send, check the files, workspace and agent, then choose **Run in Cowork**. Claude Code or Codex reads the selected originals in one Docker sandbox (20 files, 16 MiB total). Start Docker Desktop with Linux containers first. The first run downloads the runtime. Review outputs in Lite Cowork Recents. **Review import in app** remains a separate local inventory import.

Use Settings to load OPENROUTER_API_KEY from a local .env file, verify and save. Cloud AI requires a working key and outbound HTTPS. Plain chat and report questions work without Docker. Without a sandbox, plain chat has no access to files or tools.

AI generation in News Editor and scheduled News drafts use the configured provider directly. For container tasks, use Docker Desktop with Linux containers and the desktop-linux context.

**Send all attachments to AI** sends the full attachments for a task, including files outside a filtered report preview. The built-in client handles UTF-8 text, supported images and text extracted from DOCX, PPTX and XLSX. It cannot execute scripts or calculate spreadsheet formulas.

## Connection checks on Windows

Setup briefly opens and connects to a listener on this PC at `127.0.0.1:17841`. It uses `LILE_PORT` instead when set. The check runs after an earlier installation has stopped. It does not change firewall settings. Keep the connection local. Opening a public inbound port is unnecessary.

- **Port in use.** Save your work and close Lite Cowork before retrying. If another application owns the port, choose an unused port and set the Windows user environment variable `LILE_PORT` to that number. Restart setup and launch Cowork from a new session using the same setting.
- **Unable to bind or connect locally.** Check Windows port reservations, application control and endpoint security logs for the reported connection. Ask your administrator about access to the specific loopback port. Keep existing firewall protections enabled.
- **WebView2 missing.** Setup includes the full Microsoft WebView2 Evergreen x64 installer and runs it locally when required. If setup cannot detect the runtime afterward, restart Windows and try again. If needed, repair WebView2 in Windows Settings.

At the end of setup, the connection check for AI is optional and unchecked. To repeat it later, choose **Lite Cowork connection check** from Start. A running Cowork instance can itself occupy the port. Close it first for a fresh local check.

When a provider is configured, this diagnostic sends an anonymous `HEAD /` request to the saved server with a six-second timeout. It sends no API key, document, model prompt, saved URL path or query. It does not follow redirects. A response, even HTTP 401 or 405, only confirms that the server answered. If the check fails, review the service address, DNS, VPN, proxy, certificate trust and outbound policy for that destination. Local editing works offline once WebView2 is installed.

## Optional AI assistance

AI is optional and may require an internet connection and configured service. Read any consent prompt before sending document content. When repeating a task, Lite Cowork should use current file content and show the resulting proposal for review before saving. Do not treat prior output as fresh evidence.

### Chat and workspace files

On a fresh installation, chat runs through the built-in client. You do not need to install Docker, Node.js, Python or an agent CLI. Configure a provider below, then send a short message. A successful connection check confirms that the provider responded to a small request. Send a message as well to check the whole conversation flow.

Start your message with one directive per line. Use `/read` to share an existing file with your provider and `/edit` to allow a new file or share and replace an existing file. For example:

```text
/read notes.md
/edit summary.md
Summarize the notes in summary.md.
```

Use relative paths without quotes. The built-in client accepts up to eight TXT, Markdown, CSV, TSV or JSON files totaling 512 KiB. Choose Ask mode to review changes. Auto and Full modes can apply edits automatically.

The built-in client cannot run shell commands. If Docker Desktop already has the Lite Cowork Linux image (`lile-runner:r3`), tasks can use the existing isolated agent environment. Set `LILE_TASK_RUNTIME=builtin` before launch to always use the built-in client. Set `LILE_TASK_RUNTIME=docker` to require container execution for tasks without file directives and allow a first-time image build, which needs internet access.

### Configure the service

You configure the AI service yourself in **Settings**. There is no administrator-encrypted credential, no recovery file and no separate provisioning step.

| Setting | What to enter |
|---|---|
| Service | `openrouter`, `openai` or `anthropic`. |
| Base URL | OpenRouter uses a fixed address that is not editable. OpenAI and Anthropic need one. A non-loopback address must use `https`. |
| Protocol | `responses` or `chat` for OpenAI, `messages` for Anthropic. For OpenAI both protocols serve Codex tasks: `responses` natively and `chat` through the built-in adapter. Anthropic uses `messages` for Claude tasks. A base URL that already names an endpoint, such as one ending in `/responses` or `/chat/completions`, fixes the protocol by itself. |
| Model | The model id to use. OpenRouter at its fixed address defaults to `@preset/auto`, the preset named `auto` in your workspace; that path needs a preset configured in the workspace, so enter a specific model if there is none. Enter `openrouter/auto` to use OpenRouter's own general-purpose router instead, or any other model id. A custom base URL always requires an explicit model. |
| Authentication | `bearer` or `x-api-key`. Anthropic uses `x-api-key` by default; OpenAI and OpenRouter use `bearer`. |
| No authentication | Only for a service on this computer, and only at a loopback address such as `http://127.0.0.1:1234`. |
| API key | Your own key, pasted directly. |
| Remember this key | Off still saves the service settings to `provider.json` in the Lite Cowork application data folder, but the key stays in the running app only. On also writes the key to that file as plain text. Saving with it off removes any key already stored there. |

**Test connection** saves the current settings first and then checks the saved settings against the service. The check issues a small real request and can cost the provider a small amount. **Remove saved key** deletes the stored key and the remembered settings.

The service and its protocol determine which agent engine can be used. Anthropic serves Claude tasks over Claude Messages. OpenAI serves Codex tasks over its native Responses endpoint, and a Chat Completions address serves the same Codex tasks through the built-in adapter. OpenRouter serves both. A key belongs to one destination only. Change the service or the base URL and you must enter the key again for the new destination.

Settings from an earlier version are not migrated automatically. An encrypted key from an earlier release cannot be reused, so enter the key again once. The old credential cache is inert and is never read as the active key.

### Where the key is kept

With **Remember this key** turned off, the service settings are still saved to `provider.json` in the Lite Cowork application data folder, but without the key. The key then lives only in the running app and is gone when it closes, and no secret is written to disk.

With it turned on, the key is written to the same file as plain text, alongside the settings, the local database and the local token. The file is readable only by your Windows account, the local administrators and SYSTEM, but plain text means that anyone who can read that file can read the key. Use a separate key with a spending limit. Turning the option off and saving again removes the stored key from the file, and **Remove saved key** deletes the stored key and the remembered settings.

The key is never sent to a service other than the one you configured, never written to a request URL, a log or an error message, and never returned by the local API.

## Lite Cowork Apps

Business workflows such as Sales and Ordering belong to the separate Lite Cowork Apps suite. If it is installed, use the optional Apps menu item to launch it. The suite has its own launcher and local service on port 17842. Its installer, application data, and requirements are documented in that repository.

## User data and uninstall

Save files to locations you choose with Save As. Keep your own backups of important work. Before uninstalling, copy any Lite Cowork data you need to retain; do not assume that uninstall is a backup operation. Suite data is maintained separately by Lite Cowork Apps.

## Troubleshooting

| Problem | What to check |
|---|---|
| A file will not open | Confirm it is a local file and try a copy. Record the extension and non-sensitive error text. |
| Save As did not create the expected file | Check the selected destination and Windows write permission. Reopen the saved file to confirm its contents. |
| AI assistance is unavailable | Continue editing locally. If using AI, check the configured service and connection; do not paste credentials into support messages. |
| Apps menu does not launch the suite | Install or repair Lite Cowork Apps separately. Core editing does not depend on it. |

When reporting an issue, include app and Windows versions, file type, steps, and non-sensitive error text. Remove personal content and credentials from screenshots or logs.
