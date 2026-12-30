import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compareTreeDigests,
  computeTreeDigest,
  serializeTreeDigestManifest,
} from "../../src/core/identity/tree-digest.js";
import { collectSkillDirTree, DEFAULT_MAX_TREE_ENTRIES } from "../../src/core/scanner/collect.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const IS_WINDOWS = process.platform === "win32";
const CAN_DENY_READS = !IS_WINDOWS && process.getuid?.() !== 0;
const FIXED_TIME = new Date("2026-01-02T03:04:05.000Z");

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

describe("tree digest", () => {
  let home: TmpHome;

  beforeEach(async () => {
    home = await makeTmpHome();
  });

  afterEach(async () => {
    await home.cleanup();
  });

  /** Writes a file with a fixed mtime so only its bytes can tell versions apart. */
  async function put(filePath: string, content: string, mtime = FIXED_TIME): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf8");
    await fs.utimes(filePath, mtime, mtime);
  }

  async function makeSkill(name: string, mtime = FIXED_TIME): Promise<string> {
    const dir = path.join(home.homeDir, name);
    await put(path.join(dir, "SKILL.md"), "---\nname: demo\n---\n", mtime);
    await put(path.join(dir, "scripts", "run.sh"), "echo 1\n", mtime);
    return dir;
  }

  describe("computeTreeDigest", () => {
    it("produces a sorted canonical manifest and its digest", async () => {
      const dir = await makeSkill("skill");
      // "scripts-a" sorts before "scripts/run.sh" by code unit, after it in walk order.
      await put(path.join(dir, "scripts-a"), "x");
      await put(path.join(dir, "Z.md"), "z");
      const result = await computeTreeDigest(dir);

      expect(result).toMatchObject({
        formatVersion: 1,
        algorithm: "sha256",
        complete: true,
        incompleteReasons: [],
      });
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "SKILL.md",
        "Z.md",
        "scripts-a",
        "scripts/run.sh",
      ]);
      expect(result.entries[3]).toEqual({
        path: "scripts/run.sh",
        type: "file",
        sizeBytes: 7,
        digest: sha256("echo 1\n"),
        executable: false,
      });
      expect(result.digest).toBe(
        sha256(JSON.stringify({ formatVersion: 1, algorithm: "sha256", entries: result.entries })),
      );
      expect(serializeTreeDigestManifest([...result.entries].reverse())).toBe(
        serializeTreeDigestManifest(result.entries),
      );
    });

    it("detects an equal-size edit with a preserved mtime", async () => {
      const dir = await makeSkill("skill");
      const script = path.join(dir, "scripts", "run.sh");
      const before = await computeTreeDigest(dir);
      const statsBefore = await fs.stat(script);
      await put(script, "echo 2\n");
      const statsAfter = await fs.stat(script);
      const after = await computeTreeDigest(dir);

      expect([statsAfter.size, statsAfter.mtimeMs]).toEqual([
        statsBefore.size,
        statsBefore.mtimeMs,
      ]);
      expect(after.digest).not.toBe(before.digest);
      expect(compareTreeDigests(before, after)).toBe("different");
    });

    it("gives byte-identical copies one digest regardless of path and mtime", async () => {
      const first = await computeTreeDigest(await makeSkill("first"));
      const second = await computeTreeDigest(
        await makeSkill("nested/second", new Date("2020-05-05T00:00:00.000Z")),
      );
      expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(second.digest).toBe(first.digest);
      expect(compareTreeDigests(first, second)).toBe("equal");
    });

    it.skipIf(IS_WINDOWS)("covers the executable bit on POSIX only", async () => {
      const dir = await makeSkill("skill");
      const plain = await computeTreeDigest(dir, { os: HOST_OS });
      const plainAsWindows = await computeTreeDigest(dir, { os: "win32" });
      await fs.chmod(path.join(dir, "scripts", "run.sh"), 0o755);
      const executable = await computeTreeDigest(dir, { os: HOST_OS });
      const executableAsWindows = await computeTreeDigest(dir, { os: "win32" });

      expect(executable.entries.map((entry) => entry.executable)).toEqual([false, true]);
      expect(compareTreeDigests(plain, executable)).toBe("different");
      expect(compareTreeDigests(plainAsWindows, executableAsWindows)).toBe("equal");
    });

    it("includes files beyond the fast listing cap", async () => {
      const dir = path.join(home.homeDir, "large");
      await fs.mkdir(dir);
      const fileName = (index: number) => `f-${String(index).padStart(4, "0")}.txt`;
      await Promise.all(
        Array.from({ length: 520 }, (_, index) => put(path.join(dir, fileName(index)), "v1")),
      );
      const before = await computeTreeDigest(dir);
      expect(before.complete).toBe(true);
      expect(before.entries).toHaveLength(520);

      await put(path.join(dir, fileName(515)), "v2");
      expect(compareTreeDigests(before, await computeTreeDigest(dir))).toBe("different");
    });

    it("excludes nothing unless the caller asks for it", async () => {
      const dir = await makeSkill("skill");
      const bare = await computeTreeDigest(dir);
      await put(path.join(dir, ".git", "config"), "a");
      await put(path.join(dir, "node_modules", "dep", "index.js"), "b");

      const full = await computeTreeDigest(dir);
      expect(full.entries.map((entry) => entry.path)).toEqual(
        expect.arrayContaining([".git/config", "node_modules/dep/index.js"]),
      );
      const narrowed = await computeTreeDigest(dir, {
        excludedDirNames: new Set([".git", "node_modules"]),
      });
      expect(narrowed.digest).toBe(bare.digest);
    });

    it("withholds the digest when a safety cap is hit", async () => {
      const dir = await makeSkill("skill");
      await expect(computeTreeDigest(dir, { maxDepth: 0 })).resolves.toMatchObject({
        digest: null,
        complete: false,
        incompleteReasons: ["max-depth-exceeded:scripts"],
      });
      await expect(computeTreeDigest(dir, { maxEntries: 1 })).resolves.toMatchObject({
        digest: null,
        complete: false,
        incompleteReasons: ["max-entries-exceeded:1"],
      });
      await expect(computeTreeDigest(dir, { maxEntries: 2 })).resolves.toMatchObject({
        complete: true,
      });
    });

    it("reports internal symlinks without following them", async () => {
      const dir = await makeSkill("skill");
      const outside = path.join(home.homeDir, "outside");
      await put(path.join(outside, "secret.txt"), "secret");
      await fs.symlink(outside, path.join(dir, "linked"), IS_WINDOWS ? "junction" : "dir");

      const result = await computeTreeDigest(dir);
      expect(result.complete).toBe(false);
      expect(result.digest).toBeNull();
      expect(result.incompleteReasons).toEqual(["internal-symlink:linked"]);
      expect(result.entries.map((entry) => entry.path)).toEqual(["SKILL.md", "scripts/run.sh"]);
    });

    it("hashes a skill directory that is itself a symlink", async () => {
      const dir = await makeSkill("skill");
      const link = path.join(home.homeDir, "link");
      await fs.symlink(dir, link, IS_WINDOWS ? "junction" : "dir");
      expect(compareTreeDigests(await computeTreeDigest(dir), await computeTreeDigest(link))).toBe(
        "equal",
      );
    });

    it.skipIf(IS_WINDOWS)("reports special files without opening them", async () => {
      const dir = await makeSkill("skill");
      await promisify(execFile)("mkfifo", [path.join(dir, "pipe")]);
      await expect(computeTreeDigest(dir)).resolves.toMatchObject({
        digest: null,
        complete: false,
        incompleteReasons: ["special-file:pipe"],
      });
    });

    it.skipIf(!CAN_DENY_READS)("reports unreadable files and directories", async () => {
      const dir = await makeSkill("skill");
      const lockedDir = path.join(dir, "locked");
      await fs.mkdir(lockedDir);
      await fs.chmod(path.join(dir, "SKILL.md"), 0o000);
      await fs.chmod(lockedDir, 0o000);
      try {
        const result = await computeTreeDigest(dir);
        expect(result.complete).toBe(false);
        expect(result.digest).toBeNull();
        expect(result.incompleteReasons).toEqual([
          "unreadable-file:SKILL.md",
          "unreadable-dir:locked",
        ]);
        expect(result.entries.map((entry) => entry.path)).toEqual(["scripts/run.sh"]);
      } finally {
        await fs.chmod(lockedDir, 0o755);
      }
    });

    it("reports a missing skill directory instead of throwing", async () => {
      await expect(computeTreeDigest(path.join(home.homeDir, "missing"))).resolves.toMatchObject({
        digest: null,
        complete: false,
        incompleteReasons: ["unreadable-dir:."],
      });
    });

    it("refuses to read a package resolving outside every boundary", async () => {
      const outside = await makeSkill("outside/skill");
      const approved = path.join(home.homeDir, "approved");
      await fs.mkdir(approved);
      const link = path.join(approved, "skill");
      await fs.symlink(outside, link, IS_WINDOWS ? "junction" : "dir");

      await expect(
        computeTreeDigest(link, { os: HOST_OS, boundaryRealDirs: [approved] }),
      ).resolves.toMatchObject({
        digest: null,
        complete: false,
        entries: [],
        incompleteReasons: ["outside-boundary"],
      });
      await expect(
        computeTreeDigest(link, { os: HOST_OS, boundaryRealDirs: [approved, home.homeDir] }),
      ).resolves.toMatchObject({ complete: true });
    });
  });

  it("never compares missing or incomplete digests as equal", () => {
    const complete = { digest: "a".repeat(64), complete: true };
    const incomplete = { digest: null, complete: false };
    expect(compareTreeDigests(complete, { ...complete })).toBe("equal");
    expect(compareTreeDigests(incomplete, incomplete)).toBe("unknown");
    expect(compareTreeDigests(complete, incomplete)).toBe("unknown");
    expect(compareTreeDigests(complete, { ...complete, complete: false })).toBe("unknown");
    expect(compareTreeDigests(null, undefined)).toBe("unknown");
  });

  describe("collectSkillDirTree", () => {
    it("adds digest fields only on request", async () => {
      const dir = await makeSkill("skill");
      const fast = await collectSkillDirTree(dir);
      expect(fast).not.toHaveProperty("treeDigest");
      expect(fast).not.toHaveProperty("contentComplete");

      const full = await collectSkillDirTree(dir, { computeDigest: true });
      expect(full).toEqual({
        ...fast,
        treeDigest: (await computeTreeDigest(dir)).digest,
        contentComplete: true,
        incompleteReasons: [],
      });
    });

    it("does not let listing caps or exclusions narrow the digest", async () => {
      const dir = await makeSkill("skill");
      await put(path.join(dir, "dist", "bundle.js"), "v1");
      const options = { computeDigest: true, maxEntries: 1, maxDepth: 0 };
      const before = await collectSkillDirTree(dir, options);
      await put(path.join(dir, "dist", "bundle.js"), "v2");
      const after = await collectSkillDirTree(dir, options);

      expect(DEFAULT_MAX_TREE_ENTRIES).toBe(500);
      expect(before.truncated).toBe(true);
      expect(before.contentComplete).toBe(true);
      expect(after.manifestHash).toBe(before.manifestHash);
      expect(after.treeDigest).not.toBe(before.treeDigest);
    });

    it("surfaces incomplete content and forwards the boundary", async () => {
      const dir = await makeSkill("skill");
      await expect(
        collectSkillDirTree(dir, {
          computeDigest: true,
          os: HOST_OS,
          boundaryRealDirs: [path.join(home.homeDir, "elsewhere")],
        }),
      ).resolves.toMatchObject({
        treeDigest: null,
        contentComplete: false,
        incompleteReasons: ["outside-boundary"],
      });
    });
  });

  describe("SkillMdCache content verification", () => {
    it.each(["verifyContent", "bypassCache"] as const)(
      "detects a same-size, same-mtime edit with %s",
      async (option) => {
        const filePath = path.join(await makeSkill("skill"), "SKILL.md");
        const cache = new SkillMdCache(null);
        const first = await cache.read(filePath, "skill");
        await put(filePath, "---\nname: dem0\n---\n");

        // The fast path cannot see this edit; that is what the option is for.
        expect((await cache.read(filePath, "skill")).sha256).toBe(first.sha256);
        const fresh = await cache.read(filePath, "skill", { [option]: true });
        expect(fresh.name).toBe("dem0");
        expect(fresh.sha256).toBe(sha256("---\nname: dem0\n---\n"));
        // The refreshed entry now serves ordinary reads too.
        expect((await cache.read(filePath, "skill")).sha256).toBe(fresh.sha256);
      },
    );

    it("misses when the path now names a different file with equal metadata", async () => {
      const filePath = path.join(await makeSkill("skill"), "SKILL.md");
      const cache = new SkillMdCache(null);
      await cache.read(filePath, "skill");
      const replacement = path.join(home.homeDir, "replacement.md");
      await put(replacement, "---\nname: dem0\n---\n");
      await fs.rename(replacement, filePath);

      expect((await cache.read(filePath, "skill")).name).toBe("dem0");
      expect(cache.misses).toBe(2);
    });

    it("still loads cache files written without file identity", async () => {
      const filePath = path.join(await makeSkill("skill"), "SKILL.md");
      const cacheFile = path.join(home.homeDir, "cache", "skill-md.json");
      const writer = new SkillMdCache(cacheFile);
      await writer.read(filePath, "skill");
      await writer.save();
      const persisted = JSON.parse(await fs.readFile(cacheFile, "utf8")) as {
        entries: Record<string, { dev?: number; ino?: number }>;
      };
      for (const entry of Object.values(persisted.entries)) {
        delete entry.dev;
        delete entry.ino;
      }
      await fs.writeFile(cacheFile, JSON.stringify(persisted), "utf8");

      const reloaded = await SkillMdCache.load(cacheFile);
      expect((await reloaded.read(filePath, "skill")).name).toBe("demo");
      expect(reloaded.hits).toBe(1);

      // That hit recorded the identity, so a later replacement is noticed.
      const replacement = path.join(home.homeDir, "replacement.md");
      await put(replacement, "---\nname: dem0\n---\n");
      await fs.rename(replacement, filePath);
      expect((await reloaded.read(filePath, "skill")).name).toBe("dem0");
    });
  });
});
