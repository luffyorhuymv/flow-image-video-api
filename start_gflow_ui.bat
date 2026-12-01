@echo off
cd /d %~dp0
set HOST=127.0.0.1
set PORT=8788
node gflow_ui_server.js
pause
