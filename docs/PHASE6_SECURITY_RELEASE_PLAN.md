# Phase 6 보안 강화와 공개 릴리스 실행 계획

상태: P6-A~F 구현 완료 (2026-07-17). 실제 publish 전 절차는
`docs/RELEASE_CHECKLIST.md`를 따른다. 종료 근거는 `docs/VERIFICATION.md`의
Phase 6 절에 기록했다.

기준: `AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md` §14, §17 Phase 6, §18.4, §22

기준 버전: `0.3.0-dev.0` / Phase 5 Prompt Center 완료

## 1. 목표와 완료 상태의 정의

Phase 6의 목표는 현재 localhost 전용 read-only 제품을 **인증된 로컬 세션,
검증된 파일 경계, 재현 가능한 3-OS 패키지**로 공개할 수 있는 상태로 만드는
것이다. 직접 스킬 파일을 변경하는 기능은 Phase 7에 남긴다.

완료 시 다음이 동시에 참이어야 한다.

- API는 `127.0.0.1`에만 bind되고, 올바른 Host·Origin·로컬 세션을 모두
  만족한 요청만 인벤토리 메타데이터를 읽을 수 있다.
- 모든 상태 변경 요청은 CSRF 토큰과 JSON content type을 검증한다.
- 홈, 승인 프로젝트, 명시적 추가 승인 루트 밖의 파일 내용은 symlink와
  TOCTOU 상황에서도 읽히지 않는다.
- 로그와 오류 응답에 세션 비밀, CSRF 토큰, bootstrap token, 원본 홈 경로가
  노출되지 않는다.
- macOS, Windows, Linux에서 설치·스캔·테스트·빌드가 통과한다.
- 생성한 npm tarball을 깨끗한 임시 디렉터리에서 `npx agent-skill-hub`로
  실행할 수 있다.
- `SECURITY.md`, `CONTRIBUTING.md`, 설치/운영 문서, 공개 릴리스 체크리스트가
  실제 동작과 일치한다.

## 2. 현재 기준선

### 이미 있는 방어

- `listenLocalOnly()`는 `127.0.0.1`에만 bind한다.
- `local-only.ts`는 localhost Host를 허용하고, 비로컬 Origin과 DNS rebinding
  형태의 Host를 거부한다. CORS는 활성화하지 않는다.
- 스킬 콘텐츠 API는 raw path 대신 서버 발급 instance ID를 사용한다.
- SKILL.md 읽기는 요청 시점에 다시 `realpath`를 계산하고 홈 또는 승인
  프로젝트 경계를 벗어나면 403으로 거부한다.
- 프로젝트 추가는 절대 경로, 존재 여부, directory 여부, realpath 중복을
  검사하며 추가 행위 자체가 해당 프로젝트 스캔 승인이다.
- 스캐너는 외부 symlink target을 승인 전 읽지 않고, snapshot·config·prompt
  metadata 저장은 atomic write와 corruption recovery를 사용한다.
- 외부 네트워크 호출, telemetry, shell 실행, 스킬 쓰기 API는 없다.

### 남아 있는 공백

- localhost의 다른 프로세스나 페이지가 사용할 수 없는 세션 인증이 없다.
- Origin 허용 범위가 예상 포트가 아니라 모든 localhost 포트다.
- POST/PATCH/DELETE에 독립적인 CSRF 토큰 검증이 없다.
- 계획서의 `approved-roots.json`과 `/api/v1/approved-roots`가 없다.
- 로그의 홈 경로/인증정보 마스킹 정책과 테스트가 없다.
- CI는 Ubuntu 단일 job이며 Windows/macOS 실행 근거가 없다.
- `package.json`이 `private: true`이고 npm tarball/`npx` 계약이 정의되지 않았다.
- `SECURITY.md`, `CONTRIBUTING.md`, 공개 릴리스 절차가 없다.

## 3. 고정 설계 결정

### 3.1 세션 bootstrap과 쿠키

1. 서버 프로세스마다 `crypto.randomBytes(32)` 기반 일회용 bootstrap token을
   생성한다.
2. CLI가 브라우저를 열 때 token은 URL query가 아니라 fragment에 넣는다.
   fragment는 HTTP 요청과 기본 서버 로그에 전달되지 않는다.
3. UI는 token을 `/api/v1/session/exchange`에 한 번 제출하고 즉시 hash에서
   제거한다.
4. 서버는 짧은 만료 시간과 single-use 검사를 통과한 token을 교환한 뒤
   무작위 session ID를 `HttpOnly; SameSite=Strict; Path=/` 쿠키로 설정한다.
   localhost HTTP이므로 개발/기본 실행에서는 `Secure`를 강제하지 않는다.
5. 새로고침 후에는 인증 쿠키로 `GET /api/v1/session`을 호출해 세션 상태와
   CSRF token을 다시 얻는다. 세션은 서버 메모리에만 있고 프로세스 종료와
   함께 사라진다.
