import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { addSkill, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

describe("SkillMdCache", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function setup(): Promise<{ homeDir: string; skillMdPath: string; cacheFile: string }> {
    const home = await makeTmpHome();
    homes.push(home);
    const skillDir = await addSkill(home.homeDir, ".claude/skills", "cached-skill");
    return {
      homeDir: home.homeDir,
      skillMdPath: path.join(skillDir, "SKILL.md"),
      cacheFile: path.join(home.homeDir, ".agent-skill-hub", "cache", "skill-md.json"),
    };
  }

  it("misses on first read, hits on unchanged re-read", async () => {
    const { skillMdPath } = await setup();
    const cache = new SkillMdCache(null);

    const first = await cache.read(skillMdPath, "cached-skill");
    expect(cache.misses).toBe(1);
    expect(cache.hits).toBe(0);
    expect(first.name).toBe("cached-skill");
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);

    const second = await cache.read(skillMdPath, "cached-skill");
    expect(cache.hits).toBe(1);
    expect(second).toEqual(first);
  });

  it("invalidates when the file changes", async () => {
    const { skillMdPath } = await setup();
    const cache = new SkillMdCache(null);
    const first = await cache.read(skillMdPath, "cached-skill");

    await fs.writeFile(
      skillMdPath,
      "---\nname: renamed-skill\ndescription: changed\n---\n\nnew body\n",
      "utf8",
    );
    const second = await cache.read(skillMdPath, "cached-skill");
    expect(cache.misses).toBe(2);
    expect(second.name).toBe("renamed-skill");
    expect(second.sha256).not.toBe(first.sha256);
  });

  it("persists to disk and hits after a reload", async () => {
    const { skillMdPath, cacheFile } = await setup();
    const cache = new SkillMdCache(cacheFile);
    const first = await cache.read(skillMdPath, "cached-skill");
    await cache.save();

    const reloaded = await SkillMdCache.load(cacheFile);
    const second = await reloaded.read(skillMdPath, "cached-skill");
    expect(reloaded.hits).toBe(1);
    expect(reloaded.misses).toBe(0);
    expect(second.sha256).toBe(first.sha256);
  });

  it("resets silently when the cache file is corrupt", async () => {
    const { skillMdPath, cacheFile } = await setup();
    await fs.mkdir(path.dirname(cacheFile), { recursive: true });
    await fs.writeFile(cacheFile, "{ not json", "utf8");

    const cache = await SkillMdCache.load(cacheFile);
    const record = await cache.read(skillMdPath, "cached-skill");
    expect(record.name).toBe("cached-skill");
    expect(cache.misses).toBe(1);
    await cache.save();
    const reloaded = await SkillMdCache.load(cacheFile);
    const again = await reloaded.read(skillMdPath, "cached-skill");
    expect(reloaded.hits).toBe(1);
    expect(again.sha256).toBe(record.sha256);
  });

  it("hashes the full file even when content is cut at the read limit", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const dir = path.join(home.homeDir, "big-skill");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "SKILL.md");
    const body = `---\nname: big\n---\n${"y".repeat(2 * 1024 * 1024)}`;
    await fs.writeFile(filePath, body, "utf8");

    const cache = new SkillMdCache(null);
    const record = await cache.read(filePath, "big-skill");
    expect(record.contentTruncated).toBe(true);
    expect(record.issues.map((issue) => issue.code)).toContain("oversized-file");
    // Full-file streaming hash, not a hash of the truncated prefix.
    const { createHash } = await import("node:crypto");
    const expected = createHash("sha256").update(body, "utf8").digest("hex");
    expect(record.sha256).toBe(expected);
  });
});
