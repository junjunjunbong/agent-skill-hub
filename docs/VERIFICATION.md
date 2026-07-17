# Phase exit-criteria verification log

Per plan §23.5, every phase records its exit-criteria run here.

## Phase 0 — project initialization (verified 2026-07-17)

Environment: macOS (darwin arm64), Node v22.22.3, pnpm 10.33.2.

| Command          | Result                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `pnpm install`   | OK (lockfile committed)                                                                           |
| `pnpm lint`      | OK, 0 problems                                                                                    |
| `pnpm typecheck` | OK (node + web + test tsconfigs)                                                                  |
| `pnpm test`      | OK — 8 files, 54 tests passed                                                                     |
| `pnpm build`     | OK — `dist/web` (Vite) + `dist/node` (tsc)                                                        |
| `pnpm dev`       | OK — UI on `127.0.0.1:5173`, API on `127.0.0.1:4317` (overridable via `AGENT_SKILL_HUB_API_PORT`) |

Additional checks:

- **Browser shows the default screen (dev):** Dashboard rendered at
  `http://127.0.0.1:5173` with stats, sidebar navigation, and shared-root
  table (screenshot-verified in the working session).
- **Localhost access in both modes:** dev (`5173` UI + proxied `/api`) and
  production (`pnpm start`; UI + API served from one Fastify port) both
  respond on `127.0.0.1`.
- **No external network requests:** the browser network log for a full
  dev-mode session (initial load, Dashboard, Platforms) contains only
  `http://127.0.0.1:5173/*` requests. Static scan of `dist/web` finds only
  inert strings (SVG namespaces, React error-doc links, Tailwind license
  banner) — nothing fetched at runtime.
- **CI:** `.github/workflows/ci.yml` runs install → lint → typecheck → test →
  build → verify:registry (not executed here; no GitHub remote yet).

Notes:

- TypeScript was pinned to 5.9.x because typescript-eslint 8.64 cannot parse
  with the TypeScript 7 native compiler yet.
- Port 4317 collides with the OTLP gRPC default and was in use by another
  local dev server during verification, which exercised both fallback paths
  below.

## Phase 1 — platform registry (verified 2026-07-17)

Exit criteria from the plan:

1. **59 built-in platforms are queryable from the API.**
   `GET /api/v1/platforms` returns 59 platforms (53 coding, 6 lobster);
   `pnpm verify:registry` cross-checks ids, categories, shared-group
   membership, and template shape. UI shows "59 platforms registered" with
   one card per platform.
2. **Non-existent paths appear as `missing` status, not errors.**
   Against an empty temp home, all 59 platforms resolve with every root
   `status: "missing"` and HTTP 200 (integration test + curl + UI badges).
3. **Platforms sharing the same path are not double-scanned.**
   The 60 global candidates merge into 53 unique scan roots.
   `$HOME/.agents/skills` appears as ONE scan root observed by 8 platforms
   (codex, antigravity, cline, deep-agents, dexto, firebender,
   kimi-code-cli, warp), labeled "Central Skills". A symlinked candidate
   (`.codex/skills → .agents/skills`) merges into the same root by real path
   (unit test `tests/unit/scan-plan.spec.ts`). The Dashboard renders the
   deduplicated shared-root table.
4. **Custom platforms can be added and survive a restart.**
   `POST /api/v1/custom-platforms` (curl) and the UI form both create a
   platform (59 → 60 → 61); state persists to
   `<home>/.agent-skill-hub/platforms.custom.json` (atomic write) and a fresh
   server process over the same home returns it. PATCH rename and DELETE
   (API + UI button) verified, including deletion persistence
   (file returns to `platforms: []`). Covered by
   `tests/integration/server-platforms.spec.ts` as well.

Additional manual checks (plan §23 first-PR list):

- **Not reachable from non-localhost addresses:** server listens on
  `127.0.0.1` only (`lsof` shows `localhost:<port>`); connecting to the
  machine's LAN IP (`192.168.x.x:<port>`) is refused at the TCP level.
  `Host: evil.example.com` → 403 `forbidden-host`;
  `Origin: https://evil.example.com` → 403 `forbidden-origin`.
