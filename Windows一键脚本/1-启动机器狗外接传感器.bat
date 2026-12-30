@rem UTF-8 2>nul
@echo off
chcp 65001 >nul
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\wired\win\start_sensors.ps1"
if errorlevel 1 (
  echo.
  echo 执行失败，请查看上方提示。
)
echo.
pause
