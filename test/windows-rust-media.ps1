# Use the same verified archives as Setup without installing into the smoke profile.
param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$setup = Get-Content -LiteralPath "$PSScriptRoot/../scripts/windows/setup.iss" -Raw
foreach ($tool in 'ffmpeg','poppler') {
    if ($setup -notmatch "Downloads\.Add\('(https://[^']+)',\s*'$tool\.zip',\s*'([a-f0-9]{64})'\)") {
        throw "Missing $tool download in setup.iss"
    }
    $url = $Matches[1]
    $digest = $Matches[2]
    $dest = Join-Path $Directory $tool
    New-Item -ItemType Directory -Path $dest | Out-Null
    $archive = "$dest.zip"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $digest) {
        throw "Incorrect $tool digest"
    }
    tar.exe -xf $archive --strip-components 1 -C $dest
    if ($LASTEXITCODE) { throw "Could not extract $tool" }
    Remove-Item -LiteralPath $archive
}
$env:Path = "$Directory\ffmpeg\bin;$Directory\poppler\Library\bin;$env:Path"
foreach ($tool in 'ffmpeg','ffprobe','pdfinfo','pdftoppm') {
    $flag = if ($tool.StartsWith('ff')) { '-version' } else { '-v' }
    & "$tool.exe" $flag
    if ($LASTEXITCODE) { throw "$tool did not run" }
}
