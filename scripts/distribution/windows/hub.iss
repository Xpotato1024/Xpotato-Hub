#ifndef HubExePath
  #error Supply HubExePath as the absolute path to the verified Hub executable.
#endif
#ifndef NodeLicensePath
  #error Supply NodeLicensePath as the absolute path to LICENSE from the matching official Node.js distribution.
#endif
#ifndef HubOutputDir
  #error Supply HubOutputDir as an absolute directory outside the checkout.
#endif
#ifndef HubLicensePath
  #error Supply HubLicensePath as the absolute path to the verified Apache License 2.0 file.
#endif

#define HubVersion "1.0.0"
#ifdef GuiConsentPilot
  #ifndef PilotDataRoot
    #error GuiConsentPilot requires PilotDataRoot.
  #endif
  #define HubAppId "{{D65AC953-8492-4E42-B911-CBE8BAC8FBB2}"
  #define HubName "Xpotato Hub (GUI Pilot)"
  #define HubGroup "Xpotato Hub GUI Pilot"
  #define HubInstallDir PilotDataRoot + "\program"
  #define HubOutputName "xpotato-hub-gui-pilot-setup-x64"
#elif defined(PilotDataRoot)
  #define HubAppId "{{AC224F5C-A6E6-455C-A7FF-05FB1CFA1CB7}"
  #define HubName "Xpotato Hub (Pilot)"
  #define HubGroup "Xpotato Hub Pilot"
  #define HubInstallDir "{localappdata}\Xpotato\hub-pilot"
  #define HubOutputName "xpotato-hub-pilot-setup-x64"
#else
  #define HubAppId "{{684AF5D7-107A-4EF8-8766-7B6FE22164F1}"
  #define HubName "Xpotato Hub"
  #define HubGroup "Xpotato Hub"
  #define HubInstallDir "{localappdata}\Xpotato\hub"
  #define HubOutputName "xpotato-hub-setup-x64"
#endif

