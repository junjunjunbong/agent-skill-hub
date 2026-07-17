import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateRootPath } from "../../src/core/platform-registry/status.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const isPosix = process.platform !== "win32";

describe("evaluateRootPath", () => {
  const homes: TmpHome[] = [];
  const restores: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const restore of restores.splice(0)) {
      await restore();
    }
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newHome(): Promise<string> {
    const home = await makeTmpHome();
    homes.push(home);
    return home.homeDir;
  }

  it("reports a non-existent path as missing, not as an error", async () => {
    const homeDir = await newHome();
    const result = await evaluateRootPath(path.join(homeDir, ".cursor", "skills"), {
      homeDir,
      os: HOST_OS,
    });
    expect(result).toEqual({
      status: "missing",
      linkType: "missing",
      realPath: null,
      skillDirCount: null,
    });
  });

  it("reports an empty skills directory as exists-empty", async () => {
    const homeDir = await newHome();
    const dir = await makeDir(homeDir, ".claude/skills");
    const result = await evaluateRootPath(dir, { homeDir, os: HOST_OS });
    expect(result.status).toBe("exists-empty");
    expect(result.linkType).toBe("directory");
    expect(result.skillDirCount).toBe(0);
  });

  it("counts child directories containing SKILL.md as skills", async () => {
    const homeDir = await newHome();
    const dir = await makeDir(homeDir, ".claude/skills");
    await addSkill(homeDir, ".claude/skills", "alpha");
    await addSkill(homeDir, ".claude/skills", "beta");
    await makeDir(homeDir, ".claude/skills/not-a-skill");
    const result = await evaluateRootPath(dir, { homeDir, os: HOST_OS });
    expect(result.status).toBe("exists-with-skills");
    expect(result.skillDirCount).toBe(2);
  });

  it("reports user-disabled without touching the filesystem", async () => {
    const homeDir = await newHome();
    const result = await evaluateRootPath(path.join(homeDir, "does-not-matter"), {
      homeDir,
      os: HOST_OS,
      disabled: true,
    });
    expect(result.status).toBe("user-disabled");
  });

  it.skipIf(!isPosix)("reports an unreadable directory as permission-denied", async () => {
    const homeDir = await newHome();
    const dir = await makeDir(homeDir, ".locked/skills");
    await fs.chmod(dir, 0o000);
    restores.push(async () => {
      await fs.chmod(dir, 0o700);
    });
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      // root ignores permission bits; nothing to assert in that environment
      return;
    }
    const result = await evaluateRootPath(dir, { homeDir, os: HOST_OS });
    expect(result.status).toBe("permission-denied");
  });

  it.skipIf(!isPosix)("flags symlinks resolving outside the home as external-symlink", async () => {
    const homeDir = await newHome();
    const outside = await makeTmpHome("agent-skill-hub-outside-");
    homes.push(outside);
    await addSkill(outside.homeDir, "real-skills", "external-skill");
    const linkPath = path.join(homeDir, ".claude", "skills");
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(path.join(outside.homeDir, "real-skills"), linkPath);

    const result = await evaluateRootPath(linkPath, { homeDir, os: HOST_OS });
    expect(result.status).toBe("external-symlink");
    expect(result.linkType).toBe("symlink");
    expect(result.realPath).toBe(path.join(outside.homeDir, "real-skills"));
    // External targets are reported but never read (plan §14.2).
    expect(result.skillDirCount).toBeNull();
  });

  it.skipIf(!isPosix)("treats a symlink inside the home as a normal scannable root", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "shared-skill");
    const linkPath = path.join(homeDir, ".codex", "skills");
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(path.join(homeDir, ".agents", "skills"), linkPath);

    const result = await evaluateRootPath(linkPath, { homeDir, os: HOST_OS });
    expect(result.status).toBe("exists-with-skills");
    expect(result.linkType).toBe("symlink");
    expect(result.realPath).toBe(path.join(homeDir, ".agents", "skills"));
    expect(result.skillDirCount).toBe(1);
  });

  it.skipIf(!isPosix)("reports a broken symlink as missing without throwing", async () => {
    const homeDir = await newHome();
    const linkPath = path.join(homeDir, ".claude", "skills");
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(path.join(homeDir, "gone"), linkPath);

    const result = await evaluateRootPath(linkPath, { homeDir, os: HOST_OS });
    expect(result.status).toBe("missing");
    expect(result.linkType).toBe("symlink");
    expect(result.realPath).toBeNull();
  });

  it("reports a regular file where a directory was expected as missing", async () => {
    const homeDir = await newHome();
    await makeDir(homeDir, ".claude");
    const filePath = path.join(homeDir, ".claude", "skills");
    await fs.writeFile(filePath, "not a directory", "utf8");
    const result = await evaluateRootPath(filePath, { homeDir, os: HOST_OS });
    expect(result.status).toBe("missing");
    expect(result.linkType).toBe("other");
  });
});
