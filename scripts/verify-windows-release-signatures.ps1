param(
    [Parameter(Mandatory)] [string[]] $Path,
    [Parameter(Mandatory)] [ValidatePattern('^[0-9A-Fa-f]{40}$')] [string] $SignerThumbprint
)

$ErrorActionPreference = 'Stop'

foreach ($file in $Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode') {
        throw "Windows release file $file requires a valid embedded Authenticode signature (status $($signature.Status))."
    }
    if (-not $signature.TimeStamperCertificate) {
        throw "Windows release file $file is missing an Authenticode timestamp."
    }
    if ($signature.SignerCertificate.Thumbprint -ne $SignerThumbprint) {
        throw "Windows release file $file was signed with a different certificate than OPENH3_WINDOWS_CERT_SHA1."
    }
    Write-Host "Verified Authenticode signature and timestamp for $file."
}
