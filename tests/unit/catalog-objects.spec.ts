import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openCatalogDatabase, type CatalogDatabase } from "../../src/core/catalog/db.js";
import { runCatalogFsck } from "../../src/core/catalog/fsck.js";
import {
  checkPackagePortability,
  detectRiskFlags,
  findRejectedDirectories,
  ObjectStore,
  type StoredPackage,
} from "../../src/core/catalog/object-store.js";
import {
  computeTreeDigest,
  serializeTreeDigestManifest,
} from "../../src/core/identity/tree-digest.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import {
  CATALOG_EXCLUDED_DIR_NAMES,
  CATALOG_EXCLUDED_FILE_NAMES,
} from "../../src/shared/contracts/catalog.js";
import type { TreeDigestManifestEntry } from "../../src/shared/contracts/skills.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const IS_POSIX = process.platform !== "win32";
const CAN_DENY_READS = IS_POSIX && process.getuid?.() !== 0;
const NOW = "2026-12-30T00:00:00.000Z";
const SKILL_MD = "---\nname: demo\n---\n";

let home: TmpHome;
let context: AppContext;
let store: ObjectStore;

beforeEach(async () => {
  home = await makeTmpHome();
  context = createAppContext({ homeDir: home.homeDir });
  store = new ObjectStore({
    objectsDir: context.catalogObjectsDir,
    manifestsDir: context.catalogManifestsDir,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await home.cleanup();
});

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function entry(entryPath: string, content = "x"): TreeDigestManifestEntry {
  return {
    path: entryPath,
    type: "file",
    sizeBytes: Buffer.byteLength(content),
    digest: sha256(content),
    executable: false,
  };
}

/** Creates a skill directory; every value is the content of one file. */
async function makePackage(files: Record<string, string> = {}, name = "package"): Promise<string> {
  const dir = path.join(home.homeDir, name);
  for (const [rel, content] of Object.entries({ "SKILL.md": SKILL_MD, ...files })) {
    const file = path.join(dir, ...rel.split("/"));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, "utf8");
  }
  return dir;
}

/** Overwrites a stored file, which is read-only on POSIX. */
async function tamper(filePath: string, content: string): Promise<void> {
  await fs.chmod(filePath, 0o644);
  await fs.writeFile(filePath, content, "utf8");
}

/** Every file below the state directory with its content. */
async function stateFiles(): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const root of [context.catalogObjectsDir, context.catalogManifestsDir]) {
    const names = await fs.readdir(root, { recursive: true }).catch(() => []);
    for (const name of names) {
      const file = path.join(root, name);
      if ((await fs.stat(file)).isFile()) {
        found[file] = await fs.readFile(file, "utf8");
      }
    }
  }
  return found;
}

