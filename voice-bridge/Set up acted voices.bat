@echo off
title Voice Bridge: set up acted voices
cd /d "%~dp0"
if not exist "acted\acted_voices.py" (
  echo.
  echo  Please unzip the whole VoiceBridge folder first, then run this again from there.
  pause
  exit /b 1
)

rem Downloads from the voice trial are used again if that folder is still there.
set "TRIAL=C:\Tools\VoiceTrial"
if exist "%~dp0..\VoiceTrial\compare.py" set "TRIAL=%~dp0..\VoiceTrial"

set "F=%CD%\acted\files"
if not exist "%F%" mkdir "%F%"
set "UV_CACHE_DIR=%F%\cache"
if exist "%TRIAL%\files\cache" set "UV_CACHE_DIR=%TRIAL%\files\cache"
set "UV_PYTHON_INSTALL_DIR=%F%\python"
set "UV_PYTHON_PREFERENCE=only-managed"
set "UV_PYTHON_INSTALL_BIN=0"
set "UV_PYTHON_INSTALL_REGISTRY=0"
set "UV_HTTP_TIMEOUT=300"
set "HF_HUB_DISABLE_SYMLINKS_WARNING=1"
set "PY=%F%\venv\Scripts\python.exe"

echo.
echo  Setting up acted voices. This needs about 12 GB of disk space.
echo  With the voice trial still on this PC it's mostly copying. Otherwise it downloads several GB.
echo.
if exist "%F%\ready.txt" del "%F%\ready.txt"
if not exist "%F%\uv.exe" if exist "%TRIAL%\files\uv.exe" copy /y "%TRIAL%\files\uv.exe" "%F%\uv.exe" >nul
if not exist "%F%\uv.exe" (
  curl -L --fail -o "%F%\uv.zip" https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip || goto failed
  tar -xf "%F%\uv.zip" -C "%F%" || goto failed
)
if not exist "%PY%" "%F%\uv.exe" venv --clear --python 3.11 "%F%\venv" || goto failed
"%F%\uv.exe" pip install --python "%PY%" --index-url https://download.pytorch.org/whl/cu124 torch==2.6.0 torchaudio==2.6.0 || goto failed
"%F%\uv.exe" pip install --python "%PY%" --no-deps -r "acted\requirements.txt" || goto failed
"%PY%" "acted\acted_voices.py" --fetch "%TRIAL%" || goto failed
echo ready> "%F%\ready.txt"
echo.
echo  All set. Now start Voice Bridge as usual.
echo  You can delete the VoiceTrial folder once acted voices work on a call.
pause
exit /b 0

:failed
echo.
echo  Setup stopped. Run this again to carry on, or look further up for what went wrong.
pause
exit /b 1
