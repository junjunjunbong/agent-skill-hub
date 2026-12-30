# Architecture (Phase 0–5)

## Layout

```text
src/
├── cli/        agent-skill-hub CLI (start with initial scan, scan, port fallback)
├── server/     Fastify app: routes, localhost-only guard, static UI serving,
│               ScanService (in-memory snapshot + serialized scan runs)
├── core/
│   ├── platform-registry/  builtin data file, loader, CRUD registry,
│   │                       root-path status evaluation, real-path merging
│   ├── scanner/            recursive walker, SKILL.md parser, file-tree +
│   │                       manifest collection, parse/hash cache, runScan()
│   ├── identity/           name normalization + Group/Variant/Instance/
│   │                       Observation assembly (plan §7 id rules)
│   ├── health/             canonical H001-H015 evaluation + Problems feed
│   ├── diff/               snapshot comparison and conservative move inference
│   ├── prompt-engine/      deterministic action templates, impact + risk analysis
│   ├── snapshots/          versioned JSON snapshot store (current + history)
│   ├── storage/            app context ($HOME/.agent-skill-hub), custom
│   │                       platform store, config store, projects manager
│   └── packaging/          package-root discovery for dist assets
├── shared/     Zod schemas + API contracts used by server AND web
└── web/        React UI (Vite, Tailwind, TanStack Query)
```

## Key decisions

### Platform registry (Phase 1)

- **One data file for the registry** (plan §23.2):
  `src/core/platform-registry/builtin-platforms.data.ts` holds all 59
  platforms in a compact authoring format; `load-builtin.ts` expands it
  (priorities, per-OS candidates, derived detection signals) and validates
  everything against the `PlatformDefinition` Zod schema at load time.
- **Paths are candidates** (plan §8.1): every global root is a `$HOME`-rooted
  template expanded per OS at request time. Statuses (`missing`,
  `exists-empty`, `exists-with-skills`, `permission-denied`,
  `external-symlink`, `user-disabled`) are computed, never assumed.
- **Shared roots merge by real path** (plan §8.3): `resolvePlatforms()`
  evaluates each unique lexical path once, groups candidates by
  `realpath ?? lexical path`, and emits one `ScanRootDto` per unique
  directory with the full list of observing platforms.

### Scan engine (Phase 2)

- **Pipeline** (plan §9.2): `runScan()` consumes the registry's merged
  `scanRoots`, expands every platform's `projectRootPatterns` against the
  approved project directories, merges all roots by real path (per scope),
  walks each unique scannable root, parses/hashes what it finds, and hands
  the per-root results to `assembleInventory()`.
- **The walker never throws for expected filesystem states** (plan §9.3):
  lstat-first link detection, real-path visited set against symlink cycles,
  depth cap 6, excluded directory names, deterministic ordering. Broken
  symlinks, unreadable directories, external symlink targets and immediate
  children without any skill beneath them become _entries with issues_, not
  errors — nothing is dropped (Phase 2 exit criteria). Directories whose
  subtree was cut by the depth cap are never flagged "empty".
- **A SKILL.md directory is one skill root**; recursion stops there. Deeper
  SKILL.md files are recorded on the instance (`nestedSkillDirs`) as input
  for the Phase 4 nested-shadowing check (H009), not as separate instances.
- **Symlink targets outside every approved root are reported, never read**
  (plan §14.2). Boundaries are the real home directory plus the approved
  project roots; `evaluateRootPath()` takes a `boundaryDir` so projects
  outside `$HOME` are not misreported as external.
- **Identity rules** (plan §7.6): `groupId = sha256(normalized name)`,
  `variantId = sha256(groupId:skillMdHash:manifestHash)`,
  `instanceId = sha256(normalized lexical path)`,
  `observationId = sha256(platformId:instanceId:rootId)`.
- **Manifest hash deliberately excludes mtime.** Plan §9.5 lists relative
  path, size _and mtime_, but an mtime-bearing manifest would make
  byte-identical copies distinct variants, contradicting the Phase 2 exit
  criterion "same name + same content = one variant". The manifest hashes
  the sorted (relative path, size) file list; mtime only drives cache
  invalidation.
- **One real path = one instance; a leaf symlink is its own instance.**
  Plain directories reached through different lexical paths (aliased
  containers, overlapping roots) merge into the canonical instance with all
  observations unioned. A symlink that _is_ the skill directory stays a
  separate instance (`linkType: "symlink"`) — that link is exactly what an
  Unlink prompt needs to target (plan §7.3).
