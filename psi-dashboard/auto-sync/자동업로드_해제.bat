@echo off
chcp 65001 >nul
title SL전자 일일 PLAN_LIST 자동 업로드 해제
set "INSTALLED=%LOCALAPPDATA%\SL_PSI_AutoSync\sync-psi.ps1"
if exist "%INSTALLED%" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%INSTALLED%" -Uninstall
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0sync-psi.ps1" -Uninstall
)
echo.
pause
