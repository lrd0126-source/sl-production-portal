# SL전자 일일 PLAN_LIST 완전 자동 업로드 (Windows)

별도 프로그램(Git, Python, Node.js 등)을 **하나도 설치하지 않고**, Windows 기본 내장 PowerShell만으로 매일 오전 `다운로드` 폴더의 최신 `PLAN_LIST*.xlsx` 및 `*물동추이*.xlsx`를 자동으로 읽어 GitHub 대시보드에 업로드합니다.

- **팀 전체 자동 공유**: 업로드 후 약 1분 뒤 [라이브 대시보드](https://lrd0126-source.github.io/sl-production-portal/psi-dashboard/)를 열면 팀원 모두 오늘자 데이터와 전일 대비 비교 내역을 바로 볼 수 있습니다.
- **일일 이력 자동 누적**: 매일 `daily-snapshots.json`에 일자별 Live 스냅샷이 자동 누적됩니다(최근 90일 보관).
- **엑셀 열림 상태 지원**: 엑셀로 파일을 열어둔 상태에서도 오류 없이 정상 업로드됩니다.

---

## 최초 1회 설치 방법 (약 2분)

### 1단계. GitHub 업로드용 토큰 발급 (30초)
1. GitHub 로그인 상태에서 [Fine-grained tokens 생성 페이지](https://github.com/settings/personal-access-tokens/new)로 이동합니다.
2. 아래 3가지만 설정하고 하단 **Generate token**을 누릅니다:
   - **Token name**: `sl-psi-autosync`
   - **Repository access**: `Only select repositories` → **`sl-production-portal`** 선택
   - **Permissions → Repository permissions → Contents**: **`Read and write`** 선택
3. 생성된 토큰(`github_pat_...`)을 복사해 둡니다.

### 2단계. 설치 파일 실행
1. 이 폴더(`auto-sync`)의 파일들을 PC에 내려받은 뒤 **`자동업로드_설치.bat`**을 더블클릭합니다.
2. 화면 안내에 따라 입력합니다:
   - **GitHub 토큰**: 1단계에서 복사한 토큰 붙여넣기 (Windows 암호화 저장)
   - **기초 파일 폴더**: 기본값(`다운로드` 폴더) 사용 시 `Enter`
   - **매일 자동 실행 시각**: 기본값(`09:00`) 사용 시 `Enter` (지정 시각 + 30분 뒤 2회 자동 확인)
3. 자동으로 Windows 작업 스케줄러(`SL_PSI_AutoSync`)가 등록되고, 즉시 첫 동기화 테스트가 실행됩니다.

---

## 일상 사용 방법
- **평소**: 매일 오전 기존처럼 `PLAN_LIST(...).xlsx` (또는 1~2주마다 `물동추이.xlsx`)를 `다운로드` 폴더에 받기만 하면 끝입니다. 지정 시각에 백그라운드에서 조용히 자동 업로드됩니다.
- **받자마자 즉시 반영하고 싶을 때**: **`지금_수동동기화.bat`**을 더블클릭하면 바로 업로드됩니다.
- **실행 로그 확인**: `%LOCALAPPDATA%\SL_PSI_AutoSync\sync.log`
- **자동 업로드 해제**: **`자동업로드_해제.bat`** 더블클릭
