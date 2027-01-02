# Run from an interactive Windows test desktop.
param(
    [Parameter(Mandatory)][string]$Stage,
    [Parameter(Mandatory)][string]$Cache
)
$ErrorActionPreference = 'Stop'
if (![Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) {
    throw 'Run this check from the interactive bench desktop.'
}
$stage = (Resolve-Path -LiteralPath $Stage).Path
$cache = (Resolve-Path -LiteralPath $Cache).Path
$tray = Join-Path $stage 'Storybench.exe'
$core = Join-Path $stage 'app/storybench.exe'
$run = Join-Path $cache ('tray-' + [guid]::NewGuid().ToString('N'))
$fixture = Join-Path $run 'fixture'
$redirectedHome = Join-Path $fixture 'Redirected profile'
$library = Join-Path $redirectedHome 'Storybench'
$temp = Join-Path $fixture 'tmp'
$owner = $null
$server = $null
$reopen = $null
$quit = $null
$stopHandle = $null
$url = 'http://127.0.0.1:4716'

$launch = New-Object Diagnostics.ProcessStartInfo
$launch.FileName = $tray
$launch.WorkingDirectory = $fixture
$launch.UseShellExecute = $false
# Match the native smoke's disposable environment. Leave STORYBENCH_ROOT unset.
$launch.EnvironmentVariables.Clear()
$launch.EnvironmentVariables['SystemRoot'] = $env:SystemRoot
$launch.EnvironmentVariables['WINDIR'] = $env:SystemRoot
$launch.EnvironmentVariables['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot"
$launch.EnvironmentVariables['USERPROFILE'] = $redirectedHome
$launch.EnvironmentVariables['HOME'] = $redirectedHome
$launch.EnvironmentVariables['APPDATA'] = Join-Path $redirectedHome 'AppData/Roaming'
$launch.EnvironmentVariables['LOCALAPPDATA'] = Join-Path $redirectedHome 'AppData/Local'
$launch.EnvironmentVariables['TEMP'] = $temp
$launch.EnvironmentVariables['TMP'] = $temp

function Start-Tray([string]$Arguments) {
    $launch.Arguments = $Arguments
    [Diagnostics.Process]::Start($launch)
}

function Assert-Probe([string]$Expected) {
    $probe = & $core probe --root $library --port 4716
    if ($LASTEXITCODE -ne 0 -or $probe -cne $Expected) {
        throw "Expected probe $Expected, received $probe"
    }
}

$existing = $null
if ([Threading.Mutex]::TryOpenExisting('Local\StorybenchNext.Desktop', [ref]$existing)) {
    $existing.Dispose()
    throw 'Storybench already owns the tray mutex in this desktop session.'
}
# Check the resolver before starting a server that could write to its selected root.
& "$PSScriptRoot/../../test/windows-tray-profile.ps1" -Tray $tray -RedirectedHome $redirectedHome
Write-Host "Tray receipt directory $run"
try {
    New-Item -ItemType Directory -Path $library,$temp | Out-Null
    Assert-Probe 'start'
    $owner = Start-Tray '--no-open'
    $timeout = [Diagnostics.Stopwatch]::StartNew()
    $identity = $null
    while ($timeout.Elapsed.TotalSeconds -lt 30 -and !$owner.HasExited) {
        try {
            $identity = Invoke-RestMethod "$url/api/identity" -TimeoutSec 2
            break
        } catch { Start-Sleep -Milliseconds 250 }
    }
    $actual = ([string]$identity.root).Replace('\\?\', '')
    if ($identity.app -cne 'storybench-next' -or $actual -ne $library) {
        throw 'Tray did not start the default library in the redirected USERPROFILE.'
    }
    $owned = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($owner.Id) AND Name = 'storybench.exe'" |
        Where-Object { $_.ExecutablePath -ieq $core -and $_.CommandLine -match '\sserve\s' })
    if ($owned.Count -ne 1) { throw 'Expected one native server owned by the launched tray.' }
    $server = Get-Process -Id $owned[0].ProcessId
    if (![Threading.EventWaitHandle]::TryOpenExisting('Local\StorybenchNext.Stop', [ref]$stopHandle)) {
        throw 'The launched tray did not create its stop event.'
    }
    $reopen = Start-Tray '--no-open'
    if (!$reopen.WaitForExit(15000) -or $reopen.ExitCode -ne 0 -or $owner.HasExited -or $server.HasExited) {
        throw 'Tray relaunch did not reuse the original native server.'
    }
    Assert-Probe 'open'
    $quit = Start-Tray '--quit'
    if (!$quit.WaitForExit(15000) -or $quit.ExitCode -ne 0 -or
        !$owner.WaitForExit(15000) -or $owner.ExitCode -ne 0 -or !$server.WaitForExit(5000)) {
        throw 'Tray and native server did not exit cleanly.'
    }
    Assert-Probe 'start'
    'PASS WinForms tray start with redirected USERPROFILE, same-process reuse, quit and port release' |
        Tee-Object -FilePath "$run/tray.log"
} finally {
    try {
        if ($stopHandle) { [void]$stopHandle.Set(); $stopHandle.Dispose() }
        foreach ($process in $reopen,$quit,$owner,$server) {
            if ($process -and !$process.HasExited -and !$process.WaitForExit(5000)) {
                $process.Kill()
                if (!$process.WaitForExit(5000)) { throw "Process $($process.Id) did not exit." }
            }
        }
    } finally {
        if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
    }
}
