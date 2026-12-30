@rem UTF-8 2>nul
@echo off
setlocal
where py >nul 2>nul
if not errorlevel 1 (
  py -3 -I -B "%~dp0start.py" %*
) else (
  python -I -B "%~dp0start.py" %*
)
if errorlevel 1 (
  echo Unable to launch. Check Python 3 and the extracted web folder.
  pause
  exit /b 1
)