- **Port conflict handling:** with 4317 occupied, `pnpm start` picked 4318
  automatically and printed the fallback.
- **Builtin immutability:** PATCH/DELETE on a builtin id → 403
  `builtin-immutable`; duplicate/builtin-colliding POST → 409.
- **Codex multi-candidate paths:** on the real user home, Codex showed
  `$HOME/.agents/skills` as `missing` while `$HOME/.codex/skills` was
  `exists-with-skills` (8 skill dirs) — both candidates evaluated
  independently, platform detected.

Test suite summary: 54 tests across unit (registry data, path expansion for
darwin/linux/win32, root status incl. permission-denied / external-symlink /
broken-symlink, scan-plan merging, custom store corruption recovery),
integration (API CRUD + persistence + localhost guard), and web (jsdom
rendering + error surfacing).

## Phase 2 — scan engine and inventory (verified 2026-07-17)

Environment: macOS (darwin arm64), Node v22.22.3, pnpm 10.33.2.

| Command          | Result                                              |
| ---------------- | --------------------------------------------------- |
| `pnpm lint`      | OK, 0 problems                                      |
| `pnpm typecheck` | OK (node + web + test tsconfigs)                    |
| `pnpm test`      | OK — 17 files, 112 tests passed (58 new in Phase 2) |
| `pnpm build`     | OK — `dist/web` (Vite) + `dist/node` (tsc)          |

Exit criteria from the plan (§17 Phase 2), each backed by an integration
test in `tests/integration/scan-engine.spec.ts` over the §16 fixtures:

1. **Every valid and problem fixture appears without omission.**
   One scan over `valid-skill`, `invalid-frontmatter`, `missing-skill-md`,
   `nested-skills`, a generated broken symlink and a generated symlink
   cycle yields an instance for each — problem entries carry issues
   (`invalid-frontmatter` + raw preview, `missing-skill-md`,
   `broken-symlink`, `symlink-cycle`) instead of being dropped. The nested
   SKILL.md stays inside ONE instance (`nestedSkillDirs`, H009 input).
2. **The same real path is one instance.**
   `$HOME/.agents/skills` plus a symlinked Codex candidate
   (`.codex/skills → .agents/skills`) produce ONE instance observed by all
   8 sharing platforms (8 `shared` observations, one instance id).
   Container aliases merge into the canonical lexical path; a leaf symlink
   remains its own instance with `linkType: "symlink"` (what an Unlink
   prompt targets).
3. **Same name + same content = one variant.**
   The two byte-identical `duplicate-copy` installs collapse into one
   variant with two instance ids (group: 1 variant, 2 instances,
   2 platforms). Note: the manifest hash deliberately excludes mtime —
   see docs/ARCHITECTURE.md — otherwise identical copies could never
   collapse.
4. **Same name + different content = separate variants.**
   The two `conflicting-variants` installs stay two variants (distinct
   `skillMdHash`) under one group.
5. **A broken link does not abort the scan.**
   Broken-symlink and cycle fixtures coexist with healthy skills in one
   root; the scan completes and reports everything (unit-level: unreadable
   directories and depth-capped subtrees likewise become issues).

Additional checks:

- **Project roots API** (`tests/integration/server-scans.spec.ts`):
  `POST /api/v1/projects` validates absolute/existing/directory paths
  (400), dedupes by real path incl. symlink aliases (409), persists across
  restarts; scans produce `scope: "project"` instances with the project id
  and per-platform observations; `DELETE` drops the project's instances on
  the next scan (404 on unknown id).
- **Snapshot persistence:** a fresh server over the same home serves the
  last snapshot from `snapshots/current.json` without rescanning; history
  is pruned to 20; corrupt `current.json` is backed up (`*.corrupt-*.bak`)
  and reported as absent; scan ids are validated against a strict pattern
  before any filesystem use (traversal-shaped ids rejected).
