# Use only on a disposable Windows desktop. Exercise the normal per-user location.
param([Parameter(Mandatory)][string]$Installer, [switch]$Signed, [switch]$Production)
$ErrorActionPreference = 'Stop'
$app = "$env:LOCALAPPDATA\Programs\Storybench Next"
$shortcut = "$([Environment]::GetFolderPath('Programs'))\Storybench Next.lnk"
$test = Join-Path $env:LOCALAPPDATA ("Storybench QA " + [guid]::NewGuid())
$env:STORYBENCH_ROOT = "$test\Sample library"
$exe = "$app\Storybench.exe"
$installer = (Resolve-Path $Installer).Path
if ((Test-Path $app) -or (Test-Path $shortcut) -or
    (Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DesignsOS.StorybenchNext_is1')) {
    throw 'Use an empty test profile'
}
New-Item -ItemType Directory $test | Out-Null
Write-Host "Test logs and library in $test"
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
function Test-App($expected) {
    $process = Start-Process $exe '--no-open' -PassThru
    try {
        $expected = & "$app\runtime\node.exe" "$PSScriptRoot\smoke.mjs" $expected
        if ($LASTEXITCODE -or !$expected) { throw 'Installed app check failed' }
        $second = Start-Process $exe '--no-open' -PassThru
        if (!$second.WaitForExit(15000) -or $second.ExitCode) { throw 'Could not reuse tray' }
        Write-Host "Verified tray, reuse and production $expected"
        return $expected
    } finally {
        Start-Process $exe '--quit' -Wait
        if (!$process.WaitForExit(15000) -or $process.ExitCode) { throw 'Tray shutdown failed' }
    }
}

if ($Signed) { & "$PSScriptRoot\verify.ps1" $installer }
Run-Setup $installer 'offline' '/TASKS="!media"'
if (!(Test-Path $shortcut) -or (Test-Path "$app\media")) { throw 'Offline install failed' }
$id = Test-App
if ($Production) {
    Run-Setup $installer 'repair' '/TASKS="media,media\production"'
    if (!(Test-Path "$app\media\production\setup.log") -or
        (Get-Content "$app\media\production\setup.log" -Raw).Trim() -ne 'Production checks passed.') {
        Get-Content "$test\repair.log" -Tail 55
        if (Test-Path "$app\media\production\setup.log") {
            Get-Content "$app\media\production\setup.log" -Tail 50
        }
        throw 'Production setup did not complete'
    }
    $env:UV_OFFLINE = '1'
    $env:HF_HUB_OFFLINE = '1'
    & "$app\runtime\node.exe" "$app\app\lib\production-tools.js" "$app\ai-plugins\plugins\windows"
    if ($LASTEXITCODE) { throw 'Installed production tools failed the offline checks' }
} else {
    Run-Setup $installer 'repair' '/TASKS="media"'
}
foreach ($file in $exe,"$app\unins000.exe") {
    if ($Signed) { & "$PSScriptRoot\verify.ps1" $file }
}
foreach ($tool in 'ffmpeg\bin\ffmpeg','ffmpeg\bin\ffprobe','poppler\Library\bin\pdfinfo','poppler\Library\bin\pdftoppm') {
    $flag = if ($tool.StartsWith('ffmpeg')) { '-version' } else { '-v' }
    & "$app\media\$tool.exe" $flag
    if ($LASTEXITCODE) { throw "$tool did not run" }
}
Test-App $id
Run-Setup "$app\unins000.exe" 'uninstall' ''
if ((Test-Path $exe) -or (Test-Path $shortcut) -or (Test-Path "$app\media") -or
    !(Get-ChildItem $env:STORYBENCH_ROOT -Directory | Where-Object Name -like '*Tideglass*')) {
    throw 'Unexpected leftovers or missing library'
}
Write-Host 'PASS offline install, repair with tools, launch, reopen, quit, uninstall and library preservation'
