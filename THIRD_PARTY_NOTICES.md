# Third-Party Open Source Notices

T-T 패키지는 아래 오픈소스 구성 요소를 사용하거나 연동합니다.

## 1. QEMU (`qemu-system-x86_64.exe`, `qemu-img.exe`)
- **고정 버전**: QEMU `11.2.0` (`qemu-w64-setup-20261218.exe`, 출처: https://qemu.weilnetz.de/w64/)
- **라이선스**: 주로 GNU General Public License v2.0 (GPLv2), 일부 구성 요소 LGPL/MIT/BSD.
- **재배포 조건**: 수정하지 않은 QEMU 실행 바이너리를 배포 패키지의 별도 폴더(`resources/qemu/`)에 동봉할 때에는:
  1. QEMU의 `COPYING` / GPLv2 라이선스 전문과 저작권 고지를 함께 배포해야 합니다.
  2. 배포한 바이너리에 대응하는 QEMU 공식 소스 코드를 받을 수 있는 안내(https://www.qemu.org/download/#source)를 제공해야 합니다.
- **본 프로젝트 준수 사항**: QEMU는 T-T 소스에 정적 링크하지 않고 독립 실행 프로세스로만 실행하며(`resources/qemu/`), 사용자 데이터와 라이선스 경계를 분리합니다.

## 2. noVNC (`@novnc/novnc`)
- **라이선스**: Mozilla Public License 2.0 (MPL-2.0).
- **재배포 조건**: `node_modules/@novnc/novnc` 또는 `app/vendor/novnc/` 내 라이선스 헤더와 고지 파일을 유지한 채 재배포할 수 있습니다.

## 3. Microsoft Windows 11 운영체제 이미지 (ISO)
- Microsoft Windows ISO 및 라이선스는 독점 소프트웨어이므로 T-T 설치 프로그램(`T-T Setup.exe`)에 내장하지 않습니다.
- T-T는 최초 실행 시 `%LOCALAPPDATA%\T-T\vm\iso` 폴더를 자동 생성하고, Microsoft 공식 Windows 11 다운로드 페이지(https://www.microsoft.com/ko-kr/software-download/windows11)를 통해 사용자가 정당하게 내려받은 ISO 파일을 해당 위치에 자동 저장·무결성 검사(ISO 9660/UDF 헤더 및 파일 크기)한 뒤 설치를 안내합니다.
- 정품 인증 및 라이선스는 사용자가 보유한 적법한 Microsoft 라이선스를 따라야 합니다.