- **skill-md read boundary (plan §14.2):** after swapping a scanned
  SKILL.md for a symlink to `/etc/hosts`, `GET /instances/:id/skill-md`
  returns 403 `outside-approved-roots`; a deleted file returns 404. All
  inventory endpoints take server-issued ids only.
- **Large library (plan §19):** a generated 1,000-skill root scans
  completely (1,000 groups/variants/instances) in **415ms** first run and
  **201ms** cached rescan (targets: 3s / 1s) on this machine.
- **Manual run on the real home:** `node dist/node/cli/index.js scan`
  found 188 instances / 162 groups across 4 scannable roots
  (`.claude/skills` 7, `.codex/skills` 8 — matching the Phase 1 record —
  `.hermes/skills` 173, `.qwen/skills` 0) in 208ms; rescan 102ms with
  179/179 cache hits; 9 `missing-skill-md` candidates surfaced (dot-dirs
  like `.curator_backups` in skills roots). Duplicated skills across roots
  collapsed to 1 variant / 2 instances (e.g. `diagnosing-bugs`).
- **Production server:** `start --port 4407 --no-open` kicked the initial
  background scan (plan §12.3) and served `/api/v1/scans/current`,
  `skill-groups` (162), `instances` (188), instance detail with
  observations, `skill-md` (8,536 bytes, not truncated), `tree`, and 404s
  for unknown ids. Port 4317 was left to the other local dev server.

## Phase 3 — full inventory UI (verified 2026-07-17)

Environment: macOS (darwin arm64), Node v22.22.3, pnpm 10.33.2.

| Command          | Result                                     |
| ---------------- | ------------------------------------------ |
| `pnpm lint`      | OK, 0 problems                             |
| `pnpm typecheck` | OK (node + web + test tsconfigs)           |
| `pnpm test`      | OK — 18 files, 121 tests passed            |
| `pnpm build`     | OK — `dist/web` (Vite) + `dist/node` (tsc) |

Exit criteria from plan §17 Phase 3:

1. **Every logical skill and real instance has a UI route.** All Skills uses
   `SkillVariant` rows and All Instances uses `SkillInstance` rows; both link
   to ID-addressed detail pages. Hash deep links and back/forward navigation
   cover skills, instances, platforms, and projects. Automated app tests
   exercise every index plus skill/instance deep links.
2. **All 59 platforms remain reachable.** The real-home Platforms page
   rendered 59 cards, each with detection, candidate-path status, global,
   project, shared, read-only and problem counts, last-scan time, and a detail
   route. Claude Code detail showed all 7 observed real-home instances split
   by root.
3. **Large inventories stay usable.** A 1,000-row helper/component test sorts
   without loss and verifies a 40,000px virtual spacer without mounting all
   rows. On the real 169-row All Skills list, browser inspection measured 38
   mounted rows; filtering to one result mounted one row.
4. **Filters compose.** Unit coverage combines path text, platform, scope,
   project, status, link type and source type in one predicate. A browser deep
   link combining `claude-code + global + ok + directory + native` reduced
   the real 193-instance snapshot to the expected 7 rows, with every select
   reflecting the URL state.

Additional checks:

- **Real-home run:** production mode on a fallback local port completed the
  initial scan in 141ms and rendered 169 variants / 193 instances / 193
  observations across 4 scanned roots, 59 platforms (7 detected), and 9
  scan-time issues.
- **Detail completeness:** the `diagnosing-bugs` variant showed raw and
  structured frontmatter, two instances, and the SKILL.md Markdown body.
  Its instance detail showed lexical/real/SKILL.md paths, platform
  observation, file tree, size, modified time, and Markdown. Leading YAML is
  removed only from the body preview; raw HTML remains inert.
- **Path copy:** clicking the real instance's copy button put its exact
  lexical path on the browser clipboard.
- **JSON/CSV export:** both filtered-list buttons render; tests cover flat CSV
  serialization and temporary attached-link dispatch, including delayed
  object-URL revocation for Safari/WebKit reliability.