describe("objects", () => {
  it("stores content once below its digest and verifies it on read", async () => {
    const digest = sha256("hello");
    const bytes = Buffer.from("hello");
    expect(await store.writeObject(bytes)).toEqual({ digest, sizeBytes: 5, reused: false });
    const file = path.join(context.catalogObjectsDir, digest.slice(0, 2), digest);
    expect(store.objectPath(digest)).toBe(file);
    const { mtimeMs, mode } = await fs.stat(file);
    if (IS_POSIX) {
      expect(mode & 0o777 & ~0o444).toBe(0);
    }
    expect(await store.writeObject(bytes)).toEqual({ digest, sizeBytes: 5, reused: true });
    expect((await fs.stat(file)).mtimeMs).toBe(mtimeMs);
    expect((await store.readObject(digest, 5)).toString()).toBe("hello");
    expect(await store.listObjectDigests()).toEqual([digest]);
  });

  it("stores the same content once under concurrent writers", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.writeObject(Buffer.from("same"))),
    );
    expect(new Set(results.map(({ digest }) => digest))).toEqual(new Set([sha256("same")]));
    expect(await fs.readdir(path.dirname(store.objectPath(sha256("same"))))).toHaveLength(1);
  });

  it("refuses altered content and never overwrites it", async () => {
    const digest = sha256("hello");
    await store.writeObject(Buffer.from("hello"));
    for (const altered of ["jello", "hello world", ""]) {
      await tamper(store.objectPath(digest), altered);
      const corrupt = { name: "ObjectStoreError", code: "object-corrupt" };
      await expect(store.writeObject(Buffer.from("hello"))).rejects.toMatchObject(corrupt);
      await expect(store.readObject(digest)).rejects.toMatchObject(corrupt);
      expect(await fs.readFile(store.objectPath(digest), "utf8")).toBe(altered);
    }
  });

  it("checks the recorded size as well", async () => {
    const { digest } = await store.writeObject(Buffer.from("hello"));
    await expect(store.readObject(digest, 6)).rejects.toMatchObject({ code: "object-corrupt" });
  });

  it("rejects anything that is not a digest before touching the disk", async () => {
    const digest = sha256("hello");
    const invalid = [
      "",
      "../../../etc/passwd",
      `../${digest}`,
      `${digest}/..`,
      `${digest}\n`,
      digest.toUpperCase(),
      digest.slice(1),
      `${digest}0`,
    ];
    for (const value of invalid) {
      const rejected = { code: "invalid-digest" };
      await expect(store.readObject(value), value).rejects.toMatchObject(rejected);
      await expect(store.readManifest(value), value).rejects.toMatchObject(rejected);
      await expect(store.inspectObject(value), value).rejects.toMatchObject(rejected);
      expect(() => store.manifestPath(value), value).toThrow(expect.objectContaining(rejected));
    }
  });

  it("reports missing content, and something else in its place", async () => {
    const digest = sha256("hello");
    await expect(store.readObject(digest)).rejects.toMatchObject({ code: "object-missing" });
    await fs.mkdir(store.objectPath(digest), { recursive: true });
    await expect(store.readObject(digest)).rejects.toMatchObject({ code: "unreadable" });
    await expect(store.writeObject(Buffer.from("hello"))).rejects.toMatchObject({
      code: "unreadable",
    });
  });

  it.skipIf(!IS_POSIX)("does not follow a link in place of an object", async () => {
    const digest = sha256("hello");
    const outside = path.join(home.homeDir, "outside");
    await fs.writeFile(outside, "hello");
    await fs.mkdir(path.dirname(store.objectPath(digest)), { recursive: true });
    await fs.symlink(outside, store.objectPath(digest));
    await expect(store.readObject(digest)).rejects.toMatchObject({ code: "unreadable" });
  });

  it("lists digests only, not leftovers of an interrupted write", async () => {
    expect(await store.listObjectDigests()).toEqual([]);
    expect(await store.listManifestDigests()).toEqual([]);
    const { digest } = await store.writeObject(Buffer.from("hello"));
    const { treeDigest } = await store.writeManifest([entry("SKILL.md")]);
    await fs.writeFile(`${store.objectPath(digest)}.tmp-1-2-abcd`, "partial");
    await fs.writeFile(`${store.manifestPath(treeDigest)}.tmp-1-2-abcd`, "partial");
    expect(await store.listObjectDigests()).toEqual([digest]);
    expect(await store.listManifestDigests()).toEqual([treeDigest]);
  });
});

