# MY LITTLE OS v2 → v3 데이터 마이그레이션 안내

- **저장 경로**: `%APPDATA%/MY LITTLE OS/`
  - `database/mlos.sqlite` (스키마 v3 자동 마이그레이션: `author`, `api_version`, `permissions` 컬럼 추가)
  - `apps/` (앱 본체), `app-data/` (앱별 사용자 데이터 분리)
  - `user-files/` (실제 문서·이미지 파일), `downloads/` (다운로드), `browser-profile/` (Chromium 로그인/쿠키)
  - `backups/` (전체 백업 스냅샷), `logs/app.log` (오류·실행 로그)
- **자동 마이그레이션**: v3 첫 실행 시 기존 `mlos.sqlite`에 누락된 컬럼만 `ALTER TABLE`로 안전하게 추가하며 기존 설정·설치 목록·기록을 삭제하지 않습니다.
- **복원 안전성**: 전체 백업 복원 직전에 현재 상태를 자동 안전 백업으로 남긴 뒤 `PRAGMA integrity_check`를 통과할 때만 교체합니다.
