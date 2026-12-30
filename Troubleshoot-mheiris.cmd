@echo off
rem ===========================================================================
rem  Builds a single support report you can send when something is wrong.
rem
rem  It collects: your Windows version, whether Petit Planet is running,
rem  whether the capture driver files are present, the last run log, and the
rem  current settings. Nothing personal is uploaded anywhere - the file is just
rem  written to the logs folder so you can attach it to a message.
rem ===========================================================================
setlocal EnableExtensions
cd /d "%~dp0"
title mheiris - troubleshooting report

if not exist "logs" mkdir "logs" >nul 2>&1
set "OUT=%~dp0logs\mheiris-report.txt"

echo.
echo  Building a support report...
echo.

> "%OUT%" echo mheiris support report
>> "%OUT%" echo Generated: %DATE% %TIME%
>> "%OUT%" echo.
>> "%OUT%" echo ---- Windows ----
>> "%OUT%" echo %OS%
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Content -Path '%OUT%' -Value ((Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,BuildNumber,OSArchitecture | Format-List | Out-String).Trim()); Add-Content -Path '%OUT%' -Value ('PowerShell: ' + $PSVersionTable.PSVersion.ToString())" >nul 2>&1

>> "%OUT%" echo.
>> "%OUT%" echo ---- Game ----
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Get-Process -Name PetitPlanet -ErrorAction SilentlyContinue; if ($p) { Add-Content -Path '%OUT%' -Value ('PetitPlanet is running (pid ' + $p.Id + ')') } else { Add-Content -Path '%OUT%' -Value 'PetitPlanet is NOT running' }; $u = Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -eq $p.Id }; if ($u) { Add-Content -Path '%OUT%' -Value ('Game UDP ports: ' + (($u.LocalPort | Sort-Object -Unique) -join ', ')) } else { Add-Content -Path '%OUT%' -Value 'Game UDP ports: none found' }" >nul 2>&1

>> "%OUT%" echo.
>> "%OUT%" echo ---- Tool files ----
for %%F in ("runtime\node.exe" "cli.js" "client\local-proxy.js" "client\helpers\windivert\windivert-pipe.exe" "client\helpers\windivert\WinDivert.dll" "client\helpers\windivert\WinDivert64.sys" "server\src\relay.js" "server\src\decoder.js") do (
  if exist "%%~F" ( >> "%OUT%" echo OK   %%~F ) else ( >> "%OUT%" echo MISSING %%~F )
)

>> "%OUT%" echo.
>> "%OUT%" echo ---- Ports ----
powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-NetTCPConnection -LocalPort 9443 -ErrorAction SilentlyContinue; if ($c) { Add-Content -Path '%OUT%' -Value 'port 9443 is in use' } else { Add-Content -Path '%OUT%' -Value 'port 9443 is free' }; $w = Get-Process -Name windivert-pipe -ErrorAction SilentlyContinue; if ($w) { Add-Content -Path '%OUT%' -Value 'capture helper is running' } else { Add-Content -Path '%OUT%' -Value 'capture helper is not running' }" >nul 2>&1

>> "%OUT%" echo.
>> "%OUT%" echo ---- Settings (client-config.json) ----
if exist "client-config.json" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "(Get-Content -Raw 'client-config.json' | ConvertFrom-Json) | Select-Object gameProcess,relayPort,plain,locale | Format-List | Out-String | Add-Content -Path '%OUT%'" >nul 2>&1
) else (
  >> "%OUT%" echo client-config.json missing
)

>> "%OUT%" echo.
>> "%OUT%" echo ---- Last run log ----
if exist "logs\last-run.txt" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content 'logs\last-run.txt' -Tail 300 | Add-Content -Path '%OUT%'" >nul 2>&1
) else (
  >> "%OUT%" echo No run log yet. Start the tool once with mheiris.cmd.
)

rem Redact tokens, keys, account IDs and user profile names before sharing.
if exist "runtime\node.exe" (
  "runtime\node.exe" cli.js --redact-support "%OUT%" >nul 2>&1
)

echo  Done. The report is here:
echo    %OUT%
echo.
echo  Attach that file when you ask for help. It contains no account data.
echo.
start "" notepad "%OUT%"
pause
exit /b 0
