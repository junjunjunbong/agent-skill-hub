# Agent Skill Hub 개발 계획서

> 문서 상태: 구현 착수용  
> 문서 버전: 1.0  
> 작성일: 2026-07-17  
> 작업명: Agent Skill Hub  
> 배포 형태: localhost 기반 로컬 웹 애플리케이션  
> 기준 레포: `iamzhihuix/skills-manage`  
> 기준 커밋: `467d0423beaf71a31c520d4e3795ec88acae5ab2`  
> 기준 버전: `0.10.0`

---

## 1. 문서 목적

이 문서는 `iamzhihuix/skills-manage`의 플랫폼 레지스트리, 스킬 스캔, 심볼릭 링크 판별, 프로젝트 탐색 개념을 참고하여 새로운 독립 프로젝트인 **Agent Skill Hub**를 구현하기 위한 개발 계획서다.

개발 에이전트는 이 문서를 제품 요구사항, 아키텍처 결정, 구현 순서, 검증 기준의 단일 기준으로 사용한다.

핵심 요구사항은 다음과 같다.

1. 사용자의 컴퓨터와 프로젝트에 존재하는 **모든 스킬을 누락 없이 개별 항목으로 확인**할 수 있어야 한다.
2. 같은 스킬이 여러 플랫폼에서 보이거나 여러 경로에 복사된 경우, 논리적 스킬과 실제 설치 인스턴스를 구분해야 한다.
3. 모든 지원 플랫폼을 플랫폼별로 탐색할 수 있어야 한다.
4. 삭제, 수정, 비활성화 같은 작업은 초기 버전에서 앱이 직접 수행하지 않고, 사용자가 개발 에이전트에 붙여 넣을 수 있는 안전한 프롬프트를 생성해야 한다.
5. localhost에서 실행되며, 기본 상태에서 외부 네트워크 요청과 텔레메트리를 사용하지 않아야 한다.
6. 잘못된 frontmatter, 깨진 링크, 중복, 충돌도 숨기지 말고 문제 항목으로 표시해야 한다.

---

## 2. 제품 결정

### 2.1 권장 레포 전략

최종 제품은 원본 레포의 포크가 아니라 **새로운 독립 레포**로 만든다.

권장 저장소 이름:

```text
agent-skill-hub
```

원본 레포에서 코드를 직접 가져오는 경우 다음을 적용한다.

- 프로젝트 라이선스는 Apache License 2.0을 사용한다.
- 원본 `LICENSE` 조건을 유지한다.
- `NOTICE`와 `THIRD_PARTY_NOTICES.md`를 추가한다.
- 직접 가져오거나 수정한 파일에는 원본 출처와 기준 커밋을 기록한다.
- 아이디어나 구조만 참고해 새로 구현한 코드는 새 프로젝트의 코드로 관리한다.

### 2.2 원본에서 참고할 부분

원본은 Tauri, React, Rust, SQLite 기반 데스크톱 앱이며 중앙 스킬 저장소, 플랫폼별 설치와 제거, 프로젝트 탐색, GitHub 가져오기, 마켓플레이스, 컬렉션을 제공한다.

새 제품에서는 다음 개념만 우선 참고한다.

- 내장 플랫폼과 스킬 경로 레지스트리
- `SKILL.md` 탐색과 frontmatter 파싱
- 심볼릭 링크, 복사본, 원본 디렉터리 구분
- 프로젝트 단위 재귀 탐색
- 읽기 전용 플러그인 스킬 관찰
- 중복과 충돌을 표시하는 데이터 모델
- 스캔 후 상태 갱신

초기 버전에서는 다음 원본 기능을 가져오지 않는다.

- Tauri
- Rust 백엔드
- 마켓플레이스
- GitHub 저장소 다운로드
- AI API 호출
- 컬렉션
- 팀 동기화
- 직접 영구 삭제

---

## 3. 제품 정의

### 3.1 한 문장 정의

> Agent Skill Hub는 로컬 컴퓨터와 프로젝트에 흩어진 모든 Agent Skill을 항목별로 탐색하고, 경로와 플랫폼 관계를 분석하며, 안전한 수정과 삭제 작업 프롬프트를 생성하는 localhost 기반 로컬 웹 애플리케이션이다.

### 3.2 주요 사용자

- Codex, Claude Code, Cursor, Gemini CLI 등 여러 에이전트 도구를 사용하는 개인 개발자
- 글로벌 스킬과 프로젝트 스킬이 섞여 있어 설치 상태를 파악하기 어려운 사용자
- 스킬을 삭제하거나 수정할 때 다른 플랫폼이나 원본 디렉터리에 미치는 영향을 확인하고 싶은 사용자
- 스킬 저장소를 정리하고 중복과 충돌을 줄이고 싶은 사용자
- 직접 파일을 변경하는 UI보다 개발 에이전트가 검토 후 작업하도록 지시하고 싶은 사용자

### 3.3 제품 원칙

1. **모든 항목을 보여준다.** 유효하지 않은 스킬도 숨기지 않는다.
2. **실제 경로를 기준으로 판단한다.** 플랫폼 이름만으로 설치 상태를 추측하지 않는다.
3. **읽기 전용이 기본이다.** MVP에서는 직접 파일을 수정하지 않는다.
4. **삭제보다 복구 가능성을 우선한다.** 삭제 프롬프트도 기본적으로 archive 이동을 요구한다.
5. **공유 경로와 플랫폼 관찰을 분리한다.** 한 디렉터리를 여러 플랫폼이 읽을 수 있다.
6. **플랫폼 경로는 고정된 진리가 아니다.** 여러 후보 경로와 사용자 재정의를 지원한다.
7. **외부 네트워크 없이 핵심 기능이 동작한다.**
8. **모든 변경은 재스캔으로 검증한다.**

---

## 4. 목표와 제외 범위

### 4.1 MVP 목표

- 59개 내장 플랫폼과 사용자 정의 플랫폼 지원
- 글로벌, 프로젝트, 플러그인, 공유 호환 경로 스캔
- 모든 스킬을 개별 항목으로 목록화
- 논리적 스킬, 콘텐츠 변형, 실제 인스턴스, 플랫폼 관찰 관계 구성
- Markdown 미리보기와 파일 트리
- 중복, 충돌, 깨진 링크, 잘못된 frontmatter 탐지
- 플랫폼별, 프로젝트별, 경로별, 상태별 필터
- Inspect, Edit, Disable, Unlink, Archive, Delete, Repair 프롬프트 생성
- 스캔 스냅샷과 전후 diff
- JSON과 CSV 인벤토리 내보내기
- localhost 전용 실행
- macOS, Windows, Linux 경로 처리

### 4.2 MVP 제외 범위

- 사용자 계정과 로그인
- 클라우드 저장
- 팀 공유와 동기화
- 원격 서버 배포
- 스킬 마켓플레이스
- GitHub 토큰 저장
- AI 모델 API 호출
- 앱 내부 WYSIWYG 스킬 편집기
- 앱이 직접 수행하는 영구 삭제
- 임의 shell 명령 실행
- 모든 에이전트 제품의 실행 여부 자동 제어

---

## 5. 핵심 사용자 흐름

### 5.1 전체 스킬 확인

