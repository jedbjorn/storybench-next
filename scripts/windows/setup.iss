[Setup]
AppId=DesignsOS.StorybenchNext
AppName=Storybench Next
AppVersion={#Version}
VersionInfoVersion={#NumericVersion}
VersionInfoTextVersion={#Version}
VersionInfoProductTextVersion={#Version}
AppPublisher=AnJ Arch-Tech LLC
AppPublisherURL=https://designs-os.com/storybench/
AppSupportURL=https://github.com/jedbjorn/storybench-next/issues
AppUpdatesURL=https://github.com/jedbjorn/storybench-next/releases
AppMutex=Local\StorybenchNext.Desktop
SetupMutex=DesignsOS.StorybenchNext.Setup
DefaultDirName={localappdata}\Programs\Storybench Next
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DisableProgramGroupPage=yes
DisableDirPage=yes
DisableWelcomePage=no
OutputBaseFilename=Storybench-Setup-x64
SetupIconFile=storybench.ico
UninstallDisplayIcon={app}\Storybench.exe
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=yes
RestartApplications=no
#ifdef SignDir
SignedUninstaller=yes
SignedUninstallerDir={#SignDir}
#endif

[Tasks]
Name: media; Description: "Download FFmpeg and Poppler for video frames and PDF review (156 MB)"; GroupDescription: "Review tools (optional)"
Name: desktopicon; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts"; Flags: unchecked

[Files]
#ifndef Probe
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion createallsubdirs
#endif

[Icons]
Name: "{userprograms}\Storybench Next"; Filename: "{app}\Storybench.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\Storybench Next"; Filename: "{app}\Storybench.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\Storybench.exe"; Description: "Open Storybench Next"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\media\ffmpeg"
Type: filesandordirs; Name: "{app}\media\poppler"
Type: dirifempty; Name: "{app}\media"

[Code]
var
  Downloads: TDownloadWizardPage;

procedure InitializeWizard;
begin
  Downloads := CreateDownloadPage('Downloading review tools',
    'Storybench verifies both downloads before opening them.', nil);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (CurPageID <> wpReady) or not WizardIsTaskSelected('media') then exit;
  Downloads.Clear;
  Downloads.Add('https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
    'ffmpeg.zip', 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd');
  Downloads.Add('https://github.com/oschwartz10612/poppler-windows/releases/download/v26.09.0-0/Release-26.09.0-0.zip',
    'poppler.zip', '7a6f256a0ddf7536182246a5733331bf4677cbcc34f4663774947ad34556c8d0');
  Downloads.Show;
  try
    try
      Downloads.Download;
    except
      SuppressibleMsgBox(GetExceptionMessage + #13#10 +
        'For offline setup, go Back and clear the review tools checkbox.', mbError, MB_OK, IDOK);
      Result := False;
    end;
  finally
    Downloads.Hide;
  end;
end;

procedure ExtractTool(Name: String);
var
  Dest: String;
  Code: Integer;
begin
  Dest := ExpandConstant('{app}\media\') + Name;
  if not ForceDirectories(Dest) or not Exec(ExpandConstant('{sys}\tar.exe'),
    '-xf "' + ExpandConstant('{tmp}\') + Name + '.zip" --strip-components 1 -C "' + Dest + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    RaiseException('Could not extract ' + Name + '. Re-run setup to retry.');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('media') then
  begin
    ExtractTool('ffmpeg');
    ExtractTool('poppler');
  end;
end;
