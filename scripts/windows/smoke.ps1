# Use only on a disposable Windows desktop. Exercise the normal per-user location.
param(
    [Parameter(Mandatory)][string]$Installer,
    [switch]$Signed,
    [switch]$Production,
    [string]$PreviousInstaller,
    [string]$Receipt,
    [string]$LogDirectory
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot/payload.ps1"
$app = "$env:LOCALAPPDATA\Programs\Storybench Next"
$shortcut = "$([Environment]::GetFolderPath('Programs'))\Storybench Next.lnk"
$test = if ($LogDirectory) { [IO.Path]::GetFullPath($LogDirectory) } else {
    Join-Path $env:LOCALAPPDATA ("Storybench QA " + [guid]::NewGuid())
}
$library = "$test\Sample library"
$exe = "$app\Storybench.exe"
$core = "$app\app\storybench.exe"
$uninstaller = "$app\unins000.exe"
$url = 'http://127.0.0.1:4716'
$installer = (Resolve-Path -LiteralPath $Installer).Path
if (!$Receipt) {
    $candidate = Join-Path (Split-Path $installer) 'windows-payload.json'
    if (Test-Path -LiteralPath $candidate) { $Receipt = $candidate }
}
if ($Signed -and !$Receipt) { throw 'Signed smoke requires the matching windows-payload.json' }
if ((Test-Path $app) -or (Test-Path $shortcut) -or (Test-Path $test) -or
    (Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DesignsOS.StorybenchNext_is1')) {
    throw 'Use an empty test profile and a fresh log directory'
}
New-Item -ItemType Directory $test | Out-Null
Write-Host "Test logs in $test"

function Run-Setup($program, $name, $tasks) {
    $job = Start-Process $program -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=""$test\$name.log"" $tasks" -PassThru -Wait
    if ($job.ExitCode) {
        Get-Content "$test\$name.log" -Tail 30
        if (Test-Path "$app\media\production\setup.log") {
            Get-Content "$app\media\production\setup.log" -Tail 30
        }
        throw "$name failed with exit code $($job.ExitCode)"
    }
}

function Assert-Probe($status) {
    $result = & $core probe --root $library --port 4716
    if ($LASTEXITCODE -or "$result" -cne $status) { throw "Expected probe $status, received $result" }
}

function Get-TrayCore($tray) {
    Get-CimInstance Win32_Process -Filter "ParentProcessId = $($tray.Id) AND Name = 'storybench.exe'" |
        Where-Object { $_.ExecutablePath -ieq $core -and $_.CommandLine -match '\sserve\s' }
}

function Wait-AppIdentity($process) {
    $timeout = [Diagnostics.Stopwatch]::StartNew()
    $identity = $null
    while ($timeout.ElapsedMilliseconds -lt 30000) {
        if ($process.HasExited) { throw "Storybench exited before startup ($($process.ExitCode))" }
        try {
            $identity = Invoke-RestMethod "$url/api/identity" -TimeoutSec 2
            break
        } catch { Start-Sleep -Milliseconds 250 }
    }
    if ($identity.app -cne 'storybench-next') { throw 'Storybench did not become ready' }
    $actual = $identity.root
    if ($actual.StartsWith('\\?\')) { $actual = $actual.Substring(4) }
    if ($actual -ne (Resolve-Path -LiteralPath $library).Path) { throw "Wrong library: $actual" }
}

function Test-App($expected, [scriptblock]$OnReady) {
    Assert-Probe 'start'
    $process = Start-Process $exe '--no-open' -PassThru
    $child = $null
    try {
        Wait-AppIdentity $process
        if ($OnReady) { & $OnReady $process }
        if (!$expected) {
            $sample = Invoke-RestMethod "$url/api/sample" -Method Post -ContentType 'application/json' -Body '{}' `
                -Headers @{ 'X-Storybench' = '1'; Origin = $url } -TimeoutSec 30
            $expected = $sample.id
        }
        $project = (Invoke-RestMethod "$url/api/state" -TimeoutSec 15).projects | Where-Object id -CEQ $expected
        if (!$expected -or !$project -or $project.projectOnly -or $project.mode -cne 'slides') {
            throw 'Sample production is missing'
        }
        $children = @(Get-TrayCore $process)
        if ($children.Count -ne 1) { throw 'Expected one native server owned by the tray' }
        $child = Get-Process -Id $children[0].ProcessId
        Assert-Probe 'open'
        $second = Start-Process $exe '--no-open' -PassThru
        if (!$second.WaitForExit(15000) -or $second.ExitCode) { throw 'Could not reuse tray' }
        if ($child.HasExited -or @(Get-TrayCore $process).Count -ne 1) { throw 'Native server changed on reopen' }
        Write-Host "Verified native tray, reuse and production $expected"
        return $expected
    } finally {
        if (!$process.HasExited) {
            $stop = Start-Process $exe '--quit' -PassThru -Wait
            if ($stop.ExitCode -or !$process.WaitForExit(15000)) { throw 'Tray shutdown failed' }
        }
        if ($process.ExitCode -or ($child -and !$child.WaitForExit(5000))) { throw 'Native server shutdown failed' }
        Assert-Probe 'start'
    }
}

function Test-CliReuse {
    Assert-Probe 'start'
    $info = [Diagnostics.ProcessStartInfo]::new($core, 'serve --port 4716 --shutdown-on-stdin-close')
    $info.WorkingDirectory = $test
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $server = [Diagnostics.Process]::Start($info)
    try {
        Wait-AppIdentity $server
        try {
            $env:STORYBENCH_ROOT = "$test\Other library"
            $conflict = Start-Process $exe '--no-open' -PassThru
            if (!$conflict.WaitForExit(10000) -or $conflict.ExitCode -ne 1) {
                throw 'Expected an immediate conflict for a different library'
            }
        } finally { $env:STORYBENCH_ROOT = $library }
        $reopen = Start-Process $exe '--no-open' -PassThru
        if (!$reopen.WaitForExit(15000) -or $reopen.ExitCode) { throw 'Tray could not reuse the CLI server' }
        Start-Process $exe '--quit' -Wait
        if ($server.HasExited) { throw 'Tray stopped a standalone CLI server' }
        Assert-Probe 'open'
        Write-Host 'Verified tray reuse and independent CLI ownership'
    } finally {
        if (!$server.HasExited) { $server.StandardInput.Close() }
        if (!$server.WaitForExit(15000)) {
            $server.Kill()
            $server.WaitForExit()
            throw 'Standalone CLI shutdown failed'
        }
        if ($server.ExitCode) { throw "Standalone CLI exited with code $($server.ExitCode)" }
        Assert-Probe 'start'
    }
}

function Test-InstalledFiles {
    if ($Signed) {
        foreach ($file in $exe,$core,$uninstaller) { & "$PSScriptRoot\verify.ps1" $file }
    }
    if ($Receipt) { Assert-StorybenchPayload $app $Receipt -Signed:$Signed }
}

function Test-Upgrade {
    $prior = (Resolve-Path -LiteralPath $PreviousInstaller).Path
    if ($Signed) { & "$PSScriptRoot\verify.ps1" $prior }
    Run-Setup $prior 'previous' '/TASKS="!media"'
    $obsolete = @('runtime\node.exe','app\bin\storybench.js','app\lib\server.js',
        'app\scripts\windows\desktop.js','app\node_modules\playwright-core\package.json')
    foreach ($path in $obsolete) {
        if (!(Test-Path -LiteralPath "$app\$path" -PathType Leaf)) { throw "Missing prior file: $path" }
    }
    # Keep a modified old file and unrelated additions next to the files being retired.
    New-Item -ItemType Directory "$app\media\ffmpeg" | Out-Null
    $preserve = @("$app\app\lib\costs.js","$app\app\bin\custom.js",
        "$app\app\node_modules\playwright-core\custom.txt","$app\runtime\custom.txt",
        "$app\media\ffmpeg\keep.txt","$library\keep.txt")
    $marker = [guid]::NewGuid().ToString()
    foreach ($file in $preserve) { Set-Content -LiteralPath $file -Value $marker }
    Run-Setup $installer 'upgrade' '/TASKS="!media"'
    foreach ($path in $obsolete) {
        if (Test-Path -LiteralPath "$app\$path") { throw "Obsolete file survived upgrade: $path" }
    }
    foreach ($file in $preserve) {
        if ((Get-Content -LiteralPath $file) -cne $marker) { throw "Upgrade changed $file" }
        Remove-Item -LiteralPath $file
    }
    Test-InstalledFiles
    $null = Test-App $id
    Run-Setup $uninstaller 'uninstall-upgrade' ''
    if ((Test-Path $app) -or (Test-Path $shortcut) -or !(Test-Path $library)) {
        throw 'Unexpected leftovers or missing library after upgrade uninstall'
    }
    Write-Host 'PASS 3.19.0 upgrade, preservation of local edits and installed receipt'
}

$previousRoot = $env:STORYBENCH_ROOT
$previousUv = $env:UV_OFFLINE
$previousHf = $env:HF_HUB_OFFLINE
$env:STORYBENCH_ROOT = $library
try {
    if ($Signed) { & "$PSScriptRoot\verify.ps1" $installer }
    Run-Setup $installer 'offline' '/TASKS="!media"'
    if (!(Test-Path $shortcut) -or (Test-Path "$app\media")) { throw 'Offline install failed' }
    Test-InstalledFiles
    $usage = & $core help
    if ($LASTEXITCODE -or "$usage" -notmatch 'serve\|mcp\|skills\|frame\|probe') { throw 'Native CLI help failed' }
    $id = & "$PSScriptRoot\..\..\test\windows-rust-startup.ps1" -Trial $test -Launch {
        param($OnReady)
        Test-App -OnReady $OnReady
    }
    Test-CliReuse

    if ($Production) {
        Run-Setup $installer 'repair' '/TASKS="media,media\production"'
        $setupLog = "$app\media\production\setup.log"
        if (!(Test-Path $setupLog) -or (Get-Content $setupLog -Tail 1) -cne 'Production checks passed.') {
            throw 'Production setup did not complete'
        }
        Copy-Item -LiteralPath $setupLog -Destination "$test\production.log"
        $env:UV_OFFLINE = '1'
        $env:HF_HUB_OFFLINE = '1'
        & $core production-tools
        if ($LASTEXITCODE) { throw 'Installed production tools failed the offline checks' }
    } else {
        Run-Setup $installer 'repair' '/TASKS="media"'
    }
    Test-InstalledFiles
    foreach ($tool in 'ffmpeg\bin\ffmpeg','ffmpeg\bin\ffprobe','poppler\Library\bin\pdfinfo','poppler\Library\bin\pdftoppm') {
        $flag = if ($tool.StartsWith('ffmpeg')) { '-version' } else { '-v' }
        & "$app\media\$tool.exe" $flag
        if ($LASTEXITCODE) { throw "$tool did not run" }
    }
    $null = Test-App $id
    Run-Setup $uninstaller 'uninstall' ''
    if ((Test-Path $exe) -or (Test-Path $core) -or (Test-Path $shortcut) -or (Test-Path "$app\media") -or
        !(Get-ChildItem -LiteralPath $library -Directory | Where-Object Name -like '*Tideglass*')) {
        throw 'Unexpected leftovers or missing library'
    }
    Write-Host 'PASS offline install, repair with tools, launch, reopen, quit, uninstall and library preservation'
    if ($PreviousInstaller) { Test-Upgrade }
} finally {
    $env:STORYBENCH_ROOT = $previousRoot
    $env:UV_OFFLINE = $previousUv
    $env:HF_HUB_OFFLINE = $previousHf
    if (Test-Path -LiteralPath $library) { Remove-Item -LiteralPath $library -Recurse -Force }
}