1. 사용자가 `npx agent-skill-hub`를 실행한다.
2. 서버가 `127.0.0.1`의 사용 가능한 포트에서 시작된다.
3. 브라우저가 자동으로 열린다.
4. 기본 플랫폼 경로와 선택한 프로젝트 경로가 스캔된다.
5. `All Skills` 화면에 모든 논리적 스킬 변형이 한 행씩 표시된다.
6. 각 행에는 플랫폼, 범위, 인스턴스 수, 실제 경로, 상태, 수정 시각이 표시된다.
7. 사용자는 행을 열어 모든 실제 인스턴스와 플랫폼 관찰을 확인한다.

### 5.2 특정 플랫폼의 모든 스킬 확인

1. 사용자가 `Platforms`에서 플랫폼을 선택한다.
2. 해당 플랫폼이 읽는 모든 글로벌, 프로젝트, 공유, 플러그인 경로가 표시된다.
3. 각 스킬 인스턴스가 개별 항목으로 표시된다.
4. 공유 경로에서 온 항목은 `Shared`로 표시한다.
5. 플러그인 또는 외부 관리 항목은 `Read-only`로 표시한다.

### 5.3 스킬 수정 프롬프트 생성

1. 스킬 상세 화면에서 `Edit prompt`를 선택한다.
2. 사용자가 자연어 수정 요구사항을 입력한다.
3. 앱이 모든 관련 경로와 플랫폼 영향을 계산한다.
4. 변경 전 확인, 최소 수정, 백업, 테스트, 변경 요약을 포함한 프롬프트를 생성한다.
5. 사용자가 프롬프트를 복사해 개발 에이전트에 전달한다.
6. 작업 후 `Rescan`을 실행해 변경된 파일과 상태를 확인한다.

### 5.4 스킬 삭제 프롬프트 생성

1. 스킬 상세 화면에서 `Archive or delete prompt`를 선택한다.
2. 앱이 원본, 복사본, 심볼릭 링크, 공유 플랫폼을 구분한다.
3. 삭제 영향 목록을 보여준다.
4. 기본 프롬프트는 영구 삭제 대신 archive 이동을 요청한다.
5. 에이전트 작업 후 앱이 제거된 인스턴스와 남은 깨진 링크를 검증한다.

---

## 6. 정보 구조와 화면

### 6.1 좌측 내비게이션

```text
Dashboard
All Skills
All Instances
Platforms
Projects
Problems
Changes
Prompt Center
Settings
```

### 6.2 `All Skills`

기본 단위는 `SkillVariant`다. 이름이 같아도 내용이 다르면 별도 행으로 표시한다.

필수 열:

- 스킬 이름
- 설명
- 콘텐츠 변형 표시
- 플랫폼 배지
- 글로벌 또는 프로젝트 범위
- 실제 인스턴스 수
- 건강 상태
- 최근 수정 시각
- 원본 후보 경로
- 빠른 작업 메뉴

필수 기능:

- 검색
- 플랫폼 필터
- 범위 필터
- 프로젝트 필터
- 상태 필터
- 링크 유형 필터
- 소스 유형 필터
- 이름, 수정 시각, 인스턴스 수 정렬
- 리스트 가상화
- JSON과 CSV 내보내기

### 6.3 `All Instances`

모든 실제 파일 시스템 항목을 한 행씩 표시한다.

필수 열:

- 인스턴스 경로
- 스킬 이름
- 실제 경로
- 링크 유형
- 연결 플랫폼 수
- 읽기 전용 여부
- 콘텐츠 해시
- 상태

이 화면은 사용자가 말한 "모든 스킬을 항목별로 확인" 요구를 가장 엄격하게 충족한다. `All Skills`는 논리적 정리 화면이고, `All Instances`는 실제 설치 항목 전체 화면이다.

### 6.4 `Platforms`

각 플랫폼 카드에 다음을 표시한다.

- 탐지 상태
- 후보 경로
- 실제 존재하는 경로
- 글로벌 스킬 수
- 프로젝트 스킬 수
- 공유 경로 스킬 수
- 읽기 전용 스킬 수
- 문제 수
- 마지막 스캔 시각

플랫폼 상세 화면에서는 경로별로 섹션을 나누고 모든 인스턴스를 표시한다.

### 6.5 `Problems`

문제 유형:

- Broken symlink
- Missing `SKILL.md`
- Invalid frontmatter
- Missing `name`
- Duplicate copy
- Same-name content conflict
- Unreadable path
- External symlink target
- Nested shadowing
- Path outside approved roots
- Excessive file size
- Scan depth exceeded
- Platform path ambiguity

### 6.6 `Changes`

두 스냅샷 사이의 차이를 표시한다.

- 추가된 스킬
- 제거된 스킬
- 수정된 스킬
- 이동된 것으로 추정되는 스킬
- 새로 생긴 링크
- 제거된 링크
- 새 문제
- 해결된 문제
- 플랫폼 가시성 변화

---

## 7. 핵심 데이터 모델

모든 항목을 정확히 보여주기 위해 스킬을 하나의 테이블로 단순화하지 않는다.

### 7.1 `SkillGroup`

같은 정규화 이름을 가진 스킬들의 논리적 그룹이다.

```ts
interface SkillGroup {
  id: string;
  normalizedName: string;
  displayName: string;
  variantIds: string[];
  instanceCount: number;
  platformIds: string[];
}
```

### 7.2 `SkillVariant`

이름은 같지만 내용이 다른 버전을 구분한다.

```ts
interface SkillVariant {
  id: string;
  groupId: string;
  skillMdHash: string;
  manifestHash: string;
  name: string;
  description?: string;
  frontmatter: Record<string, unknown>;
  instanceIds: string[];
  health: HealthSummary;
}
```

### 7.3 `SkillInstance`

파일 시스템에 실제로 존재하는 하나의 스킬 디렉터리다.

```ts
interface SkillInstance {
  id: string;
  variantId: string;
  lexicalPath: string;
  resolvedPath?: string;
  skillMdPath?: string;
  scope: "global" | "project" | "plugin" | "custom";
  linkType: "directory" | "symlink" | "junction" | "file" | "unknown";
  symlinkTarget?: string;
  readOnly: boolean;
  projectId?: string;
  sourceRootId: string;
  modifiedAt?: string;
  sizeBytes?: number;
  issues: SkillIssue[];
}
```

### 7.4 `PlatformObservation`

한 플랫폼이 어떤 인스턴스를 볼 수 있는지를 나타낸다. 하나의 실제 인스턴스가 여러 플랫폼에 관찰될 수 있다.

```ts
interface PlatformObservation {
  id: string;
  platformId: string;
  instanceId: string;
  rootId: string;
  sourceKind: "native" | "shared" | "plugin" | "compatibility" | "custom";
  effectiveScope: "global" | "project";
  readOnly: boolean;
  detectedAt: string;
}
```

### 7.5 `PlatformDefinition`

```ts
interface PlatformDefinition {
  id: string;
  displayName: string;
  category: "coding" | "lobster" | "custom";
  globalRootCandidates: PathCandidate[];
  projectRootPatterns: string[];
  pluginRootResolvers?: string[];
  sharedRootGroup?: string;
  detectionSignals: DetectionSignal[];
  enabledByDefault: boolean;
}
```

### 7.6 ID 규칙

