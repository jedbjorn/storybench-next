# Run in a clean checkout. Each release starts with a fresh work directory.
param(
    [ValidateSet('Build','Stage','Pack')][string]$Phase = 'Build',
    [string]$Work = "$PSScriptRoot\..\..\dist",
    [string]$Compiler,
    [string]$Cache = "$env:TEMP\Storybench-Build-Cache"
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
$work = [IO.Path]::GetFullPath($Work)
$stage = "$work\stage"
$version = (Get-Content -Raw "$root\package.json" | ConvertFrom-Json).version
if ($version -notmatch '^(\d+\.\d+\.\d+)(?:-alpha\.(\d+))?$') { throw "Unsupported version $version" }
# Order final builds above the alphas of the same version in Windows file metadata.
$revision = 65535
if ($Matches[2]) {
    $revision = [int]$Matches[2]
    if ($revision -ge 65535) { throw 'Alpha number must be below 65535' }
}
$numeric = "$($Matches[1]).$revision"
$node = 'node-v24.24.0-win-x64'
$plugins = '0ca6dd6a9638a651dd613057dc8dea4a265e60bb'

function Fetch($name, $url, $digest) {
    $file = Join-Path $Cache $name
    if (!(Test-Path $file)) {
        New-Item -ItemType Directory -Force $Cache | Out-Null
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file
    }
    if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $digest) { throw "Wrong SHA256 for $file" }
    return $file
}

function Compile-Setup([string[]]$options) {
    & "$work\inno\ISCC.exe" /Q "/DVersion=$version" "/DNumericVersion=$numeric" "/DStage=$stage" "/O$work" @options "$PSScriptRoot\setup.iss"
}

if ($Phase -ne 'Pack') {
    if (Test-Path $stage) { throw "Choose a fresh work folder, $stage exists" }
    New-Item -ItemType Directory "$stage\app\scripts\windows","$stage\runtime","$work\parts" | Out-Null
    $inno = Fetch 'innosetup-6.4.3.exe' 'https://github.com/jrsoftware/issrc/releases/download/is-6_4_3/innosetup-6.4.3.exe' 'f3c42116542c4cc57263c5ba6c4feabfc49fe771f2f98a79d2f7628b8762723b'
    $runtime = Fetch "$node.zip" "https://nodejs.org/dist/v24.24.0/$node.zip" '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    $tools = Fetch "plugins-$plugins.zip" "https://codeload.github.com/jedbjorn/ai-plugins/zip/$plugins" '8e31b2098bd45f2f773110e3706f2240351f0e506b3b7c9af3b013135862506c'
    if ((Get-AuthenticodeSignature $inno).Status -ne 'Valid') { throw 'Inno signature invalid' }
    if ($Compiler) {
        Copy-Item $Compiler "$work\inno" -Recurse
    } else {
        $p = Start-Process $inno -Wait -PassThru -ArgumentList "/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /NOICONS /DIR=""$work\inno"""
        if ($p.ExitCode -ne 0) { throw "Inno installation failed ($($p.ExitCode))" }
    }
    tar.exe -xf $runtime -C $work
    if ($LASTEXITCODE) { throw 'Node extraction failed' }
    Copy-Item "$work\$node\node.exe","$work\$node\LICENSE" "$stage\runtime"
    tar.exe -xf $tools -C $work "ai-plugins-$plugins/plugins/windows"
    if ($LASTEXITCODE) { throw 'Pipeline extraction failed' }
    Move-Item "$work\ai-plugins-$plugins" "$stage\ai-plugins"
    foreach ($item in 'package.json','package-lock.json','bin','lib','plugins','web','examples') {
        Copy-Item "$root\$item" "$stage\app" -Recurse
    }
    Copy-Item "$PSScriptRoot\production.js","$PSScriptRoot\desktop.js","$PSScriptRoot\update.js","$PSScriptRoot\update.ps1","$PSScriptRoot\verify.ps1" "$stage\app\scripts\windows"
    Push-Location "$stage\app"
    try {
        & "$work\$node\npm.cmd" ci --omit=dev --ignore-scripts --no-audit --no-fund --no-bin-links
        if ($LASTEXITCODE) { throw 'npm ci failed' }
    } finally { Pop-Location }

    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ "/win32icon:$PSScriptRoot\storybench.ico" "/out:$work\parts\Storybench.exe" "$PSScriptRoot\Storybench.cs"
    if ($LASTEXITCODE) { throw 'Tray compilation failed' }
    if ($Phase -eq 'Stage') {
        # Inno emits the uninstaller for external signing, then expects a signature.
        New-Item -ItemType Directory "$work\uninstaller" | Out-Null
        Compile-Setup @('/DProbe', "/DSignDir=$work\uninstaller")
        $files = @(Get-ChildItem "$work\uninstaller\uninst-*.e32" -File)
        if ($files.Count -ne 1) { throw 'Missing uninstaller probe' }
        Copy-Item $files[0].FullName "$work\parts\uninstaller.exe"
        exit 0
    }
}
$options = @()
if ($Phase -eq 'Pack') {
    $files = @(Get-ChildItem "$work\uninstaller\uninst-*.e32" -File)
    if ($files.Count -ne 1) { throw 'Missing staged uninstaller' }
    foreach ($exe in 'Storybench.exe','uninstaller.exe') {
        & "$PSScriptRoot\verify.ps1" "$work\parts\$exe"
    }
    Copy-Item "$work\parts\uninstaller.exe" $files[0].FullName -Force
    $options += "/DSignDir=$work\uninstaller"
}
Copy-Item "$work\parts\Storybench.exe" $stage -Force
Compile-Setup $options
if ($LASTEXITCODE -or !(Test-Path "$work\Storybench-Setup-x64.exe")) { throw 'Could not pack setup' }
