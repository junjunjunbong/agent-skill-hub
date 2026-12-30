import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateRootPath } from "../../src/core/platform-registry/status.js";
import {
  checkSafeRelativePath,
  resolveLiveBoundaries,
  safeOpenReadVerified,
  verifyPathWithinBoundaries,
  type BoundarySet,
} from "../../src/core/storage/boundary.js";
import { SUPPORTED_OS, toSupportedOs } from "../../src/shared/os.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const isPosix = process.platform !== "win32";

const homes: TmpHome[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

async function newDir(): Promise<string> {
  const home = await makeTmpHome();
  homes.push(home);
  return home.homeDir;
}

function boundariesOf(
  homeDir: string,
  extra: { projectPaths?: string[]; approvedRootPaths?: string[]; includeHome?: boolean } = {},
): Promise<BoundarySet> {
  return resolveLiveBoundaries({ homeDir, projectPaths: [], approvedRootPaths: [], ...extra });
}

describe("resolveLiveBoundaries", () => {
  it("skips missing and non-directory entries", async () => {
    const homeDir = await newDir();
    const project = await makeDir(await newDir(), "project");
    const file = path.join(homeDir, "file.txt");
    await fs.writeFile(file, "x", "utf8");
    const set = await boundariesOf(homeDir, {
      projectPaths: [project, path.join(homeDir, "missing")],
      approvedRootPaths: [file],
    });
    expect(set).toEqual({ lexical: [homeDir, project], real: [homeDir, project] });
  });

  it("leaves the home directory out on request", async () => {
    const homeDir = await newDir();
    expect(await boundariesOf(homeDir, { includeHome: false })).toEqual({ lexical: [], real: [] });
  });

  it.skipIf(!isPosix)("re-resolves a boundary that is a symlink on every call", async () => {
    const homeDir = await newDir();
    const first = await makeDir(await newDir(), "first");
    const second = await makeDir(await newDir(), "second");
    const link = path.join(homeDir, "root");
    await fs.symlink(first, link);
    const opts = { approvedRootPaths: [link], includeHome: false };
    expect((await boundariesOf(homeDir, opts)).real).toEqual([first]);
    await fs.rm(link);
    await fs.symlink(second, link);
    expect((await boundariesOf(homeDir, opts)).real).toEqual([second]);
  });
});

describe("verifyPathWithinBoundaries", () => {
  it("allows an existing path and reports a missing one", async () => {
    const homeDir = await newDir();
    const boundaries = await boundariesOf(homeDir);
    const file = path.join(homeDir, "a.md");
    await fs.writeFile(file, "x", "utf8");
    expect(await verifyPathWithinBoundaries(file, boundaries, HOST_OS)).toEqual({
      allowed: true,
      realPath: file,
    });
    expect(
      await verifyPathWithinBoundaries(path.join(homeDir, "gone.md"), boundaries, HOST_OS),
    ).toEqual({ allowed: false, reason: "not-found" });
  });

  it("rejects NUL bytes and paths that are not absolute", async () => {
    const homeDir = await newDir();
    const boundaries = await boundariesOf(homeDir);
    for (const bad of [`${homeDir}/a\0.md`, "a.md", ""]) {
      expect(await verifyPathWithinBoundaries(bad, boundaries, HOST_OS)).toEqual({
        allowed: false,
        reason: "invalid-path",
      });
    }
  });

  it("rejects lexical escapes the same way whether or not the target exists", async () => {
    const homeDir = await newDir();
    const outside = await newDir();
    await fs.writeFile(path.join(outside, "real.md"), "secret", "utf8");
    const boundaries = await boundariesOf(homeDir);
    for (const escape of [
      path.join(outside, "real.md"),
      path.join(outside, "missing.md"),
      `${homeDir}/../${path.basename(outside)}/real.md`,
      `${homeDir}-sibling/a.md`,
    ]) {
      expect(await verifyPathWithinBoundaries(escape, boundaries, HOST_OS), escape).toEqual({
        allowed: false,
        reason: "outside-boundary",
      });
    }
  });

  it.skipIf(!isPosix)("rejects symlink escapes until the target is approved", async () => {
    const homeDir = await newDir();
    const outside = await newDir();
    await addSkill(outside, ".", "demo");
    await fs.symlink(path.join(outside, "demo"), path.join(homeDir, "demo"));
    const file = path.join(homeDir, "demo", "SKILL.md");

    expect(await verifyPathWithinBoundaries(file, await boundariesOf(homeDir), HOST_OS)).toEqual({
      allowed: false,
      reason: "outside-boundary",
    });
    const approved = await boundariesOf(homeDir, { approvedRootPaths: [outside] });
    expect(await verifyPathWithinBoundaries(file, approved, HOST_OS)).toEqual({
      allowed: true,
      realPath: path.join(outside, "demo", "SKILL.md"),
    });
  });
});

describe("safeOpenReadVerified", () => {
  it("returns content, size and the raw bytes", async () => {
    const homeDir = await newDir();
    const file = path.join(homeDir, "a.md");
    await fs.writeFile(file, "héllo", "utf8");
    expect(await safeOpenReadVerified(file, await boundariesOf(homeDir), HOST_OS)).toEqual({
      allowed: true,
      realPath: file,
      sizeBytes: 6,
      truncated: false,
      content: "héllo",
      buffer: Buffer.from("héllo"),
    });
  });

  it("truncates at maxBytes and still reports the full size", async () => {
    const homeDir = await newDir();
    const file = path.join(homeDir, "a.md");
    await fs.writeFile(file, "0123456789", "utf8");
    const boundaries = await boundariesOf(homeDir);
    expect(await safeOpenReadVerified(file, boundaries, HOST_OS, { maxBytes: 4 })).toMatchObject({
      allowed: true,
      content: "0123",
      sizeBytes: 10,
      truncated: true,
    });
    // Exactly at the limit is complete, not truncated.
    expect(await safeOpenReadVerified(file, boundaries, HOST_OS, { maxBytes: 10 })).toMatchObject({
      allowed: true,
      content: "0123456789",
      truncated: false,
    });
  });

  it("refuses directories", async () => {
    const homeDir = await newDir();
    const dir = await makeDir(homeDir, "SKILL.md");
    expect(await safeOpenReadVerified(dir, await boundariesOf(homeDir), HOST_OS)).toEqual({
      allowed: false,
      reason: "not-regular-file",
    });
  });

  it.skipIf(!isPosix)("refuses a FIFO without blocking on it", async () => {
    const homeDir = await newDir();
    const fifo = path.join(homeDir, "SKILL.md");
    execFileSync("mkfifo", [fifo]);
    expect(await safeOpenReadVerified(fifo, await boundariesOf(homeDir), HOST_OS)).toEqual({
      allowed: false,
      reason: "not-regular-file",
    });
  });

  it.skipIf(!isPosix)("reads a SKILL.md that links inside the boundary, not outside", async () => {
    const homeDir = await newDir();
    const outside = path.join(await newDir(), "secret.md");
    await fs.writeFile(outside, "secret", "utf8");
    const target = path.join(homeDir, "shared.md");
    await fs.writeFile(target, "shared", "utf8");
    const link = path.join(homeDir, "SKILL.md");
    const boundaries = await boundariesOf(homeDir);

    await fs.symlink(target, link);
    expect(await safeOpenReadVerified(link, boundaries, HOST_OS)).toMatchObject({
      allowed: true,
      realPath: target,
      content: "shared",
    });
    await fs.rm(link);
    await fs.symlink(outside, link);
    expect(await safeOpenReadVerified(link, boundaries, HOST_OS)).toEqual({
      allowed: false,
      reason: "outside-boundary",
    });
  });

  describe.skipIf(!isPosix)("when the path is swapped during the open", () => {
    /** `skills/demo/SKILL.md` in home plus a look-alike tree outside it. */
    async function swapFixture() {
      const homeDir = await newDir();
      const outside = await newDir();
      await addSkill(homeDir, "skills", "demo");
      await addSkill(outside, "skills", "demo");
      await fs.writeFile(path.join(outside, "skills", "demo", "SKILL.md"), "secret", "utf8");
      const skillDir = path.join(homeDir, "skills", "demo");
      return {
        boundaries: await boundariesOf(homeDir),
        skillDir,
        parkedDir: path.join(homeDir, "skills", "parked"),
        outsideDir: path.join(outside, "skills", "demo"),
        file: path.join(skillDir, "SKILL.md"),
      };
    }

    /** Runs hooks around the first open, i.e. right after the path check. */
    function aroundFirstOpen(before: () => Promise<void>, after?: () => Promise<void>): void {
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
        await before();
        const handle = await realOpen(...args);
        await after?.();
        return handle;
      });
    }

    const refused = { allowed: false, reason: "outside-boundary" };

    it("refuses a final component replaced by a symlink", async () => {
      const { boundaries, file, outsideDir } = await swapFixture();
      aroundFirstOpen(async () => {
        await fs.rm(file);
        await fs.symlink(path.join(outsideDir, "SKILL.md"), file);
      });
      expect(await safeOpenReadVerified(file, boundaries, HOST_OS)).toEqual(refused);
    });

    it("refuses a file replaced by a FIFO without blocking on it", async () => {
      const { boundaries, file } = await swapFixture();
      aroundFirstOpen(async () => {
        await fs.rm(file);
        execFileSync("mkfifo", [file]);
      });
      expect(await safeOpenReadVerified(file, boundaries, HOST_OS)).toEqual({
        allowed: false,
        reason: "not-regular-file",
      });
    });

    it("refuses a parent directory replaced by a symlink", async () => {
      const { boundaries, file, skillDir, parkedDir, outsideDir } = await swapFixture();
      aroundFirstOpen(async () => {
        await fs.rename(skillDir, parkedDir);
        await fs.symlink(outsideDir, skillDir);
      });
      expect(await safeOpenReadVerified(file, boundaries, HOST_OS)).toEqual(refused);
    });

    it("refuses by (dev, ino) when the swap is undone before the path is re-checked", async () => {
      const { boundaries, file, skillDir, parkedDir, outsideDir } = await swapFixture();
      aroundFirstOpen(
        async () => {
          await fs.rename(skillDir, parkedDir);
          await fs.symlink(outsideDir, skillDir);
        },
        async () => {
          await fs.rm(skillDir);
          await fs.rename(parkedDir, skillDir);
        },
      );
      expect(await safeOpenReadVerified(file, boundaries, HOST_OS)).toEqual(refused);
    });
  });
});

