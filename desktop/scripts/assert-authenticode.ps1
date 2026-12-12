# Fail unless every file given carries a valid, embedded Authenticode signature.
#
# The release workflow runs this on what SignPath hands back, before the signed app exe is
# packed into the installers and before the updater signatures are computed, so a broken or
# missing signature stops the release instead of shipping. Works for .exe and .msi.
#
#   pwsh -File desktop/scripts/assert-authenticode.ps1 [-ExpectSubject 'SignPath Foundation'] <file>...
#
# -ExpectSubject: the signer certificate's subject must contain this text. SignPath
# Foundation's OSS certificates are issued to "SignPath Foundation" (https://signpath.org/terms).
# A missing timestamp is a warning, not a failure: the signature is still valid today, but it
# stops validating when the certificate expires.

[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$ExpectSubject = '',
    [Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)][string[]]$Files
)

$ErrorActionPreference = 'Stop'
$failed = 0
foreach ($file in $Files) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        Write-Host "::error::not found: $file"
        $failed++
        continue
    }
    $sig = Get-AuthenticodeSignature -LiteralPath $file
    $name = Split-Path -Leaf $file
    $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '' }
    if ($sig.Status -ne 'Valid') {
        Write-Host "::error::$name is not validly signed: $($sig.Status) $($sig.StatusMessage)"
        $failed++
        continue
    }
    if ($sig.SignatureType -ne 'Authenticode') {
        # Catalog signatures live outside the file and would not travel with a download.
        Write-Host "::error::$name has a $($sig.SignatureType) signature, not an embedded Authenticode one"
        $failed++
        continue
    }
    if ($ExpectSubject -and -not $subject.Contains($ExpectSubject)) {
        Write-Host "::error::$name is signed by '$subject', expected a subject containing '$ExpectSubject'"
        $failed++
        continue
    }
    if (-not $sig.TimeStamperCertificate) {
        Write-Host "::warning::$name has no timestamp, so its signature stops validating when the certificate expires"
    }
    Write-Host "signed: $name by $subject"
}
if ($failed) { exit 1 }
exit 0
