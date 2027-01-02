# Called by smoke.ps1 on the disposable desktop. Make the *real* startup
# refresh wait longer than a probe without invoking any installed model CLI.
param([string]$Trial, [scriptblock]$Launch)
$ErrorActionPreference = 'Stop'
$previousPath = $env:Path
$previousCodex = $env:CODEX_HOME
$fixture = Join-Path $Trial 'slow plugin'
$scope = Join-Path $fixture 'profile'
$base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.local\share\storybench-next'
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($scope))).Replace('-', '').ToLowerInvariant()
} finally { $sha.Dispose() }
$record = Join-Path $base "codex-native-$digest.json"
$created = @()
New-Item -ItemType Directory -Path $scope | Out-Null
try {
    @'
using System;
using System.IO;
using System.Threading;
class SlowPlugin {
    static int Main(string[] args) {
        if (String.Join(" ", args) != "plugin marketplace list --json") return 1;
        string profile = Environment.GetEnvironmentVariable("CODEX_HOME");
        string ready = Path.Combine(profile, "tray-ready");
        Thread.Sleep(5000);
        if (!SpinWait.SpinUntil(() => File.Exists(ready), 20000)) return 2;
        File.WriteAllText(Path.Combine(profile, "refreshed"), "ok");
        Console.WriteLine("{\"marketplaces\":[]}");
        return 0;
    }
}
'@ | Set-Content -LiteralPath "$fixture\SlowPlugin.cs" -Encoding ASCII
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo "/out:$fixture\codex.exe" "$fixture\SlowPlugin.cs" | Out-Host
    if ($LASTEXITCODE) { throw 'Failed to build slow plugin fixture' }
    $env:CODEX_HOME = $scope
    $env:Path = "$fixture;$env:SystemRoot\System32;$env:SystemRoot"
    for ($dir = $base; !(Test-Path -LiteralPath $dir); $dir = Split-Path $dir) { $created += $dir }
    New-Item -ItemType Directory -Force -Path $base | Out-Null
    $stale = '{"market":true,"owned":{"storybench-video":{"version":"old"}}}'
    $stream = [IO.File]::Open($record, [IO.FileMode]::CreateNew)
    try {
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes($stale)
            $stream.Write($bytes, 0, $bytes.Length)
        } finally { $stream.Dispose() }
        $refreshed = Join-Path $scope 'refreshed'
        $id = & $Launch {
            param($tray)
            if (Test-Path -LiteralPath $refreshed) { throw 'Plugin refresh finished before the tray identity check' }
            # Release the fixture only after the installed tray serves its library.
            New-Item -ItemType File -Path (Join-Path $scope 'tray-ready') | Out-Null
            $timeout = [Diagnostics.Stopwatch]::StartNew()
            while (!(Test-Path -LiteralPath $refreshed)) {
                if ($tray.WaitForExit(100)) { throw 'Tray exited before the delayed plugin refresh finished' }
                if ($timeout.ElapsedMilliseconds -ge 20000) { throw 'Delayed plugin refresh did not finish' }
            }
        }
        if (!(Test-Path -LiteralPath $refreshed)) { throw 'Launch completed without the delayed plugin refresh' }
        Write-Host 'PASS tray became ready during the delayed plugin refresh and quit successfully'
        return $id
    } finally { Remove-Item -LiteralPath $record }
} finally {
    $env:Path = $previousPath
    $env:CODEX_HOME = $previousCodex
    foreach ($dir in $created) {
        if (!(Get-ChildItem -LiteralPath $dir -Force)) { [IO.Directory]::Delete($dir) }
    }
    Remove-Item -LiteralPath $fixture -Recurse -Force
}
