# Inno supplies the temporary directory containing the verified downloads.
param([Parameter(Mandatory)][string]$Downloads)
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path "$PSScriptRoot/../..").Path
$tools = [IO.Path]::GetFullPath("$app/../media/production")
$log = "$tools/setup.log"
New-Item -ItemType Directory -Force $tools | Out-Null
Set-Content -LiteralPath $log -Value 'Preparing production tools.'

function Run-Tool([string]$Program, [string[]]$Arguments, [int]$Timeout = 1200000) {
    Add-Content -LiteralPath $log -Value "$Program $Arguments"
    $stdout = "$Downloads/storybench-setup.stdout"
    $stderr = "$Downloads/storybench-setup.stderr"
    try {
        $process = Start-Process -FilePath $Program -ArgumentList $Arguments -WorkingDirectory $Downloads -NoNewWindow -PassThru `
            -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        if ($Timeout -eq 0) {
            $process.WaitForExit()
        } elseif (!$process.WaitForExit($Timeout)) {
            $process.Kill()
            $process.WaitForExit()
            throw "$Program timed out"
        }
        if ($process.ExitCode) { throw "$Program exited with code $($process.ExitCode)" }
    } finally {
        foreach ($output in $stdout,$stderr) {
            if (Test-Path -LiteralPath $output) {
                Get-Content -LiteralPath $output | Add-Content -LiteralPath $log
                Remove-Item -LiteralPath $output
            }
        }
    }
}

try {
    $tar = "$env:SystemRoot/System32/tar.exe"
    $uv = "$tools/uv"
    $python = "$tools/python"
    New-Item -ItemType Directory -Force $uv | Out-Null
    Run-Tool $tar @('-xf', 'uv.zip', '-C', ('"{0}"' -f $uv))
    Run-Tool "$uv/uv.exe" @('venv', '--allow-existing', '--python', '3.12', ('"{0}"' -f $python))
    Run-Tool "$uv/uv.exe" @('pip', 'install', '--python', ('"{0}/Scripts/python.exe"' -f $python), 'Pillow')
    Run-Tool $tar @('-xf', 'msys2.tar.xz')
    $bash = "$Downloads/msys64/usr/bin/bash.exe"
    $previousMsys = $env:MSYSTEM
    try {
        $env:MSYSTEM = 'UCRT64'
        # A noninteractive login may skip MSYS2's first-run keyring setup.
        Run-Tool $bash @('-lc', '"pacman-key --init && pacman-key --populate msys2"')
        Run-Tool $bash @('-lc', '"pacman -Sy --noconfirm --needed mingw-w64-ucrt-x86_64-{librsvg,fontconfig,imagemagick,tesseract-ocr}"')
    } finally {
        $env:MSYSTEM = $previousMsys
    }
    $native = "$tools/ucrt64"
    $data = "$native/share/tessdata"
    New-Item -ItemType Directory -Force $native | Out-Null
    Copy-Item "$Downloads/msys64/ucrt64/*" -Destination $native -Recurse -Force
    New-Item -ItemType Directory -Force $data | Out-Null
    Copy-Item -LiteralPath "$Downloads/eng.traineddata" -Destination "$data/eng.traineddata" -Force
    Run-Tool "$app/storybench.exe" @('production-tools', ('"{0}/plugins"' -f $app)) 0
    Add-Content -LiteralPath $log -Value 'Production checks passed.'
} catch {
    Add-Content -LiteralPath $log -Value $_.Exception.Message
    throw
}
