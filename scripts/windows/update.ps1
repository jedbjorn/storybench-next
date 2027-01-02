param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$Digest,
      [Parameter(Mandatory)][int]$Tray, [switch]$Handoff)
$ErrorActionPreference = 'Stop'
$ready = "$File.ready"
if (!$Handoff) {
    # The worker owns the installer file across the core and tray shutdown.
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" "{1}" {2} {3} -Handoff' -f $PSCommandPath, $File, $Digest, $Tray
    $worker = Start-Process -FilePath "$PSHOME\powershell.exe" -WindowStyle Hidden -ArgumentList $arguments -PassThru
    try {
        $timeout = [Diagnostics.Stopwatch]::StartNew()
        while ($timeout.ElapsedMilliseconds -lt 60000) {
            if ([IO.File]::Exists($ready)) {
                Write-Output 'READY'
                return
            }
            if ($worker.WaitForExit(100)) { throw 'Windows installer verification failed' }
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
$handedOff = $false
try {
    $lock = [IO.File]::OpenRead($File)
    try {
        if ((Get-FileHash -InputStream $lock -Algorithm SHA256).Hash -ne $Digest) { throw 'Incorrect update digest' }
        & "$PSScriptRoot\verify.ps1" $File
        $desktop = Get-Process -Id $Tray
        [IO.File]::WriteAllText($ready, '')
        $handedOff = $true
        if (!$desktop.WaitForExit(60000)) { throw 'Tray is still open' }
        $setup = Start-Process -FilePath $File -WorkingDirectory (Split-Path $File) -PassThru
    } finally {
        $lock.Dispose()
    }
    $setup.WaitForExit()
} finally {
    if ($handedOff) {
        Remove-Item -LiteralPath $File,$ready
        [IO.Directory]::Delete((Split-Path $File))
    }
}
