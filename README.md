# SL전자 생산팀 업무 통합포털

> **대시보드(업무 통합포털) 바로가기**: https://lrd0126-source.github.io/sl-production-portal/

팀원들이 사내 업무 자동화 프로그램과 웹 도구를 한곳에서 검색·실행·다운로드하고, GitHub에서 함께 편집·배포할 수 있는 정적 웹 포털입니다.

## 주요 기능

- **통합 목록 관리**: `data/programs.json` 파일 하나만 수정하면 포털 화면에 자동 반영됩니다.
- **검색 및 필터**: 프로그램명·기능·개발자 검색 및 분류 / 유형(웹·다운로드) / 상태(운영중·개발중·점검중) 필터링 지원
- **카드형 / 테이블형 보기 전환**: 한눈에 보는 카드형과 목록 비교에 편한 테이블형 지원
- **상세보기 모달**: 프로그램 상세 설명, 비고, 연결 주소 확인 및 바로 실행/다운로드
- **신규 등록 도우미(`+ 신규 등록`)**: 폼 입력만으로 `data/programs.json`에 붙여넣을 JSON 항목을 자동 생성하고 화면에서 미리보기 가능
- **자동 배포**: `main` 브랜치에 커밋(또는 PR 병합)하면 GitHub Actions가 자동으로 GitHub Pages에 배포

## 프로젝트 구조

```text
.
├── index.html                    # 포털 메인 화면
├── styles.css                    # 스타일시트
├── app.js                        # 검색/필터/렌더링/등록 도우미 로직
├── data/
│   └── programs.json             # 프로그램 목록 데이터 (팀원 편집 대상)
├── downloads/                    # 소용량 배포용 ZIP 파일
├── .github/
│   └── workflows/
│       └── deploy.yml            # GitHub Pages 자동 배포 워크플로
├── CONTRIBUTING.md               # 팀원 협업 및 편집 가이드
└── README.md
```

## 최초 1회 설정 (저장소 관리자)

1. **GitHub Pages 활성화**
   - 저장소 상단 **Settings** → 좌측 메뉴 **Pages** 이동
   - **Build and deployment** → **Source**를 **`GitHub Actions`** 로 선택
   - 이후 `main` 브랜치에 커밋될 때마다 https://lrd0126-source.github.io/sl-production-portal/ 주소로 자동 배포됩니다.
2. **팀원 초대 (함께 편집/배포)**
   - 저장소 상단 **Settings** → **Collaborators** → **Add people**에서 팀원 GitHub 계정을 추가합니다.

## 프로그램 추가 및 수정 방법

별도 개발 도구 설치 없이 **GitHub 웹사이트에서 바로 수정**할 수 있습니다.

1. 포털 화면 우측 상단 **`+ 신규 등록`** 버튼을 눌러 정보를 입력하고 **`JSON 복사`**를 클릭합니다.
2. GitHub 저장소에서 [`data/programs.json`](./data/programs.json) 파일을 열고 우측 상단 연필 아이콘(**Edit this file**)을 클릭합니다.
3. `"programs": [ ... ]` 배열 안에 복사한 JSON 항목을 추가(또는 기존 항목의 `url`, `status`, `description` 등을 수정)합니다.
4. **Commit changes**를 눌러 `main`에 저장(또는 Pull Request 생성)하면 약 30초~1분 뒤 포털에 자동 반영됩니다.

## 대용량 프로그램(`생산집행 자동화` 등) 올리는 방법

GitHub 저장소에 직접 올리기 큰 파일(25MB~100MB 이상)은 **GitHub Releases**를 사용하면 **파일당 최대 2GB**까지 무료로 올릴 수 있습니다.

1. 저장소 우측 **Releases** → **Create a new release** 클릭
2. 태그 이름(예: `v1.0.0`)과 제목을 입력하고 하단 첨부 영역에 ZIP 파일 드래그 앤 드롭 → **Publish release**
3. 게시된 ZIP 파일 링크를 우클릭 → **링크 주소 복사**
4. `data/programs.json`에서 해당 프로그램의 `"url"` 필드에 복사한 링크를 붙여넣고 커밋하면 **`파일 받기`** 버튼이 자동 활성화됩니다.

## 로컬에서 미리보기

```bash
python3 -m http.server 8000
```

브라우저에서 `http://localhost:8000`으로 접속하면 확인할 수 있습니다.
