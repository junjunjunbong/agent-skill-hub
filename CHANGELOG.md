# Changelog

## 0.3.0 — 2026-07-17

First publishable release: the read-only skill inventory with Phase 6
security hardening.

### Security (Phase 6)

- Localhost session boundary: single-use bootstrap token delivered in the URL
  fragment, exchanged once for an `HttpOnly; SameSite=Strict` in-memory
  session cookie; every API surface except health, static assets, and the
  exchange itself requires the session. Sessions die with the process.
- Exact-origin allowlist: only this instance's own origins are accepted from
  browsers — other localhost ports are rejected (previously any localhost
  origin passed). CORS remains disabled.
- CSRF defense: all state-changing requests require the per-session
  `X-Agent-Skill-Hub-CSRF` header (constant-time compare) and a JSON content
  type; scans and prompt-history writes included.
- Approved extra roots: `approved-roots.json` + `/api/v1/approved-roots`
  (session+CSRF-gated) let you deliberately approve directories outside home
  and projects — with breadth limits (no filesystem roots, no home ancestors,
  no overlaps). Symlinks from platform roots into an approved directory
  resolve only after approval.
- Hardened read boundary: every SKILL.md read re-validates the stored lexical
  path and the live realpath against the live boundary stores, refusing
  symlink swaps (TOCTOU) and just-removed boundaries immediately.
- Log masking: home directory masked to `~`, token/cookie/session/CSRF fields
  redacted, and unexpected errors return an opaque `internal-error` body.
- Dependency audit: `pnpm audit --prod --audit-level high` gate in CI (zero
  findings at release).

### Packaging & CI

- Public npm package contract: `files` allowlist (dist + license/notice docs
  only), `prepack` build, repository/homepage/bugs metadata, `bin` entry for
  `npx agent-skill-hub`.
- 3-OS CI matrix (Ubuntu/macOS/Windows): install, lint, typecheck, tests,
  build, registry check, temp-home scan smoke, plus a packaged-tarball job
  running `scripts/package-smoke.mjs` (tarball allowlist, clean install,
  `npx --version`, gated server start, initial scan).

### Fixed

- Prompt Center no longer enters an unbounded re-render loop while queries
  are loading (this was also the intermittent test-worker OOM).

### Product scope up to 0.3.0 (Phases 0–5)

- 59-platform registry, custom platforms, shared-root deduplication by real
  path, scan engine with symlink-safe walking, snapshot store with bounded
  history, H001–H015 health rules, snapshot diff/changes, full inventory UI,
  and the deterministic read-only Prompt Center with metadata-only optional
  history.
