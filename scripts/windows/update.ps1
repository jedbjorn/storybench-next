param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][string]$Digest,
      [Parameter(Mandatory)][int]$Tray)
$ErrorActionPreference = 'Stop'
# Keep the verified file open without write or delete sharing until Setup owns it.
$lock = [IO.File]::OpenRead($File)
try {
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Digest) { throw 'Incorrect update digest' }
    & "$PSScriptRoot\verify.ps1" $File
    $desktop = Get-Process -Id $Tray
    Write-Output 'READY'
    if (!$desktop.WaitForExit(60000)) { throw 'Tray is still open' }
    $setup = Start-Process -FilePath $File -WorkingDirectory (Split-Path $File) -PassThru
} finally {
    $lock.Dispose()
}
$setup.WaitForExit()
Remove-Item -LiteralPath $File
[IO.Directory]::Delete((Split-Path $File))