describe("manifests", () => {
  const entries = [entry("b.md", "b"), entry("SKILL.md", "a")];

  it("stores the canonical text whose hash is the tree digest", async () => {
    const serialized = serializeTreeDigestManifest(entries);
    const treeDigest = sha256(serialized);
    expect(await store.writeManifest(entries)).toEqual({ treeDigest, serialized, reused: false });
    expect(await store.writeManifest([...entries].reverse())).toEqual({
      treeDigest,
      serialized,
      reused: true,
    });
    const file = path.join(context.catalogManifestsDir, `${treeDigest}.json`);
    expect(await fs.readFile(file, "utf8")).toBe(serialized);
    expect(await store.readManifest(treeDigest)).toEqual({
      formatVersion: 1,
      algorithm: "sha256",
      treeDigest,
      entries: [entry("SKILL.md", "a"), entry("b.md", "b")],
    });
  });

  it("refuses an altered manifest and never overwrites it", async () => {
    const { treeDigest, serialized } = await store.writeManifest(entries);
    // The second one still describes the same package, only formatted differently.
    for (const altered of ["{}", JSON.stringify(JSON.parse(serialized), null, 2)]) {
      await tamper(store.manifestPath(treeDigest), altered);
      const corrupt = { name: "ObjectStoreError", code: "manifest-corrupt" };
      await expect(store.writeManifest(entries)).rejects.toMatchObject(corrupt);
      await expect(store.readManifest(treeDigest)).rejects.toMatchObject(corrupt);
      expect(await fs.readFile(store.manifestPath(treeDigest), "utf8")).toBe(altered);
    }
  });

  it("refuses manifests that match their digest but are unsafe or unsupported", async () => {
    await expect(store.writeManifest([entry("../escape")])).rejects.toMatchObject({
      code: "manifest-invalid",
    });
    const crafted = [
      JSON.stringify({ formatVersion: 2, algorithm: "sha256", entries: [] }),
      JSON.stringify({ formatVersion: 1, algorithm: "md5", entries: [] }),
      serializeTreeDigestManifest([entry("../escape")]),
      serializeTreeDigestManifest([{ ...entry("a"), digest: "../a" }]),
      "not json",
    ];
    await fs.mkdir(context.catalogManifestsDir, { recursive: true });
    for (const text of crafted) {
      await fs.writeFile(store.manifestPath(sha256(text)), text);
      await expect(store.readManifest(sha256(text)), text).rejects.toMatchObject({
        code: "manifest-invalid",
      });
    }
    await expect(store.readManifest(sha256("absent"))).rejects.toMatchObject({
      code: "manifest-missing",
    });
  });
});

describe("checkPackagePortability", () => {
  const codes = (paths: string[], opts?: { maxBytes?: number; maxEntries?: number }) =>
    checkPackagePortability(
      paths.map((entryPath) => entry(entryPath)),
      opts,
    ).issues.map(({ code }) => code);

  it("accepts ordinary packages", () => {
    const paths = ["SKILL.md", "docs/a.md", "docs/b.md", "scripts/run.sh", ".hidden", "한글.md"];
    expect(checkPackagePortability(paths.map((entryPath) => entry(entryPath)))).toEqual({
      portable: true,
      issues: [],
    });
  });

  it("rejects names Windows cannot represent and paths that escape", () => {
    const unsafe = [
      "CON",
      "docs/nul.txt",
      "trailing.",
      "docs./a",
      "trailing ",
      "a:b",
      "what?.md",
      "../up",
      "docs/../../up",
      "/absolute",
      "C:drive",
      "back\\slash",
      "double//slash",
      "",
    ];
    for (const entryPath of unsafe) {
      expect(codes([entryPath]), entryPath).toEqual(["unsafe-path"]);
    }
  });

  it("rejects paths that collide by case or Unicode normalization", () => {
    expect(codes(["README.md", "readme.md"])).toEqual(["path-collision"]);
    expect(codes(["caf\u00e9.md", "cafe\u0301.md"])).toEqual(["path-collision"]);
    expect(codes(["CAF\u00c9.md", "cafe\u0301.md"])).toEqual(["path-collision"]);
    // Directories merge as well, whatever they contain.
    expect(codes(["Docs/a.md", "docs/b.md"])).toEqual(["path-collision"]);
    expect(codes(["docs", "Docs/a.md"])).toEqual(["path-collision"]);
    expect(codes(["docs", "docs/a.md"])).toEqual(["path-collision"]);
    expect(codes(["a.md", "a.md"])).toEqual(["path-collision"]);
  });

  it("rejects VCS, dependency and environment directories at any depth", () => {
    for (const entryPath of [
      ".git/config",
      "vendor/node_modules/a/index.js",
      ".venv/pyvenv.cfg",
      "tools/venv/bin/python",
      ".GIT/config",
      "sub/.git",
    ]) {
      expect(codes([entryPath]), entryPath).toEqual(["rejected-directory"]);
    }
    expect(codes([".gitignore", "node_modules.md"])).toEqual([]);
  });

  it("enforces both caps", () => {
    expect(codes(["a", "b"], { maxBytes: 2, maxEntries: 2 })).toEqual([]);
    expect(codes(["a", "b"], { maxBytes: 1 })).toEqual(["max-bytes-exceeded"]);
    expect(codes(["a", "b"], { maxEntries: 1 })).toEqual(["max-entries-exceeded"]);
  });
});