- **Parse/hash cache** (plan §9.5): `SkillMdCache` persists the parsed
  frontmatter + full-file SHA-256 per SKILL.md path, validated by size +
  mtime, under `$HOME/.agent-skill-hub/cache/skill-md.json`. An unchanged
  file is never re-read on rescan (1,000-skill rescan ≈ 0.2s). A corrupt
  cache silently resets — it is a pure accelerator.
- **Snapshots** (plan §15): `SnapshotStore` writes `snapshots/current.json`
  plus `snapshots/history/<scanId>.json` (default 20 kept) with atomic
  tmp+rename writes; a corrupted current snapshot is backed up and reported
  as absent. Scan ids (`<compact-UTC>-<6 hex>`) are strictly validated
  before any filesystem use.
- **Read caps** (plan §9.3): SKILL.md content reads stop at 1 MiB (the hash
  still covers the full file via streaming); file trees stop at 500 entries
  with a truncation marker. Invalid frontmatter keeps the directory name as
  a fallback and a raw preview for the UI (plan §9.4).

### Server (Phase 2 surface)

- **`ScanService`** holds the current snapshot in memory with id indexes,
  serializes scan runs (concurrent POSTs share the in-flight run), persists
  through the snapshot store, and reloads the last snapshot on startup so a
  restart serves data immediately (plan §19).
- **APIs take server-issued ids only** (plan §13.2, §14.2): no endpoint
  accepts a raw path. `GET /instances/:id/skill-md` re-validates at read
  time that the file's _real_ path still sits inside an approved root — a
  file swapped for an escaping symlink after the scan is refused (403).
- **Projects** (plan §13.3): `POST /api/v1/projects` is the user's approval
  act for scanning a directory; paths must be absolute, existing
  directories, deduplicated by real path. Records persist in
  `config.json` (schema-versioned, atomic writes, corruption recovery).
- `agent-skill-hub scan` runs the same engine headless; `start` kicks an
  initial background scan after listening (plan §12.3).

### Cross-cutting

- **Two-process dev, one-process prod** (plan §12.2): dev runs Vite (5173) +
  Fastify (4317, movable via `AGENT_SKILL_HUB_API_PORT`) with a `/api/v1`
  proxy; production Fastify serves `dist/web` and the API from one port.
  Both bind `127.0.0.1` only.
- **Read-only by design**: no file-write APIs beyond the app's own state
  directory, no shell execution, no raw-path query parameters (plan §13, §14).

### Web inventory UI (Phase 3)

- **Dependency-free hash routing** keeps the localhost server path-agnostic
  while supporting deep links and browser back/forward:
  `#/skills/:variantId`, `#/instances/:instanceId`,
  `#/platforms/:platformId`, and `#/projects/:projectId`. Inventory filter
  links encode their initial state in the hash query string.
- **One snapshot, client-side joins**: `/api/v1/instances` includes the
  snapshot's observations. `features/inventory/joins.ts` combines variants,
  instances, and observations once per query result so list filtering never
  fans out into one request per row.
- **The two inventory indexes preserve different units**: All Skills renders
  one `SkillVariant` per row; All Instances renders every `SkillInstance`.
  All path, platform, scope, project, issue, link, and source filters compose.
- **Large lists are virtualized** with `@tanstack/react-virtual`. A fixed row
  height and local scroll container keep only the visible window mounted;
  the 1,000-row component test verifies the full spacer without 1,000 DOM
  rows.
- **Details remain ID-addressed and read-only**: variant pages show preserved
  frontmatter, instances, and a Markdown body; instance pages show lexical,
  real, link, and SKILL.md paths, issues, observations, and the capped file
  tree. No UI sends raw paths to a file-reading API.
- **Markdown is inert by default**: `react-markdown` + `remark-gfm` are used
  without `rehype-raw`; leading YAML frontmatter is stripped from the body
  preview because it already has a dedicated raw/structured section.
- **Export is local and snapshot-derived**: JSON and CSV are generated in the
  browser from the current filtered rows, dispatched through a temporary
  attached download link, and never sent to a server.
- **Projects and platforms are first-class browse routes**. Their cards and
  detail pages derive counts from the same inventory graph and link back into
  pre-filtered skill/instance lists. Project add/remove remains the existing
  config API; inventory changes still require a scan.
