# Agent Skill Hub

A **localhost-only** web app for browsing every Agent Skill installed on your
machine and in your projects — per platform, per path, per instance — and for
generating safe, agent-ready prompts to edit or clean them up.

> Status: **Phases 0–5 are implemented (`0.3.0-dev.0`).** Inventory,
> diagnostics, snapshot changes, and the read-only Prompt Center are available.
> See
> [AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md](AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md)
> for the full plan and [docs/VERIFICATION.md](docs/VERIFICATION.md) for
> recorded exit-criteria runs.

The next milestone is documented in
[Phase 6 Security & Release Plan](docs/PHASE6_SECURITY_RELEASE_PLAN.md); its
implementation has not started.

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
  plus All Skills, All Instances, Projects, Problems, Changes, details, search,
  combined filters, virtualized lists, and JSON/CSV export.
- **Diagnostics**: H001–H015 health rules, bounded snapshot history, conservative
  move inference, complete diff categories, Rescan progress, and optional
  `start --watch` automatic rescans.
- **Prompt Center**: deterministic Generic/Codex/Claude Code prompts for
  Inspect, Edit, Disable, Unlink, Archive, Delete, and Repair link. Impact and
  risk are calculated from current snapshot paths, links, roots, and platform
  observations; Delete is always archive-first.
- **Private prompt history**: optional bounded metadata only. Prompt bodies and
  user instructions are never persisted.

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

CLI options: `--port <n>`, `--no-open`, `--watch`, `--home <dir>`
(testing/demos).

## Quality gates

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:registry   # standalone builtin-registry sanity check
```

## Security model (Phase 0–5 scope)

- Binds to `127.0.0.1` **only**; binding to other interfaces is not supported.
- Host-header allowlist (DNS-rebinding guard) and local-Origin check on every
  request; CORS is disabled by design.
- Only `$HOME`-rooted path templates can enter the registry; symlinks that
  resolve outside the home directory are reported as `external-symlink` and
  their contents are **not** read.
- No skill file-write APIs, no shell execution, no telemetry, and no external
  network requests at runtime. The app writes only its own config, snapshots,
  cache, and optional prompt metadata under `$HOME/.agent-skill-hub`.
- Prompt APIs accept current-snapshot IDs, never raw filesystem paths. Generated
  text includes exact impact, preflight, recovery, and post-action verification.

Session tokens and CSRF hardening land in Phase 6 per the plan.

## API (v1, main surfaces)

| Method | Path                                   | Purpose                                 |
| ------ | -------------------------------------- | --------------------------------------- |
| GET    | `/api/v1/health`                       | liveness                                |
| GET    | `/api/v1/platforms`                    | all platforms + deduplicated scan roots |
| GET    | `/api/v1/platforms/:platformId`        | one platform                            |
| POST   | `/api/v1/custom-platforms`             | add a custom platform                   |
| PATCH  | `/api/v1/custom-platforms/:platformId` | update a custom platform                |
| DELETE | `/api/v1/custom-platforms/:platformId` | remove a custom platform                |
| POST   | `/api/v1/scans`                        | run and persist a scan                  |
| GET    | `/api/v1/skill-variants`               | list logical content variants           |
| GET    | `/api/v1/instances`                    | list filesystem instances               |
| GET    | `/api/v1/problems`                     | H001–H015 and operational findings      |
| GET    | `/api/v1/changes`                      | latest or selected snapshot diff        |
| GET    | `/api/v1/prompt-templates`             | list deterministic action templates     |
| POST   | `/api/v1/prompts/preview`              | calculate impact and generate a prompt  |
| GET    | `/api/v1/prompts/history`              | optional prompt metadata history        |

## License

[Apache-2.0](LICENSE). Registry data is derived from
[skills-manage](https://github.com/iamzhihuix/skills-manage) — see
[NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
