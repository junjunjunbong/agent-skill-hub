import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { walkRoot, type WalkResult } from "../../src/core/scanner/walk.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { makeSymlinkCycle } from "../helpers/skill-fixtures.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const isPosix = process.platform !== "win32";

function names(result: WalkResult): string[] {
  return result.skillDirs.map((dir) => path.basename(dir.lexicalPath)).sort();
}

function entryFor(result: WalkResult, name: string) {
  return result.skillDirs.find((dir) => path.basename(dir.lexicalPath) === name);
}

describe("walkRoot", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newHome(): Promise<string> {
    const home = await makeTmpHome();
    homes.push(home);
    return home.homeDir;
  }

  async function walk(homeDir: string, rootRel: string, maxDepth?: number): Promise<WalkResult> {
    return walkRoot(path.join(homeDir, ...rootRel.split("/")), {
      os: HOST_OS,
      boundaryRealDirs: [homeDir],
      ...(maxDepth === undefined ? {} : { maxDepth }),
    });
  }

  it("finds skills at depth 1 and below grouping directories, stopping inside skill dirs", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills", "top-skill");
    await addSkill(homeDir, ".claude/skills/vendor-pack", "grouped-skill");
    // A SKILL.md nested INSIDE a skill dir is not a separate instance (§9.3).
    await addSkill(homeDir, ".claude/skills/top-skill/examples", "shadowed");

    const result = await walk(homeDir, ".claude/skills");
    expect(names(result)).toEqual(["grouped-skill", "top-skill"]);
    expect(entryFor(result, "top-skill")?.hasSkillMd).toBe(true);
    expect(entryFor(result, "grouped-skill")?.depth).toBe(2);
    expect(result.rootIssues).toHaveLength(0);
  });

  it("treats a root that itself contains SKILL.md as one skill", async () => {
    const homeDir = await newHome();
    const skillDir = await addSkill(homeDir, "project/skills", "whole-root");
    const result = await walkRoot(skillDir, { os: HOST_OS, boundaryRealDirs: [homeDir] });
    expect(result.skillDirs).toHaveLength(1);
    expect(result.skillDirs[0]?.depth).toBe(0);
    expect(result.skillDirs[0]?.hasSkillMd).toBe(true);
  });

  it("skips excluded directory names entirely", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills", "kept");
    await addSkill(homeDir, ".claude/skills/node_modules", "hidden-dep");
    await addSkill(homeDir, ".claude/skills/.git", "hidden-git");

    const result = await walk(homeDir, ".claude/skills");
    expect(names(result)).toEqual(["kept"]);
  });

  it("stops at the depth cap and reports it once", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills/a/b/c/d/e", "too-deep"); // skill at depth 7
    await addSkill(homeDir, ".claude/skills", "shallow");

    const result = await walk(homeDir, ".claude/skills", 3);
    expect(names(result)).toEqual(["shallow"]);
    expect(result.rootIssues.map((issue) => issue.code)).toEqual(["scan-depth-exceeded"]);
  });

  it("flags immediate children without any skill beneath as missing-skill-md, sparing grouping dirs", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills/group-dir", "deep-skill");
    await makeDir(homeDir, ".claude/skills/empty-candidate");

    const result = await walk(homeDir, ".claude/skills");
    const candidate = entryFor(result, "empty-candidate");
    expect(candidate?.hasSkillMd).toBe(false);
    expect(candidate?.issues.map((issue) => issue.code)).toEqual(["missing-skill-md"]);
    expect(entryFor(result, "group-dir")).toBeUndefined();
    expect(entryFor(result, "deep-skill")?.hasSkillMd).toBe(true);
  });

  it.skipIf(!isPosix)("surfaces broken symlinks without aborting the walk", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills", "healthy");
    const rootDir = path.join(homeDir, ".claude", "skills");
    await fs.symlink(path.join(rootDir, "gone"), path.join(rootDir, "broken-skill"));

    const result = await walk(homeDir, ".claude/skills");
    const broken = entryFor(result, "broken-skill");
    expect(broken?.linkType).toBe("symlink");
    expect(broken?.realPath).toBeNull();
    expect(broken?.issues.map((issue) => issue.code)).toEqual(["broken-symlink"]);
    expect(entryFor(result, "healthy")?.hasSkillMd).toBe(true);
  });

  it.skipIf(!isPosix)("records symlinked skill dirs as symlink instances", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "shared-skill");
    const rootDir = await makeDir(homeDir, ".claude/skills");
    await fs.symlink(
      path.join(homeDir, ".agents", "skills", "shared-skill"),
      path.join(rootDir, "linked-skill"),
    );

    const result = await walk(homeDir, ".claude/skills");
    const linked = entryFor(result, "linked-skill");
    expect(linked?.hasSkillMd).toBe(true);
    expect(linked?.linkType).toBe("symlink");
    expect(linked?.realPath).toBe(path.join(homeDir, ".agents", "skills", "shared-skill"));
    expect(linked?.symlinkTarget).not.toBeNull();
  });

  it.skipIf(!isPosix)("reports external symlink targets without reading them", async () => {
    const homeDir = await newHome();
    const outside = await makeTmpHome("agent-skill-hub-outside-");
    homes.push(outside);
    await addSkill(outside.homeDir, "external/skills", "external-skill");
    const rootDir = await makeDir(homeDir, ".claude/skills");
    await fs.symlink(
      path.join(outside.homeDir, "external", "skills", "external-skill"),
      path.join(rootDir, "escaping"),
    );

    const result = await walk(homeDir, ".claude/skills");
    const escaping = entryFor(result, "escaping");
    expect(escaping?.issues.map((issue) => issue.code)).toEqual(["external-symlink-target"]);
    // Content is never read: the entry must not claim a SKILL.md.
    expect(escaping?.hasSkillMd).toBe(false);
    expect(escaping?.skillMdPath).toBeNull();
  });

  it.skipIf(!isPosix)("stops symlink cycles and records the loop", async () => {
    const homeDir = await newHome();
    await makeSymlinkCycle(homeDir, ".claude/skills", "cycle-dir");
    await addSkill(homeDir, ".claude/skills", "healthy");

    const result = await walk(homeDir, ".claude/skills");
    expect(entryFor(result, "healthy")?.hasSkillMd).toBe(true);
    const loop = result.skillDirs.find((dir) => path.basename(dir.lexicalPath) === "loop");
    expect(loop?.issues.map((issue) => issue.code)).toEqual(["symlink-cycle"]);
  });

  it.skipIf(!isPosix)("surfaces unreadable directories and keeps scanning", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills", "readable");
    const locked = await makeDir(homeDir, ".claude/skills/locked");
    await fs.chmod(locked, 0o000);
    try {
      const result = await walk(homeDir, ".claude/skills");
      expect(entryFor(result, "readable")?.hasSkillMd).toBe(true);
      const lockedEntry = entryFor(result, "locked");
      expect(lockedEntry?.issues.map((issue) => issue.code)).toEqual(["unreadable-path"]);
    } finally {
      await fs.chmod(locked, 0o755);
    }
  });

  it("produces deterministic output across runs", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".claude/skills", "zeta");
    await addSkill(homeDir, ".claude/skills", "alpha");
    await addSkill(homeDir, ".claude/skills/nested", "mid");

    const first = await walk(homeDir, ".claude/skills");
    const second = await walk(homeDir, ".claude/skills");
    expect(second).toEqual(first);
  });
});