- **Responsive and keyboard-accessible shell**: the sidebar becomes a
  horizontally scrollable navigation strip below the desktop breakpoint,
  wide data grids scroll inside their own container, all active navigation
  entries are links, filters are labelled, and state badges always carry text.

### Diagnostics and snapshot changes (Phase 4)

- **Health rules are one canonical registry**: `shared/health-rules.ts`
  defines H001–H015 titles, severities, and issue codes. `core/health/evaluate.ts`
  evaluates graph-wide checks after identity assembly; scan-time operational
  failures remain visible beside them. The Problems projection uses stable
  occurrence ids based on `(target, rule)` so wording changes do not create
  false new problems.
- **History is bounded and crash-consistent**: every scan is atomically written
  to `snapshots/history/<scanId>.json` before `current.json` is published, then
  pruned to the newest 20. A current snapshot therefore always has a history
  entry available to the comparison API.
- **Diff is instance-centric but graph-aware**: stable instance ids detect
  in-place modifications; SKILL.md hash, manifest/mtime/size, link target,
  scope, and permission fields explain what changed. A one-to-one identical
  variant at a new path is a high-confidence move. A unique same-group pair is
  a medium-confidence moved-and-modified estimate; ambiguous duplicate sets
  remain explicit add/remove entries instead of being guessed.
- **Problems follow detected moves**: canonical issues are compared after the
  old instance id is mapped to the moved target id. Moving a still-broken item
  does not falsely report both a resolved and a newly introduced problem.
- **Every planned change category is explicit**: added, removed, modified, and
  moved instances; added/removed symlink or junction entries; new/resolved
  problems; and platform visibility changes. `GET /api/v1/scans` lists compact
  history metadata, `GET /api/v1/scans/:from/diff/:to` compares an explicit
  pair, and `GET /api/v1/changes` defaults to the newest two snapshots (or
  accepts validated `from` + `to` scan ids).
- **Changes is the history and comparison workspace**: `#/changes` shows the
  bounded timeline, base/target selectors, category summaries, search,
  virtualized before/after rows, current-instance links, empty/error states,
  and client-side JSON export. Historical targets deliberately do not link to
  current-only instance detail endpoints.
- **Rescans expose progress and can be automatic**: all Rescan buttons show a
  live elapsed state while the normal serialized scan runs. `start --watch`
  optionally watches the currently scanned roots recursively, debounces an
  event burst for 500ms, and triggers the same full scan with hash-cache reuse.
  File events never mutate inventory directly; the resulting snapshot remains
  the only source of truth. Watch setup is best-effort per root and closes with
  the server.
- **Diagnostics milestone version**: the package and UI identify the completed
  Phase 4 surface as `0.2.0-dev.0`, corresponding to plan §20 v0.2 Diagnostics.

### Prompt Center and agent actions (Phase 5)

- **The server owns prompt truth**: `shared/schemas/prompt.ts` accepts only the
  current snapshot's variant/instance/platform ids. The prompt route rejects
  unknown ids, cross-variant instances, unobserved platform scopes, raw path
  fields, and Edit requests without a user instruction before generation.
- **Templates are deterministic and flavor-specific**: the seven Phase 5
  actions (Inspect, Edit, Disable, Unlink, Archive, Delete, Repair link) share
  action rules while `generic`, `codex`, and `claude-code` preambles live in
  separate template modules. No clock, filesystem read, model call, or prompt
  body content enters the pure generator; identical request + snapshot inputs
  produce identical output.
- **Impact is graph-derived, not user-asserted**: selected instances are joined
  to roots and observations to expose lexical/real paths, links and targets,
  every observing platform, selected platform scope, read-only state, and
  shared-root status. A narrow platform selection cannot hide the wider actual
  impact of changing a shared path.
- **Risk and warnings preserve safety invariants**: mutation prompts become high
  risk for Delete, shared roots, read-only/managed sources, external targets,
  or path escapes. Unlink/Repair warn and stop on non-links. Delete always
  instructs archive-first and explicitly withholds permanent-delete authority.
  Every mutating prompt contains preflight, minimal scope, verification,
  recovery, and Rescan -> Changes instructions.
