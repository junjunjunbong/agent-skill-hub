# Development plan

The authoritative development plan for this project lives at the repository
root: [AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md](../AGENT_SKILL_HUB_DEVELOPMENT_PLAN_KO.md)
(Korean, v1.0, 2026-07-17).

It is the single source of truth for product requirements, architecture
decisions, implementation order (Phase 0–7), and verification criteria.

Recorded exit-criteria runs per phase: [VERIFICATION.md](VERIFICATION.md).

## Current implementation plan

Phase 5 Prompt Center is implemented as four independently verifiable layers:

1. A strict `PromptAction` request schema and deterministic generic/Codex/
   Claude Code template engine for Inspect, Edit, Disable, Unlink, Archive,
   Delete, and Repair link.
2. Current-snapshot ID validation plus graph-derived path, link, platform,
   shared-root, read-only, warning, and risk analysis. Delete remains
   archive-first and never grants permanent-delete authority.
3. Read-only preview/template APIs and opt-in, bounded metadata history that
   cannot store prompt bodies or user instruction text.
4. A Prompt Center UI with instance/platform scope, instruction and agent-mode
   controls, impact preview, clipboard flow, detail-page entry points, and the
   Rescan -> Changes verification handoff.

The executable exit evidence is recorded in the Phase 5 section of
[VERIFICATION.md](VERIFICATION.md). Phase 6 security hardening and Phase 7
direct filesystem actions remain out of scope.

The implementation-ready Phase 6 dependency order, security decisions, test
matrix, packaging contract, and release stop conditions are recorded in
[PHASE6_SECURITY_RELEASE_PLAN.md](PHASE6_SECURITY_RELEASE_PLAN.md). Phase 6
implementation has not started.
