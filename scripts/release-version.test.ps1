# Exercises Test-VersionAbove, which the release script uses to refuse a
# version that does not rank above the one the website announces. It calls
# the shipping function rather than a copy of it.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release-version.test.ps1

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "release-version.ps1")

$failures = 0
function Check($name, $condition) {
    if ($condition) { Write-Host "  PASS  $name" -ForegroundColor Green }
    else { Write-Host "  FAIL  $name" -ForegroundColor Red; $script:failures++ }
}

Write-Host "`n== Version order, as the app ranks it =="
Check "a minor above the last release" (Test-VersionAbove "1.2.0" "1.1.0")
Check "an rc above the last release" (Test-VersionAbove "1.2.0-rc.1" "1.1.0")
Check "the release above its own rc" (Test-VersionAbove "1.2.0" "1.2.0-rc.5")
Check "no rc above its release" (-not (Test-VersionAbove "1.2.0-rc.5" "1.2.0"))
Check "rc.10 above rc.9" (Test-VersionAbove "1.2.0-rc.10" "1.2.0-rc.9")
Check "the same version is not above itself" (-not (Test-VersionAbove "1.1.0" "1.1.0"))
Check "a lower patch is not above" (-not (Test-VersionAbove "1.1.0" "1.1.1"))
Check "rc.1 above rc (more fields)" (Test-VersionAbove "1.2.0-rc.1" "1.2.0-rc")
Check "an alphanumeric id above a numeric one" (Test-VersionAbove "1.2.0-rc" "1.2.0-1")
$threw = $false
try { Test-VersionAbove "latest" "1.1.0" | Out-Null } catch { $threw = $true }
Check "refuses what is not a version" $threw

Write-Host ""
if ($failures -gt 0) { Write-Host "$failures failed" -ForegroundColor Red; exit 1 }
Write-Host "all checks passed" -ForegroundColor Green
