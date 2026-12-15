# Windows WebView2 host

This folder builds the small Windows browser executable used by the native
launcher. It targets the in-box .NET Framework 4.8 compiler and runs on the
Windows .NET Framework; it does not bundle a separate .NET runtime.

Build the staged files into an absolute output directory:

```powershell
pwsh -NoProfile -File .\installer\browser\build.ps1 -OutputDir C:\absolute\path\browser
```

The script downloads Microsoft.Web.WebView2 1.0.4370.26, verifies the pinned
SHA512, then stages `lile-browser.exe`, the WebView2 Core and WinForms
assemblies, the x64 `WebView2Loader.dll`, and the package notices side by side.
The target machine still needs the Microsoft Edge WebView2 Evergreen Runtime.

Supported launch modes:

- `lile-browser.exe --app <URL>` opens the local Lite Cowork app. The app URL must be
  HTTP(S) on a loopback host.
- `lile-browser.exe --browse <URL>` opens an external HTTP(S) page. It rejects
  loopback addresses and non-HTTP(S) schemes.

The app and external tabs use separate WebView2 user data folders below
`%LOCALAPPDATA%\lile\browser-data`. App tabs stay on their exact local origin.
Links to another origin open in an external tab within the same window; links
between local app routes open another app tab. External tabs cannot navigate or
make subresource requests to the app origin or loopback hosts. App-owned `blob:`
URLs are allowed for generated previews and downloads. External downloads and
permissions are denied.

The local workspace opens without browser toolbar, tab-strip, or status-bar
clutter. External web tabs retain their navigation and tabs. In the browser,
`Ctrl+L` focuses the address field, `Ctrl+T` opens a new tab, `Ctrl+W` closes a
tab, `Ctrl+R` reloads, and `Alt+Left` / `Alt+Right` navigate history. Press
`Ctrl+L` in the workspace to open a web tab and focus its address field.

The host uses Windows Per-Monitor-V2 DPI awareness and WinForms DPI autoscaling.
Its window icon selects a frame for the current monitor DPI from the embedded
ICO. `installer/generate-icon.ps1` derives the fixed Windows frame set and the
512px web icon from the byte-preserved `installer/lite-cowork-icon-source.png`;
the swifts retain their existing scale on a white tile with antialiased 21%-radius
corners and transparent exterior pixels. Pass `-PreviewPath <path>` to create a
local actual-size before/after light/dark comparison sheet.

Run the controlled navigation check after building:

```powershell
pwsh -NoProfile -File .\installer\browser\smoke.ps1 -BrowserPath C:\absolute\path\browser\lile-browser.exe
```

For a noninteractive PE and icon-resource check that does not start the host:

```powershell
pwsh -NoProfile -File .\tests\browser-host-assets.ps1 -BrowserPath C:\absolute\path\browser\lile-browser.exe
```

The smoke check uses local fixture servers and a temporary WebView2 profile
under ignored `build\browser-smoke`; it verifies local app navigation,
new-window routing, profile cookie isolation, app-origin and file-scheme
blocking, back/forward/reload controls, and the outgoing request log.
