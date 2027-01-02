param([Parameter(Mandatory)][string]$File)
$ErrorActionPreference = 'Stop'
$signature = Get-AuthenticodeSignature -LiteralPath $File
$name = if ($signature.SignerCertificate) {
    $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
}
if ($signature.Status -ne 'Valid' -or $name -cne 'AnJ Arch-Tech LLC' -or !$signature.TimeStamperCertificate) {
    throw "Invalid or untimestamped signature on $File ($name, $($signature.Status))"
}
Write-Host "$File signed by $name, timestamped by $($signature.TimeStamperCertificate.Subject)"
