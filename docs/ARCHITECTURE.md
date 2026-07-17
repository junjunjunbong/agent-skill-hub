# Architecture (Phase 0–1)

## Layout

```text
src/
├── cli/        agent-skill-hub CLI (start command, port fallback, browser open)
├── server/     Fastify app: routes, localhost-only guard, static UI serving
├── core/
│   ├── platform-registry/  builtin data file, loader, CRUD registry,
│   │                       root-path status evaluation, real-path merging
│   ├── storage/            app context ($HOME/.agent-skill-hub) + custom
│   │                       platform store (atomic JSON writes)
│   └── packaging/          package-root discovery for dist assets
├── shared/     Zod schemas + API contracts used by server AND web
└── web/        React UI (Vite, Tailwind, TanStack Query)
```

## Key decisions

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
  directory with the full list of observing platforms. This is the Phase 2
  scanner's input, and it guarantees a shared directory is never scanned once
  per platform.
- **Two-process dev, one-process prod** (plan §12.2): dev runs Vite (5173) +
  Fastify (4317) with a `/api` proxy; production Fastify serves `dist/web`
  and the API from one port. Both bind `127.0.0.1` only.
- **Custom platforms persist as JSON** under `$HOME/.agent-skill-hub/`
  with schema-versioned payloads, atomic tmp+rename writes, and
  backup-then-recover handling for corrupted files (plan §15, §19).
- **Read-only by design**: no file-write APIs beyond the app's own config
  file, no shell execution, no raw-path query parameters (plan §13, §14).

## Testing

- `tests/unit/` — registry data, path expansion (darwin/linux/win32 fixtures
  in `fixtures/path-cases/`), root status evaluation, scan-plan merging,
  custom platform store.
- `tests/integration/` — Fastify API via `inject()` on throwaway home
  directories: CRUD, restart persistence, error mapping, localhost guard.
- `tests/web/` — jsdom smoke tests for Dashboard/Platforms rendering and
  error surfacing.

Tests always run against temp home directories, never the real `$HOME`
(plan §23.3). `AGENT_SKILL_HUB_HOME` overrides the home directory for manual
testing.
