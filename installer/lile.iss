#ifndef AppVersion
  #define AppVersion "0.2.1"
#endif
#ifndef RepoRoot
  #define RepoRoot ".."
#endif
#ifndef BuildDir
  #define BuildDir "..\build"
#endif
#ifndef OutputDir
  #define OutputDir ".\dist"
#endif

[Setup]
AppId={{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}
AppName=lile
AppVersion={#AppVersion}
AppPublisher=lile
DefaultDirName={localappdata}\Programs\lile
DefaultGroupName=lile
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=lile-Setup
SetupIconFile={#RepoRoot}\installer\lile.ico
UninstallDisplayIcon={app}\lile-launcher.exe
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
Uninstallable=yes
ChangesEnvironment=no

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"; Flags: unchecked

[InstallDelete]
; Remove only known 0.2.0 Ordering runtime files during the platform migration.
Type: files; Name: "{app}\ordering\node.exe"
Type: files; Name: "{app}\ordering\NODE-LICENSE.txt"
Type: files; Name: "{app}\ordering\service.mjs"
Type: files; Name: "{app}\ordering\pdf.worker.mjs"
Type: files; Name: "{app}\ordering\dist\index.html"
Type: files; Name: "{app}\ordering\dist\sample-reports\SYNTHETIC_Reorder_Riverbend.csv"
Type: files; Name: "{app}\ordering\dist\sample-reports\SYNTHETIC_Other_Stores.csv"
Type: files; Name: "{app}\ordering\dist\sample-reports\SYNTHETIC_Future_Prices.csv"
Type: files; Name: "{app}\ordering\dist\sample-reports\SYNTHETIC_Current_Prices.csv"
Type: files; Name: "{app}\ordering\dist\assets\index-????????.js"
Type: files; Name: "{app}\ordering\dist\assets\index-????????.css"
Type: files; Name: "{app}\ordering\workers\lile-worker.exe"
Type: files; Name: "{app}\ordering\workers\Dockerfile"
Type: files; Name: "{app}\ordering\workers\forecast.py"
Type: files; Name: "{app}\ordering\workers\ocr.py"
Type: files; Name: "{app}\ordering\workers\requirements.txt"

[Files]
Source: "{#BuildDir}\lile.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#BuildDir}\lile-launcher.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#BuildDir}\runtime\*"; DestDir: "{app}\runtime"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\browser\*"; DestDir: "{app}\browser"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\docs\*"; DestDir: "{app}\docs"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\demo\*"; DestDir: "{app}\demo"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; Flags: dontcopy

[Icons]
Name: "{group}\lile"; Filename: "{app}\lile-launcher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\lile-launcher.exe"
Name: "{group}\Quickstart (English)"; Filename: "{app}\docs\Quickstart.en.html"
Name: "{group}\Quickstart (Simplified Chinese)"; Filename: "{app}\docs\Quickstart.zh-CN.html"
Name: "{autodesktop}\lile"; Filename: "{app}\lile-launcher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\lile-launcher.exe"; Tasks: desktopicon

[UninstallDelete]
; Intentionally do not remove {localappdata}\lile\data. User data survives uninstall and upgrades.

[Code]
const
  WebView2ClientKey = 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function WebView2RuntimeInstalled: Boolean;
var
  Version: String;
begin
  Result := (RegQueryStringValue(HKLM, WebView2ClientKey, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0')) or
            (RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  BootstrapperPath: String;
begin
  Result := '';
  { Ask the running service to stop gracefully before replacing executable files.
    `lile stop` refuses while jobs are active; never force-kill the host. }
  if RegKeyExists(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}_is1') or
     FileExists(ExpandConstant('{app}\lile.exe')) or
     FileExists(ExpandConstant('{app}\lile-launcher.exe')) then
  begin
    if not FileExists(ExpandConstant('{app}\lile.exe')) then
    begin
      Result := 'The existing lile installation is missing lile.exe. Restore the CLI file before upgrading.';
      exit;
    end;
    if not FileExists(ExpandConstant('{app}\lile-launcher.exe')) then
    begin
      Result := 'The existing lile installation is missing its launcher, so setup cannot stop the host safely. Restore the launcher before upgrading.';
      exit;
    end;
    if not Exec(ExpandConstant('{app}\lile-launcher.exe'), '--stop', '', SW_HIDE,
      ewWaitUntilTerminated, ResultCode) then
      Result := 'Could not request a graceful stop from the existing lile host. Confirm no active jobs, then retry.'
    else if ResultCode <> 0 then
      Result := 'The existing lile host could not stop cleanly. Finish active jobs, close the host, then retry.';
  end;
  if Result = '' then
  begin
    if not WebView2RuntimeInstalled then
    begin
      ExtractTemporaryFile('MicrosoftEdgeWebView2RuntimeInstallerX64.exe');
      BootstrapperPath := ExpandConstant('{tmp}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe');
      if not Exec(BootstrapperPath, '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
        Result := 'Could not start the verified Microsoft WebView2 Runtime installer. Confirm network access and retry setup.'
      else if ResultCode <> 0 then
        Result := 'Microsoft WebView2 Runtime setup did not complete. Retry setup after checking network access; no lile files were replaced.';
    end;
  end;
end;