- **Archive destinations are exact and collision-resistant**:
  `$HOME/.agent-skill-hub/archive/<skill>/<snapshot>/<basename>-<instance-id>`
  is rendered once per selected instance. The prompt forbids overwriting an
  existing destination and records the reverse mapping.
- **History is opt-in metadata only**: `prompt-history.json` is schema-validated,
  atomic, corruption-recovering, newest-first, and bounded to 50 records.
  Its schema has no prompt-body or user-instruction field; the UI keeps saving
  off by default and states this boundary beside the checkbox.
- **Prompt Center remains read-only**: the UI selects variants, instances,
  platforms, action, agent flavor, and safety mode; previews affected paths,
  platforms, warnings, and risk; and copies the generated text in the browser.
  Variant/instance detail routes deep-link into the workspace. The only action
  after agent work is the existing Rescan followed by Changes inspection.
- **Agent Actions milestone version**: package and UI identify this surface as
  `0.3.0-dev.0`, corresponding to plan §20 v0.3 Agent Actions.

### Security hardening and release packaging (Phase 6)

- **Guard order is a contract**: every request passes host/exact-origin →
  session → CSRF, in that registration order (`src/server/app.ts`). A foreign
  origin sees `forbidden-origin` before any session probe, so other local
  pages get no authentication oracle. The origin allowlist holds exactly this
  instance's loopback origins (CLI picks the port first, then configures the
  server) plus the explicit Vite origin in dev — merely being localhost no
  longer passes.
- **Sessions are single-bootstrap and memory-only**
  (`src/server/security/sessions.ts`): one `crypto.randomBytes(32)` bootstrap
  token per process, delivered in the URL fragment (never query strings,
  requests, or logs), printed only with `--no-open`, exchanged exactly once
  for an `HttpOnly; SameSite=Strict; Path=/` cookie and a per-session CSRF
  token. Wrong, expired, and replayed tokens are indistinguishable. Sessions
  slide-expire and die with the process; `GET /api/v1/session` recovers the
  CSRF token after a refresh. The unauthenticated surface is exactly: static
  UI assets, health, session exchange, and the session status probe.
- **Mutations prove page provenance**
  (`src/server/security/mutation-guard.ts`): every non-GET API request except
  the exchange requires the session's `X-Agent-Skill-Hub-CSRF` header —
  length-checked then `timingSafeEqual` — plus an `application/json` content
  type, which HTML forms cannot send. Scans and optional prompt-history
  writes are deliberately not exempt. The UI client attaches the header and a
  `{}` body to bodyless mutations.
- **Approved roots are the one raw-path approval**
  (`src/core/storage/approved-roots.ts`): schema-versioned, atomically
  written, corruption-recovering storage validates absolute/NUL/exists/
  directory/realpath, refuses filesystem roots, the home directory and its
  ancestors, duplicates, and overlapping approvals. Approved roots scan as
  `custom`-scope roots with no platform observers and join the walker's
  symlink boundary, so a platform-root symlink into an approved directory
  resolves only after approval. Removal ends read authorization immediately
  and scan visibility on the next scan.
- **Content reads re-earn authorization per request**
  (`src/server/routes/inventory.ts`): the stored lexical path and the live
  realpath must both sit inside the live boundary set (home + project +
  approved stores, each re-`stat`ed and re-`realpath`ed at request time).
  Snapshot-time approval is never sufficient: symlink swaps (TOCTOU) and
  just-removed boundaries are refused with 403.
- **Logs cannot carry secrets or home paths**
  (`src/server/security/sanitize.ts`): a pino `logMethod` hook masks the
  lexical and real home directory to `~` (either separator, case-insensitive
  on Windows) and redacts token/cookie/authorization/csrf/session/password
  fields in every log call; request serialization redacts the cookie and
  CSRF headers. Unexpected route errors return an opaque `internal-error`
  body while the masked cause goes to the server log.
- **The package ships dist only**: `files` allowlists `dist`, license and
  notice documents; `prepack` rebuilds; `scripts/package-smoke.mjs` fails the
  build if the tarball strays from the allowlist or if a clean temp-project
  `npx agent-skill-hub` cannot serve the gated UI and finish an initial scan
  against a fresh temp home. CI runs verification and the packaged smoke on
  Ubuntu, macOS, and Windows, plus a production dependency audit.
- **Release milestone version**: `0.3.0` — the first publish-ready surface;
  the actual publish follows `docs/RELEASE_CHECKLIST.md` stop conditions.

