# Development plan

The authoritative development plan for this project lives at the repository
root: [AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md](../AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md)
(Korean, v1.0, 2026-07-17).

It is the single source of truth for product requirements, architecture
decisions, implementation order (Phase 0–7), and verification criteria.

Recorded exit-criteria runs per phase: [VERIFICATION.md](VERIFICATION.md).

## Current implementation status

- **Phases 0–6 (v0.3.0, published on `main`)**: Platform registry, scan engine,
  inventory UI, diagnostics/changes, Prompt Center, and localhost security +
  3-OS packaging are complete. See [PHASE6_SECURITY_RELEASE_PLAN.md](PHASE6_SECURITY_RELEASE_PLAN.md)
  and [VERIFICATION.md](VERIFICATION.md).
- **Phase 7A & 7B foundation (merged to `main` via PR #1)**: Correctness
  and security hardening (`treeDigest`, reverse symlink dependency index,
  ownership/permissions model, 60-platform registry with Grok Build and
  collision safety, atomic/locked storage, CSP + Markdown image block),
  production dependency security upgrades (0 known prod audit advisories),
  permission grant management (store + `/api/v1/permissions` + CLI
  `permissions list|grant|revoke` + Settings UI), consistent rollback
  confirmation (`confirm: true` / `--confirm`), and the journaled local
  operations engine (`archive`, `unlink-symlink`, `remove-broken-symlink`,
  `restore`, `rollback`, `recover`) via both HTTP API and CLI. Two independent
  cross-reviews (CR1, CR2) and 3-OS CI (7/7) passed.
- **Phase 8 Managed Catalog (`feat/phase8-managed-catalog`)**: `node:sqlite`
  catalog DB (`engines.node >= 22.13.0`), content-addressed write-once object
  store (`objects/sha256/`, `manifests/v1/`), immutable `skill_revisions`,
  `Observe → Import → Manage` adoption, DB-authoritative ownership with
  auxiliary `.hub-managed.json` (`markerNonce`), drift detection, read-only
  `fsck`, copy-only `deploy-managed`/`update-managed` operations with fixed
  `operations.lock → catalog.lock` order and cross-volume refusal,
  `/api/v1/catalog/*` HTTP API, CLI `catalog` subcommands (clean `stderr`),
  and `#/library` + `InstancePage` import UI. Independent cross-review CR3
  completed; H1, M1–M5, M7–M8 (extraction), L2–L4, L6–L10 resolved.
- **Deferred Phase 8 follow-ups**: M6 (direct forget/accept-current-content
  actions for drifted/missing installations), M9 (separating runtime
  `.venv`/`node_modules` dirs from drift), L1 (`recover --confirm` flag), L5
  (persisted marker status to dedupe `fake_marker_detected`), and full
  cross-OS Windows executable-bit handling in deploy verification/drift checks
  (needed before Phase 11 sync).
- **Next steps (not yet started)**:
  1. Phase 9 verified platform adapters (`codex`, `claude-code`, `grok`,
     `hermes` tested against real installed clients).
  2. Phase 10 profiles & idempotent reconciliation.
  3. Phase 11 remote device sync (transport-abstracted private Git or E2EE
     backend, device signing keys, 3-way conflict resolution, tombstones).
