# Saves the router's admin password so Home Net Watch can read the router's Device Table
# (which Wi-Fi network each device is on, and the router's device names).
#
# The password is encrypted with Windows' built-in protection (DPAPI). Only your Windows
# account on this PC can unlock it. It is never shown, logged, or sent anywhere except the router.
#
# To remove it later: delete data\router-password.dpapi in the Home Net Watch folder

$app = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$file = Join-Path $app 'data\router-password.dpapi'
New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null

$secure = Read-Host 'Router admin password (from the sticker, or your own if you changed it)' -AsSecureString
if ($secure.Length -eq 0) { Write-Output 'Nothing entered; no changes made.'; exit 1 }

ConvertFrom-SecureString $secure | Set-Content -Encoding ascii -LiteralPath $file
Write-Output 'Saved (encrypted).'

# Ask the running app to try it now.
try {
  $r = Invoke-RestMethod -Method Post -Uri 'http://localhost:8080/api/router/sync' -ContentType 'application/json' -Body '{"login":true}'
  if ($r.ok) { Write-Output "The router accepted it. Found $($r.devices) devices." }
  else { Write-Output "The router check failed: $($r.error)" }
} catch {
  Write-Output 'Home Net Watch is not running right now; it will use the password next time it starts.'
}
