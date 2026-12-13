# Developer build and installer notes

This file is for maintainers. User installation and recovery steps are in [installer.md](installer.md). The documented product target is the **0.3.1 private beta for Windows 10 or 11, x64**. Lite Cowork is the lightweight Go platform; mini apps are separate signed packages that use its shared components, page definitions, TypeScript APIs, and host runtime. Building or running a local check does not prove that a separately distributed artifact was built from the same source or passed release acceptance.

## Build prerequisites

- Windows 10 or 11, x64.
- PowerShell 7.4 or newer.
- Go 1.26.3 or newer in the Go 1.26 line.
- Node.js 22.12 or newer with npm for the locked `web` and `ordering` frontend builds.
- Network access for `npm ci`, pinned tools and runtimes, WebView2 setup files, and Inno Setup when a suitable local compiler is not supplied.
- Python 3 with its standard `sqlite3` module to run the installer smoke check.

From the repository root:

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.3.1
```

`-CompilerRoot <folder>` can select a folder containing the pinned Inno Setup 7.1.1 `ISCC.exe`; an existing compiler is left installed. Otherwise the script downloads the official x64 installer, checks its SHA-256 and Authenticode signer, installs it quietly into a temporary directory, uses it, then quietly uninstalls it. `-UseExistingWebDist` skips frontend builds and requires `web/dist/index.html`; both full and platform builds need the Ordering bundles for the offline compatibility update.

## What the build produces

The default build runs `npm ci` and `npm run build` in `web` and `ordering`. It signs a small runtime-free Ordering update in build/compat for existing installations. Only the Go worker goes into build/runtime. The full signed Ordering.lileapp additionally carries the pinned Windows x64 Node.js 24.21.0 executable and license under runtime/. The builder checks the archive, executable and license hashes. It also builds and signs News Editor, Ecommerce Assistant and Counter using the web project’s locked esbuild dependency. Distribute the four packages separately from setup. To rebuild just the three TypeScript apps after installing web dependencies and creating the publisher key, run `pwsh -NoProfile -File installer/miniapps.ps1`. Use `-Apps ecommerce` for just `Ecommerce.lileapp`.

The publisher's Ed25519 private key defaults to `%LOCALAPPDATA%\lile-publisher\private.key`; the build creates it on first use if missing. Keep it private and back it up securely; the host embeds the corresponding public key and accepts packages signed by it. A package signature authenticates a publisher key, so users should install only from a publisher they trust. Mini apps execute as trusted same-origin code and are not sandboxed as untrusted code.

`-PlatformOnly` builds the host installer with the signed compatibility update and Go worker. It skips the Node runtime download and all standalone packages. `-PackageOnly` skips the host installer and builds, stages and signs Ordering alone. Use the same `-PublisherKeyPath` for the host and package builds, or the host will reject that package. These switches cannot be combined. Supply `-PublisherKeyPath <path>` to select a different publisher key.

The script builds the WebView2 browser host under `build/browser`, including its DLLs, license, and notice. It also downloads Microsoft's x64 WebView2 Runtime bootstrapper and verifies its Authenticode signer; setup installs that runtime if Windows does not already have it. The host embeds the platform web UI. The script then compiles the CLI, shared worker, and GUI launcher, adds the icon resource, and invokes Inno Setup. The host installer includes platform binaries, shared runtime, browser files, the quickstarts, user troubleshooting guide, and demo inputs. Only the signed compatibility update travels with setup. The full Ordering package and administrator credential tools are distributed separately.

Outputs:

- `installer/dist/Lite-Cowork-Setup.exe`
- `installer/dist/Lite-Cowork-Setup.exe.sha256`
- `installer/dist/Ordering.lileapp` (full builds)
- `installer/dist/Ordering.lileapp.sha256` (full builds)
- `installer/dist/News.lileapp` and `installer/dist/Counter.lileapp`, each with a SHA-256 sidecar (full builds)
- Intermediate builds and staged runtime files under `build/`

The setup SHA-256 checks file integrity only; it does not establish publisher identity. The host setup is not Authenticode-signed by this build script. The separate mini app package has its own publisher signature.

## Installer behavior

The host installs per user by default under `%LOCALAPPDATA%\Programs\lile`; it does not request elevation. It offers a Start Menu shortcut for Lite Cowork and each quickstart, with an optional desktop shortcut unchecked by default. User data is under `%LOCALAPPDATA%\lile\data`; host upgrade and uninstall preserve it. Installed mini app files are stored separately under the data directory. Removing a mini app preserves its data, including through a 0.2.0 upgrade; reinstalling Ordering reopens the existing data. The 0.3.0 language preference is stored with app settings, applies immediately across the platform, and does not alter Windows UI language. Initial selection follows the Windows UI language when it is Simplified Chinese and falls back to English otherwise. Keep `AppId` and per-user install and data paths unchanged so setup recognizes the existing install and retains saved work.

Before replacing an existing install, setup checks for both existing executables and asks the launcher to stop Lite Cowork gracefully. If jobs are active, files are missing, or the host does not stop, setup refuses to replace the existing files. It does not force-terminate the host or jobs. If WebView2 is absent, setup runs the verified bootstrapper quietly. A failed WebView2 setup stops installation before replacing the application files.

## Isolated installer smoke check

After building an installer, run:

```powershell
pwsh -NoProfile -File .\installer\smoke.ps1 -SetupPath .\installer\dist\Lite-Cowork-Setup.exe
```

For an upgrade test, keep a copy of an earlier setup and pass it as `-SetupPath`, with the newer package as `-UpgradeSetupPath`. The smoke check refuses to run while another per-user Lite Cowork installation is registered. It uses a temporary program directory, Start Menu group, free loopback port, and isolated temporary data directory. It checks the installed host, shared runtime, browser executable, and WebView2 support files; runs `doctor --json`; starts and gracefully stops the isolated host; checks refusal behavior and data preservation across install, upgrade, and uninstall; and removes the temporary install. It uses no real credentials and does not use the default port. A passing result starts with `PASS:`.

The smoke check establishes behavior for the tested build and machine. It does not establish remote Tailnet access, every frontend rendering path, real model quality, or acceptance of a distributed release. Preserve the actual command output with the build record; never infer a pass from these instructions.

## Troubleshooting build failures

| Symptom | Check and next step |
| --- | --- |
| `web/package-lock.json` is missing | Restore the committed lock file. Do not replace `npm ci` with an unpinned install. |
| Ordering lock or runtime bundle is missing | Check `ordering/package-lock.json`, `ordering/dist/index.html`, and `ordering/bundle/*.mjs`; rebuild without `-UseExistingWebDist`. |
| Browser output is incomplete | Check `build/browser` for `lile-browser.exe` and the WebView2 DLLs; rerun `installer/browser/build.ps1 -OutputDir <absolute-path>`. |
| Inno Setup signature check fails | Stop and inspect the downloaded Authenticode signer and SHA-256. Do not bypass either check. |
| `ISCC.exe` is not found | Use the pinned temporary compiler or pass `-CompilerRoot` pointing to a compatible compiler folder. |
| Existing host cannot stop for upgrade | Finish active jobs and retry. Do not force-kill the host. |
| Smoke check fails | Keep its output, identify the first failing check, repair that cause, and rerun with an isolated test install. |

## Administrator credential workflow

The utility under `admin/` is maintained and distributed separately from the client. See [admin/README.md](../admin/README.md) for its prerequisites and exact commands. In brief: install the Python requirements into an administrator-managed environment; run `py admin/encrypt.py encrypt` to create an encrypted packet and separate recovery file; protect those items and the password separately; verify decryption without revealing the key; then securely provide the packet and user instructions. Do not include the utility, raw key, recovery file, or password in the installer. Use a custom strong password; the utility documents its weak public default explicitly.

## CLI reference

The Windows console executable is `%LOCALAPPDATA%\Programs\lile\lile.exe`; the Start Menu launches its GUI companion. With the host running, common commands are:

```powershell
$lile = "$env:LOCALAPPDATA\Programs\lile\lile.exe"
& $lile doctor --json
& $lile check
& $lile run --workspace .\demo --engine claude --skill report --prompt "Summarize the demo sales"
& $lile list
& $lile status
& $lile preview --id <UUID> --path report.md
& $lile apply --id <UUID>
& $lile cancel --id <UUID>
& $lile stop
```

`run` prints the created task JSON, including its ID. Preview and review the intended file before `apply`. `doctor --json` reports local readiness and paths; it is not proof that a model request will succeed. Running Claude Code or Codex tasks requires Docker Desktop with its Linux engine; opening and editing documents does not.