6. 미인증 허용 표면은 정적 UI asset, health, session exchange로 제한한다.
   inventory, prompt, history, settings API는 모두 세션을 요구한다.
7. `--no-open`은 token이 포함된 URL을 터미널에 한 번만 출력한다. logger에는
   전체 URL이나 token을 남기지 않는다.

### 3.2 Origin과 CSRF

- production 허용 Origin은 실제 선택된 단일 서버 origin이다. CLI가 port를
  먼저 선택한 뒤 서버를 구성하도록 시작 순서를 조정한다.
- development는 API origin과 명시적인 Vite origin만 허용한다. 임의의 다른
  localhost 포트는 거부한다.
- session exchange를 제외한 모든 non-GET API는
  `X-Agent-Skill-Hub-CSRF`와 `application/json`을 요구한다. 스캔과 선택적
  prompt history도 로컬 상태를 쓰므로 같은 정책을 적용한다.
- CSRF 비교는 길이를 먼저 확인하고 `timingSafeEqual`을 사용한다.
- GET/HEAD는 상태를 변경하지 않는다. CORS 응답 헤더는 추가하지 않는다.

### 3.3 승인 루트

- `approved-roots.json`은 schema version, server-issued root ID, lexical path,
  real path, 승인 시각을 저장한다.
- POST body의 raw path는 프로젝트 추가와 동일하게 사용자의 명시적 승인
  행위로만 허용한다. 절대 경로, NUL, 존재, directory, realpath, 중복을
  검증하고 `/`, 홈의 상위 경로, 시스템 루트 같은 과도한 범위는 거부한다.
- 승인 루트는 custom scope scan root와 읽기 경계에 포함한다. 삭제은 다음
  scan부터 가시성을 제거하지만 기존 snapshot 파일을 임의로 삭제하지 않는다.
- 콘텐츠 읽기는 snapshot 당시 경계만 믿지 않고 요청 시점의 lexical path와
  live realpath를 둘 다 승인 경계와 비교한다.
- API의 파일 조회는 계속 ID 기반이다. raw path로 임의 파일을 읽는 endpoint는
  만들지 않는다.

### 3.4 로그와 오류

- 한 개의 sanitizer가 홈 realpath를 `~`로 치환하고 token/cookie/authorization/
  CSRF 필드를 `[REDACTED]`로 만든다.
- Fastify logger redaction과 application log helper가 같은 정책을 사용한다.
- 클라이언트 오류에는 안정적인 error code와 안전한 설명만 보내며, stack,
  token, cookie, 전체 사용자 경로를 보내지 않는다.
- 테스트는 sentinel secret과 실제 임시 홈 문자열이 로그에 없는지 확인한다.

## 4. 구현 작업 묶음과 의존 순서

### P6-A. 세션 경계와 정확한 Origin

산출물:

- `SessionManager`, bootstrap/exchange/status API, HttpOnly cookie parser
- 실제 production origin과 명시적 dev origin 설정
- UI session gate, bootstrap fragment 제거, API client 인증 오류 처리
- CLI `start`, `--no-open`, dev server 흐름 업데이트
- session 만료, replay, 잘못된 cookie, 다른 Origin 회귀 테스트

종료 조건:

- token 없이 inventory API가 401이다.
- bootstrap token은 한 번만 교환되고 URL/log에서 제거된다.
- 다른 localhost 포트와 비로컬 Origin은 모두 403이다.
- 정상 UI 새로고침은 session cookie로 복구된다.

### P6-B. CSRF와 mutation 분류

의존성: P6-A

산출물:

- session별 CSRF token과 공통 Fastify mutation guard
- API client의 CSRF header 자동 첨부
- custom platform, project, scan, prompt preview/history write 전 경로 테스트
- 누락/오류 token, form content type, Origin null 테스트

종료 조건:

- 보호된 모든 non-GET endpoint가 token 없이 403이다.
- 정상 UI mutation은 기존 기능 회귀 없이 성공한다.
- GET 요청은 어떤 로컬 상태도 변경하지 않는다.

### P6-C. 승인 루트와 파일 경계 강화

의존성: P6-B. 세션/CSRF가 없는 raw approval API는 공개하지 않는다.

산출물:

- `ApprovedRootStore`와 schema/version/corruption recovery
- GET/POST/DELETE `/api/v1/approved-roots`
- scan plan과 콘텐츠 read boundary 통합
- 최소 Settings surface 또는 승인 흐름 UI
- POSIX symlink swap, Windows junction/reparse point, encoded traversal,
  snapshot ID, instance ID, static fallback 보안 테스트

종료 조건:

