#ifndef AppVersion
  #define AppVersion "0.4.0"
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
ChangesAssociations=yes
AppId={{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}
AppName=Lite Cowork
AppVersion={#AppVersion}
AppPublisher=Lite Cowork
DefaultDirName={localappdata}\Programs\Lite Cowork
UsePreviousAppDir=yes
DefaultGroupName=Lite Cowork
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=Lite-Cowork-Setup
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
#ifdef BundledLiteApps
Source: "{#BuildDir}\liteapps\News.liteapp"; DestDir: "{app}\liteapps"; Flags: ignoreversion
Source: "{#BuildDir}\liteapps\Ordering.liteapp"; DestDir: "{app}\liteapps"; Flags: ignoreversion
#endif
Source: "{#BuildDir}\Lite-Cowork-Launcher.exe"; DestName: "Cowork-Preflight.exe"; Flags: dontcopy
Source: "{#BuildDir}\Lite-Cowork.exe"; DestDir: "{app}"; DestName: "lile.exe"; Flags: ignoreversion
Source: "{#BuildDir}\Lite-Cowork-Launcher.exe"; DestDir: "{app}"; DestName: "lile-launcher.exe"; Flags: ignoreversion
Source: "{#BuildDir}\browser\*"; DestDir: "{app}\browser"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\docs\*"; DestDir: "{app}\docs"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\demo\*"; DestDir: "{app}\demo"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#BuildDir}\MicrosoftEdgeWebView2Setup.exe"; Flags: dontcopy nocompression

[Registry]
Root: HKCU; Subkey: "Software\Classes\.lileapp"; ValueType: string; ValueData: "LiteCowork.Package"; Flags: createvalueifdoesntexist uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.liteapp"; ValueType: string; ValueData: "LiteCowork.Package"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.lileapp\OpenWithProgids"; ValueType: none; ValueName: "LiteCowork.Package"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\LiteCowork.Package"; ValueType: string; ValueData: "Lite Cowork App"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\LiteCowork.Package\shell\open\command"; ValueType: string; ValueData: """{app}\lile-launcher.exe"" --liteapp ""%1"""

[Registry]
Root: HKCU; Subkey: "Software\Classes\.lileapp"; ValueType: string; ValueData: "LiteCowork.Package"; Flags: createvalueifdoesntexist uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.liteapp"; ValueType: string; ValueData: "LiteCowork.Package"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.lileapp\OpenWithProgids"; ValueType: none; ValueName: "LiteCowork.Package"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\LiteCowork.Package"; ValueType: string; ValueData: "Lite Cowork App"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\LiteCowork.Package\shell\open\command"; ValueType: string; ValueData: """{app}\lile-launcher.exe"" --liteapp ""%1"""

[Registry]
Root: HKCU; Subkey: "Software\Classes\.lileapp"; ValueType: string; ValueData: "LiteCowork.Package"; Flags: createvalueifdoesntexist uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.liteapp"; ValueType: string; ValueData: "LiteCowork.Package"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.lileapp\OpenWithProgids"; ValueType: none; ValueName: "LiteCowork.Package"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\LiteCowork.Package"; ValueType: string; ValueData: "Lite Cowork App"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\LiteCowork.Package\shell\open\command"; ValueType: string; ValueData: """{app}\lile-launcher.exe"" --liteapp ""%1"""

[Icons]
Name: "{group}\Lite Cowork connection check"; Filename: "{app}\lile-launcher.exe"; Parameters: "--diagnose"; WorkingDir: "{app}"
Name: "{group}\Lite Cowork"; Filename: "{app}\lile-launcher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\lile-launcher.exe"
Name: "{group}\Quickstart (English)"; Filename: "{app}\docs\Quickstart.en.html"
Name: "{group}\Quickstart (Simplified Chinese)"; Filename: "{app}\docs\Quickstart.zh-CN.html"
Name: "{autodesktop}\Lite Cowork"; Filename: "{app}\lile-launcher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\lile-launcher.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\lile-launcher.exe"; Parameters: "--diagnose"; Description: "Check local access and contact the saved AI server without a key"; Flags: postinstall unchecked skipifsilent nowait

[UninstallDelete]
; Intentionally do not remove {localappdata}\lile\data. User data survives uninstall and upgrades.

[Code]
const
  WebView2ClientKey = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ResultCode: Integer;
begin
  if CurUninstallStep <> usUninstall then
    exit;
  while True do
  begin
    if not FileExists(ExpandConstant('{app}\lile.exe')) then
      exit;
    if Exec(ExpandConstant('{app}\lile.exe'), 'revoke-mcp-all', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) then
      exit;
    if MsgBox('MCP access could not be revoked, so uninstall has stopped and no files or user data were removed. Save your work and close Lite Cowork windows, then choose Retry. Choose Cancel to leave the installation in place.', mbError, MB_RETRYCANCEL or MB_DEFBUTTON2) <> IDRETRY then
      Abort;
  end;
end;

function IsOwnedLegacyShortcut(const ShortcutPath, ExpectedTarget: String): Boolean;
var
  Shell, Link: Variant;
begin
  Result := False;
  if not FileExists(ShortcutPath) then exit;
  try
    Shell := CreateOleObject('WScript.Shell');
    Link := Shell.CreateShortcut(ShortcutPath);
    Result := (CompareText(ExpandFileName(Link.TargetPath), ExpandFileName(ExpectedTarget)) = 0)
      and (Trim(Link.Arguments) = '');
  except
    Result := False;
  end;
end;

procedure InitializeWizard;
begin
  { Rename only the former default group. A user-selected group is retained. }
  if CompareText(Trim(WizardForm.GroupEdit.Text), 'lile') = 0 then
    WizardForm.GroupEdit.Text := 'Lite Cowork';
  { The desktopicon task retains its original ID so Setup remembers the user's
    choice. The final installation directory is only known after this page. }
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  OldShortcut, ExpectedTarget, LegacyGroup: String;
begin
  if CurStep = ssPostInstall then
  begin
    ExpectedTarget := ExpandConstant('{app}\lile-launcher.exe');
    { Remove only shortcuts created by the old installer. User-created links and
      any non-default Start Menu group are left in place. }
    OldShortcut := ExpandConstant('{group}\lile.lnk');
    if IsOwnedLegacyShortcut(OldShortcut, ExpectedTarget) then DeleteFile(OldShortcut);
    LegacyGroup := ExpandConstant('{userprograms}\lile');
    OldShortcut := LegacyGroup + '\lile.lnk';
    if IsOwnedLegacyShortcut(OldShortcut, ExpectedTarget) then DeleteFile(OldShortcut);
    OldShortcut := LegacyGroup + '\Quickstart (English).lnk';
    if IsOwnedLegacyShortcut(OldShortcut, ExpandConstant('{app}\docs\Quickstart.en.html')) then DeleteFile(OldShortcut);
    OldShortcut := LegacyGroup + '\Quickstart (Simplified Chinese).lnk';
    if IsOwnedLegacyShortcut(OldShortcut, ExpandConstant('{app}\docs\Quickstart.zh-CN.html')) then DeleteFile(OldShortcut);
    if CompareText(ExpandConstant('{group}'), LegacyGroup) <> 0 then RemoveDir(LegacyGroup);
    OldShortcut := ExpandConstant('{autodesktop}\lile.lnk');
    if IsOwnedLegacyShortcut(OldShortcut, ExpectedTarget)
        and FileExists(ExpandConstant('{autodesktop}\Lite Cowork.lnk')) then DeleteFile(OldShortcut);
  end;
end;

function WebView2RuntimeInstalled: Boolean;
var
  Version: String;
begin
  Result := (RegQueryStringValue(HKLM32, WebView2ClientKey, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0')) or
            (RegQueryStringValue(HKCU, WebView2ClientKey, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'));
end;

function IsSHA256(const Value: String): Boolean;
var
  I: Integer;
  C: Char;
begin
  Result := Length(Value) = 64;
  if not Result then exit;
  for I := 1 to Length(Value) do
  begin
    C := Value[I];
    if not (((C >= '0') and (C <= '9')) or ((C >= 'a') and (C <= 'f')) or ((C >= 'A') and (C <= 'F'))) then
    begin
      Result := False;
      exit;
    end;
  end;
end;

function CompareVersions(V1, V2: String): Integer;
var
  P, N1, N2: Integer;
begin
  Result := 0;
  while (Result = 0) and ((V1 <> '') or (V2 <> '')) do
  begin
    P := Pos('.', V1);
    if P > 0 then begin N1 := StrToIntDef(Copy(V1, 1, P - 1), -1); Delete(V1, 1, P); end
    else if V1 <> '' then begin N1 := StrToIntDef(V1, -1); V1 := ''; end
    else N1 := 0;
    P := Pos('.', V2);
    if P > 0 then begin N2 := StrToIntDef(Copy(V2, 1, P - 1), -1); Delete(V2, 1, P); end
    else if V2 <> '' then begin N2 := StrToIntDef(V2, -1); V2 := ''; end
    else N2 := 0;
    if N1 < 0 then Result := -1
    else if N2 < 0 then Result := 1
    else if N1 < N2 then Result := -1
    else if N1 > N2 then Result := 1;
  end;
end;

function LegacyAppsPresent: Boolean;
var
  FindRec: TFindRec;
begin
  Result := False;
  if FindFirst(ExpandConstant('{localappdata}\lile\data\miniapps\*'), FindRec) then
  begin
    try
      repeat
        if (FindRec.Name <> '.') and (FindRec.Name <> '..') then
        begin
          Result := True;
          exit;
        end;
      until not FindNext(FindRec);
    finally
      FindClose(FindRec);
    end;
  end;
end;

function CoreNeedsLegacyTransition: Boolean;
var
  InstalledVersion: String;
begin
  if not LegacyAppsPresent then begin Result := False; exit; end;
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}_is1', 'DisplayVersion', InstalledVersion) then
  begin
    Result := True;
    exit;
  end;
  Result := CompareVersions(InstalledVersion, '0.4.0') < 0;
end;

function VerifyMigrationReceipt: Boolean;
var
  ReceiptPath, DataPath, TargetPath, TargetDataPath, LegacyDataPath, AppsRoot: String;
  InventoryPath, InventoryDataPath, InventoryHash: String;
  CoreVersion, InstalledVersion, AppsVersion, AppsInstallLocation: String;
  CoreLileHash, CoreLauncherHash, AppsLileHash, AppsLauncherHash: String;
  LegacyInventoryHash, TargetInventoryHash, BundleHash: String;
begin
  Result := False;
  DataPath := ExpandFileName(ExpandConstant('{localappdata}\lite-cowork-apps\data'));
  ReceiptPath := ExpandFileName(DataPath + '\migration\ready.ini');
  if not FileExists(ReceiptPath) then exit;
  if CompareText(GetIniString('migration', 'format', '', ReceiptPath), 'lite-cowork-migration-v1') <> 0 then exit;
  if CompareText(GetIniString('migration', 'status', '', ReceiptPath), 'READY') <> 0 then exit;
  CoreVersion := GetIniString('migration', 'core_version', '', ReceiptPath);
  if CoreVersion = '' then exit;
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}_is1', 'DisplayVersion', InstalledVersion) then exit;
  if CompareText(CoreVersion, InstalledVersion) <> 0 then exit;
  TargetPath := ExpandFileName(GetIniString('migration', 'target_dir', '', ReceiptPath));
  TargetDataPath := ExpandFileName(GetIniString('migration', 'target_data_dir', '', ReceiptPath));
  if CompareText(TargetPath, ExpandFileName(ExpandConstant('{app}'))) <> 0 then exit;
  if CompareText(TargetDataPath, DataPath) <> 0 then exit;
  AppsRoot := ExpandFileName(GetIniString('migration', 'apps_root', '', ReceiptPath));
  if CompareText(AppsRoot, ExpandFileName(ExpandConstant('{localappdata}\Programs\lite-cowork-apps'))) <> 0 then exit;
  AppsVersion := GetIniString('migration', 'apps_version', '', ReceiptPath);
  if AppsVersion = '' then exit;
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{1B6C0D9A-2D63-4E89-9C46-90D041B7842A}_is1', 'DisplayVersion', InstalledVersion) then exit;
  if CompareText(AppsVersion, InstalledVersion) <> 0 then exit;
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{1B6C0D9A-2D63-4E89-9C46-90D041B7842A}_is1', 'InstallLocation', AppsInstallLocation) then exit;
  if CompareText(RemoveBackslashUnlessRoot(ExpandFileName(AppsInstallLocation)), AppsRoot) <> 0 then exit;
  LegacyDataPath := ExpandFileName(GetIniString('migration', 'legacy_data_dir', '', ReceiptPath));
  if CompareText(LegacyDataPath, ExpandFileName(ExpandConstant('{localappdata}\lile\data'))) <> 0 then exit;
  LegacyInventoryHash := GetIniString('migration', 'legacy_inventory_sha256', '', ReceiptPath);
  TargetInventoryHash := GetIniString('migration', 'target_inventory_sha256', '', ReceiptPath);
  BundleHash := GetIniString('migration', 'bundle_manifest_sha256', '', ReceiptPath);
  if (not IsSHA256(LegacyInventoryHash)) or (not IsSHA256(TargetInventoryHash)) or (not IsSHA256(BundleHash)) then exit;
  InventoryPath := ExpandFileName(DataPath + '\migration\target-inventory.ini');
  if not FileExists(InventoryPath) then exit;
  if CompareText(GetIniString('inventory', 'format', '', InventoryPath), 'lite-cowork-migration-data-v1') <> 0 then exit;
  InventoryDataPath := ExpandFileName(GetIniString('inventory', 'data_dir', '', InventoryPath));
  InventoryHash := GetIniString('inventory', 'sha256', '', InventoryPath);
  if CompareText(InventoryDataPath, DataPath) <> 0 then exit;
  if CompareText(InventoryHash, TargetInventoryHash) <> 0 then exit;
  CoreLileHash := GetIniString('migration', 'core_lile_sha256', '', ReceiptPath);
  CoreLauncherHash := GetIniString('migration', 'core_launcher_sha256', '', ReceiptPath);
  AppsLileHash := GetIniString('migration', 'apps_lile_sha256', '', ReceiptPath);
  AppsLauncherHash := GetIniString('migration', 'apps_launcher_sha256', '', ReceiptPath);
  if (not IsSHA256(CoreLileHash)) or (not IsSHA256(CoreLauncherHash)) or
     (not IsSHA256(AppsLileHash)) or (not IsSHA256(AppsLauncherHash)) then exit;
  if not FileExists(ExpandConstant('{app}\lile.exe')) then exit;
  if not FileExists(ExpandConstant('{app}\lile-launcher.exe')) then exit;
  if CompareText(GetSHA256OfFile(ExpandConstant('{app}\lile.exe')), CoreLileHash) <> 0 then exit;
  if CompareText(GetSHA256OfFile(ExpandConstant('{app}\lile-launcher.exe')), CoreLauncherHash) <> 0 then exit;
  if not FileExists(AppsRoot + '\lile.exe') then exit;
  if not FileExists(AppsRoot + '\lile-launcher.exe') then exit;
  if CompareText(GetSHA256OfFile(AppsRoot + '\lile.exe'), AppsLileHash) <> 0 then exit;
  if CompareText(GetSHA256OfFile(AppsRoot + '\lile-launcher.exe'), AppsLauncherHash) <> 0 then exit;
  Result := True;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  RuntimePath: String;
  FrameworkRelease: Cardinal;
  NeedsWebView2: Boolean;
begin
  Result := '';
  { The WinForms host uses the net462 WebView2 assemblies. Check the
    Windows component before attempting to stop a previous installation. }
  if (not RegQueryDWordValue(HKLM32, 'SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full', 'Release', FrameworkRelease)) or
     (FrameworkRelease < 394802) then
  begin
    Result := 'Lite Cowork needs the Windows .NET Framework 4.6.2 or newer. Repair the Windows .NET Framework component or update Windows, then retry setup.';
    exit;
  end;
  NeedsWebView2 := not WebView2RuntimeInstalled;
  if NeedsWebView2 and
     (MsgBox('小一需要 Microsoft Edge WebView2 才能显示界面。现在联网下载并安装吗？', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES) then
  begin
    Result := 'WebView2 未安装。请检查网络，或先用 Lite Cowork 依赖安装包安装 WebView2，再重试。';
    exit;
  end;
  { Refuse to replace an installation that still owns legacy apps
    unless the separate migration flow left a receipt for this exact
    target tree and preserved user-data root. This check runs before --stop. }
  if CoreNeedsLegacyTransition and (not VerifyMigrationReceipt) then
  begin
    Result := 'This version still has installed apps. Run Lite Cowork Offline Upgrade before updating the editor. Your existing installation has been kept.';
    exit;
  end;
  { Ask the running service to stop gracefully before replacing executable files.
    `lile stop` refuses while jobs are active; never force-kill the host. }
  if RegKeyExists(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{E3A63C62-5D9D-40C6-9A22-7D56B8C82F17}_is1') or
     FileExists(ExpandConstant('{app}\lile.exe')) or
     FileExists(ExpandConstant('{app}\lile-launcher.exe')) then
  begin
    if not FileExists(ExpandConstant('{app}\lile.exe')) then
    begin
      Result := 'The existing Lite Cowork installation is missing lile.exe. Restore the CLI file before upgrading.';
      exit;
    end;
    if not FileExists(ExpandConstant('{app}\lile-launcher.exe')) then
    begin
      Result := 'The existing Lite Cowork installation is missing its launcher, so setup cannot stop the host safely. Restore the launcher before upgrading.';
      exit;
    end;
    if not Exec(ExpandConstant('{app}\lile-launcher.exe'), '--stop', '', SW_HIDE,
      ewWaitUntilTerminated, ResultCode) then
      Result := 'Could not request a graceful stop from the existing Lite Cowork host. Confirm no active jobs, then retry.'
    else if ResultCode <> 0 then
      Result := 'The existing Lite Cowork host could not stop cleanly. Finish active jobs, close the host, then retry.';
  end;
  if Result <> '' then exit;
  { Probe only the configured loopback port after the previous host exits.
    The optional AI connection check runs separately after installation. }
  ExtractTemporaryFile('Cowork-Preflight.exe');
  if not Exec(ExpandConstant('{tmp}\Cowork-Preflight.exe'), '--check-loopback', '', SW_HIDE,
      ewWaitUntilTerminated, ResultCode) then
    Result := 'Windows could not start the local connection check. Check the setup file and application control policy.'
  else case ResultCode of
    0: Result := '';
    10: Result := 'Invalid LILE_PORT. Set a port from 1 to 65535 or remove the variable to use 17841, then restart setup.';
    11: Result := 'The local port is in use. Save work and close Lite Cowork, or choose a free LILE_PORT (default 17841) and restart setup.';
    12: Result := 'Windows could not reserve the local port. Check port reservations and security policy for 127.0.0.1, or set LILE_PORT to a free port and restart setup.';
    13: Result := 'Windows blocked the local connection check. Ask your administrator to check loopback access to 127.0.0.1. No inbound network rule is needed.';
    else Result := 'The local connection check failed. Check Windows Security protection history, then retry setup.';
  end;
  if Result = '' then
  begin
    if NeedsWebView2 then
    begin
      ExtractTemporaryFile('MicrosoftEdgeWebView2Setup.exe');
      RuntimePath := ExpandConstant('{tmp}\MicrosoftEdgeWebView2Setup.exe');
      if not Exec(RuntimePath, '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
        Result := 'WebView2 未安装。请检查网络，或先用 Lite Cowork 依赖安装包安装 WebView2，再重试。'
      else if not WebView2RuntimeInstalled then
        Result := 'WebView2 未安装。请检查网络，或先用 Lite Cowork 依赖安装包安装 WebView2，再重试。';
    end;
  end;
end;
