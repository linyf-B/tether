@echo off
cd /d "%~dp0"
if not exist node_modules\ws call npm install
echo 请使用 daemon-ctl 启动（自动生成 token 与端口 47823）：
echo   node scripts/daemon-ctl.mjs start
node scripts/daemon-ctl.mjs start %*