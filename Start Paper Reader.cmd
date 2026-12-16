@echo off
title Paper Reader
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python was not found. Install it from https://www.python.org/downloads/
  echo then double-click this file again.
  pause
  exit /b 1
)
python serve.py
if errorlevel 1 pause
