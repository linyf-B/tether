@echo off
cd /d "%~dp0"
if not exist node_modules\ws call npm install
if "%TETHER_TOKEN%"=="" set TETHER_TOKEN=mvp-local
set PHONE_BRIDGE_TOKEN=%TETHER_TOKEN%
node start-tunnel.mjs