- `groupId`: 정규화한 이름의 SHA-256
- `variantId`: `groupId + skillMdHash + manifestHash`의 SHA-256
- `instanceId`: 정규화한 lexical path의 SHA-256
- `observationId`: `platformId + instanceId + rootId`의 SHA-256
- 경로 이동 추정은 동일한 `variantId`와 이전 `instanceId` 부재를 이용한다.

---

## 8. 플랫폼 레지스트리 설계

### 8.1 원칙

플랫폼마다 경로 하나만 하드코딩하지 않는다.

각 플랫폼은 다음을 가질 수 있다.

- 운영체제별 글로벌 후보 경로
- 프로젝트 상대 경로 후보
- 공용 `$HOME/.agents/skills` 경로
- 플러그인 또는 마켓플레이스 읽기 전용 경로
- 제품 설치를 확인하는 탐지 신호
- 사용자 재정의 경로
- 경로 우선순위와 신뢰도

원본 이슈에서 Codex 경로가 `$HOME/.agents/skills`와 `$HOME/.codex/skills` 사이에서 환경별로 다르게 보고된 사례가 있으므로, 후보 경로 탐지와 사용자 재정의를 필수 기능으로 둔다.

### 8.2 경로 상태

각 후보 경로는 다음 상태 중 하나를 갖는다.

```text
missing
exists-empty
exists-with-skills
permission-denied
external-symlink
user-disabled
```

### 8.3 공유 루트 처리

`$HOME/.agents/skills`처럼 여러 플랫폼이 읽는 경로는 한 번만 스캔하고 플랫폼 관찰을 여러 개 생성한다.

잘못된 동작:

- 같은 실제 디렉터리를 플랫폼 수만큼 서로 다른 스킬로 복제

올바른 동작:

- `SkillInstance` 1개
- `PlatformObservation` 여러 개
- UI의 플랫폼 배지 여러 개

### 8.4 사용자 정의 플랫폼

설정에서 다음을 추가할 수 있어야 한다.

```json
{
  "id": "my-agent",
  "displayName": "My Agent",
  "category": "custom",
  "globalRootCandidates": [
    {
      "path": "$HOME/.my-agent/skills",
      "os": ["darwin", "linux", "win32"],
      "priority": 100
    }
  ],
  "projectRootPatterns": [".my-agent/skills"],
  "enabledByDefault": true
}
```

---

## 9. 스캔 엔진

### 9.1 입력

- 내장 플랫폼 레지스트리
- 사용자 정의 플랫폼
- 사용자 승인 추가 루트
- 선택한 프로젝트 루트
- 이전 스캔 스냅샷

### 9.2 스캔 단계

1. 홈 디렉터리와 운영체제 확인
2. 플랫폼 후보 경로 확장
3. 실제 존재 경로 확인
4. lexical path 기준 루트 등록
5. real path 기준 중복 루트 병합
6. 플랫폼 관찰 관계 생성
7. 각 고유 루트 재귀 탐색
8. `SKILL.md` 존재 여부 확인
9. frontmatter 파싱
10. 파일 트리와 메타데이터 수집
11. 링크 유형과 target 확인
12. 해시 계산
13. Group, Variant, Instance 구성
14. 건강 검사 실행
15. 이전 스냅샷과 diff 생성
16. 결과를 로컬 저장소에 기록

### 9.3 재귀 탐색 규칙

기본 최대 깊이:

```text
6
```

기본 제외 디렉터리:

```text
.git
node_modules
target
dist
build
.cache
.next
.nuxt
.venv
venv
__pycache__
.pytest_cache
.mypy_cache
.tox
```

추가 규칙:

- `lstat`을 먼저 사용해 링크 자체를 판별한다.
- 심볼릭 링크를 따라갈 때 real path 방문 집합으로 순환을 차단한다.
- `SKILL.md`를 찾은 디렉터리는 기본적으로 하나의 스킬 루트로 처리하고 내부 재귀를 중단한다.
- 잘못된 frontmatter가 있어도 인스턴스를 생성한다.
- `SKILL.md`가 없는 후보 디렉터리도 문제 항목으로 선택적으로 노출한다.
- 하나의 파일은 기본 최대 1MB까지만 읽는다.
- 파일 트리는 기본 500개 항목까지만 수집하고 초과 상태를 표시한다.
- 권한 오류는 전체 스캔을 중단하지 않는다.

### 9.4 frontmatter 처리

지원 필드:

- `name`
- `description`
- `version`
- `license`
- `compatibility`
- 그 외 모든 필드는 raw map에 보존

파싱 실패 시:

- 디렉터리 이름을 임시 이름으로 사용
- `invalid-frontmatter` 문제 추가
- 원문 미리보기 제공
- 목록에서 숨기지 않음

### 9.5 해시 전략

빠른 기본 스캔:

- `SKILL.md` 전체 SHA-256
- 상대 경로, 크기, 수정 시각으로 manifest hash 생성

정밀 비교 요청 시:

- 모든 일반 파일의 콘텐츠 해시 계산
- 바이너리는 크기 제한 적용
- 캐시 사용

---

## 10. 건강 검사 규칙

| ID | 문제 | 심각도 | 판정 |
|---|---|---:|---|
| H001 | Broken symlink | error | 링크 target이 존재하지 않음 |
| H002 | Missing SKILL.md | warning | 스킬 후보 디렉터리에 파일이 없음 |
| H003 | Invalid frontmatter | warning | YAML 파싱 실패 |
| H004 | Missing name | warning | frontmatter에 name이 없음 |
| H005 | Duplicate copy | info | 이름과 콘텐츠가 같은 인스턴스가 여러 실제 경로에 존재 |
| H006 | Content conflict | warning | 이름은 같고 콘텐츠 해시가 다름 |
| H007 | Unreadable path | error | 권한 문제로 디렉터리 또는 파일을 읽지 못함 |
| H008 | External target | warning | 링크 target이 승인 루트 밖에 있음 |
| H009 | Nested shadowing | warning | 상위 스킬 아래에서 또 다른 스킬이 발견됨 |
| H010 | Ambiguous platform root | warning | 여러 후보 경로가 동시에 활성화됨 |
| H011 | Oversized file | info | 읽기 크기 제한을 초과함 |
| H012 | Path escape | error | 승인 루트 밖 파일 접근 시도 |
| H013 | Name-path mismatch | info | frontmatter name과 디렉터리 이름이 크게 다름 |
| H014 | Shared-root mutation risk | warning | 하나의 경로를 여러 플랫폼이 공유함 |
| H015 | Read-only managed source | info | 플러그인 또는 외부 관리 경로임 |

---

## 11. Agent Action Prompt 엔진

### 11.1 기본 원칙

- 규칙 기반 템플릿으로 구현한다.
- 외부 LLM API를 호출하지 않는다.
- 스킬 전체 내용을 프롬프트에 자동 삽입하지 않는다.
- 개발 에이전트가 같은 로컬 파일 시스템을 읽는다고 가정하고 정확한 경로와 구조만 제공한다.
- 모든 변경 프롬프트는 preflight, 최소 변경, 검증, 복원 방법을 포함한다.
- 삭제 작업의 기본 동작은 archive다.

### 11.2 지원 액션

