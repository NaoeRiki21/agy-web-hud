@echo off
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"
set "VBS_PATH=%SCRIPT_DIR%start-hud-hidden.vbs"
set "LNK_PATH=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agy-web-hud.lnk"

powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%LNK_PATH%'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '\"%VBS_PATH%\"'; $s.WorkingDirectory = '%SCRIPT_DIR:~0,-1%'; $s.Save()"
if %errorlevel% equ 0 (
  echo [OK] 已创建开机自启快捷方式:
  echo      %LNK_PATH%
) else (
  echo [FAIL] 创建快捷方式失败，请手动为 start-hud-hidden.vbs 创建快捷方式放入 shell:startup
)
pause
