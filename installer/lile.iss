#ifndef AppVersion
  #define AppVersion "0.1.0"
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

[Files]
Source: "{#BuildDir}\lile.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#BuildDir}\lile-launcher.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#BuildDir}\ordering\*"; DestDir: "{app}\ordering"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\browser\*"; DestDir: "{app}\browser"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\lile"; Filename: "{app}\lile-launcher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\lile-launcher.exe"
Name: "{autodesktop}\lile"; Filename: "{app}\lile-launcher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\lile-launcher.exe"; Tasks: desktopicon

[UninstallDelete]
; Intentionally do not remove {localappdata}\lile\data. User data survives uninstall and upgrades.

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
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
end;
