@echo off
rem Stops mheiris (the local relay and the packet capture proxy).
rem Self-elevates because the tools were started elevated.
setlocal EnableExtensions
cd /d "%~dp0"
if /i "%~1"=="elevated" goto :stop
net session >nul 2>&1
if not errorlevel 1 goto :stop
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elevated' -Verb RunAs"
exit /b 0

:stop
echo Stopping mheiris...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'cli\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Process -Name 'windivert-pipe' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue" >nul 2>&1
echo Done. You can close this window.
timeout /t 3 >nul
exit /b 0
