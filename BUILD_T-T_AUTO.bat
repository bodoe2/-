@echo off
chcp 65001 >nul
title T-T Setup.exe 자동 빌드
echo ======================================================
echo   T-T Setup.exe 원클릭 자동 빌드를 시작합니다...
echo   (인터넷 연결이 필요하며 몇 분 정도 걸릴 수 있습니다)
echo ======================================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-all.ps1"
set EXITCODE=%ERRORLEVEL%
echo.
if %EXITCODE% NEQ 0 (
  echo [실패] 빌드 중 오류가 발생했습니다. (코드: %EXITCODE%)
  echo 위 오류 메시지를 확인해 주세요.
) else (
  echo [완료] dist\T-T Setup.exe 및 SHA256 파일이 생성되었습니다!
)
pause
exit /b %EXITCODE%