| 액션 | 목적 |
|---|---|
| Inspect | 구조, 실행 코드, 의존성, 위험 요소 분석 |
| Explain | 스킬의 역할과 사용 흐름 설명 |
| Edit | 사용자 요구사항에 맞게 최소 수정 |
| Rename | 이름과 경로를 일관되게 변경 |
| Disable | 특정 플랫폼에서만 비활성화 |
| Unlink | 특정 플랫폼의 링크만 제거 |
| Archive | 복구 가능한 보관 위치로 이동 |
| Restore | archive에서 원래 경로로 복구 |
| Delete | 영향 분석 후 제거 |
| Repair link | 깨진 링크를 복구하거나 제거 |
| Deduplicate | 동일 복사본을 정리 |
| Resolve conflict | 같은 이름의 다른 변형을 비교하고 정리 |
| Migrate | 다른 중앙 경로 또는 플랫폼으로 이동 |
| Standardize | frontmatter와 구조를 표준화 |

### 11.3 프롬프트 입력

```ts
interface PromptRequest {
  action: PromptAction;
  targetVariantId: string;
  selectedInstanceIds: string[];
  selectedPlatformIds?: string[];
  userInstruction?: string;
  mode: "safe" | "advanced";
  agentFlavor: "generic" | "codex" | "claude-code";
}
```

### 11.4 프롬프트 출력

```ts
interface GeneratedPrompt {
  title: string;
  prompt: string;
  affectedPaths: string[];
  affectedPlatforms: string[];
  warnings: string[];
  riskLevel: "low" | "medium" | "high";
  generatedFromSnapshotId: string;
}
```

### 11.5 삭제 프롬프트 필수 내용

- 대상 스킬 이름과 variant
- 모든 선택 인스턴스 경로
- lexical path와 real path
- 링크 유형과 target
- 관찰 플랫폼 목록
- 공유 루트 위험
- 읽기 전용 여부
- archive 기본 경로
- 변경 전 실제 영향 목록 출력 요구
- 임의 경로에 대한 재귀 삭제 금지
- 다른 스킬 수정 금지
- 작업 후 깨진 링크 검사
- 복구 명령 또는 복구 절차
- 변경 결과 요약

### 11.6 수정 프롬프트 필수 내용

- 대상 variant와 인스턴스
- 수정 요구사항
- 원본과 복사본 관계
- 수정 대상 원본 우선순위
- 변경 전 현재 동작 요약
- 최소 범위 수정
- `SKILL.md`와 scripts의 일치 검사
- 관련 테스트 또는 dry-run
- 변경 파일 목록
- 롤백 방법

---

## 12. 로컬 웹 아키텍처

### 12.1 기술 스택

| 영역 | 선택 |
|---|---|
| 언어 | TypeScript |
| 런타임 | 지원 중인 Node.js LTS |
| 웹 UI | React + Vite |
| 로컬 서버 | Fastify |
| 스타일 | Tailwind CSS |
| Markdown | react-markdown + remark-gfm |
| YAML | gray-matter 또는 yaml |
| 상태 질의 | TanStack Query |
| 파일 감시 | chokidar |
| 테스트 | Vitest + Testing Library + Playwright |
| 스키마 | Zod |
| 해시 | Node.js `crypto` |
| 저장 | 버전이 있는 JSON 스냅샷 |
| 패키지 관리 | pnpm |

### 12.2 단일 포트 배포

개발 모드:

```text
Vite UI: 127.0.0.1:5173
Fastify API: 127.0.0.1:4317
```

배포 모드:

```text
Fastify가 정적 UI와 API를 모두 제공
기본 주소: 127.0.0.1:4317
포트 충돌 시 사용 가능한 포트 자동 선택
```

### 12.3 CLI

```text
agent-skill-hub
agent-skill-hub start
agent-skill-hub scan
agent-skill-hub doctor
agent-skill-hub export --format json
agent-skill-hub export --format csv
agent-skill-hub start --project /path/to/project
agent-skill-hub start --no-open
agent-skill-hub start --port 4317
```

`npx agent-skill-hub` 실행 시:

1. 로컬 서버 시작
2. 세션 토큰 생성
3. 브라우저 자동 열기
4. 초기 스캔 실행
5. 종료 신호 처리

---

## 13. API 설계

### 13.1 스캔

```http
POST /api/v1/scans
GET /api/v1/scans/current
GET /api/v1/scans/:scanId
GET /api/v1/scans/:scanId/diff/:otherScanId
```

### 13.2 스킬

```http
GET /api/v1/skill-groups
GET /api/v1/skill-variants
GET /api/v1/skill-variants/:variantId
GET /api/v1/instances
GET /api/v1/instances/:instanceId
GET /api/v1/instances/:instanceId/skill-md
GET /api/v1/instances/:instanceId/tree
```

임의 파일 경로를 query parameter로 받는 API는 만들지 않는다.

### 13.3 플랫폼과 프로젝트

```http
GET /api/v1/platforms
GET /api/v1/platforms/:platformId
GET /api/v1/projects
POST /api/v1/projects
DELETE /api/v1/projects/:projectId
```

### 13.4 문제와 변경

```http
GET /api/v1/issues
GET /api/v1/changes
```

### 13.5 프롬프트

```http
POST /api/v1/prompts/preview
GET /api/v1/prompt-templates
```

클립보드 복사는 브라우저에서 수행한다.

### 13.6 설정

```http
GET /api/v1/settings
PATCH /api/v1/settings
POST /api/v1/custom-platforms
PATCH /api/v1/custom-platforms/:platformId
DELETE /api/v1/custom-platforms/:platformId
POST /api/v1/approved-roots
DELETE /api/v1/approved-roots/:rootId
```

---

## 14. localhost 보안

### 14.1 네트워크 경계

- 기본 bind 주소는 `127.0.0.1`이다.
- `0.0.0.0` bind는 지원하지 않는다.
- CORS는 비활성화한다.
- 예상된 Origin만 허용한다.
- 서버 시작 시 무작위 세션 토큰을 생성한다.
- 토큰은 브라우저를 열 때 한 번 전달하고 HttpOnly 또는 메모리 세션으로 전환한다.
- 모든 변경 설정 API에는 CSRF 방어를 적용한다.

### 14.2 파일 시스템 경계

- 승인된 루트 아래만 스캔한다.
- API는 raw path가 아니라 서버가 발급한 ID를 받는다.
- lexical path와 resolved path를 모두 검증한다.
- 심볼릭 링크 target이 승인 루트 밖이면 자동으로 파일을 읽지 않는다.
- 외부 target은 UI에서 사용자 승인을 받은 뒤 새 루트로 등록한다.
- 임의 shell 실행 API를 만들지 않는다.
- MVP에는 파일 쓰기 API를 만들지 않는다.

### 14.3 민감정보 방지

- `.env`, SSH 키, credential 파일은 기본 스캔 대상이 아니다.
- 프롬프트에는 `SKILL.md` 전체 내용이나 scripts 내용이 자동 포함되지 않는다.
- 로그에는 홈 디렉터리를 마스킹하는 옵션을 제공한다.
- 텔레메트리와 crash upload를 포함하지 않는다.
- 외부 네트워크 요청은 기본적으로 전혀 발생하지 않는다.

---

## 15. 로컬 저장 구조

