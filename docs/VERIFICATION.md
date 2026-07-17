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
