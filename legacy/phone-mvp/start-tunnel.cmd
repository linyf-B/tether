@echo off
cd /d "%~dp0"
if not exist node_modules\ws call npm install
if "%PHONE_BRIDGE_TOKEN%"=="" set PHONE_BRIDGE_TOKEN=mvp-local
node start-tunnel.mjs