- **Responsive/keyboard UI:** narrow-viewport inspection showed the sidebar
  as a horizontal scroll strip and the wide data grid in its own horizontal
  scroller. Navigation and row targets are real links, filters and headers
  are labelled, and status remains textual rather than color-only.
- **Browser runtime:** all main routes loaded from the production build with
  the real snapshot and no console warnings or errors.

## Phase 4 — diagnostics and snapshot diff (verified 2026-07-17)

Environment: macOS (darwin arm64), Node v22.22.3, pnpm 10.33.2.

| Command          | Result                                       |
| ---------------- | -------------------------------------------- |
| `pnpm lint`      | OK, 0 problems                               |
| `pnpm typecheck` | OK (node + web + test tsconfigs)             |
| `pnpm test`      | OK — 25 files, 145 tests passed              |
| `pnpm build`     | OK — 344 web modules + Node production build |

Exit criteria from plan §17 Phase 4:

1. **Problem fixtures display the exact type and severity.** The canonical
   H001–H015 registry and graph evaluator are covered by
   `tests/unit/health-rules.spec.ts`; the Problems projection/API/UI preserve
   the rule id, canonical severity, message, target, path, and platform set.
   Operational walker findings stay visible without being mislabeled as a
   health rule. Actual production UI verification loaded the Problems route
   without browser warnings or errors.
2. **A file edit followed by Rescan appears as a variant/instance change.**
   `tests/integration/server-changes.spec.ts` changes a fixture SKILL.md at the
   same path, rescans, and asserts one `modified` entry with `skill-md` in its
   changed-field list. The diff also detects same-size non-SKILL file touches
   from instance metadata without changing variant identity semantics.
3. **An instance move is inferred when possible.** The same integration test
   renames an unchanged fixture directory and receives one high-confidence
   move with its exact before/after paths, not an add plus remove. Unit tests
   also cover unique same-group moved-and-modified inference and deliberately
   leave ambiguous duplicate sets as add/remove instead of guessing.
4. **New and resolved broken links appear in the diff.** A generated broken
   symlink scanned after a clean snapshot produces `linksAdded` plus a new
   H001 problem. Removing it and rescanning produces `linksRemoved` plus a
   resolved H001 problem. The POSIX integration case exercises both directions
   through the public explicit-diff endpoint.

Additional checks:

- **Bounded history and publication order:** each scan is atomically saved to
  `history/<scanId>.json` before `current.json`, then pruned to the newest 20.
  Unit coverage verifies round-trip, pruning, corruption recovery, and strict
  scan-id rejection. `GET /api/v1/scans` returns newest-first compact metadata
  with exactly one current marker; a restart still restores current state.
- **History/Diff APIs:** both
  `GET /api/v1/scans/:from/diff/:to` and `GET /api/v1/changes?from=&to=`
  return the same typed comparison. `GET /api/v1/changes` defaults to the two
  newest snapshots and returns `diff: null` before two exist. Missing pairs,
  partial query pairs, and traversal-shaped/unrecognized ids return controlled
  400/404 responses and never become filesystem paths.
- **Complete diff surface:** unit tests cover added, removed, modified, moved,
  symlink added/removed, new/resolved problems, platform visibility, unchanged
  snapshots, and problem continuity across a moved instance. A still-present
  H013 that moves no longer appears as both resolved and newly introduced.
- **Changes UI and export:** the active sidebar route shows up to 20 history
  entries, base/target selectors, eight composable category summaries, search,
  a virtualized before/after comparison table, empty/error states, current-only
  instance detail links, and client-side `Export diff JSON`.
- **Rescan progress and optional automatic mode:** Rescan buttons disable while
  scanning, expose an accessible live status, and show elapsed seconds.
  `start --watch` recursively watches only roots from the latest snapshot,
  deduplicates them by real path, debounces bursts for 500ms, and runs the same
  serialized cached scan. Unit tests cover debounce, watcher replacement,
  failure isolation, and shutdown.
