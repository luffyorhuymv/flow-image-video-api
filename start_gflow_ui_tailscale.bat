@echo off
setlocal EnableExtensions
cd /d %~dp0

rem Keep the app on localhost and expose it inside the tailnet through Tailscale Serve.
rem This avoids opening a Windows Firewall inbound rule for node.exe.
set HOST=127.0.0.1
set PORT=8789
set TAILSCALE_URL=https://admin-2.greyhound-denebola.ts.net

rem Keep the token outside the repo. FLOW_UI_TOKEN can still be set manually to override it.
set TOKEN_DIR=%LOCALAPPDATA%\gflow-studio-ui
set TOKEN_FILE=%TOKEN_DIR%\ui-token.txt

if not defined FLOW_UI_TOKEN (
  if not exist "%TOKEN_FILE%" (
    if not exist "%TOKEN_DIR%" mkdir "%TOKEN_DIR%"
    powershell -NoProfile -Command "$t=[guid]::NewGuid().ToString('N')+[guid]::NewGuid().ToString('N'); [System.IO.File]::WriteAllText('%TOKEN_FILE%', $t)" >nul
  )
  if exist "%TOKEN_FILE%" set /p FLOW_UI_TOKEN=<"%TOKEN_FILE%"
)

if not defined FLOW_UI_TOKEN (
  echo Unable to create or read FLOW_UI_TOKEN.
  echo Set FLOW_UI_TOKEN manually, then run this file again.
  pause
  exit /b 1
)

echo.
echo gFlow Studio - Tailscale mode
echo Local URL: http://%HOST%:%PORT%
echo Tailscale URL: %TAILSCALE_URL%
echo Token file: %TOKEN_FILE%
echo Open that file once to copy the token into the UI on your other Tailscale device.
echo Do not share the token. Anyone with it can create media and spend available quota/credits.
echo.

tailscale serve --bg --yes --https=443 http://127.0.0.1:%PORT% >nul 2>nul
if errorlevel 1 (
  echo WARNING: unable to configure Tailscale Serve. Local mode will still run.
)

node gflow_ui_server.js
pause
