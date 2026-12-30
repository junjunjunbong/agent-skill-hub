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
- **Phase 7A & 7B foundation (`feat/phase7-foundation`, local)**: Correctness
  and security hardening (`treeDigest`, reverse symlink dependency index,
  ownership/permissions model, 60-platform registry with Grok Build and
  collision safety, atomic/locked storage, CSP + Markdown image block) plus
  the journaled local operations engine (`archive`, `unlink-symlink`,
  `remove-broken-symlink`, `restore`, `rollback`, `recover`) via both HTTP API
  and CLI. Two independent cross-reviews (CR1, CR2) were executed and all
  findings were resolved and verified.
- **Next steps (not yet started)**:
  1. Permission grant management UI/CLI and rollback confirmation flag.
  2. Phase 8 managed catalog (`skillId`, immutable revisions, SQLite state,
     drift tracking).
  3. Phase 9 verified platform adapters (`codex`, `claude-code`, `grok`,
     `hermes` tested against real installed clients).
  4. Phase 10 profiles & idempotent reconciliation.
  5. Phase 11 remote device sync (transport-abstracted private Git or E2EE
     backend, device signing keys, 3-way conflict resolution, tombstones).
