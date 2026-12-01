# Starts Home Net Watch in the background and restarts it if it ever stops.
# Run at sign-in by the "Home Net Watch" scheduled task. Output goes to data\app.log.

$app = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$data = Join-Path $app 'data'
$log = Join-Path $data 'app.log'
New-Item -ItemType Directory -Force $data | Out-Null

# Only one copy at a time: if the dashboard port is already taken, another copy is running.
if (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue) {
  Add-Content -Encoding utf8 $log "$(Get-Date -Format s) already running, not starting a second copy"
  exit 0
}

# Keep the log from growing forever: start fresh once it passes 5 MB.
if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item -Force $log "$log.old" }

$node = (Get-Command node -ErrorAction Stop).Source
$loader = 'file:///' + ($app -replace '\\', '/') + '/node_modules/tsx/dist/loader.mjs'
$main = Join-Path $app 'src\main.ts'

Set-Location $app
while ($true) {
  Add-Content -Encoding utf8 $log "$(Get-Date -Format s) starting"
  # cmd handles the redirect so the log stays plain text.
  cmd /c "`"$node`" --disable-warning=ExperimentalWarning --import $loader `"$main`" >> `"$log`" 2>&1"
  Add-Content -Encoding utf8 $log "$(Get-Date -Format s) stopped (exit code $LASTEXITCODE), restarting in 10 seconds"
  Start-Sleep -Seconds 10
}
