# Use a fresh Work directory for Build or Stage. Pack reuses the staged inputs.
param(
    [ValidateSet('Build','Stage','Pack','UnsignedPack')][string]$Phase = 'Build',
    [string]$Work = "$PSScriptRoot/../../dist",
    [string]$Compiler,
    [string]$Cache = "$env:TEMP/Storybench-Build-Cache"
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot/payload.ps1"
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$work = [IO.Path]::GetFullPath($Work)
$stage = Join-Path $work 'stage'
$app = "$stage/app"
$parts = "$work/parts"
$uninstallerDir = Join-Path $work 'uninstaller'
$version = (Get-Content -Raw "$root/package.json" | ConvertFrom-Json).version
if ($version -notmatch '^(\d+\.\d+\.\d+)(?:-alpha\.(\d+))?$') { throw "Unsupported version $version" }
# Order final builds above alphas of the same version in Windows file metadata.
$revision = 65535
if ($Matches[2]) {
    $revision = [int]$Matches[2]
    if ($revision -ge 65535) { throw 'Alpha number must be below 65535' }
}
$numeric = "$($Matches[1]).$revision"
$target = 'x86_64-pc-windows-msvc'
$node = 'node-v24.24.0-win-x64'
$installer = "$work/Storybench-Setup-x64.exe"
$receipt = "$work/windows-payload.json"

function Fetch($name, $url, $digest) {
    $file = Join-Path $Cache $name
    if (!(Test-Path -LiteralPath $file)) {
        New-Item -ItemType Directory -Force $Cache | Out-Null
        $download = "$file.$([guid]::NewGuid()).part"
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $download
            if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $digest) {
                throw "Wrong SHA256 for $name"
            }
            if (!(Test-Path -LiteralPath $file)) { Move-Item -LiteralPath $download -Destination $file }
        } finally {
            if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Force }
        }
    }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $digest) { throw "Wrong SHA256 for $file" }
    return $file
}

function Compile-Setup([string[]]$options) {
    & "$work/inno/ISCC.exe" /Q "/DVersion=$version" "/DNumericVersion=$numeric" "/DStage=$stage" "/O$work" @options "$PSScriptRoot/setup.iss" | Out-Host
    return $LASTEXITCODE
}

if ($Phase -in 'Build','Stage') {
    if (Test-Path -LiteralPath $stage) { throw "Choose a fresh work folder, $stage exists" }
    New-Item -ItemType Directory $app,$parts,"$work/dependencies" | Out-Null
    if ($Compiler) {
        Copy-Item -LiteralPath $Compiler -Destination "$work/inno" -Recurse
    } else {
        $inno = Fetch 'innosetup-6.4.3.exe' 'https://github.com/jrsoftware/issrc/releases/download/is-6_4_3/innosetup-6.4.3.exe' 'f3c42116542c4cc57263c5ba6c4feabfc49fe771f2f98a79d2f7628b8762723b'
        if ((Get-AuthenticodeSignature -LiteralPath $inno).Status -ne 'Valid') { throw 'Inno signature invalid' }
        $process = Start-Process $inno -Wait -PassThru -ArgumentList "/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /NOICONS /DIR=""$work\inno"""
        if ($process.ExitCode) { throw "Inno installation failed ($($process.ExitCode))" }
    }
    $nodeZip = Fetch "$node.zip" "https://nodejs.org/dist/v24.24.0/$node.zip" '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    tar.exe -xf $nodeZip -C $work
    if ($LASTEXITCODE) { throw 'Node extraction failed' }
    Copy-Item -LiteralPath "$root/package.json","$root/package-lock.json" -Destination "$work/dependencies"
    Push-Location "$work/dependencies"
    try {
        & "$work/$node/npm.cmd" ci --omit=dev --ignore-scripts --no-audit --no-fund --no-bin-links --cache "$Cache/npm"
        if ($LASTEXITCODE) { throw 'npm ci failed' }
    } finally { Pop-Location }
    Copy-StorybenchResources $root "$work/dependencies" $app
    & "$work/$node/node.exe" "$PSScriptRoot/upgrade.mjs" $work
    if ($LASTEXITCODE) { throw 'Could not inventory obsolete 3.19.0 files' }

    Push-Location $root
    $previousFlags = $env:RUSTFLAGS
    try {
        # A clean Windows desktop can run the packaged core without a VC++ runtime install.
        $env:RUSTFLAGS = "$previousFlags -C target-feature=+crt-static".Trim()
        cargo build --locked --release --bin storybench --target $target --target-dir "$work/rust"
        if ($LASTEXITCODE) { throw 'Rust core build failed' }
    } finally {
        $env:RUSTFLAGS = $previousFlags
        Pop-Location
    }
    Copy-Item -LiteralPath "$work/rust/$target/release/storybench.exe" -Destination "$app/storybench.exe"
    # Framework csc needs backslashes even for the final source path separator.
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ "/win32icon:$PSScriptRoot\storybench.ico" "/out:$stage\Storybench.exe" "$PSScriptRoot\Storybench.cs"
    if ($LASTEXITCODE) { throw 'Tray compilation failed' }

    if ($Phase -eq 'Stage') {
        Copy-Item -LiteralPath "$stage/Storybench.exe" -Destination "$parts/Storybench.exe"
        Copy-Item -LiteralPath "$app/storybench.exe" -Destination "$parts/storybench-core.exe"
        # The first Inno compile emits a separately signable uninstaller stub and halts.
        New-Item -ItemType Directory $uninstallerDir | Out-Null
        $null = Compile-Setup @('/DProbe', "/DSignDir=$uninstallerDir")
        $files = @(Get-ChildItem "$uninstallerDir/uninst-*.e32" -File)
        if ($files.Count -ne 1) { throw 'Missing uninstaller probe' }
        Copy-Item -LiteralPath $files[0].FullName -Destination "$parts/uninstaller.exe"
        exit 0
    }
}

$options = @()
if ($Phase -eq 'Pack') {
    $files = @(Get-ChildItem "$uninstallerDir/uninst-*.e32" -File)
    if ($files.Count -ne 1) { throw 'Missing staged uninstaller' }
    foreach ($exe in 'Storybench.exe','storybench-core.exe','uninstaller.exe') {
        & "$PSScriptRoot/verify.ps1" "$parts/$exe"
    }
    Copy-Item -LiteralPath "$parts/Storybench.exe" -Destination "$stage/Storybench.exe" -Force
    Copy-Item -LiteralPath "$parts/storybench-core.exe" -Destination "$app/storybench.exe" -Force
    Copy-Item -LiteralPath "$parts/uninstaller.exe" -Destination $files[0].FullName -Force
    $options += "/DSignDir=$uninstallerDir"
}
foreach ($file in $installer,$receipt) {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
}
if ((Compile-Setup $options) -or !(Test-Path -LiteralPath $installer)) { throw 'Could not pack setup' }
$payload = Get-StorybenchPayload $stage
if ($Phase -eq 'Pack') {
    $payload['unins000.exe'] = (Get-FileHash -LiteralPath "$parts/uninstaller.exe" -Algorithm SHA256).Hash
}
$payload | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding utf8
