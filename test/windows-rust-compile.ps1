# Exercise just the two launcher commands, including validation's native argument splat.
$ErrorActionPreference = 'Stop'
$validation = (Get-Command "$PSScriptRoot/../scripts/validation/windows.ps1").ScriptBlock.Ast
$builder = (Get-Command "$PSScriptRoot/../scripts/windows/build.ps1").ScriptBlock.Ast
$checked = $validation.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-Checked'
}, $true)
. ([scriptblock]::Create($checked.Extent.Text))

$source = 'C:\CI jobs\work\src'
$stage = 'C:\CI jobs\work\sb-12345678\stage'
$tray = "$stage\Storybench.exe"
$expected = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+',
    "/win32icon:$source\scripts\windows\storybench.ico", "/out:$tray", "$source\scripts\windows\Storybench.cs")

$previousWindows = $env:WINDIR
try {
    $env:WINDIR = 'C:\Fixture Windows'
    Set-Item -LiteralPath "function:$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" -Value { $args }
    $compiler = $validation.Find({
        param($node)
        $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$csc'
    }, $true)
    . ([scriptblock]::Create($compiler.Extent.Text))
    $LASTEXITCODE = 0
    foreach ($script in $validation, $builder) {
        $command = $script.Find({
            param($node)
            $node -is [Management.Automation.Language.CommandAst] -and $node.Extent.Text.Contains('/target:winexe')
        }, $true)
        if (!$command) { throw "Missing launcher compilation in $($script.Extent.File)" }
        $invoke = [scriptblock]::Create('$PSScriptRoot = "$source\scripts\windows"' + [char]10 + $command.Extent.Text)
        $actual = @(& $invoke)
        if (($actual -join [char]0) -cne ($expected -join [char]0)) {
            throw "Unexpected csc arguments in $($script.Extent.File): $($actual -join ' | ')"
        }
    }
    Write-Host 'PASS standalone Framework launcher compiler arguments for validation and production'
} finally {
    $env:WINDIR = $previousWindows
}