describe("detectRiskFlags", () => {
  const none = { hasScripts: false, hasHooks: false, hasMcpConfig: false };
  const flags = (...paths: string[]) => detectRiskFlags(paths.map((entryPath) => entry(entryPath)));

  it("flags scripts, hooks and MCP configuration", () => {
    expect(flags("SKILL.md", "scripts.md", "docs/hooks.md", "docs/mcp.md")).toEqual(none);
    expect(flags("scripts/run.sh")).toEqual({ ...none, hasScripts: true });
    expect(flags("hooks/pre.sh")).toEqual({ ...none, hasHooks: true });
    for (const entryPath of [
      "mcp.json",
      ".mcp.json",
      "config/mcp-config.json",
      "mcp_config.json",
      "mcp/server.py",
      "tools/mcp/server.py",
    ]) {
      expect(flags(entryPath), entryPath).toEqual({ ...none, hasMcpConfig: true });
    }
  });
});

describe("findRejectedDirectories", () => {
  it("finds them at any depth, skipping caches and links", async () => {
    const dir = await makePackage({
      ".git/config": "x",
      "tools/node_modules/a/node_modules/b.js": "x",
      "tools/venv/bin/python": "x",
      "__pycache__/node_modules/x": "x",
      "docs/venv.md": "x",
    });
    if (IS_POSIX) {
      await fs.symlink(path.join(dir, "tools"), path.join(dir, "linked"));
    }
    expect(await findRejectedDirectories(dir)).toEqual([
      ".git",
      "tools/node_modules",
      "tools/venv",
    ]);
  });
});

