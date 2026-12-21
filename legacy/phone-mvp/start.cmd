@echo off
cd /d "%~dp0"
if not exist node_modules\ws (
  call npm install
)
if "%PHONE_BRIDGE_TOKEN%"=="" set PHONE_BRIDGE_TOKEN=mvp-local
echo.
echo Token = %PHONE_BRIDGE_TOKEN%
echo Phone URL example: http://YOUR_LAN_IP:8787/?token=%PHONE_BRIDGE_TOKEN%
echo.
node server.js
