# Agent Skill Hub

A **localhost-only** web app for browsing every Agent Skill installed on your
machine and in your projects — per platform, per path, per instance — and for
generating safe, agent-ready prompts to edit or clean them up.

> Status: **Phase 0 (scaffold) and Phase 1 (platform registry) are implemented.**
> Scanning, skill inventory, health checks, and the Prompt Center arrive in
> later phases. See
> [AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md](AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md)
> for the full plan and [docs/VERIFICATION.md](docs/VERIFICATION.md) for
> recorded exit-criteria runs.

## What works today

- **59 built-in platforms** (Claude Code, Codex CLI, Cursor, Gemini CLI, …)
  registered in a single schema-validated data file with per-OS,
  $HOME-rooted candidate paths.
- **Candidate path status** per platform: `missing`, `exists-empty`,
  `exists-with-skills`, `permission-denied`, `external-symlink`,
  `user-disabled`. A missing directory is a status, never an error.
- **Shared-root deduplication**: directories read by several platforms (e.g.
  `$HOME/.agents/skills`, shared by 8 platforms) are merged by real path into
  one scan root with many platform observations — including through symlinks.
- **Custom platforms**: add/update/delete via API or UI, persisted to
  `$HOME/.agent-skill-hub/platforms.custom.json` (atomic writes, corrupted
  files are backed up and recovered).
- **Web UI**: Dashboard (registry stats, shared-root table) and Platforms
  (search, filters, per-root status badges, custom platform form).

## Requirements

- Node.js ≥ 22
- pnpm ≥ 10

## Development

```bash
pnpm install
pnpm dev        # Fastify API on 127.0.0.1:4317 + Vite UI on 127.0.0.1:5173
```

Open <http://127.0.0.1:5173>. The Vite dev server proxies `/api` to the local
API, so the browser only ever talks to one local origin.

If port 4317 is taken (it is also the default OTLP gRPC port), set
`AGENT_SKILL_HUB_API_PORT=<free port>` — both the dev API and the Vite proxy
follow it. Production mode picks the next free port automatically.

## Production mode

```bash
pnpm build      # builds dist/web (UI) and dist/node (server + CLI)
pnpm start      # serves UI + API on http://127.0.0.1:4317 (next free port on conflict)
```

CLI options: `--port <n>`, `--no-open`, `--home <dir>` (testing/demos).

## Quality gates

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:registry   # standalone builtin-registry sanity check
```

## Security model (Phase 0/1 scope)

- Binds to `127.0.0.1` **only**; binding to other interfaces is not supported.
- Host-header allowlist (DNS-rebinding guard) and local-Origin check on every
  request; CORS is disabled by design.
- Only `$HOME`-rooted path templates can enter the registry; symlinks that
  resolve outside the home directory are reported as `external-symlink` and
  their contents are **not** read.
- No file-write APIs, no shell execution, no telemetry, and no external
  network requests at runtime.

Session tokens and CSRF hardening land in Phase 6 per the plan.

## API (v1, Phase 1 surface)

| Method | Path                                   | Purpose                                 |
| ------ | -------------------------------------- | --------------------------------------- |
| GET    | `/api/v1/health`                       | liveness                                |
| GET    | `/api/v1/platforms`                    | all platforms + deduplicated scan roots |
| GET    | `/api/v1/platforms/:platformId`        | one platform                            |
| POST   | `/api/v1/custom-platforms`             | add a custom platform                   |
| PATCH  | `/api/v1/custom-platforms/:platformId` | update a custom platform                |
| DELETE | `/api/v1/custom-platforms/:platformId` | remove a custom platform                |

## License

[Apache-2.0](LICENSE). Registry data is derived from
[skills-manage](https://github.com/iamzhihuix/skills-manage) — see
[NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