- **Production watch/browser run:** a throwaway home started at
  `127.0.0.1:4420` with `--watch`. Renaming `watch-me` to `watched-again`
  automatically created the fifth retained snapshot (19ms) and the default
  Changes comparison showed exactly one high-confidence move, zero false
  new/resolved problems, and a working link to the current instance detail.
  Category + text filters composed correctly. At the narrow viewport the
  1,120px comparison table stayed inside a 504px horizontal scroller; browser
  warning/error logs were empty. The throwaway home was moved to Trash after
  verification.
- **Milestone:** package and UI version advanced to `0.2.0-dev.0`, the plan
  §20 Diagnostics release line.

## Phase 5 — Prompt Center (verified 2026-07-17)

Environment: macOS (darwin arm64), Node v22.22.3, pnpm 10.33.2.

| Command          | Result                                       |
| ---------------- | -------------------------------------------- |
| `pnpm lint`      | OK, 0 problems                               |
| `pnpm typecheck` | OK (node + web + test tsconfigs)             |
| `pnpm test`      | OK — 30 files, 157 tests passed              |
| `pnpm build`     | OK — 345 web modules + Node production build |

Exit criteria from plan §17 Phase 5:

1. **Prompts contain exact paths, link types, and platform relationships.**
   `generatePrompt()` accepts server-issued current-snapshot IDs, rejects
   unknown or cross-variant instances and unobserved platform scopes, and
   derives lexical/real paths, link targets, source roots, read-only flags,
   all observing platforms, and selected platform scope from the snapshot
   graph. Unit and API tests assert exact projections; raw path request fields
   are rejected by the strict schema.
2. **Delete on a shared root shows a high-risk warning.** A generated
   `.agents/skills` integration fixture is observed by eight platforms. Its
   Delete preview returns `riskLevel: high`, the complete platform set, and a
   shared-root warning even when only Codex is selected. A narrower selection
   cannot hide the wider actual impact.
3. **Delete defaults to archive-first.** The Delete objective is to archive,
   renders a collision-resistant source-to-archive mapping, says `Do not
permanently delete in this task`, forbids recursive deletion on unresolved
   paths/globs/shared roots/targets, and requires separate confirmation only
   after a successful rescan.
4. **Generation is deterministic and snapshot-tested.** The pure generator has
   no clock, model, network, or live filesystem input; two calls with the same
   snapshot and request are deeply equal. The seven-action template registry
   has an inline snapshot, while focused assertions lock archive-first text,
   affected paths/platforms, warnings, and risk.

Additional checks:

- **Complete action/template surface:** strict schemas and
  `GET /api/v1/prompt-templates` expose Inspect, Edit, Disable, Unlink,
  Archive, Delete, and Repair link across Generic, Codex, and Claude Code
  flavors. Edit requires a non-empty instruction. Safe/advanced mode changes
  ambiguity handling without removing path, recovery, or verification guards.
- **Optional metadata history:** `saveHistory` defaults false. When enabled,
  `prompt-history.json` is schema-validated, atomically written, corruption
  recovering, and bounded to 50 newest entries. Integration tests inspect the
  persisted bytes and prove that prompt text and a sentinel user instruction
  are absent; only `userInstructionProvided: true` is retained.
- **Prompt Center UI:** the active navigation route supports variant, instance,
  platform, action, flavor, mode, instruction, and history selection; shows
  path/platform impact, risk, warnings, read-only prompt preview, and Rescan ->
  Changes guidance. Variant and instance details deep-link with the relevant
  IDs/actions. Browser clipboard dispatch is covered with a stubbed
  `navigator.clipboard.writeText`; failure gets an explicit `Copy failed`
  state rather than a false success.
- **Production browser run:** a throwaway home served the production build at
  `127.0.0.1:4421`. The real `.agents/skills` fixture rendered all eight
  observations; a Codex Delete preview showed HIGH RISK, both lexical/real
  paths, shared-root and archive-first warnings, a 4,170-character prompt,
  and one metadata-history row. All Skills -> skill detail exposed `Edit
prompt` and `Archive or delete prompt` deep links. Browser warning/error logs
  were empty. The throwaway home was moved to Trash after verification.