describe("storeDirectoryPackage", () => {
  it("stores every file and the manifest under the package's own digest", async () => {
    const dir = await makePackage({
      "scripts/run.sh": "echo 1\n",
      "docs/copy.sh": "echo 1\n",
      "mcp.json": "{}",
    });
    const stored = await store.storeDirectoryPackage(dir);
    const expected = await computeTreeDigest(dir);
    expect(stored).toEqual({
      treeDigest: expected.digest,
      entries: expected.entries,
      totalBytes: Buffer.byteLength(`${SKILL_MD}echo 1\necho 1\n{}`),
      fileCount: 4,
      skillMdHash: sha256(SKILL_MD),
      riskFlags: { hasScripts: true, hasHooks: false, hasMcpConfig: true },
      storedObjectCount: 3,
      reusedObjectCount: 1,
      objectRefs: expect.any(Array),
    });
    expect(stored.objectRefs.map(({ blobDigest }) => blobDigest).sort()).toEqual(
      await store.listObjectDigests(),
    );
    expect((await store.readManifest(stored.treeDigest)).entries).toEqual(expected.entries);
    for (const { blobDigest, sizeBytes } of stored.objectRefs) {
      expect(await store.readObject(blobDigest, sizeBytes)).toHaveLength(sizeBytes);
    }
    expect(await store.storeDirectoryPackage(dir)).toMatchObject({
      treeDigest: stored.treeDigest,
      storedObjectCount: 0,
      reusedObjectCount: 4,
    });
  });

  it("ignores regenerable caches exactly like a drift check does", async () => {
    const clean = await store.storeDirectoryPackage(await makePackage());
    const dir = await makePackage({
      ".DS_Store": "finder",
      "docs/.DS_Store": "finder",
      "scripts/__pycache__/run.pyc": "bytecode",
      ".pytest_cache/state": "x",
    });
    const { treeDigest } = await store.storeDirectoryPackage(dir);
    expect(treeDigest).toBe(clean.treeDigest);
    const driftCheck = await computeTreeDigest(dir, {
      excludedDirNames: CATALOG_EXCLUDED_DIR_NAMES,
      excludedFileNames: CATALOG_EXCLUDED_FILE_NAMES,
    });
    expect(driftCheck.digest).toBe(treeDigest);
  });

  it("refuses unsuitable packages without storing anything", async () => {
    const refuse = async (
      expected: { code: string; reasons?: string[] },
      dir: string,
      opts?: Parameters<ObjectStore["storeDirectoryPackage"]>[1],
    ) => {
      await expect(store.storeDirectoryPackage(dir, opts), dir).rejects.toMatchObject({
        name: "ObjectStoreError",
        ...expected,
      });
      expect(await stateFiles()).toEqual({});
    };
    for (const name of [".git", "node_modules", ".venv"]) {
      await refuse(
        { code: "rejected-directory", reasons: [`sub/${name}`] },
        await makePackage({ [`sub/${name}/file`]: "x" }, `with-${name}`),
      );
    }
    const dir = await makePackage({ "a.md": "aaaa", "b.md": "bbbb" });
    await refuse({ code: "incomplete-package", reasons: ["max-entries-exceeded:2"] }, dir, {
      maxEntries: 2,
    });
    await refuse({ code: "incomplete-package", reasons: ["max-bytes-exceeded:20"] }, dir, {
      maxBytes: 20,
    });
    await refuse({ code: "incomplete-package", reasons: ["outside-boundary"] }, dir, {
      boundaryRealDirs: [path.join(home.homeDir, "elsewhere")],
    });
    await refuse({ code: "incomplete-package" }, path.join(home.homeDir, "no-such-dir"));
    await fs.rm(path.join(dir, "SKILL.md"));
    await refuse({ code: "missing-skill-md" }, dir);
  });

  it.skipIf(!IS_POSIX)("refuses names other systems cannot represent, and links", async () => {
    const reserved = await makePackage({ "docs/aux.md": "x", "a:b": "x" }, "reserved");
    await expect(store.storeDirectoryPackage(reserved)).rejects.toMatchObject({
      code: "unportable-package",
      reasons: [expect.stringContaining("a:b"), expect.stringContaining("docs/aux.md")],
    });
    const linked = await makePackage({}, "linked");
    await fs.symlink(path.join(reserved, "SKILL.md"), path.join(linked, "link.md"));
    await expect(store.storeDirectoryPackage(linked)).rejects.toMatchObject({
      code: "incomplete-package",
      reasons: ["internal-symlink:link.md"],
    });
    expect(await stateFiles()).toEqual({});
  });

  it.skipIf(!IS_POSIX)("accepts a package reached through a link", async () => {
    const dir = await makePackage();
    const link = path.join(home.homeDir, "link");
    await fs.symlink(dir, link);
    const stored = await store.storeDirectoryPackage(link, { boundaryRealDirs: [home.homeDir] });
    expect(stored.treeDigest).toBe((await computeTreeDigest(dir)).digest);
  });

  it("notices a file that changes between being checked and being copied", async () => {
    const dir = await makePackage({ "a.md": "before" });
    const target = path.join(dir, "a.md");
    const realOpen = fs.open.bind(fs);
    // Same length, so only the content gives it away; then a different length.
    for (const [index, after] of ["after!", "much longer than before"].entries()) {
      await fs.writeFile(target, "before");
      let opens = 0;
      const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        if (args[0] === target && (opens += 1) === 2) {
          await fs.writeFile(target, after);
        }
        return realOpen(...args);
      });
      await expect(store.storeDirectoryPackage(dir), String(index)).rejects.toMatchObject({
        code: "changed-during-import",
      });
      spy.mockRestore();
      expect(await store.listManifestDigests()).toEqual([]);
      expect(await store.listObjectDigests()).not.toContain(sha256(after));
    }
  });
});