describe("checkSafeRelativePath", () => {
  it("accepts ordinary nested paths on every OS", () => {
    for (const os of SUPPORTED_OS) {
      for (const good of [
        "SKILL.md",
        "scripts/run.sh",
        ".hidden/file",
        "a..b/c",
        "console.md",
        "com10.txt",
        "한글/파일.md",
      ]) {
        expect(checkSafeRelativePath(good, os), `${os} ${good}`).toEqual({ allowed: true });
      }
    }
  });

  it("rejects paths that are unsafe on any OS", () => {
    const cases: Array<[string, string]> = [
      ["", "empty"],
      ["a//b", "empty"],
      ["a/", "empty"],
      ["a\0b", "nul-byte"],
      ["..", "traversal"],
      ["../x", "traversal"],
      ["a/../../x", "traversal"],
      ["a\\..\\x", "traversal"],
      ["/etc/passwd", "absolute"],
      ["\\windows", "absolute"],
      ["C:\\x", "absolute"],
      ["c:/x", "absolute"],
      ["C:x", "absolute"],
      ["\\\\server\\share", "absolute"],
      ["//server/share", "absolute"],
      ["\\\\?\\C:\\x", "absolute"],
      ["CON", "reserved-name"],
      ["nul.txt", "reserved-name"],
      ["docs/Aux.tar.gz", "reserved-name"],
      ["PRN", "reserved-name"],
      ["com1", "reserved-name"],
      ["LPT9.md", "reserved-name"],
      ["nul .txt", "reserved-name"],
      ["a.", "trailing-dot-or-space"],
      ["dir /x", "trailing-dot-or-space"],
      ["./x", "trailing-dot-or-space"],
      [".. /x", "trailing-dot-or-space"],
    ];
    for (const os of SUPPORTED_OS) {
      for (const [bad, reason] of cases) {
        expect(checkSafeRelativePath(bad, os), `${os} ${JSON.stringify(bad)}`).toEqual({
          allowed: false,
          reason,
        });
      }
    }
  });

  it("rejects stream syntax and wildcard characters only for Windows", () => {
    for (const name of ["SKILL.md:evil", "what?.md", "tab\there"]) {
      expect(checkSafeRelativePath(name, "win32")).toEqual({
        allowed: false,
        reason: "invalid-character",
      });
      expect(checkSafeRelativePath(name, "linux")).toEqual({ allowed: true });
    }
  });
});