```text
$HOME/.agent-skill-hub/
├── config.json
├── platforms.custom.json
├── approved-roots.json
├── snapshots/
│   ├── current.json
│   └── history/
├── prompt-history.json
├── cache/
└── logs/
```

### 15.1 저장 정책

- 현재 스냅샷 1개
- 최근 스냅샷 기본 20개
- 프롬프트 본문 저장은 기본 비활성화
- 프롬프트 메타데이터만 선택적으로 저장
- 캐시는 언제든 삭제 가능
- config schema version을 포함
- 마이그레이션 함수 제공

---

## 16. 권장 레포 구조

```text
agent-skill-hub/
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── vite.config.ts
├── README.md
├── LICENSE
├── NOTICE
├── THIRD_PARTY_NOTICES.md
├── docs/
│   ├── DEVELOPMENT_PLAN.md
│   ├── ARCHITECTURE.md
│   ├── SECURITY.md
│   └── PLATFORM_ADAPTERS.md
├── src/
│   ├── cli/
│   │   ├── index.ts
│   │   └── commands/
│   ├── server/
│   │   ├── app.ts
│   │   ├── routes/
│   │   ├── middleware/
│   │   └── security/
│   ├── core/
│   │   ├── scanner/
│   │   ├── identity/
│   │   ├── health/
│   │   ├── snapshots/
│   │   ├── diff/
│   │   ├── platform-registry/
│   │   ├── prompt-engine/
│   │   └── storage/
│   ├── shared/
│   │   ├── contracts/
│   │   └── schemas/
│   └── web/
│       ├── main.tsx
│       ├── pages/
│       ├── components/
│       ├── features/
│       ├── hooks/
│       └── api/
├── fixtures/
│   ├── valid-skill/
│   ├── invalid-frontmatter/
│   ├── missing-skill-md/
│   ├── duplicate-copy/
│   ├── conflicting-variants/
│   ├── broken-symlink/
│   ├── symlink-cycle/
│   ├── nested-skills/
│   └── large-library/
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── e2e/
│   └── security/
└── scripts/
    ├── sync-upstream-platforms.ts
    └── verify-platform-registry.ts
```

---

## 17. 구현 단계

## Phase 0 - 프로젝트 초기화

### 작업

- [ ] 새 GitHub 저장소 생성
- [ ] Apache-2.0 라이선스 추가
- [ ] `NOTICE`와 `THIRD_PARTY_NOTICES.md` 추가
- [ ] pnpm, TypeScript, ESLint, Prettier, Vitest 설정
- [ ] React, Vite, Fastify 기본 앱 구성
- [ ] CLI entry point 구성
- [ ] GitHub Actions에 lint, typecheck, test, build 추가
- [ ] 개발과 배포 모드에서 localhost 접속 확인
- [ ] 외부 네트워크 요청이 없는지 확인

