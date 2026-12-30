@rem UTF-8 2>nul
@echo off
chcp 65001 >nul
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0wired\win\start_live.ps1"
if errorlevel 1 (
  echo.
  echo 启动失败，请确认已安装 Python 3（可先双击 Windows一键脚本\0-一键配置环境与免密.bat）。
)
echo.
pause