describe.skipIf(!isPosix)("evaluateRootPath with additional approved boundaries", () => {
  it("scans a root symlinked to an approved directory, and only then", async () => {
    const homeDir = await newDir();
    const shared = await newDir();
    const unrelated = await newDir();
    await addSkill(shared, "skills", "demo");
    const root = path.join(homeDir, ".claude", "skills");
    await makeDir(homeDir, ".claude");
    await fs.symlink(path.join(shared, "skills"), root);
    // An approval that is itself reached through a link must resolve first.
    const alias = path.join(unrelated, "alias");
    await fs.symlink(shared, alias);

    const evaluate = async (additionalBoundaryDirs?: string[]) =>
      evaluateRootPath(root, {
        homeDir,
        os: HOST_OS,
        ...(additionalBoundaryDirs === undefined ? {} : { additionalBoundaryDirs }),
      });

    for (const approved of [shared, alias]) {
      expect(await evaluate([approved])).toMatchObject({
        status: "exists-with-skills",
        linkType: "symlink",
        skillDirCount: 1,
      });
    }
    for (const notApproved of [undefined, [], [unrelated], [path.join(shared, "missing")]]) {
      expect(await evaluate(notApproved)).toMatchObject({
        status: "external-symlink",
        skillDirCount: null,
      });
    }
  });
});
