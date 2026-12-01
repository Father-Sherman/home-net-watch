# Stops Home Net Watch (the background copy started at sign-in).
# Internet keeps working: devices fall back to the router.

Stop-ScheduledTask -TaskName 'Home Net Watch' -ErrorAction SilentlyContinue

# Stop the restart loop and the app itself.
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like '*HomeNetWatch\scripts\start.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*HomeNetWatch*main.ts*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

Write-Output 'Home Net Watch stopped.'