describe("runCatalogFsck", () => {
  let db: CatalogDatabase;

  beforeEach(async () => {
    db = await openCatalogDatabase({ dbFile: ":memory:", backupsDir: context.catalogBackupsDir });
  });

  afterEach(() => {
    db.close();
  });

  /** Commits the rows an import would, after its files are stored. */
  function commit(stored: StoredPackage, skillId: string, revisionId: string): void {
    db.transaction(() => {
      db.run(
        `INSERT INTO skills (skill_id, slug, display_name, lifecycle_state, head_revision_id,
           created_at, updated_at) VALUES (?, 'demo', 'Demo', 'active', ?, ?, ?)`,
        skillId,
        revisionId,
        NOW,
        NOW,
      );
      db.run(
        `INSERT INTO skill_revisions (revision_id, skill_id, parent_revision_ids, tree_digest,
           manifest_format, skill_md_hash, file_count, total_bytes, entry_name, has_scripts,
           has_hooks, has_mcp_config, created_at)
         VALUES (?, ?, '[]', ?, 1, ?, ?, ?, 'demo', 0, 0, 0, ?)`,
        revisionId,
        skillId,
        stored.treeDigest,
        stored.skillMdHash,
        stored.fileCount,
        stored.totalBytes,
        NOW,
      );
      for (const { blobDigest, sizeBytes } of stored.objectRefs) {
        db.run("INSERT OR IGNORE INTO object_refs VALUES (?, ?, ?)", blobDigest, sizeBytes, NOW);
      }
    });
  }

  async function importPackage(files: Record<string, string> = { "a.md": "aaaa" }) {
    const stored = await store.storeDirectoryPackage(await makePackage(files));
    commit(stored, "skill-1", "rev-1");
    return stored;
  }

  /** Runs fsck and proves that it changed neither files nor rows. */
  async function fsck() {
    const files = await stateFiles();
    const changes = () => db.get("SELECT total_changes() AS total")?.["total"];
    const before = changes();
    const report = await runCatalogFsck(db, store, { now: () => new Date(NOW) });
    expect(await stateFiles()).toEqual(files);
    expect(changes()).toBe(before);
    return report;
  }

  const issue = (code: string, subject: string, severity = "error") =>
    expect.objectContaining({ code, subject, severity });

  it("passes an empty and a healthy catalog", async () => {
    expect(await fsck()).toMatchObject({ ok: true, issues: [], checkedRevisions: 0 });
    const stored = await importPackage();
    // A second skill with the same content shares its manifest and blobs.
    commit(stored, "skill-2", "rev-2");
    expect(await fsck()).toEqual({
      ok: true,
      checkedAt: NOW,
      checkedRevisions: 2,
      checkedManifests: 1,
      checkedObjects: 2,
      orphanObjectDigests: [],
      orphanManifestDigests: [],
      issues: [],
    });
  });

  it("reports a missing and an altered object", async () => {
    await importPackage({ "a.md": "aaaa", "b.md": "bbbb", "c.md": "cccc" });
    await fs.rm(store.objectPath(sha256("aaaa")), { force: true });
    await tamper(store.objectPath(sha256("bbbb")), "BBBB");
    await tamper(store.objectPath(sha256("cccc")), "longer than before");
    const report = await fsck();
    expect(report.ok).toBe(false);
    expect(report.issues).toHaveLength(4);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        issue("missing-object", sha256("aaaa")),
        issue("object-digest-mismatch", sha256("bbbb")),
        issue("object-size-mismatch", sha256("cccc")),
        issue("object-digest-mismatch", sha256("cccc")),
      ]),
    );
  });

  it("checks object_refs that no manifest mentions, and their recorded size", async () => {
    const absent = sha256("never stored");
    db.run("INSERT INTO object_refs VALUES (?, 5, ?)", absent, NOW);
    db.run("INSERT INTO object_refs VALUES ('../../etc/passwd', 5, ?)", NOW);
    const { digest } = await store.writeObject(Buffer.from("hello"));
    db.run("INSERT INTO object_refs VALUES (?, 6, ?)", digest, NOW);
    const report = await fsck();
    expect(report.issues).toHaveLength(3);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        issue("missing-object", absent),
        issue("object-digest-mismatch", "../../etc/passwd"),
        issue("object-size-mismatch", digest),
      ]),
    );
  });

  it("reports a missing, an altered and an invalid manifest", async () => {
    const { treeDigest } = await importPackage();
    const file = store.manifestPath(treeDigest);
    await tamper(file, serializeTreeDigestManifest([entry("SKILL.md")]));
    expect((await fsck()).issues).toEqual([issue("manifest-digest-mismatch", treeDigest)]);
    await tamper(file, "{ not json");
    expect((await fsck()).issues).toEqual([issue("manifest-invalid", treeDigest)]);
    await fs.rm(file, { force: true });
    const report = await fsck();
    expect(report.issues).toEqual([issue("missing-manifest", treeDigest)]);
    expect(report.ok).toBe(false);
  });

  it.skipIf(!CAN_DENY_READS)("reports what it is not allowed to read", async () => {
    const { treeDigest } = await importPackage();
    const files = [store.manifestPath(treeDigest), store.objectPath(sha256("aaaa"))];
    for (const file of files) {
      await fs.chmod(file, 0);
    }
    const { issues } = await runCatalogFsck(db, store);
    expect(issues).toEqual([
      issue("missing-manifest", treeDigest),
      issue("missing-object", sha256("aaaa")),
    ]);
    expect(issues[0]?.message).toContain("EACCES");
  });

  it("reports a head revision that is absent or belongs to another skill", async () => {
    const stored = await importPackage();
    commit(stored, "skill-2", "rev-2");
    db.run("UPDATE skills SET head_revision_id = 'rev-1' WHERE skill_id = 'skill-2'");
    expect((await fsck()).issues).toEqual([issue("head-revision-mismatch", "skill-2")]);
    db.run("UPDATE skills SET head_revision_id = 'gone' WHERE skill_id = 'skill-2'");
    expect((await fsck()).issues).toEqual([issue("head-revision-mismatch", "skill-2")]);
    db.run("UPDATE skills SET head_revision_id = NULL WHERE skill_id = 'skill-2'");
    expect((await fsck()).ok).toBe(true);
  });

  it("reports rows that refer to nothing, without guessing at orphans", async () => {
    const { treeDigest } = await importPackage();
    // As left behind by a tool that does not enforce foreign keys.
    db.exec("PRAGMA foreign_keys = OFF");
    db.run(
      `INSERT INTO managed_installations (installation_id, skill_id, installed_revision_id,
         installed_tree_digest, lexical_path, real_path, scope, deploy_mode, drift_state,
         created_at, updated_at)
       VALUES ('inst-1', 'skill-1', 'gone', ?, '/a', '/a', 'global', 'copy', 'current', ?, ?)`,
      treeDigest,
      NOW,
      NOW,
    );
    await store.writeObject(Buffer.from("may belong to the lost revision"));
    expect(db.integrityCheck().ok).toBe(true);
    const report = await fsck();
    expect(report).toMatchObject({ ok: false, checkedRevisions: 1, orphanObjectDigests: [] });
    expect(report.issues).toEqual([issue("db-integrity-failed", "catalog.db")]);
    expect(report.issues[0]!.message).toBe(
      "row 1 of managed_installations refers to a row of skill_revisions that does not exist",
    );
  });

  it("lists orphans as warnings and leaves them alone", async () => {
    await importPackage();
    const { digest } = await store.writeObject(Buffer.from("left by a crashed import"));
    const { treeDigest } = await store.writeManifest([entry("SKILL.md", "never committed")]);
    const report = await fsck();
    expect(report).toMatchObject({
      ok: true,
      orphanObjectDigests: [digest],
      orphanManifestDigests: [treeDigest],
    });
    expect(report.issues).toEqual([
      issue("orphan-manifest", treeDigest, "warning"),
      issue("orphan-object", digest, "warning"),
    ]);
  });

  it("does not call a blob an orphan when only a manifest mentions it", async () => {
    await importPackage();
    db.run("DELETE FROM object_refs");
    expect(await fsck()).toMatchObject({ ok: true, issues: [], checkedObjects: 2 });
  });

  it("reports a damaged database without guessing at orphans", async () => {
    await store.writeObject(Buffer.from("belongs to a lost row"));
    await fs.writeFile(context.catalogDbFile, "not a database, but long enough to look at");
    const damaged = await openCatalogDatabase({
      dbFile: context.catalogDbFile,
      backupsDir: context.catalogBackupsDir,
    });
    const report = await runCatalogFsck(damaged, store);
    damaged.close();
    expect(report).toMatchObject({ ok: false, orphanObjectDigests: [] });
    expect(report.issues).toEqual([issue("db-integrity-failed", "catalog.db")]);
  });
});