### 종료 기준

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm dev
```

모든 명령이 성공하고 브라우저에 기본 화면이 표시되어야 한다.

---

## Phase 1 - 플랫폼 레지스트리

### 작업

- [ ] `PlatformDefinition` Zod schema 작성
- [ ] 부록 A의 59개 플랫폼을 JSON 또는 TypeScript registry로 등록
- [ ] 글로벌 후보 경로 지원
- [ ] 프로젝트 상대 경로 지원
- [ ] 운영체제별 후보 지원
- [ ] 공유 루트 그룹 지원
- [ ] 사용자 정의 플랫폼 CRUD
- [ ] 플랫폼 탐지 상태 계산
- [ ] 같은 real path를 가진 루트 병합
- [ ] Codex의 복수 후보 경로 지원
- [ ] registry 검증 테스트 작성

### 종료 기준

- 59개 내장 플랫폼이 API에서 조회된다.
- 존재하지 않는 경로는 오류가 아니라 `missing` 상태로 나타난다.
- 동일 경로를 공유하는 플랫폼이 중복 스캔되지 않는다.
- 사용자 정의 플랫폼을 추가하고 재시작 후 유지할 수 있다.

---

## Phase 2 - 스캔 엔진과 인벤토리

### 작업

- [ ] `lstat`, `realpath`, 경로 정규화 유틸리티 작성
- [ ] 재귀 스캐너 작성
- [ ] 제외 디렉터리와 최대 깊이 적용
- [ ] symlink cycle 방지
- [ ] `SKILL.md` parser 작성
- [ ] invalid frontmatter도 인스턴스로 유지
- [ ] 파일 트리와 메타데이터 수집
- [ ] Group, Variant, Instance, Observation 생성
- [ ] 해시와 캐시 구현
- [ ] 프로젝트 루트 추가와 제거 구현
- [ ] JSON 스냅샷 저장 구현
- [ ] 대형 fixture 생성

### 종료 기준

- fixture의 모든 유효 스킬과 문제 스킬이 누락 없이 표시된다.
- 같은 실제 경로는 인스턴스 한 개로 처리된다.
- 같은 이름과 같은 내용은 하나의 variant로 그룹화된다.
- 같은 이름과 다른 내용은 별도 variant로 표시된다.
- 깨진 링크가 전체 스캔을 중단하지 않는다.

---

## Phase 3 - 전체 UI

### 작업

- [ ] Dashboard 구현
- [ ] All Skills 테이블 구현
- [ ] All Instances 테이블 구현
- [ ] Platforms 목록과 상세 구현
- [ ] Projects 목록과 상세 구현
- [ ] Skill detail drawer 또는 page 구현
- [ ] Markdown preview 구현
- [ ] raw frontmatter 표시
- [ ] 파일 트리 표시
- [ ] 검색, 정렬, 필터 구현
- [ ] 리스트 가상화
- [ ] 경로 복사
- [ ] JSON과 CSV export
- [ ] 반응형 레이아웃과 키보드 탐색
- [ ] 빈 상태와 권한 오류 상태 구현

### 종료 기준

- 모든 논리적 스킬과 모든 실제 인스턴스에 UI에서 접근할 수 있다.
- 장기 플랫폼이 사이드바에서 숨겨지지 않는다.
- 1,000개 인스턴스 fixture에서도 목록을 사용할 수 있다.
- 경로, 플랫폼, 범위, 상태 필터가 함께 동작한다.

---

## Phase 4 - 건강 검사와 스냅샷 diff

### 작업

- [ ] H001부터 H015 검사 구현
- [ ] Problems 화면 구현
- [ ] 스냅샷 history 구현
- [ ] 추가, 제거, 수정, 이동 추정 diff 구현
- [ ] 변경 전후 비교 UI 구현
- [ ] Rescan 버튼과 진행 상태 구현
- [ ] 파일 감시 기반 선택적 자동 재스캔 구현
- [ ] diff JSON export

### 종료 기준

- 문제 fixture가 정확한 유형과 심각도로 표시된다.
- 파일을 수정한 후 재스캔하면 variant 또는 instance 변화가 표시된다.
- 인스턴스를 이동하면 가능한 경우 이동으로 추정한다.
- 새로운 깨진 링크와 해결된 링크가 diff에 나타난다.

---

## Phase 5 - Prompt Center

### 작업

- [ ] PromptAction schema 작성
- [ ] generic, Codex, Claude Code 템플릿 디렉터리 구성
- [ ] Inspect, Edit, Disable, Unlink, Archive, Delete, Repair 구현
- [ ] 선택 인스턴스와 플랫폼 범위 UI 구현
- [ ] 영향 경로 계산
- [ ] 위험 수준 계산
- [ ] 안전 경고 생성
- [ ] 프롬프트 미리보기와 복사
- [ ] 사용자 요구사항 입력
- [ ] 템플릿 snapshot test
- [ ] 작업 후 재스캔 안내 연결

### 종료 기준

- 프롬프트가 실제 경로, 링크 유형, 플랫폼 관계를 정확히 포함한다.
- 공유 루트에 대한 삭제 프롬프트는 높은 위험 경고를 표시한다.
- 기본 삭제 프롬프트는 archive를 먼저 요구한다.
- 프롬프트 생성 결과가 결정적이며 snapshot test를 통과한다.

---

## Phase 6 - 보안 강화와 공개 릴리스

### 작업

- [ ] localhost 세션 토큰
- [ ] Origin 검증
- [ ] CSRF 방어
- [ ] 승인 루트 검증
- [ ] path traversal 테스트
- [ ] symlink escape 테스트
- [ ] 로그 마스킹
- [ ] 의존성 취약점 검사
- [ ] macOS, Windows, Linux CI
- [ ] npm package와 `npx` 실행 검증
- [ ] README 설치 가이드
- [ ] SECURITY.md
- [ ] CONTRIBUTING.md
- [ ] 첫 공개 릴리스

### 종료 기준

- 외부 인터페이스에 bind되지 않는다.
- 승인되지 않은 경로를 API로 읽을 수 없다.
- raw path 기반 파일 읽기 endpoint가 없다.
- 세 운영체제에서 기본 스캔과 UI 실행이 검증된다.
- `npx agent-skill-hub`로 실행 가능하다.

---

## Phase 7 - 안전한 직접 작업

이 단계는 MVP 이후에만 진행한다.

### 허용할 첫 직접 작업

- 특정 플랫폼 symlink 제거
- 스킬 archive 이동
- archive 복구
- 깨진 symlink 제거
- dry-run action plan export

### 필수 안전 구조

```text
Plan
Preflight
User confirmation
Backup or archive
Apply
Verify
Journal
Rollback
```

### 금지

- 확인 없는 영구 삭제
- 승인 루트 밖 쓰기
- 사용자 입력을 그대로 shell에 전달
- 여러 경로에 대한 무제한 재귀 삭제
- 읽기 전용 플러그인 소스 수정

---

## 18. 테스트 전략

### 18.1 단위 테스트

- 경로 정규화
- Windows drive와 UNC path
- symlink와 junction 판별
- frontmatter parser
- 이름 정규화
- 해시 생성
- 그룹과 variant 분류
- 건강 검사
- 프롬프트 템플릿
- diff 알고리즘

### 18.2 통합 테스트

- 임시 홈 디렉터리에서 플랫폼 탐지
- 공유 루트 다중 관찰
- 글로벌과 프로젝트 스킬 병합
- 외부 target 승인 흐름
- 스냅샷 저장과 복구
- 사용자 정의 플랫폼
- 권한 오류 처리

### 18.3 E2E 테스트

- 앱 시작
- 초기 스캔
- All Skills 탐색
- All Instances 탐색
- 플랫폼 필터
- 상세 열기
- 프롬프트 생성과 복사
- fixture 수정 후 재스캔
- Changes 확인
- export 다운로드

### 18.4 보안 테스트

- path traversal
- symlink escape
- 악의적 URL path
- 다른 Origin 요청
- CSRF
- 대용량 파일
- 깊은 디렉터리
- symlink cycle
- malformed YAML
- HTML이 포함된 Markdown의 XSS

### 18.5 회귀 테스트

원본 레포에서 확인된 다음 유형의 문제를 회귀 케이스로 포함한다.

- 플랫폼 기본 경로와 실제 설치 경로 불일치
- 중앙 저장소와 플랫폼 경로 혼동
- 공유 경로 변경이 여러 플랫폼에 영향을 주는 문제
- 파일 시스템 권한 범위 누락
- 설치 후 UI 상태가 즉시 갱신되지 않는 문제
- 읽기 전용 플러그인 스킬을 수정 가능 항목으로 오인하는 문제
- Windows symlink 생성 제한과 copy fallback 혼동

---

## 19. 품질 기준

### 기능

- 승인된 모든 루트에서 발견한 `SKILL.md`를 누락하지 않는다.
- 파싱 실패 항목도 표시한다.
- 모든 실제 인스턴스에 UI 경로가 있다.
- 플랫폼별 관찰 관계가 추적된다.
- 공유 루트를 중복 인스턴스로 만들지 않는다.

### 성능 목표

- 1,000개 인스턴스 기준 초기 스캔 목표 3초 이내
- 변경 없는 재스캔 목표 1초 이내
- 목록 검색 입력 반응 목표 100ms 이내
- 1,000개 행에서 스크롤 끊김이 없어야 함
- UI가 스캔 완료를 기다리지 않고 진행 상태를 표시해야 함

### 신뢰성

- 한 경로의 권한 오류가 전체 스캔을 실패시키지 않는다.
- 스냅샷 쓰기는 atomic rename으로 처리한다.
- 손상된 config는 백업 후 기본값으로 복구한다.
- 프로세스 종료 후 재실행해도 마지막 정상 스냅샷을 읽을 수 있다.

### 접근성

- 키보드만으로 주요 화면 이동 가능
- 테이블 헤더와 필터에 접근성 레이블 제공
- 상태를 색상만으로 표현하지 않음
- Markdown 링크와 코드 블록에 focus 상태 제공

---

## 20. 릴리스 구분

### v0.1.0 - Inventory

- localhost 실행
- 59개 플랫폼 registry
- 글로벌과 프로젝트 스캔
- All Skills
- All Instances
- 상세와 Markdown 미리보기

### v0.2.0 - Diagnostics

- Problems
- 중복과 충돌
- 스냅샷
- Changes
- export

### v0.3.0 - Agent Actions

- Prompt Center
- Edit, Archive, Delete, Repair 프롬프트
- 위험 분석
- 작업 후 검증 흐름

### v0.4.0 - Extensibility

- 사용자 정의 플랫폼
- adapter schema
- registry import와 export
- 플러그인 source resolver

### v1.0.0 - Stable Local Hub

- 안정화된 adapter API
- 세 운영체제 검증
- 보안 검토
- 문서화
- 이전 버전 config migration 보장

---

## 21. 위험과 대응

| 위험 | 영향 | 대응 |
|---|---|---|
| 플랫폼 경로가 제품 버전에 따라 변경 | 스킬 누락 | 복수 후보, runtime detection, 사용자 재정의 |
| 공유 `$HOME/.agents/skills`를 플랫폼별 별도 저장소로 오인 | 중복과 잘못된 삭제 | real path 기반 인스턴스 병합 |
| 링크 target이 승인 루트 밖에 있음 | 민감 파일 접근 | 승인 전 콘텐츠 읽기 금지 |
| 잘못된 frontmatter를 스캐너가 버림 | 사용자 스킬 누락 | 문제 인스턴스로 유지 |
| Windows symlink와 junction 차이 | 잘못된 링크 분류 | 플랫폼별 fixture와 integration test |
| localhost API가 다른 로컬 페이지에서 호출됨 | 파일 메타데이터 노출 | session token, Origin, CSRF |
| 대형 저장소 스캔 | 느린 UI | depth 제한, 캐시, worker, 가상화 |
| 원본 코드 재사용 고지 누락 | 라이선스 위험 | NOTICE와 출처 검토 체크 |
| 직접 삭제 기능이 너무 빨리 추가됨 | 데이터 손실 | MVP read-only, archive-first 원칙 |
| 플랫폼 registry가 오래됨 | 탐지 정확도 저하 | registry를 별도 데이터로 관리하고 업데이트 테스트 |

---

## 22. Definition of Done

기능 하나가 완료되려면 다음을 모두 충족해야 한다.

- 요구사항과 API schema가 문서화됨
- 단위 테스트가 있음
- 오류와 빈 상태가 처리됨
- macOS, Windows, Linux 경로를 고려함
- 임의 경로 입력을 신뢰하지 않음
- 관련 UI에 접근성 레이블이 있음
- lint, typecheck, test, build가 통과함
- 변경이 스냅샷과 diff에 올바르게 반영됨
- README 또는 개발 문서가 갱신됨
- 기존 기능 회귀가 없음

---

## 23. 개발 에이전트 실행 지침

개발 에이전트는 다음 순서로 작업한다.

1. Phase 0과 Phase 1만 먼저 구현한다.
2. 플랫폼 레지스트리는 코드에 흩어 놓지 말고 하나의 schema 기반 데이터 파일로 만든다.
3. 테스트 fixture용 임시 홈 디렉터리를 사용하고 실제 사용자 홈을 테스트에서 수정하지 않는다.
4. 파일 쓰기 API와 shell 실행 기능은 만들지 않는다.
5. 한 단계가 끝날 때마다 종료 기준을 실행하고 결과를 기록한다.
6. 큰 리팩터링과 기능 구현을 같은 커밋에 섞지 않는다.
7. 원본 코드를 가져오는 파일은 출처와 기준 커밋을 기록한다.
8. 경로 관련 구현은 문자열 prefix 비교만 사용하지 말고 `resolve`, `relative`, `realpath` 기반으로 검증한다.
9. 스캐너는 오류 항목을 버리지 말고 결과에 포함한다.
10. 모든 UI 목록에서 실제 인스턴스로 이동할 수 있게 한다.

### 첫 구현 작업 묶음

```text
Task 1: 프로젝트 scaffold와 localhost 서버
Task 2: PlatformDefinition schema
Task 3: 59개 내장 플랫폼 registry
Task 4: 후보 경로 확장과 탐지
Task 5: shared root deduplication
Task 6: 플랫폼 API와 최소 UI
Task 7: registry unit tests
Task 8: macOS, Windows, Linux path fixtures
```

### 첫 PR 종료 조건

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

추가 수동 검증:

```text
- localhost 외 주소에서 접근되지 않음
- 59개 플랫폼이 UI에 항목별로 표시됨
- 존재하지 않는 플랫폼 경로가 오류를 발생시키지 않음
- 동일한 공유 경로가 한 번만 스캔 대상으로 생성됨
- 사용자 정의 플랫폼을 추가하고 삭제할 수 있음
```

---

## 부록 A. 초기 내장 플랫폼 레지스트리

이 목록은 원본 레포의 기준 커밋에 포함된 built-in agent registry를 초기값으로 사용한다. 실제 제품에서는 경로를 고정 사실로 간주하지 않고 후보로 처리해야 한다.

| 번호 | 분류 | ID | 표시 이름 | 글로벌 후보 | 프로젝트 후보 |
|---:|---|---|---|---|---|
| 1 | coding | `claude-code` | Claude Code | `$HOME/.claude/skills` | `.claude/skills` |
| 2 | coding | `codex` | Codex CLI | `$HOME/.agents/skills; $HOME/.codex/skills` | `.agents/skills; .codex/skills` |
| 3 | coding | `cursor` | Cursor | `$HOME/.cursor/skills` | `.cursor/skills` |
| 4 | coding | `antigravity` | Antigravity | `$HOME/.agents/skills` | `.agents/skills` |
| 5 | coding | `cline` | Cline | `$HOME/.agents/skills` | `.agents/skills` |
| 6 | coding | `deep-agents` | Deep Agents | `$HOME/.agents/skills` | `.agents/skills` |
| 7 | coding | `dexto` | Dexto | `$HOME/.agents/skills` | `.agents/skills` |
| 8 | coding | `firebender` | Firebender | `$HOME/.agents/skills` | `.agents/skills` |
| 9 | coding | `gemini-cli` | Gemini CLI | `$HOME/.gemini/skills` | `.gemini/skills` |
| 10 | coding | `kimi-code-cli` | Kimi Code CLI | `$HOME/.agents/skills` | `.agents/skills` |
| 11 | coding | `aider-desk` | AiderDesk | `$HOME/.aider-desk/skills` | `.aider-desk/skills` |
| 12 | coding | `trae` | Trae | `$HOME/.trae/skills` | `.trae/skills` |
| 13 | coding | `factory-droid` | Factory Droid | `$HOME/.factory/skills` | `.factory/skills` |
| 14 | coding | `junie` | Junie | `$HOME/.junie/skills` | `.junie/skills` |
| 15 | coding | `qwen` | Qwen Code | `$HOME/.qwen/skills` | `.qwen/skills` |
| 16 | coding | `trae-cn` | Trae CN | `$HOME/.trae-cn/skills` | `.trae/skills; .trae-cn/skills` |
| 17 | coding | `windsurf` | Windsurf | `$HOME/.codeium/windsurf/skills` | `.windsurf/skills` |
| 18 | coding | `qoder` | Qoder | `$HOME/.qoder/skills` | `.qoder/skills` |
| 19 | coding | `augment` | Augment | `$HOME/.augment/skills` | `.augment/skills` |
| 20 | coding | `opencode` | OpenCode | `$HOME/.opencode/skills` | `.opencode/skills` |
| 21 | coding | `kilocode` | Kilo Code | `$HOME/.kilocode/skills` | `.kilocode/skills` |
| 22 | coding | `ob1` | OB1 | `$HOME/.ob1/skills` | `.ob1/skills` |
| 23 | coding | `amp` | Amp | `$HOME/.amp/skills` | `.amp/skills` |
| 24 | coding | `kiro` | Kiro CLI | `$HOME/.kiro/skills` | `.kiro/skills` |
| 25 | coding | `codebuddy` | CodeBuddy | `$HOME/.codebuddy/skills` | `.codebuddy/skills` |
| 26 | coding | `bob` | IBM Bob | `$HOME/.bob/skills` | `.bob/skills` |
| 27 | coding | `codearts-agent` | CodeArts Agent | `$HOME/.codeartsdoer/skills` | `.codeartsdoer/skills` |
| 28 | coding | `codemaker` | Codemaker | `$HOME/.codemaker/skills` | `.codemaker/skills` |
| 29 | coding | `codestudio` | Code Studio | `$HOME/.codestudio/skills` | `.codestudio/skills` |
| 30 | coding | `command-code` | Command Code | `$HOME/.commandcode/skills` | `.commandcode/skills` |
| 31 | coding | `continue` | Continue | `$HOME/.continue/skills` | `.continue/skills` |
| 32 | coding | `cortex` | Cortex Code | `$HOME/.snowflake/cortex/skills` | `.cortex/skills` |
| 33 | coding | `crush` | Crush | `$HOME/.config/crush/skills` | `.crush/skills` |
| 34 | coding | `devin` | Devin for Terminal | `$HOME/.config/devin/skills` | `.devin/skills` |
| 35 | coding | `forgecode` | ForgeCode | `$HOME/.forge/skills` | `.forge/skills` |
| 36 | coding | `goose` | Goose | `$HOME/.config/goose/skills` | `.goose/skills` |
| 37 | coding | `iflow-cli` | iFlow CLI | `$HOME/.iflow/skills` | `.iflow/skills` |
| 38 | coding | `kode` | Kode | `$HOME/.kode/skills` | `.kode/skills` |
| 39 | coding | `mcpjam` | MCPJam | `$HOME/.mcpjam/skills` | `.mcpjam/skills` |
| 40 | coding | `mistral-vibe` | Mistral Vibe | `$HOME/.vibe/skills` | `.vibe/skills` |
| 41 | coding | `mux` | Mux | `$HOME/.mux/skills` | `.mux/skills` |
| 42 | coding | `openhands` | OpenHands | `$HOME/.openhands/skills` | `.openhands/skills` |
| 43 | coding | `pi` | Pi | `$HOME/.pi/agent/skills` | `.pi/skills` |
| 44 | coding | `rovodev` | Rovo Dev | `$HOME/.rovodev/skills` | `.rovodev/skills` |
| 45 | coding | `roo` | Roo Code | `$HOME/.roo/skills` | `.roo/skills` |
| 46 | coding | `tabnine-cli` | Tabnine CLI | `$HOME/.tabnine/agent/skills` | `.tabnine/agent/skills` |
| 47 | coding | `zencoder` | Zencoder | `$HOME/.zencoder/skills` | `.zencoder/skills` |
| 48 | coding | `neovate` | Neovate | `$HOME/.neovate/skills` | `.neovate/skills` |
| 49 | coding | `pochi` | Pochi | `$HOME/.pochi/skills` | `.pochi/skills` |
| 50 | coding | `adal` | AdaL | `$HOME/.adal/skills` | `.adal/skills` |
| 51 | coding | `copilot` | GitHub Copilot | `$HOME/.copilot/skills` | `.copilot/skills` |
| 52 | coding | `warp` | Warp | `$HOME/.agents/skills` | `.agents/skills` |
| 53 | coding | `aider` | Aider | `$HOME/.aider/skills` | `.aider/skills` |
| 54 | lobster | `hermes` | Hermes | `$HOME/.hermes/skills` | `.hermes/skills` |
| 55 | lobster | `openclaw` | OpenClaw | `$HOME/.openclaw/skills` | `skills; .openclaw/skills` |
| 56 | lobster | `qclaw` | QClaw | `$HOME/.qclaw/skills` | `.qclaw/skills` |
| 57 | lobster | `easyclaw` | EasyClaw | `$HOME/.easyclaw/skills` | `.easyclaw/skills` |
| 58 | lobster | `autoclaw` | AutoClaw | `$HOME/.openclaw-autoclaw/skills` | `.openclaw-autoclaw/skills` |
| 59 | lobster | `workbuddy` | WorkBuddy | `$HOME/.workbuddy/skills-marketplace/skills` | `.workbuddy/skills-marketplace/skills` |

별도 중앙 소스:

```text
ID: central
표시 이름: Central Skills
초기 후보: $HOME/.agents/skills
주의: 플랫폼이 아니라 공유 원본 또는 관찰 루트로 모델링한다.
```

---

## 부록 B. 삭제 프롬프트 예시

```text
다음 Agent Skill 인스턴스를 안전하게 정리해줘.

