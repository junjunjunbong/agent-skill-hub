import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import {
  installFixture,
  makeBrokenSymlink,
  makeSymlinkCycle,
} from "../helpers/skill-fixtures.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";

describe("runScan over the full fixture set (Phase 2 exit criteria)", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function scanHome(homeDir: string): Promise<ScanSnapshot> {
    return runScan({
      context: createAppContext({ homeDir }),
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      cache: new SkillMdCache(null),
    });
  }

  function variantOf(snapshot: ScanSnapshot, instanceLexicalPath: string) {
    const instance = snapshot.instances.find((i) => i.lexicalPath === instanceLexicalPath);
    expect(instance, `instance not found: ${instanceLexicalPath}`).toBeDefined();
    return snapshot.variants.find((v) => v.id === instance?.variantId);
  }

  it("finds every valid and problem fixture without omission", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const homeDir = home.homeDir;

    await installFixture(homeDir, ".claude/skills", "valid-skill");
    await installFixture(homeDir, ".claude/skills", "invalid-frontmatter");
    await installFixture(homeDir, ".claude/skills", "missing-skill-md");
    await installFixture(homeDir, ".claude/skills", "nested-skills");
    if (isPosix) {
      await makeBrokenSymlink(homeDir, ".claude/skills");
      await makeSymlinkCycle(homeDir, ".claude/skills");
    }

    const snapshot = await scanHome(homeDir);
    const rootPath = path.join(homeDir, ".claude", "skills");
    const lexical = (name: string) => path.join(rootPath, name);

    // Every fixture appears as an instance — valid AND problem entries.
    const paths = snapshot.instances.map((i) => i.lexicalPath);
    expect(paths).toContain(lexical("valid-skill"));
    expect(paths).toContain(lexical("invalid-frontmatter"));
    expect(paths).toContain(lexical("missing-skill-md"));
    expect(paths).toContain(lexical("nested-skills"));
    if (isPosix) {
      expect(paths).toContain(lexical("broken-skill"));
      expect(paths).toContain(path.join(lexical("cycle-dir"), "loop"));
    }

    // The valid skill parses fully.
    const valid = variantOf(snapshot, lexical("valid-skill"));
    expect(valid?.name).toBe("valid-skill");
    expect(valid?.description).toContain("well-formed");
    expect(valid?.frontmatter["version"]).toBe("1.0.0");

    // Invalid frontmatter is kept, flagged, previewed (plan §9.4).
    const invalid = snapshot.instances.find(
      (i) => i.lexicalPath === lexical("invalid-frontmatter"),
    );
    expect(invalid?.issues.map((issue) => issue.code)).toContain("invalid-frontmatter");
    const invalidVariant = variantOf(snapshot, lexical("invalid-frontmatter"));
    expect(invalidVariant?.name).toBe("invalid-frontmatter");
    expect(invalidVariant?.rawFrontmatterPreview).toContain("[unclosed");

    // Missing SKILL.md is a candidate problem, not a hidden entry.
    const missing = snapshot.instances.find((i) => i.lexicalPath === lexical("missing-skill-md"));
    expect(missing?.issues.map((issue) => issue.code)).toContain("missing-skill-md");

    // Nested SKILL.md stays inside ONE instance and is recorded for H009.
    const nested = snapshot.instances.find((i) => i.lexicalPath === lexical("nested-skills"));
    expect(nested?.nestedSkillDirs).toEqual(["examples/inner-skill"]);
    expect(nested?.issues).toContainEqual(
      expect.objectContaining({
        ruleId: "H009",
        code: "nested-shadowing",
        severity: "warning",
      }),
    );
    expect(paths).not.toContain(path.join(lexical("nested-skills"), "examples", "inner-skill"));

    if (isPosix) {
      // Broken links are issues, and the scan clearly did not abort.
      const broken = snapshot.instances.find((i) => i.lexicalPath === lexical("broken-skill"));
      expect(broken?.issues.map((issue) => issue.code)).toEqual(["broken-symlink"]);
      expect(broken?.issues[0]?.ruleId).toBe("H001");
      expect(broken?.issues[0]?.severity).toBe("error");
      expect(broken?.resolvedPath).toBeNull();
      const cycle = snapshot.instances.find(
        (i) => i.lexicalPath === path.join(lexical("cycle-dir"), "loop"),
      );
      expect(cycle?.issues.map((issue) => issue.code)).toEqual(["symlink-cycle"]);
    }

    // Root summary reflects the scan.
    const root = snapshot.roots.find((r) => r.path === rootPath);
    expect(root?.scanned).toBe(true);
    expect(root?.instanceCount).toBe(snapshot.instances.length);
    expect(snapshot.stats.issueCount).toBeGreaterThan(0);
  });

  it("collapses identical copies into one variant and keeps conflicts separate", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const homeDir = home.homeDir;

    await installFixture(homeDir, ".claude/skills", "duplicate-copy/first/dup-skill");
    await installFixture(homeDir, ".cursor/skills", "duplicate-copy/second/dup-skill");
    await installFixture(homeDir, ".claude/skills", "conflicting-variants/alpha/team-formatter");
    await installFixture(homeDir, ".cursor/skills", "conflicting-variants/beta/team-formatter");

    const snapshot = await scanHome(homeDir);

    // Same name + same content → ONE variant with two instances.
    const dupVariants = snapshot.variants.filter((v) => v.name === "dup-skill");
    expect(dupVariants).toHaveLength(1);
    expect(dupVariants[0]?.instanceIds).toHaveLength(2);
    for (const instanceId of dupVariants[0]?.instanceIds ?? []) {
      expect(
        snapshot.instances.find((instance) => instance.id === instanceId)?.issues,
      ).toContainEqual(
        expect.objectContaining({ ruleId: "H005", code: "duplicate-copy", severity: "info" }),
      );
    }
    const dupGroup = snapshot.groups.find((g) => g.normalizedName === "dup-skill");
    expect(dupGroup?.variantIds).toHaveLength(1);
    expect(dupGroup?.instanceCount).toBe(2);
    expect(dupGroup?.platformIds).toEqual(["claude-code", "cursor"]);

    // Same name + different content → separate variants in one group.
    const conflictGroup = snapshot.groups.find((g) => g.normalizedName === "team-formatter");
    expect(conflictGroup?.variantIds).toHaveLength(2);
    expect(conflictGroup?.instanceCount).toBe(2);
    const conflictVariants = snapshot.variants.filter((v) => v.name === "team-formatter");
    expect(new Set(conflictVariants.map((v) => v.skillMdHash)).size).toBe(2);
    for (const variant of conflictVariants) {
      for (const instanceId of variant.instanceIds) {
        expect(
          snapshot.instances.find((instance) => instance.id === instanceId)?.issues,
        ).toContainEqual(
          expect.objectContaining({
            ruleId: "H006",
            code: "content-conflict",
            severity: "warning",
          }),
        );
      }
    }
  });

  it.skipIf(!isPosix)("treats one real path as one instance (shared + symlinked roots)", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const homeDir = home.homeDir;
    const fs = await import("node:fs/promises");

    // Shared root: 8 platforms read $HOME/.agents/skills.
    await installFixture(homeDir, ".agents/skills", "valid-skill", "central-skill");
    // Codex's second candidate is a symlink onto the same real directory.
    await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true });
    await fs.symlink(
      path.join(homeDir, ".agents", "skills"),
      path.join(homeDir, ".codex", "skills"),
    );

    const snapshot = await scanHome(homeDir);

    const centralInstances = snapshot.instances.filter((i) =>
      i.lexicalPath.endsWith("central-skill"),
    );
    expect(centralInstances).toHaveLength(1);
    const instance = centralInstances[0];
    expect(instance?.lexicalPath).toBe(path.join(homeDir, ".agents", "skills", "central-skill"));

    // One instance, MANY platform observations (plan §8.3): the 9 sharing
    // platforms plus codex through its symlinked candidate.
    const observers = snapshot.observations
      .filter((obs) => obs.instanceId === instance?.id)
      .map((obs) => obs.platformId)
      .sort();
    expect(observers).toEqual(
      [
        "antigravity",
        "cline",
        "codex",
        "deep-agents",
        "dexto",
        "firebender",
        "grok",
        "kimi-code-cli",
        "warp",
      ].sort(),
    );
    expect(
      snapshot.observations
        .filter((obs) => obs.instanceId === instance?.id)
        .every((obs) => obs.sourceKind === "shared"),
    ).toBe(true);
    const sharedRoot = snapshot.roots.find((root) => root.path.endsWith(".agents/skills"));
    expect(sharedRoot?.issues).toContainEqual(
      expect.objectContaining({
        ruleId: "H014",
        code: "shared-root-mutation-risk",
        severity: "warning",
      }),
    );
  });

  it("scans approved project roots with project scope and observations", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const homeDir = home.homeDir;
    const projectDir = await makeDir(homeDir, "work/acme-app");
    await installFixture(homeDir, "work/acme-app/.claude/skills", "valid-skill", "proj-skill");
    await installFixture(homeDir, "work/acme-app/.agents/skills", "valid-skill", "agents-proj");

    const snapshot = await runScan({
      context: createAppContext({ homeDir }),
      platformDefs: loadBuiltinPlatforms(),
      projects: [{ id: "proj-1", path: projectDir, addedAt: "2026-07-17T00:00:00.000Z" }],
      cache: new SkillMdCache(null),
    });

    expect(snapshot.projects[0]?.exists).toBe(true);

    const projSkill = snapshot.instances.find((i) => i.lexicalPath.endsWith("proj-skill"));
    expect(projSkill?.scope).toBe("project");
    expect(projSkill?.projectId).toBe("proj-1");
    const projObservations = snapshot.observations.filter(
      (obs) => obs.instanceId === projSkill?.id,
    );
    expect(projObservations.map((obs) => obs.platformId)).toEqual(["claude-code"]);
    expect(projObservations[0]?.effectiveScope).toBe("project");

    // The shared .agents/skills pattern is observed by all 9 sharing platforms.
    const agentsSkill = snapshot.instances.find((i) => i.lexicalPath.endsWith("agents-proj"));
    const agentsObservers = snapshot.observations.filter(
      (obs) => obs.instanceId === agentsSkill?.id,
    );
    expect(agentsObservers.length).toBe(9);

    // Project roots appear in the snapshot root list with the project id.
    const projectRoots = snapshot.roots.filter((r) => r.scope === "project");
    expect(projectRoots.length).toBeGreaterThan(0);
    expect(projectRoots.every((r) => r.projectId === "proj-1")).toBe(true);
  });

  it("re-scans unchanged content from the cache", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const homeDir = home.homeDir;
    await installFixture(homeDir, ".claude/skills", "valid-skill");
    await installFixture(homeDir, ".cursor/skills", "duplicate-copy/first/dup-skill");

    const context = createAppContext({ homeDir });
    const cache = new SkillMdCache(context.skillMdCacheFile);
    const first = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      cache,
    });
    expect(first.stats.hashCacheMisses).toBe(2);
    expect(first.stats.hashCacheHits).toBe(0);
    await cache.save();

    const reloaded = await SkillMdCache.load(context.skillMdCacheFile);
    const second = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      cache: reloaded,
    });
    expect(second.stats.hashCacheHits).toBe(2);
    expect(second.stats.hashCacheMisses).toBe(0);

    // Identity is stable across runs (ids must not depend on scan time).
    expect(second.instances.map((i) => i.id).sort()).toEqual(
      first.instances.map((i) => i.id).sort(),
    );
    expect(second.variants.map((v) => v.id).sort()).toEqual(
      first.variants.map((v) => v.id).sort(),
    );
  });
});
