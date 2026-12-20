# Developer build guide

This guide covers the standalone Lite Cowork editor. Business applications, their launcher, and their service belong to the separate Lite Cowork Apps repository. A local build or check does not establish that a distributed installer passed acceptance.

## Prerequisites

- Windows 10 or 11, x64.
- PowerShell 7.4 or newer.
- Node.js 22.12+ and npm to build the frontend. End users need neither.
- Go 1.26.3 or newer in the Go 1.26 line.
- Network access for pinned build tools and installer dependencies.

## Build

From the repository root:

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.4.0
```

The build script stages the standalone host, UI, and installer. Inspect its output for the exact artifact path and digest. Do not assume that app-suite packages or business workers are part of the core installer.

The standard x64 setup embeds the Microsoft Evergreen WebView2 standalone installer. The build reuses the verified file in build/MicrosoftEdgeWebView2RuntimeInstallerX64.exe or downloads it on the build machine. To update the pin, resolve [Microsoft x64 standalone link](https://go.microsoft.com/fwlink/p/?LinkId=2124701), verify the Microsoft signature and update the resolved URL and SHA-256 together. Setup checks machine and user registration and installs the bundled runtime if missing.

For offline acceptance, use a disposable Windows x64 image without WebView2, disable networking before setup and verify runtime registration, launch and local editing. Repeat with an existing runtime. Remote AI services require a connection.

## Staged artifacts and published output

The build stages exactly two standalone executables, `build/Lite-Cowork.exe` and `build/Lite-Cowork-Launcher.exe`. These two files are the only standalone executables ever handed off. The installer renames them on install to `lile.exe` and `lile-launcher.exe`, so existing installations, shortcuts and the `lile` CLI name keep working.

A loose core executable is never a deliverable. The published output directory holds exactly `Lite-Cowork-Setup.exe` and `Lite-Cowork-Setup.exe.sha256`, and the checksum must equal the setup bytes. Any other file there, including a legacy `lile.exe` or a branded `Lite-Cowork.exe`, fails the build. `tests/branding.ps1` enforces the same contract across the build directory, the published directory and the candidate archives.

## Local verification

Run the checks documented by the repository and record their commands and results. For user-path acceptance, install the resulting setup in an isolated per-user profile and follow [G14](GOAL-G14.md). Capture the installer hash, source revision, dirty paths, Windows version, and observed file behavior. A passing unit check does not prove Save As behavior in the installed desktop build.

## Footprint and timing

Measure the actual standalone setup bytes and installed core files. Report whether shared Windows components such as WebView2 are excluded. Measure cold and warm launch to a defined ready state separately, with raw samples and machine details. Current targets are under 500 MB (500,000,000 bytes) including the offline runtime, ≤100 MiB installed footprint, cold P95 ≤3 seconds, and warm P95 ≤1.5 seconds. These remain goals until measured.
