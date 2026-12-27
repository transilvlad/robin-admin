# Signs a Windows binary when a certificate is configured (see doc/beacon.md).
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
$pfx = $env:BEACON_WINDOWS_CERTIFICATE
$password = $env:BEACON_WINDOWS_CERTIFICATE_PASSWORD
if (-not $pfx -and -not $password) { return }
if (-not $pfx -or -not $password) {
  throw 'Windows signing needs BEACON_WINDOWS_CERTIFICATE and BEACON_WINDOWS_CERTIFICATE_PASSWORD'
}
$certificates = [Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
$certificates.Import([Convert]::FromBase64String($pfx), $password, 'DefaultKeySet')
$signer = @($certificates | Where-Object HasPrivateKey)
if ($signer.Count -ne 1) { throw 'The PFX file must hold exactly one certificate with its private key' }
# Intermediate certificates are only included in the signature when Windows can find them.
$store = [Security.Cryptography.X509Certificates.X509Store]::new('CA', 'CurrentUser')
$store.Open('ReadWrite')
$certificates | Where-Object { -not $_.HasPrivateKey -and $_.Subject -ne $_.Issuer } | ForEach-Object { $store.Add($_) }
$store.Close()
Set-AuthenticodeSignature -FilePath $Path -Certificate $signer[0] -HashAlgorithm SHA256 `
  -TimestampServer http://timestamp.digicert.com | Out-Null
# The status is not checked: this computer need not trust a company's internal authority.
$signature = Get-AuthenticodeSignature -FilePath $Path
if ($signature.SignerCertificate.Thumbprint -ne $signer[0].Thumbprint -or -not $signature.TimeStamperCertificate) {
  throw "Signing failed: $($signature.StatusMessage)"
}