- **Read-only boundary:** prompt generation performs no skill filesystem writes,
  invokes no shell or external model, includes no automatic SKILL.md/scripts
  content, and leaves application of the prompt to a separately supervised
  development agent. The only in-app post-action flow is Rescan and Changes.
- **Milestone:** package and UI version advanced to `0.3.0-dev.0`, the plan
  §20 Agent Actions release line.

## Phase 6 — Security hardening and release packaging (verified 2026-07-17)

Environment: macOS (darwin arm64), Node v22.22.3, pnpm 10.33.2.

| Command                                | Result                                                    |
| -------------------------------------- | --------------------------------------------------------- |
| `pnpm lint`                            | OK, 0 problems                                             |
| `pnpm typecheck`                       | OK (node + web + test tsconfigs)                           |
| `pnpm test`                            | OK — 39 files, 211 passed + 1 skipped (Windows junction)   |
| `pnpm build`                           | OK — web bundle + Node production build                    |
| `pnpm verify:registry`                 | OK — 60 global candidates, 53 unique templates             |
| `pnpm audit --prod --audit-level high` | OK — no known vulnerabilities                              |
| `pnpm smoke:package`                   | PASS — tarball 75 files / 218,678 bytes, clean `npx` smoke |

Exit criteria from `docs/PHASE6_SECURITY_RELEASE_PLAN.md` §1:

1. **Only correct Host + Origin + local session can read inventory
   metadata.** The server still binds `127.0.0.1` only. Integration tests
   prove: every inventory/prompt/settings route answers 401 without the
   session cookie; foreign Origins — including other localhost ports — get
   403 `forbidden-origin` before any session probe; the bootstrap token
   exchanges exactly once (replay/expired/wrong are indistinguishable 403s);
   sessions expire and recover via `GET /api/v1/session`.
2. **Every state change validates CSRF + JSON content type.** All non-GET
   routes except the session exchange require the per-session
   `X-Agent-Skill-Hub-CSRF` header (length check + `timingSafeEqual`) and an
   `application/json` content type. Tests cover missing/wrong/foreign-session
   tokens (403), form and missing content types (415), and the full happy
   path across custom platforms, projects, approved roots, scans, and prompt
   preview.
3. **No content outside home/projects/approved roots is readable, under
   symlink and TOCTOU conditions.** Approved-root approval rejects
   relative/NUL/missing/non-directory paths, filesystem roots, the home
   directory and its ancestors, duplicates, and overlaps. Before approval an
   external symlink target is reported and unread; after approval the target
   scans as a `custom`-scope root. Content reads re-validate the stored
   lexical path AND the live realpath per request: post-scan symlink swaps
   and just-removed roots are refused (403) before any rescan. Encoded
   traversal in instance ids stays a 404. Windows junction coverage runs
   conditionally on win32 (skipped on POSIX).
4. **Logs and error bodies expose no secrets or home paths.** The pino
   logMethod hook masks the home directory (lexical + real) to `~` and
   redacts token/cookie/authorization/csrf/session/password fields; tests
   assert the bootstrap token, session cookie value, and raw temp-home path
   never appear in captured logs, and that unexpected route errors return an
   opaque `internal-error` body while framework 4xx messages stay static.
5. **macOS/Windows/Linux install–scan–test–build.** CI runs the full verify
   pipeline plus a temp-home scan smoke and the packaged smoke on
   ubuntu-latest, macos-latest, and windows-latest. After the branch push,
   run 29575633748 completed **all seven jobs green** — verify 68s/49s/122s
   and package 28s/34s/123s on Ubuntu/macOS/Windows plus audit — on commit
   `229c29b`. The first Windows execution surfaced three failures, all fixed
   and re-verified: two spec bugs (the approved-roots store spec judged real
   Windows paths with a hardcoded darwin path module) and one product fix
   (prompt-engine archive paths now follow the snapshot's OS instead of the
   generating host, so identical snapshots render identical prompts on every
   platform). Two earlier hour-long package-job hangs were teardown-only —
   the smoke logic itself passed on all three OSes — caused by npx not
   forwarding signals; the smoke now kills the whole process tree, bounds
   every wait, and exits deterministically, and CI jobs carry
   timeout-minutes.
