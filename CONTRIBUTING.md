# Contributing

Thanks for your interest in Agent Skill Hub. This is a security-sensitive
local tool; the bar for merging is "provably safe and tested", not "works on
my machine".

## Environment

- Node.js ≥ 22, pnpm ≥ 10 (`corepack enable` is the easiest way).
- `pnpm install`, then `pnpm dev` for the API (127.0.0.1:4317) + Vite UI
  (127.0.0.1:5173). The dev API prints a one-time session link on every
  restart — open that link, not the bare origin.
- If port 4317 is taken, set `AGENT_SKILL_HUB_API_PORT=<free port>`.

## Quality gates (all must pass)

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:registry
pnpm audit --prod --audit-level high
pnpm smoke:package        # packs the tarball and runs a clean npx smoke
```

CI runs the same gates on Ubuntu, macOS, and Windows. Keep OS-specific test
cases behind `it.skipIf(...)` guards with the platform check, like the
existing POSIX symlink and Windows junction specs.

## Test and fixture safety rules

- **Never touch the real user home.** Tests must create a temp home via
  `tests/helpers/tmp-home.ts` (`makeTmpHome()`), or use
  `AGENT_SKILL_HUB_HOME` / `--home` for manual runs. The packaged smoke
  (`scripts/package-smoke.mjs`) also runs against a fresh temp home.
- Fixtures are committed under `fixtures/` and installed into temp homes with
  `tests/helpers/skill-fixtures.ts`. Directories "outside the home" in tests
  are tracked temp siblings — never real paths like `/etc` as read targets
  (pointing a symlink at `/etc/hosts` to assert a 403 refusal is fine; the
  test asserts the content is *not* served).
- Server tests authenticate with `tests/helpers/session.ts` (`authedInject`).
  Do not add bypasses to production code to make testing easier — the
  security path is the tested path.
- Any test that mutates global state (env vars, `window.location`) must
  restore it in `afterEach`.

## Security-change checklist

Touching anything under `src/server/security/`, the boundary logic in
`src/server/routes/inventory.ts`, `src/core/storage/approved-roots.ts`, the
scanner walk boundaries, or the CLI/session startup flow? Then:

1. State the invariant you are preserving (or changing) in the PR
   description, e.g. "no content read outside live-approved boundaries",
   "bootstrap token is single-use", "non-GET requires session + CSRF".
2. Add or update a test that fails without your change — security specs live
   in `tests/integration/server-session.spec.ts`, `server-csrf.spec.ts`,
   `server-approved-roots.spec.ts`, `server-security.spec.ts`,
   `server-logging.spec.ts`.
3. Confirm the negative paths: 401 without a session, 403 for foreign
   origins/CSRF, 403 for boundary escapes, and no secret or home path in
   logs (see the sentinel assertions in `server-logging.spec.ts`).
4. Do not widen the unauthenticated surface (health, static assets, session
   exchange) or add raw-path read endpoints. Approving a root/project is the
   only raw-path input, and it stays behind session + CSRF.
5. Run the full gate list above, including `pnpm smoke:package`.

## Commit / PR conventions

- Conventional-commit style subjects (`feat:`, `fix:`, `docs:`, `test:`,
  `ci:`, `chore:`) as in the existing history.
- Keep refactors, features, and unrelated formatting in separate commits.
  Repo-wide reformatting must never ride along with a feature change.
- `HANDOFF.md` is a local, git-ignored session file — never commit it.
- Update `docs/ARCHITECTURE.md` for design changes and record exit-criteria
  runs in `docs/VERIFICATION.md` when closing a phase.

## Release

Releases follow [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md).
Publishing is blocked by the stop conditions listed there (any
unauthenticated read, CSRF bypass, boundary escape, unreviewed high/critical
production advisory, failing OS matrix, or tarball contamination).