대상 스킬:
- 이름: {skillName}
- variant ID: {variantId}
- 선택 인스턴스:
{instanceList}

플랫폼 영향:
{platformList}

경로 관계:
{pathRelationship}

작업 규칙:
1. 각 lexical path와 real path를 다시 확인한다.
2. 디렉터리, 심볼릭 링크, junction, 복사본을 구분한다.
3. 공유 루트를 읽는 다른 플랫폼이 있는지 확인한다.
4. 실제 변경 전에 변경 대상과 영향을 먼저 출력한다.
5. 기본적으로 영구 삭제하지 말고 {archivePath}로 이동한다.
6. 플랫폼별 링크만 제거할 경우 원본 디렉터리는 변경하지 않는다.
7. 읽기 전용 또는 외부 관리 경로는 수정하지 않는다.
8. 대상 이외의 스킬과 설정 파일은 변경하지 않는다.
9. 검증되지 않은 경로에 재귀 삭제 명령을 사용하지 않는다.
10. 작업 후 깨진 링크와 남은 복사본을 검사한다.
11. 변경된 경로, 남은 플랫폼, 복구 방법을 요약한다.

현재 스냅샷 ID:
{snapshotId}
```

---

## 부록 C. 수정 프롬프트 예시

```text
다음 Agent Skill을 최소 범위로 수정해줘.