### Phase 7A & 7B foundation (`feat/phase7-foundation`)

- **Canonical package digest (`src/core/identity/tree-digest.ts`)**: hashes
  raw file bytes and POSIX executable bits across the full package without the
  500-entry listing cap, tracking completeness (`internal-symlink`,
  `special-file`, `changed-during-read`, `max-entries`/`max-bytes`,
  `outside-boundary`). `runScan()` memoizes digests per real path with
  scan-time regenerated-cache exclusions (`__pycache__`, `.pytest_cache`,
  `.mypy_cache`, `.tox`, `.git`, `node_modules`, `.venv`, `venv`, `.DS_Store`)
  and safety caps (64 MiB / 10,000 files). `diff/snapshots.ts` and
  `health/evaluate.ts` prefer verified per-instance digests over the legacy
  fast `manifestHash`, preventing equal-size script edits from hiding or
  masquerading as H005 duplicates.
- **Reverse symlink dependencies (`src/core/identity/dependencies.ts`)**:
  cycle-safe BFS over lexical paths, resolved real paths, raw link targets,
  and nested paths. `prompt-engine/generate.ts` and `planner.ts` include
  indirect dependents and affected platforms, escalate risk on mutating
  actions, follow links on `edit`, and sanitize control characters in
  interpolated metadata. `PromptCenterPage` no longer defaults to selecting
  every instance of a variant.
- **Ownership & permission authority (`src/core/policy/{ownership,permissions}.ts`)**:
  live writability probes in `walk.ts` (including sticky-bit parent checks)
  feed conservative classification (`hub-managed`, `local-unmanaged`,
  `vendor-managed`, `plugin-managed`, `system-builtin`, `unknown`). Shared
  `findDeepestApprovedRoot()` scopes plugin segment checks below approved
  project/extra roots consistently across scan, planner, and preflight.
  `permissions.json` (`0600`) separates read approval over `$HOME` from
  explicit write/export grants (`archive-owned`, `unlink-owned`,
  `restore-owned`, etc.).
- **Platform registry refactoring (`src/core/platform-registry/`)**: 60
  built-in platforms (added `grok`, marked `needsRuntimeVerification: true`),
  granular evidence levels (`directory-present` vs `installation-detected`),
  shared-root-only detection signals, `peerDefs` parity on single-platform
  detail routes, shadowed custom-id preservation (`listCollisions`,
  `listPersistedCustom`), and the declarative/trusted `PlatformAdapter` seam.
- **Hardened storage, boundaries & security (`src/core/storage/{atomic,boundary}.ts`)**:
  `writeFileAtomic` (exclusive tmp + `fsync` + rename + dir sync),
  cross-process `withFileLock` with PID/nonce stale-lock protection,
  persist-before-memory commit queues + cross-process reload/refresh on
  `ApprovedRootStore` and `ProjectsManager`, repointing-safe boundary
  resolution (`resolveLiveApprovedRoot`/`resolveLiveProject`), descriptor
  `(dev, ino)` verification in `safeOpenReadVerified` (used by both HTTP
  reads and `SkillMdCache.read`), cyclic YAML rejection, CSP headers with
  `form-action 'none'`, and inert Markdown preview (images blocked).
- **Phase 7B operations engine (`src/core/operations/`)**: strict
  crash-recoverable journal (`PLANNED → PREFLIGHTED → CONFIRMED →
  JOURNAL_PREPARED → BACKUP_READY → APPLYING → VERIFIED → COMMITTED`, plus
  `FAILED`, `RECOVERY_REQUIRED`, `ROLLED_BACK`, retryable `ROLLBACK_BLOCKED`),
  corruption-suspends-mutations semantics with explicit quarantine, immutable
  `planDigest`-bound `OperationPlan`, live `preflightPlan`, injectable
  `OperationFs` executor (`archive`, `unlink-symlink`,
  `remove-broken-symlink`, `restore`, `rollback`, `recover`), shared
  `OperationService`, `/api/v1/operations/*` routes (including `confirm: true`
  on rollback), `/api/v1/permissions/*` grant routes + Settings **Operation
  grants** UI (cross-process locked `PermissionPolicyStore` with sticky
  corruption notice), and CLI `permissions list|grant|revoke`, `plan`,
  `apply`, `rollback --confirm`, `journal` commands.
