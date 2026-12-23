@echo off
cd /d "%~dp0"
if exist "venv\Scripts\python.exe" goto run

echo.
echo  First run: setting up Voice Bridge. This downloads about 1.5GB
echo  (Whisper + NVIDIA libraries) and takes a few minutes. Only happens once.
echo.
set "PY="
py -3.12 -c "1" >nul 2>nul && set "PY=py -3.12" && goto havepy
py -3.11 -c "1" >nul 2>nul && set "PY=py -3.11" && goto havepy
py -3.13 -c "1" >nul 2>nul && set "PY=py -3.13" && goto havepy
python -c "1" >nul 2>nul && set "PY=python" && goto havepy
echo  Couldn't find Python. Install Python 3.12 from python.org
echo  (tick "Add python.exe to PATH"), then run this again.
pause
exit /b 1

:havepy
echo  Using: %PY%
%PY% -m venv venv || goto failed
"venv\Scripts\python.exe" -m pip install --upgrade pip
"venv\Scripts\python.exe" -m pip install -r requirements.txt || goto failed

:run
rem Share the bridge over HTTPS on your tailnet (port 8443) so your phone can reach it.
set "TS=tailscale"
where tailscale >nul 2>nul || set "TS=C:\Program Files\Tailscale\tailscale.exe"
"%TS%" serve --bg --https=8443 http://127.0.0.1:%BRIDGE_PORT% >nul 2>nul
if errorlevel 1 echo  (Couldn't set up Tailscale HTTPS automatically - see README step 3.)

"venv\Scripts\python.exe" voice_bridge.py
echo.
echo  Voice Bridge stopped.
pause
exit /b 0

:failed
echo.
echo  Setup failed - scroll up for the error, or look in README.md.
if exist venv rmdir /s /q venv
pause
exit /b 1
