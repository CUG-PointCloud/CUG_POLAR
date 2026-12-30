@rem UTF-8 2>nul
@echo off
chcp 65001 >nul
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\wired\win\start_live.ps1"
if errorlevel 1 (
  echo.
  echo 启动失败，请先双击 0-一键配置环境与免密.bat。
)
echo.
pause
