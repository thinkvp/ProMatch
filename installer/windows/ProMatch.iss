; ProMatch installer for Windows (Inno Setup 6). Build with `npm run package:win`,
; which stages the files and passes AppVersion, StageDir and OutputDir.
;
; Installs (needs admin, because the effect goes under Program Files):
;   effect -> C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore\ProMatch\ProMatch.aex
;   panel  -> the UXP plugin (ProMatch.ccx), installed for the signed-in user by
;             Adobe's Unified Plugin Installer Agent (it lands in
;             %APPDATA%\Adobe\UXP\Plugins\External\com.promatch.uxp_<version>).
;             The .ccx is also kept in C:\Program Files\ProMatch, so it can be
;             double-clicked if that agent isn't there (no Creative Cloud app).
; The old CEP panel is removed. User data in %APPDATA%\ProMatch and the LUTs
; beside projects are left alone.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef StageDir
  #define StageDir "..\..\release\stage"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\release"
#endif

#define Upia "{commoncf64}\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe"
; The UXP plugin's name in its manifest (what the agent's /remove takes) and its id.
; Test builds before 0.4 called it "ProMatch (UXP)": uninstalling removes that too.
#define PluginName "ProMatch"
#define PreviewName "ProMatch (UXP)"
#define PluginId "com.promatch.uxp"

[Setup]
AppId={{B709B640-B132-4F0A-B237-1D2F497B31C4}
AppName=ProMatch
AppVersion={#AppVersion}
AppVerName=ProMatch {#AppVersion}
AppPublisher=ThinkVP
AppPublisherURL=https://github.com/thinkvp/ProMatch
AppUpdatesURL=https://github.com/thinkvp/ProMatch/releases/latest
DefaultDirName={commonpf64}\ProMatch
; Versions before 0.4 installed into the CEP extensions folder: don't reuse it.
UsePreviousAppDir=no
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
LicenseFile={#StageDir}\LICENSE.txt
OutputDir={#OutputDir}
OutputBaseFilename=ProMatch-{#AppVersion}-win-setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=ProMatch {#AppVersion} for Premiere Pro
; Replaces files Premiere or Media Encoder might hold open.
CloseApplications=yes
RestartApplications=no

[Files]
Source: "{#StageDir}\panel\ProMatch.ccx"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\THIRD-PARTY-NOTICES.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\effect\ProMatch.aex"; DestDir: "{commonpf64}\Adobe\Common\Plug-ins\7.0\MediaCore\ProMatch"; Flags: ignoreversion

[InstallDelete]
; The CEP panel of versions before 0.4: the UXP panel replaces it.
Type: filesandordirs; Name: "{commoncf32}\Adobe\CEP\extensions\ProMatch"

[UninstallRun]
Filename: "{#Upia}"; Parameters: "/remove ""{#PluginName}"""; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "RemoveUxpPlugin"
Filename: "{#Upia}"; Parameters: "/remove ""{#PreviewName}"""; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "RemoveUxpPreview"

[UninstallDelete]
Type: dirifempty; Name: "{commonpf64}\Adobe\Common\Plug-ins\7.0\MediaCore\ProMatch"
Type: dirifempty; Name: "{app}"

[Messages]
FinishedLabel=ProMatch is installed.%n%nStart Premiere Pro and open Window > UXP Plugins > {#PluginName}. The ProMatch effect is under Video Effects > ProMatch.

[Code]
function IsRunning(const ExeName: String): Boolean;
var
  Locator, Service, Found: Variant;
begin
  Result := False;
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Service := Locator.ConnectServer('.', 'root\CIMV2');
    Found := Service.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE Name="' + ExeName + '"');
    Result := Found.Count > 0;
  except
  end;
end;

// Premiere and Media Encoder load the effect at startup and keep it locked.
function AdobeAppsClosed(): Boolean;
begin
  Result := True;
  while IsRunning('Adobe Premiere Pro.exe') or IsRunning('Adobe Media Encoder.exe') do
  begin
    if MsgBox('Please close Premiere Pro and Media Encoder, then press Retry.',
              mbError, MB_RETRYCANCEL) = IDCANCEL then
    begin
      Result := False;
      Exit;
    end;
  end;
end;

function InitializeSetup(): Boolean;
begin
  Result := AdobeAppsClosed();
end;

function InitializeUninstall(): Boolean;
begin
  Result := AdobeAppsClosed();
end;

// Install the panel with Adobe's agent, as the signed-in user (UXP plugins
// are per user). The agent exits 0 even when it fails (tested), so success
// is the plugin's folder appearing. Otherwise say how to install it by hand.
procedure CurStepChanged(CurStep: TSetupStep);
var
  Agent, Ccx, Installed: String;
  Code: Integer;
begin
  if CurStep <> ssPostInstall then Exit;
  Agent := ExpandConstant('{#Upia}');
  Ccx := ExpandConstant('{app}\ProMatch.ccx');
  Installed := ExpandConstant('{userappdata}\Adobe\UXP\Plugins\External\{#PluginId}_{#AppVersion}');
  WizardForm.StatusLabel.Caption := 'Installing the ProMatch panel in Premiere Pro…';
  if FileExists(Agent) then
    ExecAsOriginalUser(Agent, '/install "' + Ccx + '"', '', SW_HIDE, ewWaitUntilTerminated, Code);
  if not DirExists(Installed) then
    MsgBox('The ProMatch effect is installed, but the panel could not be added to Premiere Pro automatically'
      + ' (it needs the Creative Cloud desktop app).' + #13#10#13#10
      + 'To add it: open ' + ExpandConstant('{app}') + ' and double-click ProMatch.ccx.', mbInformation, MB_OK);
end;
