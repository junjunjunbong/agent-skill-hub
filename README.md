<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.svg" />
  <img alt="Agent Skill Hub" src="docs/assets/banner-light.svg" width="100%" />
</picture>

<br />

**One localhost hub to discover, verify, diagnose, and safely manage every `SKILL.md` across 60 AI agent platforms.**

<br />

[![npm](https://img.shields.io/npm/v/agent-skill-hub?style=flat-square&color=4f46e5)](https://www.npmjs.com/package/agent-skill-hub)
[![CI](https://img.shields.io/github/actions/workflow/status/junjunjunbong/agent-skill-hub/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/junjunjunbong/agent-skill-hub/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/agent-skill-hub?style=flat-square&color=10b981)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.13-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![pnpm](https://img.shields.io/badge/pnpm-%E2%89%A510-f69220?style=flat-square&logo=pnpm&logoColor=white)](package.json)
[![Platforms](https://img.shields.io/badge/platforms-60%20built--in-6366f1?style=flat-square)](#supported-platforms-60-built-in)

<br />

[Why](#why-agent-skill-hub) ·
[Screenshots](#screenshots) ·
[Quick Start](#quick-start) ·
[Architecture](#architecture-flow) ·
[Platforms](#supported-platforms-60-built-in) ·
[CLI](#cli-cheat-sheet) ·
[Security](#security-model) ·
[Docs](#documentation)

</div>

---

## Why Agent Skill Hub?

Agent Skills (`SKILL.md` directories) scatter quickly across **Claude Code**, **Codex CLI**, **Grok Build**, **Hermes**, **Cursor**, **Gemini CLI**, shared `~/.agents/skills` roots, project folders, and symlinks connecting them all. Cleaning up the wrong copy silently breaks another tool.

**Agent Skill Hub** stays **localhost-only, offline-first, and read-only by default** — turning that tangled filesystem graph into an auditable inventory with byte-accurate digests, reverse symlink impact analysis, fail-closed permissions, and crash-recoverable local operations.

> [!NOTE]
> **Release status:** `v0.3.0` is published on npm. `main` includes **Phase 7A/7B** ([PR #1](https://github.com/junjunjunbong/agent-skill-hub/pull/1)) and **Phase 8** ([PR #2](https://github.com/junjunjunbong/agent-skill-hub/pull/2): `node:sqlite` Managed Catalog, immutable revisions, copy-only deploy/update, Library UI, 0 known prod audit advisories). On `feat/phase8-1-hardening`, **Phase 8.1** adds `forget` / `accept-current-content`, runtime-directory drift separation (`.venv`/`venv`/`node_modules`), `recover --confirm`, schema v2 `last_marker_status` deduplication, cross-OS Windows executable-bit verification, and an `InstancePage` target-skill revision picker.

### Key Features

| Pillar | What you get |
| --- | --- |
| **Read-only by default** | Scans and diagnoses your machine without modifying a single skill file; Prompt Center generates deterministic prompts for coding agents when you prefer hands-off edits. |
| **Fail-closed permissions** | Reading `$HOME` never grants write or export rights. Direct operations require explicit per-directory grants in `permissions.json` (`0600`), exact `planDigest` matching, and `--confirm` / `confirm: true`. |
| **Canonical `treeDigest`** | Full SHA-256 package content hashing over raw bytes and executable bits (no 500-file blind spot, `O_NOFOLLOW`, torn-read checks). Catches equal-size, same-mtime script edits that metadata hashes miss. |
| **Reverse symlink impact** | Cycle-safe BFS traces aliases, nested targets, and transitive symlink chains — archiving a shared `~/.agents/skills` directory explicitly surfaces every dependent symlink and platform (e.g. `claude-code`). |
| **Journal & rollback** | Every direct change writes `JOURNAL_PREPARED` *before* the first filesystem mutation, verifies post-state, blocks cross-volume `EXDEV` moves, supports retryable rollback, and suspends mutations on journal corruption. |
| **60 built-in platforms** | Schema-validated registry with shared-root deduplication, evidence-level detection (`directory-present` vs `installation-detected`), custom platforms, and collision preservation (`listCollisions`). |
| **Managed Catalog & Library** | Explicitly adopt skills (`Observe → Import → Manage`) into a local SQLite catalog (`node:sqlite`, zero native addons) with immutable `skill_revisions`, deduplicated `objects/sha256` blobs, copy-only deployment, drift detection, and `catalog fsck`. |
| **Hardened localhost security** | `127.0.0.1`-only bind, exact-origin allowlist, one-time fragment bootstrap → `HttpOnly; SameSite=Strict` in-memory cookie, CSRF header, live `(dev, ino)` boundary checks, CSP (`form-action 'none'`), and inert Markdown preview. |

---

## Screenshots

Captured directly from a clean production build against an isolated demo home (`/tmp/skill-hub-demo`) at **1280px+ / 2× DPR** — no real home paths included.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/dashboard.png" alt="Agent Skill Hub Dashboard" width="100%" />
      <p align="center"><sub><b>Dashboard</b> — 60 built-in platforms, live scan timing, and deduplicated shared roots observed by 9 platforms.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/skills.png" alt="All Skills Inventory" width="100%" />
      <p align="center"><sub><b>All Skills</b> — virtualized inventory surfacing verified duplicates (<code>H005</code>), equal-size script conflicts (<code>H006</code>), broken links (<code>H001</code>), and invalid frontmatter (<code>H003</code>).</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/prompt-center.png" alt="Prompt Center Reverse Symlink Impact" width="100%" />
      <p align="center"><sub><b>Prompt Center</b> — archiving <code>paper-review</code> surfaces the reverse symlink in <code>.claude/skills</code>, flags <code>claude-code</code>, and escalates to <b>HIGH RISK</b>.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/settings-grants.png" alt="Settings Operation Grants" width="100%" />
      <p align="center"><sub><b>Settings → Operation grants</b> — explicit per-directory grants (all unchecked by default), confirmation gate, live status, and one-click revoke.</sub></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top" align="center">
      <img src="docs/assets/library.png" alt="Managed Catalog Library" width="82%" />
      <p align="center"><sub><b>Library (Phase 8)</b> — SQLite-backed Managed Catalog showing immutable SHA-256 revisions, risk flags (<code>scripts</code>, <code>hooks</code>, <code>mcp</code>), lifecycle states (<code>active</code> / <code>retired</code>), and live drift checks (<code>current</code> vs <code>drifted</code>).</sub></p>
    </td>
  </tr>
</table>

---

## Quick Start

Requires **Node.js ≥ 22.13** (for built-in `node:sqlite`).

```bash
# Run without global install (opens browser with a one-time session link)
npx agent-skill-hub
```

```bash
# Or install globally
npm install -g agent-skill-hub
agent-skill-hub
```

```bash
# Headless / SSH — print the one-time session link instead of launching a browser
agent-skill-hub start --no-open --watch

# One-shot CLI scan without starting the web server
agent-skill-hub scan
```

> [!TIP]
> The server always binds to `127.0.0.1` (default port `4317`, falling back to the next free port). Your session token travels in the URL fragment (`#bootstrap=…`), is exchanged once for an `HttpOnly` memory-only cookie, and is immediately scrubbed from the address bar.

---

## Architecture Flow

Direct local operations are separated into **Observed state** (`ScanSnapshot`), **Authorized scope** (`permissions.json` + live boundaries), and **Crash-recoverable execution** (`OperationJournal`).

```mermaid
flowchart LR
  Scan["1. Scan\n(walk · treeDigest · H001–H015)"]
  Plan["2. Plan\n(reverse deps · ownership · planDigest)"]
  Grants["permissions.json\n(0600, per-directory)"]
  Preflight["3. Preflight\n(live lstat · readlink · digest · boundaries)"]
  Journal["4. Journal\n(JOURNAL_PREPARED pre-mutation)"]
  Exec["5. Execute & Verify\n(archive · unlink · remove-broken · restore)"]
  Done["COMMITTED"]
  Recover["Rollback / Recovery\n(ROLLED_BACK · ROLLBACK_BLOCKED · RECOVERY_REQUIRED)"]

  Scan --> Plan
  Grants -. "fail-closed check" .-> Plan
  Plan -- "confirm + planDigest" --> Preflight
  Preflight --> Journal
  Journal --> Exec
  Exec --> Done
  Exec -. "failure / crash" .-> Recover
  Done -. "rollback --confirm" .-> Recover
```

- **Cross-process safety:** `withFileLock` + `fsync` + exclusive temp-file rename across `approved-roots.json`, `config.json`, `permissions.json`, and `journal/records/`.
- **No silent corruption reset:** unlike caches (`skill-md.json`), a corrupted journal record suspends mutations until explicitly quarantined (`journal --quarantine <file> --confirm`).

---

## Supported Platforms (60 Built-in)

Highlighted platforms: **Claude Code** · **Codex CLI** · **Grok Build** · **Hermes** · **Cursor** · **Gemini CLI** · **Antigravity** · **Kiro CLI** · **GitHub Copilot** · **Warp** · **Aider** · **Windsurf**

9 platforms share `$HOME/.agents/skills` (**Central Skills**), merged into a single scan root with per-platform observations. Add your own custom platforms declaratively in the UI or via `/api/v1/custom-platforms`; built-in ID collisions preserve your custom definition instead of overwriting it.

<details>
<summary><b>View all 60 built-in platforms (54 coding · 6 lobster)</b></summary>

<br />

| Platform | ID | Category | Global root candidates | Project patterns | Shared `.agents` |
| --- | --- | --- | --- | --- | :---: |
| Claude Code | `claude-code` | coding | `$HOME/.claude/skills` | `.claude/skills` |  |
| Codex CLI | `codex` | coding | `$HOME/.agents/skills`, `$HOME/.codex/skills` | `.agents/skills`, `.codex/skills` | ✓ |
| Cursor | `cursor` | coding | `$HOME/.cursor/skills` | `.cursor/skills` |  |
| Antigravity | `antigravity` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| Cline | `cline` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| Deep Agents | `deep-agents` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| Dexto | `dexto` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| Firebender | `firebender` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| Gemini CLI | `gemini-cli` | coding | `$HOME/.gemini/skills` | `.gemini/skills` |  |
| Kimi Code CLI | `kimi-code-cli` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| AiderDesk | `aider-desk` | coding | `$HOME/.aider-desk/skills` | `.aider-desk/skills` |  |
| Trae | `trae` | coding | `$HOME/.trae/skills` | `.trae/skills` |  |
| Factory Droid | `factory-droid` | coding | `$HOME/.factory/skills` | `.factory/skills` |  |
| Junie | `junie` | coding | `$HOME/.junie/skills` | `.junie/skills` |  |
| Qwen Code | `qwen` | coding | `$HOME/.qwen/skills` | `.qwen/skills` |  |
| Trae CN | `trae-cn` | coding | `$HOME/.trae-cn/skills` | `.trae/skills`, `.trae-cn/skills` |  |
| Windsurf | `windsurf` | coding | `$HOME/.codeium/windsurf/skills` | `.windsurf/skills` |  |
| Qoder | `qoder` | coding | `$HOME/.qoder/skills` | `.qoder/skills` |  |
| Augment | `augment` | coding | `$HOME/.augment/skills` | `.augment/skills` |  |
| OpenCode | `opencode` | coding | `$HOME/.opencode/skills` | `.opencode/skills` |  |
| Kilo Code | `kilocode` | coding | `$HOME/.kilocode/skills` | `.kilocode/skills` |  |
| OB1 | `ob1` | coding | `$HOME/.ob1/skills` | `.ob1/skills` |  |
| Amp | `amp` | coding | `$HOME/.amp/skills` | `.amp/skills` |  |
| Kiro CLI | `kiro` | coding | `$HOME/.kiro/skills` | `.kiro/skills` |  |
| CodeBuddy | `codebuddy` | coding | `$HOME/.codebuddy/skills` | `.codebuddy/skills` |  |
| IBM Bob | `bob` | coding | `$HOME/.bob/skills` | `.bob/skills` |  |
| CodeArts Agent | `codearts-agent` | coding | `$HOME/.codeartsdoer/skills` | `.codeartsdoer/skills` |  |
| Codemaker | `codemaker` | coding | `$HOME/.codemaker/skills` | `.codemaker/skills` |  |
| Code Studio | `codestudio` | coding | `$HOME/.codestudio/skills` | `.codestudio/skills` |  |
| Command Code | `command-code` | coding | `$HOME/.commandcode/skills` | `.commandcode/skills` |  |
| Continue | `continue` | coding | `$HOME/.continue/skills` | `.continue/skills` |  |
| Cortex Code | `cortex` | coding | `$HOME/.snowflake/cortex/skills` | `.cortex/skills` |  |
| Crush | `crush` | coding | `$HOME/.config/crush/skills` | `.crush/skills` |  |
| Devin for Terminal | `devin` | coding | `$HOME/.config/devin/skills` | `.devin/skills` |  |
| ForgeCode | `forgecode` | coding | `$HOME/.forge/skills` | `.forge/skills` |  |
| Goose | `goose` | coding | `$HOME/.config/goose/skills` | `.goose/skills` |  |
| iFlow CLI | `iflow-cli` | coding | `$HOME/.iflow/skills` | `.iflow/skills` |  |
| Kode | `kode` | coding | `$HOME/.kode/skills` | `.kode/skills` |  |
| MCPJam | `mcpjam` | coding | `$HOME/.mcpjam/skills` | `.mcpjam/skills` |  |
| Mistral Vibe | `mistral-vibe` | coding | `$HOME/.vibe/skills` | `.vibe/skills` |  |
| Mux | `mux` | coding | `$HOME/.mux/skills` | `.mux/skills` |  |
| OpenHands | `openhands` | coding | `$HOME/.openhands/skills` | `.openhands/skills` |  |
| Pi | `pi` | coding | `$HOME/.pi/agent/skills` | `.pi/skills` |  |
| Rovo Dev | `rovodev` | coding | `$HOME/.rovodev/skills` | `.rovodev/skills` |  |
| Roo Code | `roo` | coding | `$HOME/.roo/skills` | `.roo/skills` |  |
| Tabnine CLI | `tabnine-cli` | coding | `$HOME/.tabnine/agent/skills` | `.tabnine/agent/skills` |  |
| Zencoder | `zencoder` | coding | `$HOME/.zencoder/skills` | `.zencoder/skills` |  |
| Neovate | `neovate` | coding | `$HOME/.neovate/skills` | `.neovate/skills` |  |
| Pochi | `pochi` | coding | `$HOME/.pochi/skills` | `.pochi/skills` |  |
| AdaL | `adal` | coding | `$HOME/.adal/skills` | `.adal/skills` |  |
| GitHub Copilot | `copilot` | coding | `$HOME/.copilot/skills` | `.copilot/skills` |  |
| Warp | `warp` | coding | `$HOME/.agents/skills` | `.agents/skills` | ✓ |
| Aider | `aider` | coding | `$HOME/.aider/skills` | `.aider/skills` |  |
| Grok Build | `grok` | coding | `$HOME/.grok/skills`, `$HOME/.agents/skills` | `.grok/skills`, `.agents/skills`, `.cursor/skills` | ✓ |
| Hermes | `hermes` | lobster | `$HOME/.hermes/skills` | `.hermes/skills` |  |
| OpenClaw | `openclaw` | lobster | `$HOME/.openclaw/skills` | `skills`, `.openclaw/skills` |  |
| QClaw | `qclaw` | lobster | `$HOME/.qclaw/skills` | `.qclaw/skills` |  |
| EasyClaw | `easyclaw` | lobster | `$HOME/.easyclaw/skills` | `.easyclaw/skills` |  |
| AutoClaw | `autoclaw` | lobster | `$HOME/.openclaw-autoclaw/skills` | `.openclaw-autoclaw/skills` |  |
| WorkBuddy | `workbuddy` | lobster | `$HOME/.workbuddy/skills-marketplace/skills` | `.workbuddy/skills-marketplace/skills` |  |

</details>

---

## CLI Cheat Sheet

| Task | Command |
| --- | --- |
| Start Web UI | `agent-skill-hub` *(flags: `--port <n>`, `--no-open`, `--watch`, `--home <dir>`)* |
| Headless scan | `agent-skill-hub scan [--home <dir>]` |
| List operation grants | `agent-skill-hub permissions list [--home <dir>]` |
| Grant permissions | `agent-skill-hub permissions grant --root <dir> --permission archive-owned --confirm` |
| Revoke a grant | `agent-skill-hub permissions revoke <grant-id> --confirm` |
| Create action plan (dry-run) | `agent-skill-hub plan --kind archive --instance <id> --out plan.json` |
| Apply confirmed plan | `agent-skill-hub apply --plan plan.json --digest <planDigest> --confirm` |
| Roll back an operation | `agent-skill-hub rollback <operation-id> --confirm` |
| Inspect / recover journal | `agent-skill-hub journal [--recover --confirm] [--quarantine <file> --confirm]` |
| Catalog status / list / show | `agent-skill-hub catalog status\|list\|show <skill-id> [--json]` |
| Import skill / new revision | `agent-skill-hub catalog import <instance-id> [--skill <skill-id>] --confirm [--note <text>] [--json]` |
| Verify managed drift / fsck | `agent-skill-hub catalog verify [--json]` · `agent-skill-hub catalog fsck [--json]` |
| Forget / accept drifted copy | `agent-skill-hub catalog forget <inst-id> --confirm [--json]` · `agent-skill-hub catalog accept-current <inst-id> --confirm [--note <text>] [--json]` |
| Retire catalog skill (soft) | `agent-skill-hub catalog retire <skill-id> --confirm [--json]` |

---

## Security Model

- **Loopback-only & origin-locked:** binds exclusively to `127.0.0.1`, validates loopback `Host`, enforces an exact-origin allowlist (other localhost ports rejected, CORS disabled).
- **Session & CSRF:** single-use bootstrap token in the URL fragment → `HttpOnly; SameSite=Strict` in-memory cookie; every non-GET request requires `X-Agent-Skill-Hub-CSRF` (constant-time compare) + `application/json`.
- **Boundary enforcement:** content reads re-verify stored lexical path, live `realpath`, repointing checks, and open-descriptor `(dev, ino)` identity on every request; `SKILL.md` symlinks escaping boundaries are blocked in both the scanner and HTTP routes.
- **Explicit write authority:** filesystem roots, `$HOME`, and ancestors of `$HOME` cannot receive export or mutation grants; protected sources (`plugin-managed`, `vendor-managed`, `system-builtin`) stay non-mutable.
- **Browser & log hardening:** strict CSP (`default-src 'self'; img-src 'self' data:; form-action 'none'; …`), inert Markdown preview (images blocked, safe link schemes only), home path `~` masking, secret redaction, and opaque 500 error bodies.
- **Offline & private:** zero telemetry, zero crash uploads, zero external runtime network requests.

See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting process.

---

## Where Your Data Lives

Everything stays under `$HOME/.agent-skill-hub/`:

| Path | Contents |
| --- | --- |
| `config.json` | approved project roots |
| `approved-roots.json` | approved extra scan/read roots |
| `platforms.custom.json` | your custom platforms |
| `catalog.db` | SQLite WAL managed catalog (`0600`, portable vs local-only tables) |
| `objects/sha256/` | write-once content-addressed skill file blobs (`0444`) |
| `manifests/v1/` | canonical serialized `treeDigest` manifests (`0444`) |
| `staging/` / `backups/` | transient import staging and pre-migration SQLite backups |
| `permissions.json` | explicit per-directory operation grants (`0600`) |
| `journal/records/` | durable operation journal records (`0600`) |
| `archive/` | reversible archives and link backups |
| `locks/` | cross-process advisory lock files |
| `snapshots/` | current scan snapshot + bounded history |
| `cache/` | `SKILL.md` parse/hash cache (safe to delete) |
| `prompt-history.json` | optional metadata-only prompt history (opt-in) |

**Uninstall / reset:** `npm uninstall -g agent-skill-hub` and delete `$HOME/.agent-skill-hub/`.

---

## API Overview (v1)

All endpoints below except `/api/v1/health` and `/api/v1/session/exchange` require the local session cookie; mutations also require `X-Agent-Skill-Hub-CSRF`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/health` | liveness probe (no session required) |
| `POST` / `GET` | `/api/v1/session/exchange`, `/api/v1/session` | one-time bootstrap exchange & CSRF recovery |
| `GET` | `/api/v1/platforms`, `/api/v1/platforms/:id` | 60 platforms, shared roots, evidence, collisions |
| `POST` / `PATCH` / `DELETE` | `/api/v1/custom-platforms…` | manage custom platforms |
| `GET` / `POST` / `DELETE` | `/api/v1/projects…`, `/api/v1/approved-roots…` | manage approved boundaries |
| `GET` / `POST` / `DELETE` | `/api/v1/permissions`, `/api/v1/permissions/grants…` | list, grant (`confirm: true`), and revoke grants |
| `POST` / `GET` | `/api/v1/scans`, `/api/v1/skill-variants`, `/api/v1/instances` | run scans & browse inventory |
| `GET` | `/api/v1/problems`, `/api/v1/changes` | `H001–H015` diagnostics & snapshot diffs |
| `POST` | `/api/v1/prompts/preview` | impact analysis & deterministic agent prompt |
| `POST` / `GET` | `/api/v1/operations/plan`, `/apply`, `/:id/rollback`, `/journal`, `/recover`, `/journal/quarantine` | journaled local operations (`archive`, `unlink`, `restore`, `deploy-managed`, `update-managed`) & recovery |
| `GET` / `POST` | `/api/v1/catalog/health`, `/skills`, `/skills/:id`, `/revisions/:id`, `/import`, `/installations/verify`, `/installations/:id/forget`, `/installations/:id/accept-current`, `/skills/:id/retire`, `/fsck` | Managed Catalog inventory, immutable revisions, import, drift recovery (`forget` / `accept-current`), verification & fsck |

---

## Development

Requires **pnpm ≥ 10** and **Node.js ≥ 22.13**.

```bash
pnpm install
pnpm dev              # Fastify API (127.0.0.1:4317) + Vite UI (127.0.0.1:5173)
```

If port `4317` is occupied, set `AGENT_SKILL_HUB_API_PORT=<free-port>`.

```bash
pnpm typecheck                        # node, web, and test tsconfigs
pnpm lint                             # ESLint
pnpm verify:registry                  # built-in platform registry invariants
pnpm test                             # unit, integration, recovery & web tests
pnpm build                            # Vite UI + Node build
pnpm audit --prod --audit-level high  # production dependency audit
pnpm smoke:package                    # tarball allowlist + clean npx smoke test
```

---

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — module boundaries, identity/digest design, Phase 6 & 7A/7B architecture
- [SECURITY.md](SECURITY.md) — threat model, security invariants, disclosure policy
- [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md) — current status and roadmap (Phases 8–11: Catalog, Adapters, Profiles, Remote Sync)
- [CHANGELOG.md](CHANGELOG.md) — release history
- [CONTRIBUTING.md](CONTRIBUTING.md) — fixture safety and security-change checklist
- [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md) — npm publish verification gates
- [docs/VERIFICATION.md](docs/VERIFICATION.md) — recorded exit-criteria runs

## License

[Apache-2.0](LICENSE). Built-in registry metadata is derived from [skills-manage](https://github.com/iamzhihuix/skills-manage) — see [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
