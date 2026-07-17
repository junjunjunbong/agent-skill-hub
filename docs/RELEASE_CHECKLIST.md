# Release checklist (v0.3.0 and later)

Work through this in order on the release commit. Every box must be checked
before `npm publish` or a GitHub Release.

## 1. Local verification (release commit, clean tree)

- [ ] `pnpm install --frozen-lockfile`
- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `pnpm build`
- [ ] `pnpm verify:registry`
- [ ] `pnpm audit --prod --audit-level high` — zero findings, or a written
      review conclusion recorded in `docs/VERIFICATION.md`
- [ ] `pnpm smoke:package` — tarball allowlist + clean `npx` smoke passes

## 2. CI (same commit, pushed)

- [ ] `verify` matrix green on **ubuntu-latest, macos-latest, windows-latest**
- [ ] `package` matrix green on all three OSes
- [ ] `audit` job green

## 3. Documentation

- [ ] README first-run steps re-executed verbatim against an empty temp home
      (`AGENT_SKILL_HUB_HOME=$(mktemp -d) npx agent-skill-hub --no-open`)
- [ ] `CHANGELOG.md` entry for the version, dated
- [ ] `docs/VERIFICATION.md` records the exit-criteria run for this release
- [ ] `package.json` version is final (no `-dev.N` suffix)

## 4. Stop conditions — publishing is blocked if ANY is true

- [ ] Inventory, paths, or prompt history readable without a session
- [ ] A mutation succeeds from a foreign Origin or without the CSRF token
- [ ] Any content read outside approved roots, or a reproducible symlink-swap
      bypass
- [ ] Unreviewed high/critical production dependency advisory
- [ ] Default scan or packaged CLI smoke failing on any of the three OSes
- [ ] Tarball contains local state, fixtures, HANDOFF, cache, or snapshots
- [ ] README first-run steps not reproducible in a clean environment

## 5. Publish (deliberate, manual)

- [ ] `git tag v<version>` on the verified commit; push the tag
- [ ] `npm publish` from that exact commit (`prepack` rebuilds `dist/`)
- [ ] GitHub Release pointing at the same tag, with the changelog section
- [ ] Post-publish re-verification:
      `npx agent-skill-hub@<version> --version` prints the version, and a
      first scan against a temp home succeeds
- [ ] Record the published tarball's `integrity`/`shasum` (from
      `npm view agent-skill-hub@<version> dist`) in `docs/VERIFICATION.md`
