@echo off
chcp 65001 >nul
title SL전자 일일 PLAN_LIST 완전 자동 업로드 설치
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0sync-psi.ps1" -Setup
echo.
pause
