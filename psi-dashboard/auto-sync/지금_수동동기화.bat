@echo off
chcp 65001 >nul
title SL전자 일일 PLAN_LIST 지금 수동 동기화
set "INSTALLED=%LOCALAPPDATA%\SL_PSI_AutoSync\sync-psi.ps1"
if exist "%INSTALLED%" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%INSTALLED%" -Force
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0sync-psi.ps1" -Force
)
echo.
pause
