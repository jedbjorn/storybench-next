# Check the staged launcher's resolver without opening a tray or starting a server.
param(
    [Parameter(Mandatory)][string]$Tray,
    [Parameter(Mandatory)][string]$RedirectedHome
)
$ErrorActionPreference = 'Stop'
$tray = (Resolve-Path -LiteralPath $Tray).Path
$directory = [IO.Path]::GetDirectoryName($tray)
$redirectedHome = [IO.Path]::GetFullPath($RedirectedHome)
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($tray))
$resolveLibrary = $assembly.GetType('Storybench', $true).GetMethod('ResolveLibrary',
    [Reflection.BindingFlags]'NonPublic, Static')
if (!$resolveLibrary) { throw 'The staged tray is missing its library resolver.' }
$previousRoot = $env:STORYBENCH_ROOT
$previousProfile = $env:USERPROFILE

function Assert-Library([string]$Case, [string]$Expected) {
    $actual = $resolveLibrary.Invoke($null, @($directory))
    if ($actual -cne $Expected) {
        throw "Tray library for $Case was '$actual', expected '$Expected'."
    }
}

try {
    $override = [IO.Path]::Combine($redirectedHome, 'Explicit library')
    $default = [IO.Path]::Combine($redirectedHome, 'Storybench')
    $env:USERPROFILE = $redirectedHome
    $env:STORYBENCH_ROOT = $override
    Assert-Library 'STORYBENCH_ROOT and redirected USERPROFILE' $override

    $env:STORYBENCH_ROOT = ''
    Assert-Library 'empty STORYBENCH_ROOT and redirected USERPROFILE' $default
    $env:STORYBENCH_ROOT = $null
    Assert-Library 'unset STORYBENCH_ROOT and redirected USERPROFILE' $default

    $env:USERPROFILE = $null
    $fallback = [IO.Path]::GetFullPath([IO.Path]::Combine($directory,
        [Environment]::GetFolderPath('UserProfile'), 'Storybench'))
    Assert-Library 'unset USERPROFILE' $fallback
    $env:USERPROFILE = ''
    Assert-Library 'empty USERPROFILE' $fallback
    Write-Host 'PASS staged tray library precedence and profile fallback'
} finally {
    $env:STORYBENCH_ROOT = $previousRoot
    $env:USERPROFILE = $previousProfile
}
