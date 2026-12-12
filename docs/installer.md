# Windows installer

The Windows package is a per-user install. It needs no administrator access and installs by default to `%LOCALAPPDATA%\Programs\lile`. Application data belongs in `%LOCALAPPDATA%\lile\data`; uninstall leaves that directory in place. Start Menu shortcuts launch `lile-launcher.exe`, a small GUI-subsystem program that runs `lile.exe serve --open` without opening a console window. The normal `lile.exe` remains a console CLI.

## Build

Supported build host: Windows 10 or 11, x64. Install Go 1.26.3 or newer in the Go 1.26 line and Node.js 22 LTS with npm. A standard build needs network access for `npm ci`, the pinned `rsrc` icon tool, and the official Inno Setup compiler release. The installer smoke check additionally needs Python 3 with its standard `sqlite3` module. No signing certificate is required; the generated setup hash is for integrity checks, not publisher identity.

From the repository root, run:

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.1.0
```

The script runs `npm ci` and `npm run build` in `web`, builds the console CLI and hidden GUI launcher, embeds the custom icon in the launcher executable, compiles the fixed `installer\dist\lile-Setup.exe` package, and writes `lile-Setup.exe.sha256`. The compiler is pinned to Inno Setup 7.1.1 x64 (SHA-256 `8A5A6711C3766A6E5FB74F280BA0E3551E719CE94538D901FDBD1F8F9920B3F0`). If not already installed, the script downloads the official signed release to a unique temporary directory, checks the pinned SHA-256, Authenticode status, and `Pyrsys B.V.` signer, installs it silently into that temporary directory, then runs its quiet uninstaller and removes the temporary files. To use an existing compiler, pass `-CompilerRoot <folder-containing-ISCC.exe>`; it must report the pinned version and will be left installed. For a frontend bundle already built by another agent, add `-UseExistingWebDist`; the script checks `web\dist\index.html` and does not run npm.

All frontend runtime files must be embedded into the Go application at build time. The installer contains only the two application executables; it does not install Node.js or fetch runtime files. Confirm the application embeds the generated frontend before considering the package release ready.

## Install, upgrade, and uninstall

Run `lile-Setup.exe` as the current Windows user. Setup creates a Start Menu shortcut; the optional desktop shortcut is unchecked by default. Its icon comes from the installed launcher executable, so the shortcut does not depend on the build machine or an extra icon file. Setup never requests elevation. Re-running setup upgrades the same stable application ID in place and preserves `%LOCALAPPDATA%\lile\data`.

Before replacing the executables, setup checks the per-user install record and verifies both existing binaries are present, then invokes the GUI launcher with `--stop`. The launcher runs `lile.exe stop --port <port>` in the background, with `LILE_DATA_DIR` defaulted to `%LOCALAPPDATA%\lile\data` and `LILE_PORT` defaulted to `17841` when unset. The CLI reports a refusal if jobs are active. Since its successful stop response is asynchronous, the launcher waits until the loopback port closes (up to 15 seconds); only then does setup proceed. Missing binaries, active jobs, or a host that does not close make setup fail without replacing files. Let jobs finish and retry, or restore missing files before upgrading. Setup does not force-terminate the host or active jobs.

Uninstall through **Settings → Apps → Installed apps → lile → Uninstall**, or run the installed `unins*.exe`. Uninstall removes the program and shortcuts but deliberately keeps `%LOCALAPPDATA%\lile\data`. To roll back an upgrade, install an earlier trusted setup with the same application ID; the user data remains available. Removing data is a separate, manual action: inspect the folder and back up anything needed before deleting `%LOCALAPPDATA%\lile\data`.

## Isolated smoke check

After building a real setup, run the install/upgrade/uninstall check from PowerShell:

```powershell
$previous = Join-Path $env:TEMP 'lile-previous-Setup.exe'
Copy-Item .\installer\dist\lile-Setup.exe $previous
# Build the newer candidate, then run the isolated lifecycle check.
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.1.1
pwsh -NoProfile -File .\installer\smoke.ps1 -SetupPath $previous -UpgradeSetupPath .\installer\dist\lile-Setup.exe
```

For a true version-to-version upgrade check, pass the previous setup as `-SetupPath` and the candidate as `-UpgradeSetupPath`. The smoke script refuses to run if another per-user `lile` install is registered. It installs under a unique temporary program directory and Start Menu group, selects a free loopback port, and uses an isolated temporary data directory. It checks the installed shortcut and icon target, runs `lile doctor --json` without any real credential, starts and gracefully stops a real isolated host, confirms the launcher waits for the listener and process to exit, and tests that upgrades refuse a missing CLI and a simulated stop refusal. Its controlled SQLite fixture includes a project plus a terminal task and event; the script checks those rows after install, upgrade, and uninstall. Finally it removes its temporary install and verifies the uninstall registration, Start Menu group, and desktop state. It does not use the default port or real secrets. A passing result begins `PASS:`. The check fails if installation, discovery, the GUI shortcut, isolated host shutdown, refusal handling, database preservation, upgrade, uninstall, or cleanup fails.

The `doctor --json` command is the caller-facing smoke entry point. A second independent check of the returned result is successful JSON parsing in PowerShell (`ConvertFrom-Json`) and confirmation that its data path is the isolated folder and no key is present. The controlled live-host phase validates local startup and shutdown; it does not establish that a browser can reach a remote Tailnet service or that every frontend asset renders.

## Troubleshooting

| Symptom | Diagnostic | Repair and repeat |
| --- | --- | --- |
| Build says `web/package-lock.json` is missing | Check `Test-Path .\web\package-lock.json` | Restore the committed npm lock file, then rerun the build. Do not replace `npm ci` with an unpinned install. |
| Compiler signature verification fails | Check the downloaded file with `Get-AuthenticodeSignature <file>` | Delete the temporary download and retry from the official GitHub release. Stop if its signature is invalid or the publisher is unexpected. |
| `ISCC.exe` is not found | Check the folder passed as `-CompilerRoot` | Pass the folder containing `ISCC.exe`, or rerun without that option to use the pinned temporary compiler. |
| Setup cannot stop the existing host | Run `<install folder>\lile.exe stop` in PowerShell to see its response | Finish active work and retry setup. Do not force-kill the process. |
| Smoke says the health check failed | Run the installed `lile.exe doctor --json` with `LILE_DATA_DIR` pointing to the smoke data directory | Fix the reported application issue and rerun the smoke check. The script removes its temporary data on exit. |
| Setup starts but the shortcut opens a console | Inspect shortcut target and confirm `lile-launcher.exe` has the Windows GUI subsystem | Rebuild the launcher with `-ldflags '-H=windowsgui'`, rebuild setup, then rerun the smoke check. |