- **Phase 8 Managed Catalog (`src/core/catalog/`)**: built-in `node:sqlite`
  (`DatabaseSync`, `engines.node >= 22.13.0`, `backup()` with `VACUUM INTO`
  fallback for 22.13–22.15) behind a thin `CatalogDb` adapter, enforcing
  `journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON`,
  `recursive_triggers = ON`, `0600` POSIX permissions, pre-migration online
  backups, and fail-closed `suspended` state (including missing/zero-byte DB
  when `objects/`/`manifests/`/`backups/` already hold data). Separates
  portable (`skills`, `skill_revisions` with immutability triggers, `sources`)
  from local-only tables (`managed_installations`, `object_refs`,
  `catalog_events`, `catalog_meta`). Content-addressed write-once `ObjectStore`
  (`objects/sha256/`, `manifests/v1/`, `0444`) enforces `win32` path
  portability, case/NFC collision checks, cache exclusions
  (`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.tox`, `.DS_Store`),
  root-only `.hub-managed.json` exclusion, and `.git`/`node_modules`/`.venv`
  rejection. `CatalogService` coordinates `Observe → Import → Manage`, drift
  detection (`current`/`drifted`/`missing`/`unverified`/`replaced`),
  DB-authoritative ownership (`listManagedRealPaths()` loaded once per scan),
  read-only `fsck` (incl. `PRAGMA foreign_key_check`), copy-only
  `deploy-managed`/`update-managed` operations with fixed global lock ordering
  (`operations.lock` → `catalog.lock`) and cross-volume preflight refusal,
  `/api/v1/catalog/*` routes, CLI `catalog` subcommands (dynamic imports keep
  `stderr` free of `ExperimentalWarning`), and `#/library` Web UI.
- **Phase 8.1 hardening**: schema v2 (`last_marker_status` with read-only v1
  backwards compatibility) deduplicates `fake_marker_detected` events and
  distinguishes stale digests (`marker-digest-stale`) from fake markers;
  `CATALOG_RUNTIME_DIR_NAMES` (`.venv`, `venv`, `node_modules`) stay rejected
  on Import but excluded from drift/update/rollback checks with
  `runtimeDirsPresent` warnings and `update-managed` archive notices;
  shared `verifyDirectoryMatchesManifest` handles cross-OS `win32`
  executable-bit parity across extract, drift, preflight, execute, and
  rollback; `recover` requires `confirm: true` / `--confirm`; `forget` and
  `accept-current` enforce `operations.lock → catalog.lock` and refuse
  unfinished journal operations (`operation-pending`); `InstancePage` supports
  importing into an existing active skill (`skillId`).

## Testing

- `tests/unit/` — registry data, path expansion, root status, scan-plan
  merging, SKILL.md parser, walker behaviors (depth, exclusions, cycles,
  broken/external links, unreadable dirs), identity assembly, parse/hash
  cache, config store + projects manager, snapshot store, H001–H015 rules,
  complete snapshot diff categories, automatic-rescan debounce behavior,
  PromptAction validation, deterministic prompt templates/risk, and bounded
  metadata-only prompt history.
- `tests/integration/` — Fastify API via `inject()` on throwaway homes
  (platform CRUD, scans, inventory, projects, restart persistence,
  skill-md boundary enforcement, history/diff endpoints, move inference,
  broken-link problem introduction/resolution, prompt preview/template/history
  endpoints and ID-scope rejection), full-fixture `runScan()` runs asserting
  the Phase 2 exit criteria, and a generated 1,000-skill library.
- `fixtures/` — committed content fixtures (plan §16); symlink-based and
  large fixtures are generated at test time by
  `tests/helpers/skill-fixtures.ts` (committed symlinks would break
  Windows checkouts).

Tests always run against temp home directories, never the real `$HOME`
(plan §23.3). `AGENT_SKILL_HUB_HOME` overrides the home directory for manual
testing.

`tests/web/` additionally covers Phase 3 route indexes and deep links,
combined inventory filters, content-hash joins, 1,000-row sorting and
virtualization, inert raw HTML in Markdown, frontmatter/body separation, and
download-link dispatch. Phase 4 coverage adds Problems routing/filters and the
Changes history selectors, category/search model, virtualized comparison table,
and current-instance links. Phase 5 coverage adds Prompt Center routing,
selection, Edit requirements, impact preview, and browser clipboard dispatch.
