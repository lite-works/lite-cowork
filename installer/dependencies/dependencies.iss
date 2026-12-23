#ifndef AppVersion
#define AppVersion "1.0.0"
#endif
#ifndef PayloadDir
#define PayloadDir "..\..\build\dependency-installer\payload"
#endif
#ifndef OutputDir
#define OutputDir "..\..\build\dependency-installer\dist"
#endif
[Setup]
AppId={{1C0B36ED-108A-4C1C-9817-7BE0F4058F3A}
AppName=Lite Cowork 依赖安装
AppVersion={#AppVersion}
DefaultDirName={localappdata}\LiteCowork\Dependencies\current
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=Lite-Cowork-Dependencies-Setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
Uninstallable=yes
ChangesEnvironment=no
DisableProgramGroupPage=yes
[Messages]
SelectTasksLabel2=已为你选中缺失或需要更新的组件。确认后，只安装勾选项。
[Tasks]
Name: "windowsMcp"; Description: "Windows MCP"; GroupDescription: "组件："; Flags: unchecked
Name: "node"; Description: "Node.js"; GroupDescription: "组件："; Flags: unchecked
Name: "chromeMcp"; Description: "Chrome DevTools MCP"; GroupDescription: "组件："; Flags: unchecked
Name: "webview2"; Description: "Microsoft WebView2 Evergreen Runtime"; GroupDescription: "组件："; Flags: unchecked
[Files]
Source: "{#PayloadDir}\windows-mcp.exe"; DestDir: "{app}"; Flags: ignoreversion; Tasks: windowsMcp
Source: "{#PayloadDir}\node.exe"; DestDir: "{app}"; Flags: ignoreversion; Tasks: node
Source: "{#PayloadDir}\chrome-devtools\*"; DestDir: "{app}\chrome-devtools"; Flags: ignoreversion recursesubdirs createallsubdirs; Tasks: chromeMcp
Source: "{#PayloadDir}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; DestDir: "{app}"; Flags: ignoreversion; Tasks: webview2
Source: "{#PayloadDir}\THIRD_PARTY_NOTICES.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PayloadDir}\VERSIONS.txt"; DestDir: "{app}"; Flags: ignoreversion; Tasks: windowsMcp
Source: "{#PayloadDir}\NODE-LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PayloadDir}\python-dependency-versions.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PayloadDir}\lite-dependency-check.exe"; Flags: dontcopy
[Run]
Filename: "{app}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; Description: "Microsoft WebView2 Evergreen Runtime setup"; Flags: postinstall waituntilterminated runasoriginaluser; Tasks: webview2
[Code]
var CheckData: String;
function CheckJson(const Selection: String): String;
var ExePath, OutPath, Params: String; Code: Integer; Data: AnsiString;
begin
  ExePath := ExpandConstant('{tmp}\lite-dependency-check.exe');
  if not FileExists(ExePath) then ExtractTemporaryFile('lite-dependency-check.exe');
  OutPath := ExpandConstant('{tmp}\lile-dependency-check.json');
  Params := '--out "' + OutPath + '"';
  if Selection <> #1 then Params := Params + ' --selected "' + Selection + '"';
  if not Exec(ExePath, Params, '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then begin Result := ''; exit; end;
  if LoadStringFromFile(OutPath, Data) then Result := String(Data) else Result := '';
end;
function ValueAfter(const Json, Key: String): String;
var P, Q: Integer;
begin
  Result := ''; P := Pos(Key, Json); if P = 0 then exit;
  P := P + Length(Key); Q := P;
  while (Q <= Length(Json)) and (Json[Q] <> '"') do Q := Q + 1;
  if Q > P then Result := Copy(Json, P, Q-P);
end;
function DisplayStatus(const Status: String): String;
begin
  if Status = 'ready' then Result := '已安装'
  else if Status = 'incompatible' then Result := '需要更新'
  else if Status = 'missing' then Result := '未安装'
  else Result := '请手动核对';
end;
function ComponentStatus(const Json, ID: String): String;
var P: Integer; Tail: String;
begin
  Result := 'unknown'; P := Pos('"id":"' + ID + '"', Json); if P = 0 then exit;
  Tail := Copy(Json, P, 512); Result := ValueAfter(Tail, '"status":"');
end;
function FindTask(const Name: String): Integer;
var I: Integer;
begin
  Result := -1;
  for I := 0 to WizardForm.TasksList.Items.Count - 1 do if Pos(Name, WizardForm.TasksList.Items[I]) > 0 then begin Result := I; exit; end;
end;
procedure SetTask(const Name, Status: String; SelectMissing: Boolean);
var I: Integer;
begin
  I := FindTask(Name); if I < 0 then exit;
  WizardForm.TasksList.Items[I] := Name + ' — ' + DisplayStatus(Status);
  WizardForm.TasksList.Checked[I] := SelectMissing and ((Status = 'missing') or (Status = 'incompatible'));
end;
function UserSelection: String;
var M: Integer;
begin
  Result := ''; M := FindTask('Windows MCP'); if (M >= 0) and WizardForm.TasksList.Checked[M] then Result := Result + 'windows-mcp,';
  M := FindTask('Node.js'); if (M >= 0) and WizardForm.TasksList.Checked[M] then Result := Result + 'node,';
  M := FindTask('Chrome DevTools MCP'); if (M >= 0) and WizardForm.TasksList.Checked[M] then Result := Result + 'chrome-mcp,';
  M := FindTask('Microsoft WebView2 Evergreen Runtime'); if (M >= 0) and WizardForm.TasksList.Checked[M] then Result := Result + 'webview2,';
end;
procedure CreateGuideLinks; forward;
procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpSelectTasks then begin
    CheckData := CheckJson(#1);
    if CheckData = '' then begin MsgBox('检查结果不可用，无法安全继续安装。', mbError, MB_OK); exit; end;
    SetTask('Windows MCP', ComponentStatus(CheckData, 'windows-mcp'), True);
    SetTask('Node.js', ComponentStatus(CheckData, 'node'), True);
    SetTask('Chrome DevTools MCP', ComponentStatus(CheckData, 'chrome-mcp'), True);
    SetTask('Microsoft WebView2 Evergreen Runtime', ComponentStatus(CheckData, 'webview2'), True);
    CreateGuideLinks;
    if (Pos('"noOp":true', CheckData) > 0) and (Pos('"needsReview":false', CheckData) > 0) then MsgBox('依赖已就绪，无需安装。', mbInformation, MB_OK);
  end;
end;
function NextButtonClick(CurPageID: Integer): Boolean;
var Selected, Report: String;
begin
  Result := True;
  if CurPageID = wpSelectTasks then begin
    Selected := UserSelection;
    Report := CheckJson(Selected);
    if Report = '' then begin MsgBox('检查结果不可用，无法安全继续安装。', mbError, MB_OK); Result := False; exit; end;
    if Pos('"blocked":true', Report) > 0 then begin
      MsgBox('Chrome DevTools MCP 需要 Node.js，请一并勾选或先安装兼容版本。', mbError, MB_OK);
      Result := False;
    end;
  end;
end;


procedure CurStepChanged(CurStepID: TSetupStep);
var J: String; Failed: Boolean;
begin
  if CurStepID <> ssDone then exit;
  J := CheckJson(#1);
  if J = '' then begin
    SaveStringToFile(ExpandConstant('{app}\dependency-check-results.json'), '{"error":"check failed"}', False);
    MsgBox('部分组件未就绪，请查看检查结果。', mbError, MB_OK);
    exit;
  end;
  SaveStringToFile(ExpandConstant('{app}\dependency-check-results.json'), J, False);
  Failed := False;
  if WizardIsTaskSelected('windowsMcp') and (ComponentStatus(J, 'windows-mcp') <> 'ready') then Failed := True;
  if WizardIsTaskSelected('node') and (ComponentStatus(J, 'node') <> 'ready') then Failed := True;
  if WizardIsTaskSelected('chromeMcp') and (ComponentStatus(J, 'chrome-mcp') <> 'ready') then Failed := True;
  if WizardIsTaskSelected('webview2') and (ComponentStatus(J, 'webview2') <> 'ready') then Failed := True;
  if Failed then MsgBox('部分组件未就绪，请查看检查结果。', mbError, MB_OK);
end;

var ChromeGuideButton, DockerGuideButton: TNewButton;
var DockerInfoLabel: TNewStaticText;
procedure ChromeGuideClick(Sender: TObject);
var Code: Integer;
begin ShellExec('open', 'https://www.google.com/chrome/', '', '', SW_SHOWNORMAL, ewNoWait, Code); end;
procedure DockerGuideClick(Sender: TObject);
var Code: Integer;
begin ShellExec('open', 'https://www.docker.com/products/docker-desktop/', '', '', SW_SHOWNORMAL, ewNoWait, Code); end;
procedure CreateGuideLinks;
var ParentControl: TWinControl;
begin
  if ChromeGuideButton <> nil then exit;
  ParentControl := WizardForm.TasksList.Parent;
  DockerInfoLabel := TNewStaticText.Create(WizardForm);
  DockerInfoLabel.Parent := ParentControl;
  DockerInfoLabel.Left := WizardForm.TasksList.Left;
  DockerInfoLabel.Top := WizardForm.TasksList.Top + WizardForm.TasksList.Height + ScaleY(8);
  DockerInfoLabel.Caption := '当前执行自动化任务需要 Docker 的 Linux 容器模式。聊天和基础文本编辑可跳过。';
  ChromeGuideButton := TNewButton.Create(WizardForm);
  ChromeGuideButton.Parent := ParentControl;
  ChromeGuideButton.Left := WizardForm.TasksList.Left;
  ChromeGuideButton.Top := DockerInfoLabel.Top + ScaleY(24);
  ChromeGuideButton.Width := ScaleX(190);
  ChromeGuideButton.Caption := 'Chrome（官方安装）';
  ChromeGuideButton.OnClick := @ChromeGuideClick;
  DockerGuideButton := TNewButton.Create(WizardForm);
  DockerGuideButton.Parent := ParentControl;
  DockerGuideButton.Left := ChromeGuideButton.Left + ChromeGuideButton.Width + ScaleX(8);
  DockerGuideButton.Top := ChromeGuideButton.Top;
  DockerGuideButton.Width := ScaleX(220);
  DockerGuideButton.Caption := 'Docker Desktop（官方安装）';
  DockerGuideButton.OnClick := @DockerGuideClick;
end;
