# Run from the root of a reviewed checkout or its extracted source archive.
param(
    [Parameter(Mandatory)][string]$Sha,
    [Parameter(Mandatory)][string]$Out,
    [string]$Node,
    [string]$Compiler
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Native exit codes are checked explicitly so an offline cache miss can retry.
$PSNativeCommandUseErrorActionPreference = $false

if ($Sha -cnotmatch '^[a-f0-9]{40}$') {
    throw 'Pass the full commit SHA for the reviewed source.'
}
$source = (Get-Location).Path
$out = (Resolve-Path -LiteralPath $Out).Path
$work = Join-Path (Split-Path -Parent $out) ('sb-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$stage = Join-Path $work 'stage'
$app = Join-Path $stage 'app'
$tray = Join-Path $stage 'Storybench.exe'
$core = Join-Path $app 'storybench.exe'
$target = 'x86_64-pc-windows-msvc'
$status = [ordered]@{
    sha = $Sha
    lane = 'unsigned Windows x64'
    stage = 'pending'
    nativeSmoke = 'pending'
    interactiveTray = 'separate attended check'
    installer = 'pending'
}

function Invoke-Checked([string]$Tool, [string[]]$Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed with exit code $LASTEXITCODE" }
}

function Record-Unsigned([string]$Name, [string]$Path) {
    $signature = (Get-AuthenticodeSignature -LiteralPath $Path).Status.ToString()
    if ($signature -ne 'NotSigned') { throw "Expected unsigned $Name, received $signature" }
    $status[$Name] = [ordered]@{
        sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
        authenticode = $signature
    }
}

$savedEnvironment = @{}
foreach ($name in 'CARGO_HOME','RUSTFLAGS','GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_DIR','GIT_WORK_TREE') {
    $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name)
}
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $metadata = Get-Content -LiteralPath "$source/package.json" -Raw | ConvertFrom-Json
    $status.version = $metadata.version
    Write-Host "Validating $Sha ($($metadata.version))"
    Get-PSDrive -Name (Split-Path -Qualifier $work).TrimEnd(':') |
        ForEach-Object { Write-Host ('Free before build: {0:N1} GiB' -f ($_.Free / 1GB)) }

    if (!$node) {
        $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1).Source
    }
    if (!$node) { throw 'Missing Node.js 24+ for building the packaged browser assets.' }
    Invoke-Checked $node @('-e', 'console.log(process.version); if (+process.versions.node.split(".")[0] < 24) process.exit(1)')
    $npm = Join-Path (Split-Path -Parent $node) 'node_modules/npm/bin/npm-cli.js'
    if (!(Test-Path -LiteralPath $npm)) { throw "Missing npm next to $node" }

    $cargo = (Get-Command cargo.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1).Source
    if (!$cargo) { throw 'Missing Rust/Cargo in the standard build account PATH.' }
    $rustc = (Get-Command rustc.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1).Source
    if (!$rustc) { throw 'Missing rustc in the standard build account PATH.' }
    $csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    if (!(Test-Path -LiteralPath $csc)) { throw 'Missing the .NET Framework x64 C# compiler.' }
    Invoke-Checked $cargo @('--version')
    Invoke-Checked $rustc @('--version')
    'fn main() {}' | Set-Content -LiteralPath "$work/linkcheck.rs" -Encoding ascii
    Invoke-Checked $rustc @('--target', $target, '-C', 'target-feature=+crt-static',
        "$work/linkcheck.rs", '-o', "$work/linkcheck.exe")

    # Read a warm cache offline and keep cold downloads inside the trial.
    & $cargo fetch --offline --locked --target $target
    if ($LASTEXITCODE -ne 0) {
        $env:CARGO_HOME = Join-Path $work 'cargo'
        Invoke-Checked $cargo @('fetch', '--locked', '--target', $target)
    }
    $env:RUSTFLAGS = "$env:RUSTFLAGS -C target-feature=+crt-static".Trim()
    Invoke-Checked $cargo @('build', '--offline', '--locked', '--release', '--bin', 'storybench',
        '--target', $target, '--target-dir', "$work/rust")

    $deps = Join-Path $work 'dependencies'
    New-Item -ItemType Directory -Path $deps,$app | Out-Null
    Copy-Item -LiteralPath "$source/package.json","$source/package-lock.json" -Destination $deps
    $npmArguments = @($npm, 'ci', '--prefix', $deps, '--omit=dev', '--ignore-scripts',
        '--no-audit', '--no-fund', '--no-bin-links', '--logs-dir', "$work/npm-logs")
    & $node @npmArguments --offline
    if ($LASTEXITCODE -ne 0) {
        Invoke-Checked $node ($npmArguments + @('--cache', "$work/npm-cache"))
    }

    # The production staging helper uses git ls-files. Index just the archived
    # payload paths in a temporary repository with no history.
    $env:GIT_CONFIG_NOSYSTEM = '1'
    $env:GIT_CONFIG_GLOBAL = 'NUL'
    $env:GIT_DIR = Join-Path $work 'index.git'
    $env:GIT_WORK_TREE = $source
    Invoke-Checked 'git.exe' @('init', '--quiet', '--template=')
    Invoke-Checked 'git.exe' @('add', '--force', '--', 'web', 'examples', 'plugins',
        'package.json', 'lib/templates.js', 'lib/arc-choice.js')
    . "$source/scripts/windows/payload.ps1"
    Copy-StorybenchResources $source $deps $app
    Copy-Item -LiteralPath "$work/rust/$target/release/storybench.exe" -Destination $core
    # Framework csc rebuilds the source path from the last backslash and the file name.
    # Invoke it directly without /shared so the batch job has no compiler server to wait for.
    Invoke-Checked $csc @('/nologo', '/target:winexe', '/platform:x64', '/optimize+',
        "/win32icon:$source\scripts\windows\storybench.ico", "/out:$tray", "$source\scripts\windows\Storybench.cs")
    Record-Unsigned 'core' $core
    Record-Unsigned 'tray' $tray
    $status.stage = 'pass'

    Invoke-Checked $node @("$source/scripts/validation/native-smoke.mjs", $core, $app, $work)
    $status.nativeSmoke = 'pass'

    if ($compiler) {
        $compilerVersion = (Get-Item -LiteralPath "$compiler/ISCC.exe").VersionInfo.FileVersion
        if ($compilerVersion -notmatch '^6\.4\.3(?:\D|$)') { throw "Unexpected Inno version $compilerVersion" }
        # Match the input layout used by Stage for the 3.19.0 inventory.
        $legacyRuntime = Join-Path $work 'node-v24.24.0-win-x64'
        New-Item -ItemType Directory -Path $legacyRuntime | Out-Null
        Copy-Item -LiteralPath $node -Destination "$legacyRuntime/node.exe"
        Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $node) 'LICENSE') -Destination $legacyRuntime
        Invoke-Checked $node @("$source/scripts/windows/upgrade.mjs", $work)
        Copy-Item -LiteralPath $compiler -Destination "$work/inno" -Recurse
        & "$source/scripts/windows/build.ps1" -Phase UnsignedPack -Work $work
        Record-Unsigned 'setup' "$work/Storybench-Setup-x64.exe"
        $status.installer = 'compiled'
    } else {
        $status.installer = 'skipped: prepared Inno Setup 6.4.3 missing'
    }
    Write-Host "Installer: $($status.installer). Interactive tray: $($status.interactiveTray)."
} finally {
    try {
        foreach ($name in $savedEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name])
        }
        $bytes = (Get-ChildItem -LiteralPath $work -Recurse -File | Measure-Object -Property Length -Sum).Sum
        $status.cleanupBytes = [long]$bytes
        Remove-Item -LiteralPath $work -Recurse -Force
        $status.cleanup = 'pass'
        $status.freeBytes = (Get-PSDrive -Name (Split-Path -Qualifier $out).TrimEnd(':')).Free
    } finally {
        $status | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$out/desktop-validation.json" -Encoding ascii
    }
}
