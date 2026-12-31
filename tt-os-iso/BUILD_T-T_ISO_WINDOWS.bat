@echo off
chcp 65001 >nul
title T-T OS ISO 빌드 (WSL2 Ubuntu 24.04)
wsl -d Ubuntu-24.04 -u root -- true >nul 2>nul
if errorlevel 1 (
  echo WSL2 Ubuntu 24.04이 필요합니다. 관리자 PowerShell에서 아래 명령을 실행해 설치한 뒤 다시 실행해 주세요.
  echo   wsl --install -d Ubuntu-24.04
  pause
  exit /b 1
)
wsl -d Ubuntu-24.04 --cd "%~dp0.." -u root -- bash tt-os-iso/build-tt-iso.sh
if errorlevel 1 (
  echo [실패] 위의 오류 메시지를 확인해 주세요.
) else (
  echo [완료] dist\T-T-OS-x64.iso 파일이 생성되었습니다.
)
pause
