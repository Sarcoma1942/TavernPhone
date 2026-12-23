@echo off
title Voice Bridge: make room on the graphics card
cd /d "%~dp0"
if not exist "venv\Scripts\python.exe" (
  echo  Run "Start Voice Bridge.bat" once first.
  pause
  exit /b 1
)
"venv\Scripts\python.exe" make_room.py