6. **The npm tarball runs via `npx` from a clean temp directory.**
   `scripts/package-smoke.mjs` (also `pnpm smoke:package`): `npm pack`
   allowlist check (only `dist/`, `package.json`, `README.md`, `LICENSE`,
   `NOTICE`, `THIRD_PARTY_NOTICES.md`; no src/tests/fixtures/docs/HANDOFF or
   local state), install into a fresh temp project, `npx agent-skill-hub
   --version` prints `0.3.0`, and a real server start against a fresh temp
   home serves the UI shell and health, keeps `/api/v1/platforms` at 401
   pre-session, exchanges the printed bootstrap token, and completes the
   initial scan.
7. **Docs match behavior.** README (npm/`npx` install, first run, one-time
   session link, `--no-open`, `--watch`, data locations, uninstall/recovery),
   SECURITY.md (supported versions, private reporting, localhost threat
   model, data boundary), CONTRIBUTING.md (environment, gates, fixture
   safety, security-change checklist), CHANGELOG.md, and
   docs/RELEASE_CHECKLIST.md (stop conditions + publish steps) were written
   against the implemented behavior in this session.

Production browser run (real Chromium against the built app, fresh temp
home): opening the printed one-time link authenticated and rendered the
Dashboard; `window.location.hash` was scrubbed to `#/` and `document.cookie`
was empty (HttpOnly). Settings approved an external sibling directory —
the CSRF-protected mutation succeeded from the real page — Rescan then listed
the external skill as a `custom`-scope instance with 0 platform observations
next to the 8-platform shared-root fixture, and its SKILL.md was served
(200) with the fixture content. The server output contained zero occurrences
of the temp home path. Temp homes were moved to Trash afterwards.

Release-readiness notes:

- npm package name `agent-skill-hub` was unclaimed on 2026-07-17
  (registry returned 404 for the package document).
- Version advanced `0.3.0-dev.0` → `0.3.0`. `npm publish`, git tag, GitHub
  Release, and any PR/merge were deliberately **not** performed; they follow
  `docs/RELEASE_CHECKLIST.md` on a pushed, CI-green commit.
- Intermittent pre-existing test-worker OOM was root-caused to an unbounded
  Prompt Center re-render loop while queries load and fixed
  (`51f7943`); the full suite now completes in seconds.

## v0.3.0 public release (published 2026-07-17)

- Release flow: `main` fast-forwarded `7de7735` (Phase 2) → `4464520`
  (Phase 6 complete) and pushed; main CI run 29576089641 green on all seven
  jobs; annotated tag `v0.3.0` → `4464520` pushed; `npm publish` executed by
  the maintainer from that commit (npm now requires account 2FA — the first
  attempt failed with E403 until 2FA was enabled); GitHub Release
  `v0.3.0 — first public release` created from the tag.
- Published artifact (`npm view agent-skill-hub@0.3.0 dist`):
  - tarball: `https://registry.npmjs.org/agent-skill-hub/-/agent-skill-hub-0.3.0.tgz`
  - shasum: `21af7fbeb8bf75df21b098b25c365860f84598f6`
  - integrity: `sha512-taBnGRQho9oilUYFLH7xJjSPZYHKvRud/SaoZ1IB5zpivoD0MNHEV5m+1CWiuQ1/STYIoK0QCxr9qtcK1yXC8w==`
- Post-publish re-verification against the live registry with a fresh npm
  cache in a fresh temp directory: `npx --yes agent-skill-hub@0.3.0
  --version` printed `0.3.0`, and `npx --yes agent-skill-hub@0.3.0 scan
  --home <fresh temp home>` completed (49ms, 0/53 roots on the empty home)
  writing its snapshot under the temp home only. The real user home was
  never touched.
- Release URL: <https://github.com/junjunjunbong/agent-skill-hub/releases/tag/v0.3.0>
