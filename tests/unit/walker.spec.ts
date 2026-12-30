import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { walkRoot, type WalkResult } from "../../src/core/scanner/walk.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { makeSymlinkCycle } from "../helpers/skill-fixtures.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const isPosix = process.platform !== "win32";
/** Root bypasses permission bits, so mode-based checks prove nothing there. */
const enforcesModeBits = isPosix && process.getuid?.() !== 0;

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

  it("passes over exactly the directories it is told to ignore", async () => {
    const homeDir = await newHome();
    const root = ".claude/skills";
    for (const name of [".hub-stage-known", ".hub-stage-evil", "plain"]) {
      await addSkill(homeDir, root, name);
    }
    await addSkill(homeDir, `${root}/group`, ".hub-stage-known");
    const all = [".hub-stage-evil", ".hub-stage-known", ".hub-stage-known", "plain"];
    expect(names(await walk(homeDir, root))).toEqual(all);
    const ignoring = () =>
      walkRoot(path.join(homeDir, ".claude", "skills"), {
        os: HOST_OS,
        boundaryRealDirs: [homeDir],
        ignoredDirNames: new Set([".hub-stage-known"]),
      });
    // The group is reported because nothing visible is left in it.
    expect(names(await ignoring())).toEqual([".hub-stage-evil", "group", "plain"]);
    if (isPosix) {
      const linked = path.join(homeDir, ".claude", "skills", "linked", ".hub-stage-known");
      await fs.mkdir(path.dirname(linked));
      await fs.symlink(path.join(homeDir, ".claude", "skills", "plain"), linked);
      expect(names(await ignoring())).toContain(".hub-stage-known");
    }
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

  it("reports ordinary skills as writable, unmarked entries", async () => {
    const homeDir = await newHome();
    const skillDir = await addSkill(homeDir, ".claude/skills", "plain");
    const plain = entryFor(await walk(homeDir, ".claude/skills"), "plain");
    expect(plain).toMatchObject({
      fsWritable: true,
      parentDirWritable: true,
      hasHubManagedMarker: false,
      fileMode: (await fs.lstat(skillDir)).mode,
    });
  });

  it.skipIf(!enforcesModeBits)("separates entry and parent directory writability", async () => {
    const homeDir = await newHome();
    const locked = await addSkill(homeDir, ".claude/skills", "locked");
    await addSkill(homeDir, ".claude/skills/frozen-group", "inner");
    const group = path.join(homeDir, ".claude", "skills", "frozen-group");
    await fs.chmod(locked, 0o555);
    await fs.chmod(group, 0o555);
    try {
      const result = await walk(homeDir, ".claude/skills");
      expect(entryFor(result, "locked")).toMatchObject({
        hasSkillMd: true,
        fsWritable: false,
        parentDirWritable: true,
      });
      expect(entryFor(result, "inner")).toMatchObject({
        fsWritable: true,
        parentDirWritable: false,
      });
      // Probing must not have changed anything.
      expect((await fs.stat(locked)).mode & 0o777).toBe(0o555);
    } finally {
      await fs.chmod(locked, 0o755);
      await fs.chmod(group, 0o755);
    }
  });

  it.skipIf(!isPosix)("detects the hub marker only as a real file", async () => {
    const homeDir = await newHome();
    const managed = await addSkill(homeDir, ".claude/skills", "managed");
    const spoofed = await addSkill(homeDir, ".claude/skills", "spoofed");
    const marker = path.join(managed, ".hub-managed.json");
    await fs.writeFile(marker, "{}");
    await fs.symlink(marker, path.join(spoofed, ".hub-managed.json"));

    const result = await walk(homeDir, ".claude/skills");
    expect(entryFor(result, "managed")?.hasHubManagedMarker).toBe(true);
    expect(entryFor(result, "spoofed")?.hasHubManagedMarker).toBe(false);
  });

  it.skipIf(!enforcesModeBits)("probes a link's own parent, not its target's", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "shared-skill");
    const sharedRoot = path.join(homeDir, ".agents", "skills");
    const rootDir = await makeDir(homeDir, ".claude/skills");
    await fs.symlink(path.join(sharedRoot, "shared-skill"), path.join(rootDir, "linked"));
    await fs.chmod(sharedRoot, 0o555);
    try {
      const linked = entryFor(await walk(homeDir, ".claude/skills"), "linked");
      expect(linked).toMatchObject({ fsWritable: true, parentDirWritable: true });
      // The mode is the link's own: lstat, never the followed target.
      expect((linked?.fileMode ?? 0) & 0o170000).toBe(0o120000);
    } finally {
      await fs.chmod(sharedRoot, 0o755);
    }
  });

  it.skipIf(!isPosix)("never probes broken or external link targets", async () => {
    const homeDir = await newHome();
    const outside = await makeTmpHome("agent-skill-hub-outside-");
    homes.push(outside);
    const external = await addSkill(outside.homeDir, "skills", "external-skill");
    await fs.writeFile(path.join(external, ".hub-managed.json"), "{}");
    const rootDir = await makeDir(homeDir, ".claude/skills");
    await fs.symlink(external, path.join(rootDir, "escaping"));
    await fs.symlink(path.join(rootDir, "gone"), path.join(rootDir, "broken"));

    const result = await walk(homeDir, ".claude/skills");
    for (const name of ["escaping", "broken"]) {
      // Still removable as links: only the parent directory matters for that.
      expect(entryFor(result, name)).toMatchObject({
        fsWritable: null,
        hasHubManagedMarker: false,
        parentDirWritable: true,
      });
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