- 승인 전 외부 target은 내용이 읽히지 않는다.
- 승인 후 해당 root만 스캔/조회되고, 상위/형제 경로는 계속 거부된다.
- 승인 뒤 symlink를 교체해도 요청 시점 경계를 벗어나면 403이다.
- `/`, 홈 상위, `..`, encoded separator, NUL 형태 입력이 안전하게 거부된다.

### P6-D. 로그 마스킹과 의존성 보안

의존성: P6-A의 token 필드가 확정된 뒤 수행한다.

산출물:

- 공통 path/secret sanitizer와 Fastify redaction 설정
- 안전한 오류 직렬화 테스트
- `pnpm audit --prod --audit-level high` 검증 및 CI job
- dependency/license 결과 기록과 예외 정책

종료 조건:

- 테스트 로그에 bootstrap/session/CSRF sentinel과 원본 홈 경로가 없다.
- high/critical production 취약점이 0이거나 문서화된 검토 결론이 있다.

### P6-E. 3-OS CI와 npm/`npx` 패키지 계약

의존성: P6-A~D의 공개 API와 파일 경계가 안정된 뒤 수행한다.

산출물:

- Ubuntu, macOS, Windows matrix의 install/lint/typecheck/test/build/registry
- OS별 path와 기본 scan smoke, POSIX symlink/Windows junction 조건부 검증
- npm 이름 사용 가능 여부 확인
- `private` 제거, `files`, repository/homepage/bugs, `prepack`, publishConfig
- `npm pack --dry-run` allowlist 검사
- tarball을 새 임시 프로젝트에 설치하고 `npx agent-skill-hub --version` 및
  localhost start/health/initial scan smoke

종료 조건:

- 세 OS matrix가 모두 통과한다.
- tarball에 `dist`, README, LICENSE, NOTICE, third-party notice만 의도대로
  포함되고 source, fixture, cache, snapshot, HANDOFF는 포함되지 않는다.
- 전역 설치 없이 tarball의 CLI와 UI/API가 동작한다.

### P6-F. 공개 문서와 릴리스

의존성: P6-E

산출물:

- README의 npm/`npx` 설치, 첫 실행, session URL, `--no-open`, `--watch`,
  데이터 위치, 제거/복구 안내
- `SECURITY.md`: 지원 버전, 취약점 신고, localhost threat model, 데이터 경계
- `CONTRIBUTING.md`: 환경, 테스트, fixture 안전 규칙, 보안 변경 체크리스트
- v0.3.0 release checklist와 changelog
- Git tag, GitHub Release, npm publish는 검증된 commit에서만 수행

종료 조건:

- 문서의 모든 명령을 빈 임시 홈에서 그대로 실행해 성공한다.
- 공개 tarball hash와 Git tag가 같은 source commit을 가리킨다.
- 릴리스 후 `npx agent-skill-hub@0.3.0 --version`과 첫 scan이 재검증된다.

## 5. 테스트 매트릭스

| 계층        | 필수 케이스                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | token entropy/expiry/replay, cookie parsing, CSRF constant-time compare, origin matching, path sanitizer, approved-root schema  |
| Integration | unauthenticated 401, foreign Origin 403, CSRF 403, 정상 mutation, traversal IDs, symlink swap, approved-root add/remove/restart |
| Web         | bootstrap gate, expired session recovery, CSRF header, forbidden state, Settings approval, 기존 inventory/prompt flow           |
| Packaging   | tarball allowlist, executable bin, version, start, health, initial scan, static UI                                              |
| Cross-OS    | path normalization, drive/UNC, junction, POSIX symlink, port selection, browser-open command smoke                              |

보안 테스트는 실제 사용자 홈을 사용하지 않고 임시 홈과 생성 fixture만 사용한다.
root 권한이나 관리자 권한을 요구하는 케이스는 공개 CI의 필수 성공 조건으로
두지 않고, 지원되는 OS primitive 범위에서 명시적으로 skip 사유를 남긴다.

## 6. 공개 전 중단 조건

다음 중 하나라도 참이면 npm publish와 GitHub Release를 진행하지 않는다.

- 미인증 API에서 인벤토리, 경로, prompt history를 읽을 수 있음
- 다른 Origin 또는 CSRF token 없는 mutation이 성공함
- 승인 루트 밖 내용 읽기 또는 symlink swap 우회가 재현됨
- production high/critical dependency 취약점이 미검토 상태임
- 세 OS 중 하나에서 기본 scan 또는 packaged CLI smoke가 실패함
- tarball에 로컬 상태, fixture, HANDOFF, cache, snapshot이 포함됨
- README의 첫 실행 절차가 깨끗한 환경에서 재현되지 않음

## 7. Phase 6 종료 검증 명령

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:registry
pnpm audit --prod --audit-level high
npm pack --dry-run
```

CI의 macOS/Windows/Linux matrix와 tarball 기반 `npx` smoke 결과를
`docs/VERIFICATION.md`에 기록한 뒤 `0.3.0-dev.0`을 `0.3.0`으로 확정한다.
