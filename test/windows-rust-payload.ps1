# Exercises the real copy list and package receipt without a Windows install.
param([string]$Dependencies = "$PSScriptRoot/..")
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
. "$root/scripts/windows/payload.ps1"
$trial = Join-Path ([IO.Path]::GetTempPath()) "storybench-windows-payload-$([guid]::NewGuid())"
$stage = "$trial/stage"
$installed = "$trial/Installed App"
$receipt = "$trial/windows-payload.json"
New-Item -ItemType Directory "$stage/app" | Out-Null

function Assert-Mismatch([string]$Pattern, [switch]$Signed) {
    try {
        Assert-StorybenchPayload $installed $receipt -Signed:$Signed
    } catch {
        if ($_.Exception.Message -like $Pattern) { return }
        throw
    }
    throw "Expected receipt rejection matching $Pattern"
}

try {
    Copy-StorybenchResources $root (Resolve-Path -LiteralPath $Dependencies).Path "$stage/app"
    foreach ($path in @(
        'web/index.html', 'examples/line-atlas/dist/index.html',
        'plugins/storybench-slides/SKILL.md', 'plugins/storybench-video/SKILL.md', 'package.json',
        'lib/templates.js', 'lib/arc-choice.js', 'node_modules/lucide/dist/umd/lucide.min.js',
        'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
        'node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2',
        'scripts/windows/production.ps1', 'scripts/windows/update.ps1', 'scripts/windows/verify.ps1'
    )) {
        if (!(Test-Path -LiteralPath "$stage/app/$path" -PathType Leaf)) { throw "Missing $path" }
    }
    foreach ($path in 'bin','lib/server.js','lib/store.js','scripts/windows/desktop.js','scripts/windows/update.js',
        'scripts/windows/production.js','node_modules/playwright-core','../runtime') {
        if (Test-Path -LiteralPath "$stage/app/$path") { throw "Unexpected payload $path" }
    }

    Set-Content -LiteralPath "$stage/Storybench.exe" -Value 'tray fixture'
    Set-Content -LiteralPath "$stage/app/storybench.exe" -Value 'native fixture'
    Copy-Item -LiteralPath $stage -Destination $installed -Recurse
    Set-Content -LiteralPath "$installed/unins000.dat" -Value 'installation log fixture'
    Set-Content -LiteralPath "$installed/unins000.msg" -Value 'uninstall messages fixture'
    New-Item -ItemType Directory "$installed/media/ffmpeg" | Out-Null
    Set-Content -LiteralPath "$installed/media/ffmpeg/tool.exe" -Value 'downloaded executable fixture'
    Set-Content -LiteralPath "$installed/unins000.exe" -Value 'uninstaller fixture'
    $files = Get-StorybenchPayload $stage
    $files | ConvertTo-Json | Set-Content -LiteralPath $receipt
    Assert-StorybenchPayload $installed $receipt
    $files['unins000.exe'] = (Get-FileHash -LiteralPath "$installed/unins000.exe").Hash
    $files | ConvertTo-Json | Set-Content -LiteralPath $receipt
    Assert-StorybenchPayload $installed $receipt -Signed

    Set-Content -LiteralPath "$installed/unins000.exe" -Value 'different uninstaller'
    Assert-Mismatch '*unins000.exe*' -Signed
    Remove-Item -LiteralPath "$installed/unins000.exe"
    $files.Remove('unins000.exe')
    $files | ConvertTo-Json | Set-Content -LiteralPath $receipt
    Set-Content -LiteralPath "$installed/app/storybench.exe" -Value 'different core'
    Assert-Mismatch '*app/storybench.exe*'
    Copy-Item -LiteralPath "$stage/app/storybench.exe" -Destination "$installed/app/storybench.exe" -Force
    Set-Content -LiteralPath "$installed/app/lib/server.js" -Value 'unexpected file'
    Assert-Mismatch '*Unexpected installed files*app/lib/server.js*'

    $update = "$trial/update.exe"
    Set-Content -LiteralPath $update -Value 'different installer'
    $rejected = $false
    try {
        & "$stage/app/scripts/windows/update.ps1" -File $update -Digest ('0' * 64) -Tray $PID -Handoff
    } catch {
        if ($_.Exception.Message -cne 'Incorrect update digest') { throw }
        $rejected = $true
    }
    if (!$rejected -or (Test-Path -LiteralPath "$update.ready") -or !(Test-Path -LiteralPath $update)) {
        throw 'Digest failure must leave the installer with the caller'
    }
    Write-Host 'PASS Windows payload, installed-file receipt and update digest rejection'
} finally {
    Remove-Item -LiteralPath $trial -Recurse -Force
}
