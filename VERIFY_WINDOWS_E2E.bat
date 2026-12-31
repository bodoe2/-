@echo off
chcp 65001 >nul
title T-T v4.3 Windows 실기 검증
echo ======================================================
echo   T-T v4.3 Windows 실기 검증을 시작합니다...
echo   (기존 QCOW2/ISO/설정은 절대 삭제하지 않습니다)
echo ======================================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\verify-windows-e2e.ps1"
echo.
pause
