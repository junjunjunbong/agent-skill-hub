# Security Policy

## Supported versions

| Version | Supported          |
| ------- | ------------------ |
| 0.3.x   | ✅ current release |
| < 0.3   | ❌ pre-release development versions |

## Reporting a vulnerability

Please report suspected vulnerabilities privately via
[GitHub Security Advisories](https://github.com/junjunjunbong/agent-skill-hub/security/advisories/new)
("Report a vulnerability"). Do not open a public issue for security reports.
You can expect an acknowledgement within a week. Please include reproduction
steps and the OS / Node.js version.

## Threat model

Agent Skill Hub is a **localhost-only, offline-first** inventory and
local-management tool. It assumes the machine's local user is trusted; it
defends the boundary between this app and *other* software running on the same
machine or in the same browser, and gates every local mutation behind explicit
permission grants and crash-recoverable journaling.

### What the app defends against

- **Other local pages and processes.** The server binds to `127.0.0.1` only.
  Requests must carry a loopback Host header (DNS-rebinding guard) and, when a
  browser sends an Origin, it must exactly match this instance's configured
  origins — merely being another localhost port is not enough. All API
  surfaces except health, static assets, and the bootstrap exchange require a
  session that only the opened browser tab can obtain: a single-use bootstrap
  token handed over in the URL fragment (never in query strings, requests, or
  logs) and exchanged for an `HttpOnly; SameSite=Strict` cookie that lives in
  server memory and dies with the process.
- **Cross-site request forgery.** Every state-changing request (including
  scans and optional prompt-history writes) must carry the per-session
  `X-Agent-Skill-Hub-CSRF` header — compared with a constant-time check — and
  a JSON content type, which HTML forms cannot produce. CORS is disabled; no
  `Access-Control-Allow-Origin` header is ever sent.
- **Filesystem boundary escapes.** Content is only read inside the home
  directory, approved project roots, and explicitly approved extra roots.
  Approving a root is the only act that accepts a raw path, and it rejects
  filesystem roots, the home directory and its ancestors, and overlapping
  approvals. Every content read re-validates the stored lexical path **and**
  the live realpath against the live boundary stores, so a symlink swapped
  after a scan (TOCTOU) or a just-removed boundary is refused with 403.
  Scan-time symlinks whose targets escape every boundary are reported but
  never read. Content APIs accept server-issued IDs only — no raw-path
  file-read endpoint exists.
- **Secret and path leakage in logs.** Log output masks the home directory to
  `~` and redacts token/cookie/authorization/CSRF/session fields. Unexpected
  errors return an opaque `internal-error` body; stacks and full paths stay in
  the local server log.

### What the app does not defend against

- A hostile local OS user with your privileges (they can read
  `$HOME/.agent-skill-hub` directly, like any of your files).
- Malicious content **inside** skill files themselves. The hub renders
  SKILL.md as sanitized markdown and never executes skill code, but the
  prompts you copy into a coding agent operate on those files — review
  high-risk prompts before running them.
- Physical access, kernel/OS compromise, or a compromised browser profile.

### Guarantees worth knowing

- **Explicit mutation authorization (Phase 7 & 8).** Read approval over `$HOME`
  never authorizes writes or exports. Direct operations (`archive`,
  `unlink-symlink`, `remove-broken-symlink`, `restore`, `deploy-managed`,
  `update-managed`) require: explicit grants in
  `$HOME/.agent-skill-hub/permissions.json` (`0600`), non-protected ownership
  (plugin/vendor/system sources remain protected), an immutable `planDigest`
  match with explicit confirmation, live preflight verification (`lstat`,
  `readlink`, `treeDigest`, cross-volume `st_dev` check, live repointing-aware
  boundaries), cross-process locking (`operations.lock` → `catalog.lock`), and
  pre-mutation durable journaling. Corrupted journal files suspend mutations
  until explicitly quarantined — they are never auto-reset like caches.
- **Managed Catalog integrity (Phase 8).** `catalog.db` (`node:sqlite`, `0600`,
  `WAL`, `synchronous = FULL`, `foreign_keys = ON`, `recursive_triggers = ON`)
  enforces immutable `skill_revisions` via SQLite triggers, separates portable
  tables (`skills`, `skill_revisions`, `sources`) from local-only state
  (`managed_installations`, `object_refs`, `catalog_events`, `catalog_meta`),
  and stores deduplicated blobs/manifests write-once (`0444`). A missing,
  zero-byte, corrupt, or unknown-schema DB with existing catalog artifacts
  fails closed (`suspended`) and refuses all writes and ambiguous ownership
  lookups. `managed_installations` in SQLite is the sole authority for
  `hub-managed` ownership; `.hub-managed.json` is auxiliary only (verified
  with constant-time `markerNonce` comparison and excluded only at package
  root). Deployment is strictly **copy-only** — writable symlinks into
  `objects/` are never created, and `update-managed` refuses drifted, missing,
  unverified, or replaced installations.
- **Recovery & drift-exit safety (Phase 8.1).** `journal --recover` /
  `POST /api/v1/operations/recover` require explicit confirmation (`--confirm`
  / `confirm: true`). `forget` (DB-only, never deletes disk files) and
  `accept-current` acquire `operations.lock → catalog.lock` and refuse
  (`409 operation-pending`) while any unfinished journal record targets that
  installation or overlapping path; rolling back a committed `deploy-managed`
  after `forget` blocks rather than archiving an untracked directory. Runtime
  directories (`.venv`, `venv`, `node_modules`) remain rejected on Import, are
  excluded from drift/update/rollback content comparisons, and are surfaced as
  explicit diagnostics; `.git` remains rejected on Import and visible to drift.
  Untrusted names, paths, fsck messages, and server errors are escaped against
  control/bidi characters in the Library UI.
- **No external resource loading in Markdown.** `MarkdownView` disables raw
  HTML, blocks all embedded images (including `http`/`https`/`data:`), and
  restricts link schemes. Fastify adds CSP including `form-action 'none'`.
- **No telemetry, no crash upload, no external network calls at runtime.**
- **No arbitrary command-execution interface.** OS browser launching uses
  platform openers (`open` / `xdg-open` / `cmd /c start` on Windows) only
  for the generated loopback session URL.
- All app state stays under `$HOME/.agent-skill-hub/`; state files are
  written atomically and corrupted files are backed up, never silently
  overwritten.
- Sessions cannot be persisted or resumed: restarting the process invalidates
  every session and issues a fresh single-use bootstrap link.

## Release verification

Before any release: `pnpm lint && pnpm typecheck && pnpm test && pnpm build
&& pnpm verify:registry && pnpm audit --prod --audit-level high &&
pnpm smoke:package`, plus the 3-OS CI matrix. The release checklist in
[docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md) lists the stop
conditions that block publishing.