[Setup]
AppId={#HubAppId}
AppName={#HubName}
AppVersion={#HubVersion}
LicenseFile={#HubLicensePath}
DefaultDirName={#HubInstallDir}
DefaultGroupName={#HubGroup}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
DisableDirPage=yes
DisableProgramGroupPage=yes
UsePreviousAppDir=no
UsePreviousGroup=no
CloseApplications=no
RestartApplications=no
Uninstallable=yes
#ifdef GuiConsentPilot
; The unpacked CI build lets the harness address the wizard by its exact process ID.
; https://jrsoftware.org/inno-setup/documentation/topic_setup_usesetupldr.htm
UseSetupLdr=no
AppVerName={#HubName}
CreateUninstallRegKey=no
#else
CreateUninstallRegKey=yes
#endif
OutputDir={#HubOutputDir}
OutputBaseFilename={#HubOutputName}

[Files]
Source: "{#HubExePath}"; DestDir: "{app}"; DestName: "xpotato-hub.exe"; Flags: ignoreversion
Source: "{#HubLicensePath}"; DestDir: "{app}"; DestName: "LICENSE"; Flags: ignoreversion
Source: "..\..\..\NOTICE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\..\THIRD_PARTY_NOTICES.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\..\third_party\xdg-core\LICENSE"; DestDir: "{app}\licenses\xdg-core"; Flags: ignoreversion
Source: "..\..\..\third_party\xdg-core\NOTICE"; DestDir: "{app}\licenses\xdg-core"; Flags: ignoreversion
Source: "..\..\..\third_party\xdg-core\PROVENANCE.json"; DestDir: "{app}\licenses\xdg-core"; Flags: ignoreversion
Source: "..\..\..\third_party\xdg-core\SOURCE.json"; DestDir: "{app}\licenses\xdg-core"; Flags: ignoreversion
Source: "..\..\..\third_party\xdg-core\licenses\hub\LICENSE"; DestDir: "{app}\licenses\xdg-core\licenses\hub"; Flags: ignoreversion
Source: "..\..\..\third_party\xdg-core\licenses\hub\NOTICE"; DestDir: "{app}\licenses\xdg-core\licenses\hub"; Flags: ignoreversion
Source: "{#NodeLicensePath}"; DestDir: "{app}\licenses"; DestName: "Node-LICENSE.txt"; Flags: ignoreversion
Source: "..\..\..\third_party\dads\LICENSE"; DestDir: "{app}\licenses"; DestName: "DADS-LICENSE.txt"; Flags: ignoreversion
Source: "..\..\..\third_party\dads\SOURCE.json"; DestDir: "{app}\licenses"; DestName: "DADS-SOURCE.json"; Flags: ignoreversion

#ifdef PilotDataRoot
[CustomMessages]
  #ifdef GuiConsentPilot
HubPilotDataRoot={#PilotDataRoot}\data
  #else
HubPilotDataRoot={#PilotDataRoot}
  #endif
#else
[Icons]
Name: "{group}\Xpotato Hub"; Filename: "{app}\xpotato-hub.exe"; Parameters: "--data ""{localappdata}\Xpotato\data\hub\tasks.json"" --port 4317"; WorkingDir: "{app}"
#endif

[Code]
const
  InvalidFileAttributes = -1;
  FileAttributeDirectory = $10;
  ErrorFileNotFound = 2;
  ErrorPathNotFound = 3;
  DataInitializationExitCode = 10;

var
  DataInitializationFailed: Boolean;

function GetFileAttributesW(const FileName: String): Integer;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function HubDataRoot(): String;
begin
#ifdef PilotDataRoot
  Result := CustomMessage('HubPilotDataRoot');
#else
  Result := ExpandConstant('{localappdata}\Xpotato\data\hub');
#endif
end;

function HasSilentLicenseConsent(): Boolean;
var
  Index: Integer;
begin
  Result := False;
  for Index := 1 to ParamCount do
  begin
    if CompareText(ParamStr(Index), '/ACCEPTLICENSE=Apache-2.0') = 0 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

function InitializeSetup(): Boolean;
begin
#ifdef GuiConsentPilot
  Result := not WizardSilent;
#else
  if WizardSilent then
  begin
    Result := HasSilentLicenseConsent();
    Exit;
  end;

  #ifdef PilotDataRoot
  Result := False;
  MsgBox('Run the pilot installer with /VERYSILENT, /ACCEPTLICENSE=Apache-2.0, and an explicit /LOG path.', mbError, MB_OK);
  #else
  Result := True;
  #endif
#endif
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
#ifdef PilotDataRoot
var
  DataRoot: String;
#endif
begin
  Result := '';
  if CompareText(ExpandConstant('{app}'), ExpandConstant('{#HubInstallDir}')) <> 0 then
  begin
    Result := 'This installer requires the default installation directory.';
    Exit;
  end;
#ifdef PilotDataRoot
  DataRoot := HubDataRoot();
  if Copy(DataRoot, 2, 2) <> ':\' then
    Result := 'The pilot data root must be an absolute drive path.'
  else if CompareText(AddBackslash(DataRoot),
    AddBackslash(ExpandConstant('{localappdata}\Xpotato\data\hub'))) = 0 then
    Result := 'The pilot data root must be separate from production data.';
#endif
end;

procedure ReportDataInitializationFailure(const MessageText: String);
begin
  DataInitializationFailed := True;
  Log(MessageText);
  if not WizardSilent then
    MsgBox(MessageText, mbError, MB_OK);
end;

procedure InitializeHubData();
var
  DataRoot: String;
  DataPath: String;
  Attributes: Integer;
  ResultCode: Integer;
begin
  DataRoot := HubDataRoot();
  DataPath := AddBackslash(DataRoot) + 'tasks.json';
  Attributes := GetFileAttributesW(DataPath);
  ResultCode := DLLGetLastError;
  if Attributes <> InvalidFileAttributes then
  begin
    if (Attributes and FileAttributeDirectory) <> 0 then
      ReportDataInitializationFailure('Hub data path is a directory: ' + DataPath)
    else
      Log('Preserving the existing Hub data path: ' + DataPath);
    Exit;
  end;

  if (ResultCode <> ErrorFileNotFound) and (ResultCode <> ErrorPathNotFound) then
  begin
    ReportDataInitializationFailure('Cannot check the Hub data path: ' +
      DataPath + '. ' + SysErrorMessage(ResultCode));
    Exit;
  end;

  if not ForceDirectories(DataRoot) then
  begin
    ReportDataInitializationFailure('Cannot create the Hub data directory: ' + DataRoot);
    Exit;
  end;

  if not Exec(ExpandConstant('{app}\xpotato-hub.exe'), 'init --data "' + DataPath + '"',
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    ReportDataInitializationFailure('Cannot run Hub data initialization for: ' +
      DataPath + '. ' + SysErrorMessage(ResultCode));
    Exit;
  end;

  if ResultCode <> 0 then
    ReportDataInitializationFailure('Hub data initialization failed for: ' +
      DataPath + '. xpotato-hub.exe exited with code ' + IntToStr(ResultCode) + '.');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    InitializeHubData();
end;

function GetCustomSetupExitCode(): Integer;
begin
  Result := 0;
  if DataInitializationFailed then
    Result := DataInitializationExitCode;
end;
