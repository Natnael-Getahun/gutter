@echo off
rem Gutter launcher for Windows (CMD wrapper around gutter.ps1).
rem Checks Node 20+ and hands off to PowerShell for server start/wait and browser app mode.
setlocal EnableExtensions

where node >nul 2>nul
if errorlevel 1 (
  echo Gutter: Node.js 20 or newer is required but 'node' was not found in PATH.>&2
  exit /b 1
)
for /f %%v in ('node -e "process.stdout.write(String(Number(process.versions.node.split('.')[0])))"') do set "NODE_MAJOR=%%v"
if not defined NODE_MAJOR (
  echo Gutter: could not read the Node.js version.>&2
  exit /b 1
)
if %NODE_MAJOR% LSS 20 (
  echo Gutter: Node.js 20 or newer is required.>&2
  exit /b 1
)

where powershell >nul 2>nul
if errorlevel 1 (
  echo Gutter: PowerShell is required to start the local server and browser app window.>&2
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0gutter.ps1" %*
exit /b %ERRORLEVEL%
