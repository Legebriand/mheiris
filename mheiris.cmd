@echo off
rem ===========================================================================
rem  mheiris - double click to start.
rem
rem  Runs the local relay AND the packet capture proxy in ONE console window.
rem  Everything happens in this window. Type `help` for commands, or close this
rem  window / press Ctrl+C to stop.
rem
rem  Reading the game's network traffic needs Administrator, so this asks for it
rem  once per start. Nothing is installed and nothing leaves this PC.
rem ===========================================================================
setlocal EnableExtensions
cd /d "%~dp0"
title mheiris

if /i "%~1"=="elevated" goto :elevated
net session >nul 2>&1
if not errorlevel 1 goto :elevated

echo Asking Windows for Administrator rights (needed to read game packets)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elevated' -Verb RunAs"
if errorlevel 1 (
  echo.
  echo Administrator rights were declined.
  echo mheiris needs them to capture the game's network traffic.
  echo Right-click mheiris.cmd and choose "Run as administrator".
  echo.
  pause
)
exit /b 0

:elevated
rem Windows appends "elevated" when it relaunches us. Strip it so it never
rem reaches the app (it would be rejected as an unknown option).
set "PPARGS=%*"
if /i "%~1"=="elevated" set "PPARGS=%PPARGS:*elevated=%"

rem ---- find a Node runtime -------------------------------------------------
set "NODE="
if exist "%~dp0runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
if not defined NODE (
  for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE set "NODE=%%N"
)
if not defined NODE (
  echo.
  echo [ERROR] Node runtime missing.
  echo         runtime\node.exe was not found and no "node" is on your PATH.
  echo         Re-extract the whole mheiris folder, keeping subfolders intact.
  echo.
  pause
  exit /b 1
)

rem ---- make sure the folder is writable (ZIP previews are read-only) -------
if not exist "%~dp0server" (
  echo.
  echo [ERROR] server folder missing. Keep the whole mheiris folder together.
  echo.
  pause
  exit /b 1
)
break > "%~dp0.writetest" 2>nul
if not exist "%~dp0.writetest" (
  echo.
  echo [ERROR] This folder is read-only.
  echo         Move the mheiris folder somewhere normal, such as Documents,
  echo         then double-click mheiris.cmd from there.
  echo.
  pause
  exit /b 1
)
del "%~dp0.writetest" >nul 2>&1

rem ---- stop a previous copy so the ports and driver are free ---------------
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'cli\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Get-Process -Name 'windivert-pipe' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue" >nul 2>&1

rem ---- first run: open the guide once ---------------------------------------
if not exist "%~dp0runtime\.welcomed" (
  break > "%~dp0runtime\.welcomed" 2>nul
  start "" "%~dp0START-HERE.html"
)

rem ---- keep a plain-text log of this run (handy when asking for help) ------
if not exist "%~dp0logs" mkdir "%~dp0logs" >nul 2>&1
set "PP_LOG=%~dp0logs\last-run.txt"

rem NOTE: do NOT quote %NODE% together with %PPARGS% wrongly; the log path is
rem passed through the environment, not as an argument, so a user folder with
rem spaces still works.
"%NODE%" "%~dp0cli.js" %PPARGS%
set "CODE=%ERRORLEVEL%"

rem If the console window was closed the node child can outlive us and keep
rem holding port 9443. Sweep it so the next start never fails with EADDRINUSE.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'cli\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Get-Process -Name 'windivert-pipe' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue" >nul 2>&1

if not "%CODE%"=="0" (
  echo.
  echo mheiris stopped with error code %CODE%.
  echo Open START-HERE.html and read the troubleshooting section,
  echo or run Troubleshoot-mheiris.cmd to build a report.
  echo.
  pause
)
exit /b %CODE%