대상:
- 이름: {skillName}
- variant ID: {variantId}
- 원본 후보: {canonicalCandidate}
- 관련 인스턴스:
{instanceList}

수정 요구사항:
{userInstruction}

작업 절차:
1. 관련 `SKILL.md`, scripts, references를 읽고 현재 동작을 요약한다.
2. 어느 인스턴스가 원본이고 어느 인스턴스가 링크 또는 복사본인지 확인한다.
3. 수정할 실제 원본 파일 목록을 먼저 제시한다.
4. 변경 전 백업 또는 Git 상태를 확인한다.
5. 요구사항을 만족하는 최소 범위만 수정한다.
6. `SKILL.md` 설명과 실제 scripts 동작이 일치하는지 검사한다.
7. 가능한 테스트 또는 dry-run을 수행한다.
8. 다른 variant와 플랫폼 복사본에 변경을 전파해야 하는지 판단하되 자동으로 덮어쓰지 않는다.
9. 변경 파일, 테스트 결과, 남은 차이, 롤백 방법을 요약한다.

현재 스냅샷 ID:
{snapshotId}
```

---

## 부록 D. 참고 자료

- Upstream repository: https://github.com/iamzhihuix/skills-manage
- Baseline README: https://github.com/iamzhihuix/skills-manage/blob/467d0423beaf71a31c520d4e3795ec88acae5ab2/README.md
- Baseline platform registry: https://github.com/iamzhihuix/skills-manage/blob/467d0423beaf71a31c520d4e3795ec88acae5ab2/src-tauri/src/db.rs
- Baseline scanner: https://github.com/iamzhihuix/skills-manage/blob/467d0423beaf71a31c520d4e3795ec88acae5ab2/src-tauri/src/commands/scanner.rs
- Baseline license: https://github.com/iamzhihuix/skills-manage/blob/467d0423beaf71a31c520d4e3795ec88acae5ab2/LICENSE
- Codex path ambiguity discussion: https://github.com/iamzhihuix/skills-manage/issues/15
- Local API or CLI request: https://github.com/iamzhihuix/skills-manage/issues/30
- Skill editing request: https://github.com/iamzhihuix/skills-manage/issues/21
- Localhost and team-server separation discussion: https://github.com/iamzhihuix/skills-manage/issues/53
