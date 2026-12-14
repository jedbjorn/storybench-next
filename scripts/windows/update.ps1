param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$Digest,
      [Parameter(Mandatory)][int]$Tray, [switch]$Handoff)
$ErrorActionPreference = 'Stop'
$ready = "$File.ready"
if (!$Handoff) {
    # Node's Windows job ends its direct child at shutdown. A worker launched
    # by PowerShell can keep the verified file locked after Node and the tray exit.
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" "{1}" {2} {3} -Handoff' -f $PSCommandPath, $File, $Digest, $Tray
    $worker = Start-Process -FilePath "$PSHOME\powershell.exe" -WindowStyle Hidden -ArgumentList $arguments -PassThru
    try {
        $timeout = [Diagnostics.Stopwatch]::StartNew()
        while ($timeout.ElapsedMilliseconds -lt 60000) {
            if ($worker.WaitForExit(100)) { throw 'Windows installer verification failed' }
            if ([IO.File]::Exists($ready)) {
                Write-Output 'READY'
                return
            }
        }
        throw 'Windows installer verification timed out'
    } catch {
        if (!$worker.HasExited) {
            $worker.Kill()
            $worker.WaitForExit()
        }
        throw
    }
}

# Keep the verified file open without write or delete sharing until Setup owns it.
$lock = [IO.File]::OpenRead($File)
try {
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Digest) { throw 'Incorrect update digest' }
    & "$PSScriptRoot\verify.ps1" $File
    $desktop = Get-Process -Id $Tray
    [IO.File]::WriteAllText($ready, '')
    if (!$desktop.WaitForExit(60000)) { throw 'Tray is still open' }
    $setup = Start-Process -FilePath $File -WorkingDirectory (Split-Path $File) -PassThru
} finally {
    $lock.Dispose()
}
$setup.WaitForExit()
Remove-Item -LiteralPath $File
Remove-Item -LiteralPath $ready
[IO.Directory]::Delete((Split-Path $File))
