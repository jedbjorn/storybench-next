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
Name: media; Description: "Download FFmpeg and Poppler for video frames and PDF review (156 MB)"; GroupDescription: "Review and production tools (optional)"; Flags: checkablealone
Name: media\production; Description: "Install production tools for agents including Python, graphics, OCR and Whisper (1.6 GB model plus dependencies)"; Flags: unchecked
Name: desktopicon; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts"; Flags: unchecked

[Files]
#ifndef Probe
Source: "{#Stage}\..\upgrade-3.19.txt"; Flags: dontcopy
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
Type: filesandordirs; Name: "{app}\media\production"
Type: dirifempty; Name: "{app}\media"

[Code]
var
  Downloads: TDownloadWizardPage;
  ProductionFailed: Boolean;
  UpgradingLegacy: Boolean;

function LegacyInstallation: Boolean;
var
  Key, Version, Location: String;
begin
  Key := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\DesignsOS.StorybenchNext_is1';
  Result := RegQueryStringValue(HKCU, Key, 'DisplayVersion', Version) and
    (Version = '3.19.0') and RegQueryStringValue(HKCU, Key, 'InstallLocation', Location) and
    (CompareText(AddBackslash(Location), AddBackslash(ExpandConstant('{app}'))) = 0);
end;

function Attributes(Path: String): Integer;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function OriginalFile(Path, Root, Digest: String): Boolean;
var
  Part: String;
begin
  Result := False;
  Part := Path;
  repeat
    { Skip missing files, junctions and links, including any parent redirect. }
    if (Attributes(Part) and $400) <> 0 then exit;
    if Part = Root then break;
    Part := ExtractFileDir(Part);
    if Length(Part) < Length(Root) then exit;
  until False;
  Result := FileExists(Path) and (CompareText(GetSHA256OfFile(Path), Digest) = 0);
end;

procedure RetireLegacyFiles;
var
  Lines: TArrayOfString;
  I: Integer;
  Path, Root, Dir: String;
begin
  Root := ExpandConstant('{app}');
  ExtractTemporaryFile('upgrade-3.19.txt');
  if not LoadStringsFromFile(ExpandConstant('{tmp}\upgrade-3.19.txt'), Lines) then exit;
  for I := 0 to GetArrayLength(Lines) - 1 do
  begin
    Path := Root + '\' + Copy(Lines[I], 66, Length(Lines[I]));
    try
      if OriginalFile(Path, Root, Copy(Lines[I], 1, 64)) then
      begin
        if DeleteFile(Path) then
        begin
          Dir := ExtractFileDir(Path);
          while (Dir <> Root) and RemoveDir(Dir) do Dir := ExtractFileDir(Dir);
        end
        else Log('Could not remove obsolete file: ' + Path);
      end;
    except
      Log('Preserving unreadable file: ' + Path + ' (' + GetExceptionMessage + ')');
    end;
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  if ProductionFailed then Result := 1 else Result := 0;
end;

procedure InitializeWizard;
begin
  Downloads := CreateDownloadPage('Downloading review tools',
    'Storybench verifies these downloads before opening them.', nil);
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
  if WizardIsTaskSelected('media\production') then
  begin
    Downloads.Add('https://github.com/astral-sh/uv/releases/download/0.13.15/uv-x86_64-pc-windows-msvc.zip',
      'uv.zip', 'acd56d3aa1f34368c52f7f5d3230abdf3e17f43247c396c0096821f5219b5c6c');
    Downloads.Add('https://github.com/msys2/msys2-installer/releases/download/2026-11-20/msys2-base-x86_64-20261120.tar.xz',
      'msys2.tar.xz', 'bd267f65e3656706d5e3b27d4f7d6c498e8ee3a54fcc3be200b7079bfc01f74a');
    Downloads.Add('https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/eng.traineddata',
      'eng.traineddata', '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2');
  end;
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
var
  Code: Integer;
begin
  if CurStep = ssInstall then UpgradingLegacy := LegacyInstallation;
  if (CurStep = ssPostInstall) and UpgradingLegacy then RetireLegacyFiles;
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('media') then
  begin
    ExtractTool('ffmpeg');
    ExtractTool('poppler');
    if WizardIsTaskSelected('media\production') then
    begin
      WizardForm.StatusLabel.Caption := 'Preparing Python, graphics, OCR and Whisper. This can take several minutes...';
      ProductionFailed := True;
      if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
        '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' +
          ExpandConstant('{app}\app\scripts\windows\production.ps1') + '" "' + ExpandConstant('{tmp}') + '"',
        ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
        RaiseException('Production tools failed. See ' + ExpandConstant('{app}\media\production\setup.log') + ' and rerun setup.');
      ProductionFailed := False;
    end;
  end;
end;
