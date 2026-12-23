@echo off
title Voice Bridge
cd /d "%~dp0"
rem This file never updates itself, so keep your own changes in settings.bat.
if not exist settings.bat copy /y "settings (example).bat" settings.bat >nul
call defaults.bat
call settings.bat
if not "%AUTO_UPDATE%"=="0" if exist "venv\Scripts\python.exe" "venv\Scripts\python.exe" update.py
rem An update can bring new defaults
if not exist settings.bat copy /y "settings (example).bat" settings.bat >nul
call defaults.bat
call settings.bat
call run.bat
