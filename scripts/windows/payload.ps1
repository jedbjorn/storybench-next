# Build and smoke share the deployed paths and the package receipt format.
function Copy-StorybenchResources([string]$Source, [string]$Dependencies, [string]$App) {
    $files = git -C $Source -c core.quotepath=false ls-files -- web examples plugins package.json lib/templates.js lib/arc-choice.js
    if ($LASTEXITCODE) { throw 'Could not list Storybench resources' }
    foreach ($file in $files) {
        $dest = Join-Path $App $file
        New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
        Copy-Item -LiteralPath (Join-Path $Source $file) -Destination $dest
    }

    $assets = @('lucide/dist/umd/lucide.min.js', 'lucide/LICENSE')
    foreach ($font in 'inter','manrope') {
        $assets += "@fontsource-variable/$font/files/$font-latin-wght-normal.woff2"
        $assets += "@fontsource-variable/$font/LICENSE"
    }
    foreach ($asset in $assets) {
        $dest = Join-Path $App "node_modules/$asset"
        New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
        Copy-Item -LiteralPath (Join-Path $Dependencies "node_modules/$asset") -Destination $dest
    }
    $helpers = Join-Path $App 'scripts/windows'
    New-Item -ItemType Directory -Force $helpers | Out-Null
    foreach ($name in 'production.ps1','update.ps1','verify.ps1') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $helpers
    }
}

function Get-StorybenchPayload([string]$Directory) {
    $parent = (Resolve-Path -LiteralPath $Directory).Path
    $files = [ordered]@{}
    foreach ($file in (Get-ChildItem -LiteralPath $parent -File -Recurse -Force | Sort-Object FullName)) {
        $relative = $file.FullName.Substring($parent.Length + 1).Replace('\', '/')
        # Inno owns the uninstall logs and the optional tool downloads.
        if ($relative -cmatch '^unins[0-9]{3}\.(dat|msg)$' -or $relative.StartsWith('media/')) { continue }
        $files[$relative] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    }
    return $files
}

function Assert-StorybenchPayload([string]$Directory, [string]$Receipt, [switch]$Signed) {
    $expected = Get-Content -LiteralPath $Receipt -Raw | ConvertFrom-Json
    $actual = Get-StorybenchPayload $Directory
    if (!$Signed -and !$expected.PSObject.Properties['unins000.exe']) {
        # Unsigned Inno uninstallers include the installed language message.
        $actual.Remove('unins000.exe')
    }
    foreach ($entry in $expected.PSObject.Properties) {
        if ($actual[$entry.Name] -cne $entry.Value) {
            throw "Missing or mismatched installed file $($entry.Name)"
        }
    }
    if ($actual.Count -ne @($expected.PSObject.Properties).Count) {
        $extra = $actual.Keys | Where-Object { !$expected.PSObject.Properties[$_] }
        throw "Unexpected installed files: $extra"
    }
}
