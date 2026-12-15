@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting agy-web-hud server on http://127.0.0.1:17891 ...
node "%~dp0server.js"
pause
