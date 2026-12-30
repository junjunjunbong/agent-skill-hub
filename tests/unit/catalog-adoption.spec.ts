import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_DIGEST_EXCLUSIONS,
  CatalogService,
  CatalogStore,
  CatalogStoreError,
  CatalogSuspendedError,
  cleanupStaleStagingDirs,
  detectUntrackedMarker,
  extractSkillToDirectory,
  HUB_MANAGED_MARKER,
  importDirectoryToCatalog,
  inspectManagedInstallation,
  MAX_EVENT_DETAIL_CHARS,
  ObjectStore,
  openCatalogDatabase,
  readHubManagedMarker,
  sanitizeSlug,
  stageDirectoryCopy,
  stripControlChars,
  withCatalogLock,
  writeHubManagedMarker,
  type CatalogDatabase,
  type CatalogServiceDeps,
  type ImportDirectoryOptions,
  type StageDirectoryOptions,
} from "../../src/core/catalog/index.js";
import { computeTreeDigest } from "../../src/core/identity/tree-digest.js";
import { normalizePathForId } from "../../src/core/paths.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import { ApprovedRootStore } from "../../src/core/storage/approved-roots.js";
import type {
  CatalogRevisionDto,
  ManagedInstallationDto,
} from "../../src/shared/contracts/catalog.js";
import type { OperationPermission } from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../src/shared/contracts/skills.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { addSkill, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const IS_POSIX = process.platform !== "win32";
const CAN_DENY_READS = IS_POSIX && process.getuid?.() !== 0;
const HOST_OS = toSupportedOs(process.platform);
const NOW = "2026-12-30T00:00:00.000Z";
const LATER = "2026-12-31T00:00:00.000Z";
const TREE = "a".repeat(64);
/** What a new catalog has recorded: one step per schema version. */
const CREATED = ["catalog_initialized", "catalog_migrated"];
const MARKER_BODY = JSON.stringify({ shipped: "by a download" });

const homes: TmpHome[] = [];
const databases: CatalogDatabase[] = [];
let homeDir: string;
let context: AppContext;
let objectStore: ObjectStore;

beforeEach(async () => {
  homeDir = await newHome();
  context = createAppContext({ homeDir });
  objectStore = new ObjectStore({
    objectsDir: context.catalogObjectsDir,
    manifestsDir: context.catalogManifestsDir,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Windows cannot delete a database that is still open.
  for (const db of databases.splice(0)) {
    db.close();
  }
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

async function newHome(): Promise<string> {
  const home = await makeTmpHome("agent-skill-hub-adoption-");
  homes.push(home);
  return home.homeDir;
}

/** Opens the catalog file directly; close it before a service writes. */
async function openCatalog(): Promise<{ db: CatalogDatabase; store: CatalogStore }> {
  const db = await openCatalogDatabase({
    dbFile: context.catalogDbFile,
    backupsDir: context.catalogBackupsDir,
  });
  databases.push(db);
  return { db, store: new CatalogStore(db) };
}

/** Runs one check against the catalog file and closes it again. */
async function withStore<T>(fn: (store: CatalogStore, db: CatalogDatabase) => T): Promise<T> {
  const { db, store } = await openCatalog();
  try {
    return fn(store, db);
  } finally {
    db.close();
  }
}

const eventTypes = (store: CatalogStore) =>
  store
    .listEvents()
    .map(({ eventType }) => eventType)
    .reverse();

async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split("/"));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, "utf8");
  }
}

/** A skill below `~/.claude/skills`, where a scan finds it. */
async function makeSkill(name = "demo", files: Record<string, string> = {}): Promise<string> {
  const dir = await addSkill(homeDir, ".claude/skills", name);
  await write(dir, files);
  return dir;
}

/** Path, mode, times and content of everything below a directory. */
async function fingerprint(
  dir: string,
): Promise<Record<string, { mode: number; mtimeMs: number; ino: number; content: string }>> {
  const found: Awaited<ReturnType<typeof fingerprint>> = {};
  for (const rel of ["", ...(await fs.readdir(dir, { recursive: true }))].sort()) {
    const absolute = path.join(dir, rel);
    const { mode, mtimeMs, ino } = await fs.lstat(absolute);
    const content = (await fs.lstat(absolute)).isFile() ? await fs.readFile(absolute, "utf8") : "";
    found[rel] = { mode, mtimeMs, ino, content };
  }
  return found;
}

const exists = (target: string): Promise<boolean> =>
  fs.lstat(target).then(
    () => true,
    () => false,
  );

const stagingEntries = () => fs.readdir(context.catalogStagingDir).catch(() => [] as string[]);

const coded = (code: string, extra: Record<string, unknown> = {}) =>
  expect.objectContaining({ code, ...extra });

const serviceError = (code: string) => coded(code, { name: "CatalogServiceError" });

/** A service on real stores whose snapshot comes from a real scan. */
class World {
  readonly permissions = new PermissionPolicyStore(context.permissionsFile, { homeDir });
  readonly approvedRoots = new ApprovedRootStore(context.approvedRootsFile, homeDir, HOST_OS);
  snapshot: ScanSnapshot | null = null;

  service(over: Partial<CatalogServiceDeps> = {}): CatalogService {
    return new CatalogService({
      context,
      permissions: this.permissions,
      projects: { list: () => [] },
      approvedRoots: this.approvedRoots,
      getSnapshot: () => this.snapshot,
      ...over,
    });
  }

  async scan(): Promise<ScanSnapshot> {
    this.snapshot = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      approvedRoots: this.approvedRoots.list(),
      cache: new SkillMdCache(null),
    });
    return this.snapshot;
  }

  /** Scans and returns the instance found at a path. */
  async observe(lexicalPath: string): Promise<SkillInstanceDto> {
    const { instances } = await this.scan();
    const instance = instances.find((entry) => entry.lexicalPath === lexicalPath);
    expect(instance, `not scanned: ${lexicalPath}`).toBeDefined();
    return instance!;
  }

  grant(rootPath: string, ...permissions: OperationPermission[]) {
    return this.permissions.grant({ rootPath, permissions });
  }

  /** Grants, scans and adopts in one go. */
  async adopt(dir: string, over: { writeMarker?: boolean; skillId?: string } = {}) {
    await this.grant(dir, "install-managed");
    const { id } = await this.observe(dir);
    return this.service().adoptInPlace({ instanceId: id, confirm: true, ...over });
  }
}

describe("CatalogStore", () => {
  let db: CatalogDatabase;
  let store: CatalogStore;

  beforeEach(async () => {
    db = await openCatalogDatabase({ dbFile: ":memory:", backupsDir: context.catalogBackupsDir });
    databases.push(db);
    store = new CatalogStore(db);
    store.createSkill({ skillId: "skill-1", slug: "one", displayName: "One", now: NOW });
    store.createSkill({ skillId: "skill-2", slug: "two", displayName: "Two", now: NOW });
  });

  const revision = (over: Partial<CatalogRevisionDto> = {}): CatalogRevisionDto => ({
    revisionId: "rev-1",
    skillId: "skill-1",
    parentRevisionIds: [],
    treeDigest: TREE,
    manifestFormat: 1,
    skillMdHash: "b".repeat(64),
    fileCount: 2,
    totalBytes: 20,
    entryName: "one",
    hasScripts: true,
    hasHooks: false,
    hasMcpConfig: true,
    sourceId: null,
    note: null,
    createdAt: NOW,
    ...over,
  });

  const installation = (over: Partial<ManagedInstallationDto> = {}): ManagedInstallationDto => ({
    installationId: "inst-1",
    skillId: "skill-1",
    installedRevisionId: "rev-1",
    installedTreeDigest: TREE,
    lexicalPath: "/skills/one",
    realPath: "/real/skills/one",
    rootId: null,
    platformId: null,
    scope: "global",
    deployMode: "copy",
    markerNonce: null,
    lastMarkerStatus: null,
    driftState: "current",
    lastVerifiedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  });

  it("round-trips every entity unchanged", () => {
    const source = store.createSource({
      sourceId: "src-1",
      kind: "local-unmanaged",
      upstreamRef: null,
      localOrigin: "/origin",
      trustState: "local-trusted",
      now: NOW,
    });
    const rev = store.insertRevision(revision({ sourceId: "src-1", note: "first" }));
    const inst = store.createInstallation(installation());
    expect(store.getSource("src-1")).toEqual(source);
    expect(store.listSourcesForSkill("skill-1")).toEqual([source]);
    expect(store.listSourcesForSkill("skill-2")).toEqual([]);
    expect(store.getRevision("rev-1")).toEqual(rev);
    expect(rev).toEqual(revision({ sourceId: "src-1", note: "first" }));
    expect(store.getInstallation("inst-1")).toEqual(inst);
    expect(inst).toEqual(installation());
    expect(store.getSkill("skill-1")).toStrictEqual({
      skillId: "skill-1",
      slug: "one",
      displayName: "One",
      lifecycleState: "active",
      headRevisionId: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect([store.getSkill("x"), store.getSource("x"), store.getRevision("x")]).toEqual([
      null,
      null,
      null,
    ]);
    expect(store.getInstallation("x")).toBeNull();
  });

  it("sorts parents, so that their order cannot hide a duplicate", () => {
    const first = store.insertRevision(revision({ parentRevisionIds: ["p-b", "p-a", "p-b"] }));
    expect(first.parentRevisionIds).toEqual(["p-a", "p-b"]);
    expect(store.getRevision("rev-1")?.parentRevisionIds).toEqual(["p-a", "p-b"]);
    expect(() =>
      store.insertRevision(revision({ revisionId: "rev-2", parentRevisionIds: ["p-a", "p-b"] })),
    ).toThrow(coded("duplicate-revision", { name: "CatalogStoreError" }));
    store.insertRevision(revision({ revisionId: "rev-3", parentRevisionIds: ["p-a"] }));
    store.insertRevision(revision({ revisionId: "rev-4", skillId: "skill-2" }));
    // Any other constraint keeps its own error.
    expect(() => store.insertRevision(revision({ treeDigest: "c".repeat(64) }))).toThrow(
      coded("constraint", { name: "CatalogDbError" }),
    );
    expect(store.listRevisionsForSkill("skill-1").map((rev) => rev.revisionId)).toEqual([
      "rev-3",
      "rev-1",
    ]);
  });

  it("only accepts a head that is a revision of the same skill", () => {
    store.insertRevision(revision());
    store.setHeadRevision("skill-1", "rev-1", LATER);
    expect(store.getSkill("skill-1")).toMatchObject({ headRevisionId: "rev-1", updatedAt: LATER });
    for (const [skillId, revisionId, code] of [
      ["skill-2", "rev-1", "revision-skill-mismatch"],
      ["skill-1", "nope", "revision-not-found"],
      ["nope", "rev-1", "revision-skill-mismatch"],
    ] as const) {
      expect(() => store.setHeadRevision(skillId, revisionId, LATER)).toThrow(coded(code));
    }
    expect(store.getSkill("skill-2")?.headRevisionId).toBeNull();
  });

  it("retires a skill once and keeps everything it had", () => {
    store.insertRevision(revision());
    store.createInstallation(installation());
    expect(store.retireSkill("skill-1", LATER)).toMatchObject({
      lifecycleState: "retired",
      updatedAt: LATER,
    });
    store.retireSkill("skill-1", "2027-01-01T00:00:00.000Z");
    expect(store.getSkill("skill-1")?.updatedAt).toBe(LATER);
    expect(eventTypes(store)).toEqual([...CREATED, "skill_retired"]);
    expect(store.listRevisionsForSkill("skill-1")).toHaveLength(1);
    expect(store.listInstallations()).toHaveLength(1);
    expect(store.listSkills().map((skill) => skill.skillId)).toEqual(["skill-2"]);
    expect(store.listSkills({ includeRetired: true })).toHaveLength(2);
    expect(() => store.retireSkill("nope", LATER)).toThrow(coded("skill-not-found"));
  });

  it("summarizes skills with all five drift states", () => {
    store.insertRevision(revision());
    store.setHeadRevision("skill-1", "rev-1", NOW);
    const states = ["current", "drifted", "drifted", "missing", "unverified", "replaced"] as const;
    states.forEach((driftState, index) =>
      store.createInstallation(
        installation({ installationId: `inst-${index}`, realPath: `/real/${index}`, driftState }),
      ),
    );
    expect(store.listSkillSummaries()).toEqual([
      {
        ...store.getSkill("skill-1"),
        headRevision: revision(),
        revisionCount: 1,
        installationCount: 6,
        driftCounts: { current: 1, drifted: 2, missing: 1, unverified: 1, replaced: 1 },
      },
      {
        ...store.getSkill("skill-2"),
        headRevision: null,
        revisionCount: 0,
        installationCount: 0,
        driftCounts: { current: 0, drifted: 0, missing: 0, unverified: 0, replaced: 0 },
      },
    ]);
  });

  it("never changes a known object and refuses an invalid one", () => {
    store.upsertObjectRefs([{ blobDigest: TREE, sizeBytes: 5 }], NOW);
    store.upsertObjectRefs([{ blobDigest: TREE, sizeBytes: 9 }], LATER);
    expect(db.all("SELECT size_bytes AS size, created_at AS at FROM object_refs")).toEqual([
      { size: 5, at: NOW },
    ]);
    const valid = { blobDigest: "b".repeat(64), sizeBytes: 1 };
    for (const invalid of [
      { blobDigest: "nope", sizeBytes: 1 },
      { blobDigest: "c".repeat(64), sizeBytes: -1 },
      { blobDigest: "c".repeat(64), sizeBytes: 1.5 },
    ]) {
      expect(() => store.upsertObjectRefs([valid, invalid], NOW)).toThrow(
        coded("invalid-object-ref"),
      );
    }
    expect(db.getHealthCounts().objectCount).toBe(1);
  });

  it("manages one real path once and keeps revisions with their skill", () => {
    store.insertRevision(revision());
    store.insertRevision(revision({ revisionId: "rev-2", treeDigest: "c".repeat(64) }));
    store.insertRevision(revision({ revisionId: "other", skillId: "skill-2" }));
    store.createInstallation(installation());
    for (const realPath of ["/real/skills/one", "/real/skills/one/"]) {
      expect(() =>
        store.createInstallation(installation({ installationId: "inst-2", realPath })),
      ).toThrow(coded("installation-exists"));
    }
    expect(() =>
      store.createInstallation(installation({ realPath: "/x", installedRevisionId: "other" })),
    ).toThrow(coded("revision-skill-mismatch"));

    expect(store.findInstallationByRealPath("/real/skills/one/")?.installationId).toBe("inst-1");
    expect(store.findInstallationByRealPath("/skills/one")).toBeNull();
    expect(store.findInstallationByLexicalPath("/skills/one")?.installationId).toBe("inst-1");
    expect(store.listInstallations({ skillId: "skill-2" })).toEqual([]);

    const update = {
      installedRevisionId: "rev-2",
      installedTreeDigest: "c".repeat(64),
      markerNonce: "n".repeat(48),
      driftState: "current",
      lastVerifiedAt: LATER,
      updatedAt: LATER,
    } as const;
    store.updateInstallationRevision("inst-1", update);
    expect(store.getInstallation("inst-1")).toEqual({ ...installation(), ...update });
    expect(() =>
      store.updateInstallationRevision("inst-1", { ...update, installedRevisionId: "other" }),
    ).toThrow(coded("revision-skill-mismatch"));

    store.updateInstallationDrift("inst-1", "missing", LATER, LATER);
    expect(store.getInstallation("inst-1")?.driftState).toBe("missing");
    // The plain drift update leaves the marker status alone, and so does a new
    // revision unless it names one.
    const check = { driftState: "drifted", lastVerifiedAt: NOW, updatedAt: NOW } as const;
    store.updateInstallationCheck("inst-1", { ...check, lastMarkerStatus: "mismatch" });
    expect(store.getInstallation("inst-1")).toMatchObject({
      ...check,
      lastMarkerStatus: "mismatch",
    });
    store.updateInstallationDrift("inst-1", "missing", LATER, LATER);
    store.updateInstallationRevision("inst-1", update);
    expect(store.getInstallation("inst-1")?.lastMarkerStatus).toBe("mismatch");
    store.updateInstallationRevision("inst-1", { ...update, lastMarkerStatus: null });
    expect(store.getInstallation("inst-1")?.lastMarkerStatus).toBeNull();
    expect(() =>
      store.updateInstallationCheck("nope", { ...check, lastMarkerStatus: null }),
    ).toThrow(coded("installation-not-found"));
    expect(() => store.updateInstallationDrift("nope", "current", NOW, NOW)).toThrow(
      coded("installation-not-found"),
    );
    expect(() => store.updateInstallationRevision("nope", update)).toThrow(
      coded("installation-not-found"),
    );
    expect(store.deleteInstallation("inst-1")).toBe(true);
    expect(store.deleteInstallation("inst-1")).toBe(false);
  });

  it("compares Windows paths without regard to case or separator", () => {
    const windows = new CatalogStore(db, "win32");
    windows.insertRevision(revision());
    windows.createInstallation(installation({ realPath: "C:\\Skills\\One" }));
    expect(windows.findInstallationByRealPath("c:/skills/one")?.installationId).toBe("inst-1");
  });

  it("lists events newest first and refuses details as large as content", () => {
    for (const index of [1, 2, 3]) {
      const skillId = index === 2 ? "skill-2" : "skill-1";
      store.recordEvent({ eventType: "skill_created", skillId, detail: { index }, now: LATER });
    }
    expect(store.listEvents({ skillId: "skill-1" }).map(({ detail }) => detail)).toEqual([
      { index: 3 },
      { index: 1 },
    ]);
    expect(store.listEvents({ limit: 1 })).toEqual([
      {
        eventId: expect.any(Number),
        eventType: "skill_created",
        skillId: "skill-1",
        revisionId: null,
        detail: { index: 3 },
        createdAt: LATER,
      },
    ]);
    expect(store.listEvents({ limit: -1 })).toEqual([]);
    expect(() =>
      store.recordEvent({
        eventType: "skill_created",
        detail: { body: "x".repeat(MAX_EVENT_DETAIL_CHARS) },
        now: NOW,
      }),
    ).toThrow(coded("event-detail-too-large"));
  });

  it("joins an open transaction and rolls everything back together", () => {
    expect(() =>
      db.transaction(() => {
        store.insertRevision(revision());
        store.setHeadRevision("skill-1", "rev-1", LATER);
        store.retireSkill("skill-1", LATER);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.getSkill("skill-1")).toMatchObject({
      headRevisionId: null,
      lifecycleState: "active",
    });
    expect(store.getRevision("rev-1")).toBeNull();
    expect(eventTypes(store)).toEqual(CREATED);
    // An error of the callback itself must not run it a second time.
    let runs = 0;
    expect(() =>
      store.transaction(() => {
        runs += 1;
        return db.transaction(() => undefined);
      }),
    ).toThrow(coded("nested-transaction"));
    expect(runs).toBe(1);
  });

  it("exposes metadata and reports a suspension", () => {
    expect(store.getDeviceId()).toBe(db.getMeta("device_id"));
    store.setMeta("note", "1");
    store.setMeta("note", "2");
    expect(store.getMeta("note")).toBe("2");
    expect([store.isSuspended(), store.getSuspendReason()]).toEqual([false, null]);
    db.suspend("for a test");
    expect([store.isSuspended(), store.getSuspendReason()]).toEqual([true, "for a test"]);
    expect(() => store.retireSkill("skill-1", NOW)).toThrow(CatalogSuspendedError);
  });
});

describe("untrusted names", () => {
  it.each([
    ["My Skill", "my-skill"],
    ["../../etc/passwd", "etc-passwd"],
    ["a..b", "a.b"],
    ["C:\\Windows\\x", "c-windows-x"],
    ["tab\tnul\0bell\u0007", "tab-nul-bell"],
    ["\u202Eevil\u202C", "evil"],
    ["한글 스킬", "한글-스킬"],
    ["", "skill"],
    ["...", "skill"],
    ["🙂", "skill"],
    ["CON", "skill"],
    ["nul.txt", "skill"],
    ["trailing. ", "trailing"],
  ])("makes a slug of %j", (name, slug) => {
    expect(sanitizeSlug(name)).toBe(slug);
  });

  it("caps a slug without cutting a character in half", () => {
    expect(sanitizeSlug("a".repeat(500))).toHaveLength(80);
    expect(sanitizeSlug(`${"a".repeat(79)}-tail`)).toBe("a".repeat(79));
    const astral = sanitizeSlug(`a${"\u{20000}".repeat(60)}`);
    expect(astral).toBe(`a${"\u{20000}".repeat(39)}`);
  });

  it("strips what could forge or reorder displayed text", () => {
    expect(stripControlChars("  a\u0000b\u001b[31mc\u202Ed\u2066e\u007f\u009b  ")).toBe(
      "ab[31mcde",
    );
    expect(stripControlChars("one\r\ntwo\tthree\u2028four")).toBe("one two three four");
    expect(stripControlChars("x".repeat(500))).toHaveLength(200);
    expect(stripControlChars("abcdef", 3)).toBe("abc");
  });
});

describe("stageDirectoryCopy", () => {
  let staging: string;

  beforeEach(async () => {
    staging = path.join(context.catalogStagingDir, "test");
    await fs.mkdir(staging, { recursive: true });
  });

  const stage = (source: string, opts: Partial<StageDirectoryOptions> = {}) =>
    stageDirectoryCopy(source, staging, { boundaryRealDirs: [homeDir], ...opts });

  it("copies the package without its caches and leaves the source alone", async () => {
    const dir = await makeSkill("demo", {
      "scripts/run.sh": "echo 1\n",
      "docs/deep/a.md": "a",
      ".DS_Store": "finder",
      "scripts/__pycache__/run.pyc": "bytecode",
      [HUB_MANAGED_MARKER]: MARKER_BODY,
      [`scripts/${HUB_MANAGED_MARKER}`]: "nested",
    });
    if (IS_POSIX) {
      await fs.chmod(path.join(dir, "scripts/run.sh"), 0o700);
    }
    const before = await fingerprint(dir);
    const staged = await stage(dir);
    expect(await fingerprint(dir)).toEqual(before);
    const files = Object.entries(await fingerprint(staging))
      .filter(([, { content }]) => content !== "")
      .map(([rel]) => rel.split(path.sep).join("/"));
    expect(files).toEqual([
      "SKILL.md",
      "docs/deep/a.md",
      `scripts/${HUB_MANAGED_MARKER}`,
      "scripts/run.sh",
    ]);
    expect(staged).toMatchObject({ sourceReal: dir, fileCount: 4 });
    expect((await computeTreeDigest(staging)).digest).toBe(
      (await computeTreeDigest(dir, CATALOG_DIGEST_EXCLUSIONS)).digest,
    );
    if (IS_POSIX) {
      const mode = async (rel: string) => (await fs.stat(path.join(staging, rel))).mode & 0o777;
      expect(await mode("scripts/run.sh")).toBe(0o755 & ~process.umask());
      expect(await mode("SKILL.md")).toBe(0o644 & ~process.umask());
    }
  });

  it("refuses directories that must not be imported, whatever their case", async () => {
    for (const name of [".git", "Node_Modules", ".venv", "VENV"]) {
      const dir = await makeSkill(`with-${name}`, { [`sub/${name}/file`]: "x" });
      await expect(stage(dir), name).rejects.toThrow(
        coded("rejected-directory", { entryPath: `sub/${name}` }),
      );
      await fs.rm(path.join(staging, "sub"), { recursive: true, force: true });
      await fs.rm(path.join(staging, "SKILL.md"), { force: true });
    }
  });

  it("enforces its limits, exactly", async () => {
    const dir = await makeSkill("demo", { "a/b/c.md": "12345" });
    const size = (await fs.stat(path.join(dir, "SKILL.md"))).size + 5;
    const limited = async (opts: Partial<StageDirectoryOptions>) => {
      await fs.rm(staging, { recursive: true });
      await fs.mkdir(staging);
      return stage(dir, opts);
    };
    await limited({ maxBytes: size, maxEntries: 2, maxDepth: 2 });
    await expect(limited({ maxBytes: size - 1 })).rejects.toThrow(coded("max-bytes-exceeded"));
    await expect(limited({ maxEntries: 1 })).rejects.toThrow(coded("max-entries-exceeded"));
    await expect(limited({ maxDepth: 1 })).rejects.toThrow(
      coded("max-depth-exceeded", { entryPath: "a/b" }),
    );
  });

  it("refuses a source outside the boundary, missing, no directory or its own parent", async () => {
    const outside = await addSkill(await newHome(), "skills", "outside");
    await expect(stage(outside)).rejects.toThrow(coded("outside-boundary"));
    await expect(stage(await makeSkill(), { boundaryRealDirs: [] })).rejects.toThrow(
      coded("outside-boundary"),
    );
    await expect(stage(path.join(homeDir, "nope"))).rejects.toThrow(coded("source-not-found"));
    await expect(stage(path.join(await makeSkill(), "SKILL.md"))).rejects.toThrow(
      coded("source-not-directory"),
    );
    await expect(stage(homeDir)).rejects.toThrow(coded("source-overlaps-catalog"));
    expect(await fs.readdir(staging)).toEqual([]);
  });

  it.skipIf(!IS_POSIX)("refuses links and special files, even with an excluded name", async () => {
    const secret = path.join(await newHome(), "secret");
    await fs.writeFile(secret, "secret");
    for (const name of ["link.md", ".DS_Store", "__pycache__", HUB_MANAGED_MARKER]) {
      const dir = await makeSkill(`link-${name}`);
      await fs.symlink(secret, path.join(dir, name));
      await expect(stage(dir), name).rejects.toThrow(
        coded("internal-symlink", { entryPath: name }),
      );
      await fs.rm(path.join(staging, "SKILL.md"), { force: true });
    }
    const dir = await makeSkill("fifo");
    execFileSync("mkfifo", [path.join(dir, "pipe")]);
    await expect(stage(dir)).rejects.toThrow(coded("special-file", { entryPath: "pipe" }));
  });

  it.skipIf(!IS_POSIX)("follows a link to the package, but not outside the boundary", async () => {
    const dir = await makeSkill();
    const alias = path.join(homeDir, "alias");
    await fs.symlink(dir, alias);
    expect((await stage(alias)).sourceReal).toBe(dir);
    const escape = path.join(homeDir, "escape");
    await fs.symlink(await addSkill(await newHome(), "skills", "outside"), escape);
    await expect(stage(escape)).rejects.toThrow(coded("outside-boundary"));
  });

  it("notices a file that is written to while it is copied", async () => {
    const dir = await makeSkill("demo", { "a.md": "before" });
    const target = path.join(dir, "a.md");
    const realOpen = fs.open.bind(fs);
    // Same size, so only the time gives it away; then another size.
    for (const after of ["after!", "much longer than before"]) {
      await fs.writeFile(target, "before");
      const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (args[0] === target) {
          const read = handle.read.bind(handle) as (...rest: unknown[]) => Promise<unknown>;
          vi.spyOn(handle, "read").mockImplementationOnce((async (...rest: unknown[]) => {
            const result = await read(...rest);
            await fs.writeFile(target, after);
            await fs.utimes(target, new Date(), new Date(Date.now() + 5_000));
            return result;
          }) as unknown as typeof handle.read);
        }
        return handle;
      });
      await expect(stage(dir), after).rejects.toThrow(
        coded("changed-during-import", { entryPath: "a.md" }),
      );
      spy.mockRestore();
      await fs.rm(staging, { recursive: true });
      await fs.mkdir(staging);
    }
  });

  it.skipIf(!IS_POSIX)(
    "notices a parent directory swapped for a link before the open",
    async () => {
      const outside = await newHome();
      await write(outside, { "a.md": "secret" });
      const dir = await makeSkill("demo", { "sub/a.md": "public" });
      const target = path.join(dir, "sub", "a.md");
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        if (args[0] === target) {
          await fs.rename(path.join(dir, "sub"), path.join(homeDir, "moved"));
          await fs.symlink(outside, path.join(dir, "sub"));
        }
        return realOpen(...args);
      });
      await expect(stage(dir)).rejects.toThrow(coded("changed-during-import"));
      expect(await fs.readdir(path.join(staging, "sub"))).toEqual([]);
    },
  );

  it.skipIf(!IS_POSIX)("notices when the source itself is replaced", async () => {
    const dir = await makeSkill();
    const target = path.join(dir, "SKILL.md");
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] === target) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementationOnce(async () => {
          await close();
          await fs.rename(dir, `${dir}-moved`);
          await fs.cp(`${dir}-moved`, dir, { recursive: true });
        });
      }
      return handle;
    });
    await expect(stage(dir)).rejects.toThrow(coded("changed-during-import"));
  });

  it.skipIf(!CAN_DENY_READS)("refuses a package it can only read in part", async () => {
    const dir = await makeSkill("demo", { "a.md": "x" });
    await fs.chmod(path.join(dir, "a.md"), 0o000);
    await expect(stage(dir)).rejects.toThrow(coded("unreadable", { entryPath: "a.md" }));
  });
});

describe("importDirectoryToCatalog", () => {
  let db: CatalogDatabase;
  let store: CatalogStore;

  beforeEach(async () => {
    ({ db, store } = await openCatalog());
  });

  const run = (sourceLexicalPath: string, over: Partial<ImportDirectoryOptions> = {}) =>
    importDirectoryToCatalog({
      sourceLexicalPath,
      boundaryRealDirs: [homeDir],
      context,
      db,
      store,
      objectStore,
      os: HOST_OS,
      ...over,
    });

  it("records a new skill with its source, objects and events", async () => {
    const dir = await makeSkill("Demo Skill", { "docs/a.md": "a", [HUB_MANAGED_MARKER]: "{}" });
    const before = await fingerprint(dir);
    const result = await run(dir, { note: "first\nimport" });
    expect(await fingerprint(dir)).toEqual(before);
    const live = await computeTreeDigest(dir, CATALOG_DIGEST_EXCLUSIONS);
    expect(result).toMatchObject({
      skill: {
        slug: "demo-skill",
        displayName: "Demo Skill",
        lifecycleState: "active",
        headRevisionId: result.revision.revisionId,
      },
      revision: {
        skillId: result.skill.skillId,
        parentRevisionIds: [],
        treeDigest: live.digest,
        fileCount: 2,
        entryName: "Demo Skill",
        sourceId: result.source.sourceId,
        note: "first import",
      },
      source: {
        kind: "local-unmanaged",
        localOrigin: dir,
        upstreamRef: null,
        trustState: "local-trusted",
      },
      storedObjectCount: 2,
      reusedObjectCount: 0,
      reusedRevision: false,
      warnings: [],
    });
    expect(store.getSkill(result.skill.skillId)).toEqual(result.skill);
    expect(store.getRevision(result.revision.revisionId)).toEqual(result.revision);
    expect(db.getHealthCounts()).toMatchObject({ skillCount: 1, objectCount: 2 });
    expect(eventTypes(store)).toEqual([...CREATED, "skill_created", "revision_imported"]);
    const events = JSON.stringify(store.listEvents());
    expect(events).not.toContain("test fixture skill");
    expect(events).not.toContain(homeDir);
    expect(await stagingEntries()).toEqual([]);
  });

  it("takes names from the request first and never trusts them", async () => {
    const dir = await makeSkill("demo", {
      "SKILL.md": '---\nname: "evil\\u202E\\u0007name"\n---\n',
    });
    expect(await run(dir)).toMatchObject({
      skill: { slug: "evilname", displayName: "evilname" },
      revision: { entryName: "evilname" },
    });
    expect(await run(dir, { slug: "../My Slug", displayName: "Shown\u0000" })).toMatchObject({
      skill: { slug: "my-slug", displayName: "Shown" },
      warnings: [expect.stringContaining("already the current revision of: evilname")],
    });
    const unnamed = await makeSkill("unnamed", { "SKILL.md": "---\nname: [\n" });
    expect((await run(unnamed)).revision.entryName).toBe("unnamed");
  });

  it("adds to an existing skill and refuses the content that is current", async () => {
    const dir = await makeSkill();
    const first = await run(dir);
    const { skillId } = first.skill;
    await expect(run(dir, { skillId })).rejects.toThrow(
      coded("duplicate-revision", { name: "CatalogStoreError" }),
    );
    await write(dir, { "a.md": "new" });
    const second = await run(dir, { skillId, slug: "renamed" });
    expect(second.revision.parentRevisionIds).toEqual([first.revision.revisionId]);
    expect(second.skill).toMatchObject({
      slug: "demo",
      headRevisionId: second.revision.revisionId,
    });
    expect(second.warnings).toEqual([expect.stringContaining("left unchanged")]);
    expect(second).toMatchObject({ storedObjectCount: 1, reusedObjectCount: 1 });

    // Going back to earlier content is a change like any other.
    await fs.rm(path.join(dir, "a.md"));
    const third = await run(dir, { skillId });
    expect(third.revision).toMatchObject({
      treeDigest: first.revision.treeDigest,
      parentRevisionIds: [second.revision.revisionId],
    });
    expect(store.listRevisionsForSkill(skillId)).toHaveLength(3);
    expect(store.listSourcesForSkill(skillId)).toHaveLength(3);
  });

  it("refuses an unknown or retired skill before storing anything", async () => {
    const { skillId } = (await run(await makeSkill())).skill;
    const stored = await objectStore.listObjectDigests();
    const other = await makeSkill("other");
    await expect(run(other, { skillId: "nope" })).rejects.toThrow(coded("skill-not-found"));
    store.retireSkill(skillId, NOW);
    await expect(run(other, { skillId })).rejects.toThrow(coded("skill-retired"));
    expect(await objectStore.listObjectDigests()).toEqual(stored);
  });

  it("persists risk flags and returns them as warnings", async () => {
    const dir = await makeSkill("risky", {
      "scripts/run.sh": "x",
      "hooks/pre.sh": "x",
      ".mcp.json": "{}",
    });
    const { revision, warnings } = await run(dir);
    expect(store.getRevision(revision.revisionId)).toMatchObject({
      hasScripts: true,
      hasHooks: true,
      hasMcpConfig: true,
    });
    expect(warnings).toEqual([
      expect.stringContaining("scripts"),
      expect.stringContaining("hooks"),
      expect.stringContaining("MCP"),
    ]);
  });

  it("commits nothing and cleans up when any stage fails", async () => {
    const dir = await makeSkill("demo", { "a.md": "a" });
    const expectNothing = async () => {
      expect(await stagingEntries()).toEqual([]);
      expect(db.getHealthCounts()).toMatchObject({ skillCount: 0, revisionCount: 0 });
      expect(db.getHealthCounts().objectCount).toBe(0);
      expect(eventTypes(store)).toEqual(CREATED);
    };
    // While staging, while storing, before the commit and inside it.
    await expect(run(dir, { maxEntries: 1 })).rejects.toThrow(coded("max-entries-exceeded"));
    await expectNothing();
    const empty = path.join(homeDir, "no-skill-md");
    await write(empty, { "README.md": "x" });
    await expect(run(empty)).rejects.toThrow(coded("missing-skill-md"));
    await expectNothing();
    await expect(
      run(dir, { beforeCommit: () => Promise.reject(new Error("refused")) }),
    ).rejects.toThrow("refused");
    await expectNothing();
    await expect(
      run(dir, {
        withinTransaction: ({ revision }) => {
          // The content is durable before the rows that refer to it exist.
          expect(revision.fileCount).toBe(2);
          throw new Error("rolled back");
        },
      }),
    ).rejects.toThrow("rolled back");
    await expectNothing();
    expect(await objectStore.listManifestDigests()).toHaveLength(1);
  });

  it("refuses to import the state of the Hub itself", async () => {
    await write(context.archiveDir, { "SKILL.md": "x" });
    await expect(run(context.archiveDir)).rejects.toThrow(coded("source-overlaps-catalog"));
    await write(homeDir, { "SKILL.md": "x" });
    await expect(run(homeDir)).rejects.toThrow(coded("source-overlaps-catalog"));
    expect(await stagingEntries()).toEqual([]);
  });

  it("fails closed on a suspended catalog", async () => {
    const dir = await makeSkill();
    db.suspend("for a test");
    await expect(run(dir)).rejects.toBeInstanceOf(CatalogSuspendedError);
    expect(await exists(context.catalogStagingDir)).toBe(false);
    expect(await objectStore.listObjectDigests()).toEqual([]);
  });
});

describe("cleanupStaleStagingDirs", () => {
  it("removes only old directories and tolerates a missing parent", async () => {
    expect(await cleanupStaleStagingDirs(context.catalogStagingDir)).toEqual([]);
    const dir = (name: string) => path.join(context.catalogStagingDir, name);
    await write(dir("old"), { "a/b.md": "x" });
    await write(dir("new"), { "a.md": "x" });
    await fs.writeFile(dir("file"), "x");
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(dir("old"), longAgo, longAgo);
    await fs.utimes(dir("file"), longAgo, longAgo);
    expect(await cleanupStaleStagingDirs(context.catalogStagingDir)).toEqual(["old"]);
    expect(await stagingEntries()).toEqual(expect.arrayContaining(["file", "new"]));
    expect(await exists(dir("old"))).toBe(false);
  });
});

describe("extractSkillToDirectory", () => {
  async function store(files: Record<string, string> = {}): Promise<string> {
    const dir = await makeSkill("demo", files);
    if (files["scripts/run.sh"] !== undefined && IS_POSIX) {
      await fs.chmod(path.join(dir, "scripts/run.sh"), 0o755);
    }
    return (await objectStore.storeDirectoryPackage(dir)).treeDigest;
  }

  it("writes independent copies with the same digest", async () => {
    const treeDigest = await store({ "scripts/run.sh": "echo 1\n", "docs/copy.md": "echo 1\n" });
    const dest = path.join(homeDir, "dest");
    expect(await extractSkillToDirectory(objectStore, treeDigest, dest)).toMatchObject({
      treeDigest,
      fileCount: 3,
    });
    expect((await computeTreeDigest(dest)).digest).toBe(treeDigest);
    const { entries } = await objectStore.readManifest(treeDigest);
    for (const entry of entries) {
      const file = path.join(dest, ...entry.path.split("/"));
      const stats = await fs.lstat(file);
      expect(stats.isFile()).toBe(true);
      expect(stats.nlink).toBe(1);
      expect(stats.ino).not.toBe((await fs.stat(objectStore.objectPath(entry.digest))).ino);
      if (IS_POSIX) {
        const mode = entry.path === "scripts/run.sh" ? 0o755 : 0o644;
        expect(stats.mode & 0o777).toBe(mode & ~process.umask());
      }
      // Writable, and editing it does not reach the store.
      await fs.appendFile(file, "edited");
      await objectStore.readObject(entry.digest, entry.sizeBytes);
    }
  });

  it("never touches a destination that exists, in whatever form", async () => {
    const treeDigest = await store();
    const dest = path.join(homeDir, "dest");
    const refused = () =>
      expect(extractSkillToDirectory(objectStore, treeDigest, dest)).rejects.toThrow(
        coded("destination-exists"),
      );
    await fs.mkdir(dest);
    await refused();
    expect(await fs.readdir(dest)).toEqual([]);
    await fs.rmdir(dest);
    await fs.writeFile(dest, "mine");
    await refused();
    expect(await fs.readFile(dest, "utf8")).toBe("mine");
    if (IS_POSIX) {
      await fs.rm(dest);
      await fs.symlink(path.join(homeDir, "dangling"), dest);
      await refused();
      expect(await exists(path.join(homeDir, "dangling"))).toBe(false);
    }
    for (const invalid of ["relative/dest", path.join(homeDir, "no", "parent")]) {
      await expect(extractSkillToDirectory(objectStore, treeDigest, invalid)).rejects.toThrow(
        coded("destination-invalid"),
      );
    }
  });

  it("leaves nothing behind when content is missing, altered or does not verify", async () => {
    const treeDigest = await store({ "a.md": "a", "z.md": "z" });
    const dest = path.join(homeDir, "dest");
    const { entries } = await objectStore.readManifest(treeDigest);
    const last = objectStore.objectPath(entries.at(-1)!.digest);
    await fs.rename(last, `${last}.away`);
    await expect(extractSkillToDirectory(objectStore, treeDigest, dest)).rejects.toThrow(
      coded("object-missing"),
    );
    expect(await exists(dest)).toBe(false);
    await fs.writeFile(last, "Z");
    await expect(extractSkillToDirectory(objectStore, treeDigest, dest)).rejects.toThrow(
      coded("object-corrupt"),
    );
    expect(await exists(dest)).toBe(false);

    // A root marker is no package content, so a manifest naming one cannot verify.
    const { digest, sizeBytes } = await objectStore.writeObject(Buffer.from("{}"));
    const file = { type: "file", sizeBytes, digest, executable: false } as const;
    const odd = await objectStore.writeManifest([{ path: HUB_MANAGED_MARKER, ...file }]);
    await expect(extractSkillToDirectory(objectStore, odd.treeDigest, dest)).rejects.toThrow(
      coded("digest-mismatch"),
    );
    expect(await exists(dest)).toBe(false);
  });

  it("does without the executable bit on Windows, but not without anything else", async () => {
    const script = await objectStore.writeObject(Buffer.from("echo 1\n"));
    const entryOf = (entryPath: string, executable: boolean) =>
      ({ path: entryPath, type: "file", ...script, executable }) as const;
    const { treeDigest } = await objectStore.writeManifest([entryOf("scripts/run.sh", true)]);
    const dest = path.join(homeDir, "dest");
    // The digest on record covers the bit, so it is not the digest of this copy.
    const extracted = await extractSkillToDirectory(objectStore, treeDigest, dest, { os: "win32" });
    expect(extracted).toMatchObject({ treeDigest, fileCount: 1 });
    expect((await computeTreeDigest(dest, { os: "win32" })).digest).not.toBe(treeDigest);
    expect(await fs.readFile(path.join(dest, "scripts", "run.sh"), "utf8")).toBe("echo 1\n");
    await fs.rm(dest, { recursive: true });

    // Here an entry is missing from what is digested, and here a byte is wrong.
    const odd = await objectStore.writeManifest([
      entryOf("scripts/run.sh", true),
      entryOf(HUB_MANAGED_MARKER, false),
    ]);
    await expect(
      extractSkillToDirectory(objectStore, odd.treeDigest, dest, { os: "win32" }),
    ).rejects.toThrow(coded("digest-mismatch"));
    vi.spyOn(objectStore, "readObject").mockResolvedValue(Buffer.from("echo 2\n"));
    await expect(
      extractSkillToDirectory(objectStore, treeDigest, dest, { os: "win32" }),
    ).rejects.toThrow(coded("digest-mismatch"));
    expect(await exists(dest)).toBe(false);
  });

  it.runIf(IS_POSIX)("makes the names of what it created durable, too", async () => {
    const treeDigest = await store({ "docs/deep/a.md": "a" });
    const dest = path.join(homeDir, "dest");
    const open = vi.spyOn(fs, "open");
    await extractSkillToDirectory(objectStore, treeDigest, dest);
    const opened = open.mock.calls.map(([target]) => String(target));
    for (const dir of [homeDir, dest, path.join(dest, "docs"), path.join(dest, "docs", "deep")]) {
      expect(opened).toContain(dir);
    }
  });

  it("checks portability before it writes a single byte", async () => {
    const { digest, sizeBytes } = await objectStore.writeObject(Buffer.from("x"));
    const file = { type: "file", sizeBytes, digest, executable: false } as const;
    const { treeDigest } = await objectStore.writeManifest([
      { path: "Docs/a.md", ...file },
      { path: "docs/b.md", ...file },
    ]);
    const dest = path.join(homeDir, "dest");
    await expect(extractSkillToDirectory(objectStore, treeDigest, dest)).rejects.toThrow(
      coded("unportable-package"),
    );
    expect(await exists(dest)).toBe(false);
  });
});

describe("inspectManagedInstallation", () => {
  let dir: string;
  let inst: ManagedInstallationDto;

  beforeEach(async () => {
    dir = await makeSkill("demo", { "a.md": "a" });
    inst = {
      installationId: "inst-1",
      skillId: "skill-1",
      installedRevisionId: "rev-1",
      installedTreeDigest: (await computeTreeDigest(dir, CATALOG_DIGEST_EXCLUSIONS)).digest!,
      lexicalPath: dir,
      realPath: dir,
      rootId: null,
      platformId: null,
      scope: "global",
      deployMode: "copy",
      markerNonce: null,
      driftState: "current",
      lastVerifiedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
  });

  const inspect = (
    over: Partial<ManagedInstallationDto> = {},
    opts: Partial<Parameters<typeof inspectManagedInstallation>[1]> = {},
  ) => inspectManagedInstallation({ ...inst, ...over }, { os: HOST_OS, ...opts });

  const mark = (over: Record<string, unknown> = {}) =>
    writeHubManagedMarker(dir, {
      schemaVersion: 1,
      skillId: inst.skillId,
      installationId: inst.installationId,
      markerNonce: "n".repeat(48),
      installedTreeDigest: inst.installedTreeDigest,
      createdAt: NOW,
      ...over,
    });

  it("tells current from drifted", async () => {
    expect(await inspect({}, { now: () => new Date(LATER) })).toEqual({
      installationId: "inst-1",
      skillId: "skill-1",
      lexicalPath: dir,
      previousState: "current",
      driftState: "current",
      observedTreeDigest: inst.installedTreeDigest,
      markerStatus: "not-expected",
      reasons: [],
      checkedAt: LATER,
    });
    await write(dir, { "a.md": "b" });
    expect(await inspect()).toMatchObject({
      driftState: "drifted",
      observedTreeDigest: expect.not.stringMatching(inst.installedTreeDigest),
      reasons: ["tree-digest-mismatch"],
    });
  });

  it("ignores caches and the root marker, but not a nested one", async () => {
    await mark();
    await write(dir, { ".DS_Store": "x", "scripts/__pycache__/a.pyc": "x" });
    expect((await inspect()).driftState).toBe("current");
    await write(dir, { [`scripts/${HUB_MANAGED_MARKER}`]: "added" });
    const added = await inspect();
    expect(added.driftState).toBe("drifted");
    const pinned = { installedTreeDigest: added.observedTreeDigest! };
    expect((await inspect(pinned)).driftState).toBe("current");
    await write(dir, { [`scripts/${HUB_MANAGED_MARKER}`]: "modified" });
    expect((await inspect(pinned)).driftState).toBe("drifted");
  });

  it("reports a missing and a replaced directory", async () => {
    expect(await inspect({ realPath: path.join(homeDir, "elsewhere") })).toMatchObject({
      driftState: "replaced",
      reasons: ["real-path-mismatch"],
    });
    await fs.rename(dir, `${dir}-moved`);
    expect(await inspect({ markerNonce: "n".repeat(48) })).toMatchObject({
      driftState: "missing",
      observedTreeDigest: null,
      markerStatus: "missing",
      reasons: ["path-missing"],
    });
    expect(await inspect({ lexicalPath: path.join(dir, "below") })).toMatchObject({
      driftState: "missing",
    });
    await fs.writeFile(dir, "a file");
    expect(await inspect()).toMatchObject({
      driftState: "replaced",
      reasons: ["not-a-directory"],
    });
  });

  it.skipIf(!IS_POSIX)("never follows a link put in place of the directory", async () => {
    await mark();
    await fs.rename(dir, `${dir}-moved`);
    await fs.symlink(`${dir}-moved`, dir);
    for (const lexicalPath of [dir, `${dir}/`]) {
      expect(await inspect({ lexicalPath, markerNonce: "n".repeat(48) })).toMatchObject({
        driftState: "replaced",
        observedTreeDigest: null,
        markerStatus: "missing",
        reasons: ["not-a-directory"],
      });
    }
  });

  it.skipIf(!IS_POSIX)("reports a parent that leads elsewhere now as replaced", async () => {
    const [real, other] = [path.join(homeDir, "real"), path.join(homeDir, "other")];
    await fs.cp(dir, path.join(real, "demo"), { recursive: true });
    await fs.cp(dir, path.join(other, "demo"), { recursive: true });
    const alias = path.join(homeDir, "alias");
    await fs.symlink(real, alias);
    const paths = { lexicalPath: path.join(alias, "demo"), realPath: path.join(real, "demo") };
    expect((await inspect(paths)).driftState).toBe("current");
    await fs.unlink(alias);
    await fs.symlink(other, alias);
    expect(await inspect(paths)).toMatchObject({
      driftState: "replaced",
      reasons: ["real-path-mismatch"],
    });
  });

  it.skipIf(!IS_POSIX)("is unverified when a link was added inside", async () => {
    await fs.symlink("a.md", path.join(dir, "link.md"));
    expect(await inspect()).toMatchObject({
      driftState: "unverified",
      observedTreeDigest: null,
      reasons: ["internal-symlink:link.md"],
    });
  });

  it("reads nothing that is no longer approved", async () => {
    await mark({ skillId: "someone-else" });
    const unread = { driftState: "unverified", markerStatus: "not-expected" };
    expect(await inspect({}, { boundaryRealDirs: [path.join(homeDir, "x")] })).toMatchObject({
      ...unread,
      reasons: ["outside-boundary"],
    });
    expect(await inspect({}, { boundaryRealDirs: [homeDir], canRead: () => false })).toMatchObject({
      ...unread,
      reasons: ["read-not-permitted"],
    });
  });

  it("cross-checks the marker without letting it decide the state", async () => {
    const markerNonce = "n".repeat(48);
    expect(await inspect({ markerNonce })).toMatchObject({
      driftState: "current",
      markerStatus: "missing",
      reasons: ["marker-missing"],
    });
    await mark();
    expect(await inspect({ markerNonce })).toMatchObject({
      driftState: "current",
      markerStatus: "verified",
      reasons: [],
    });
    for (const [over, reason] of [
      [{ markerNonce: "x".repeat(48) }, "marker-mismatch"],
      [{ skillId: "someone-else" }, "marker-mismatch"],
      [{ installedTreeDigest: "c".repeat(64) }, "marker-digest-stale"],
    ] as const) {
      await mark(over);
      expect(await inspect({ markerNonce }), JSON.stringify(over)).toMatchObject({
        driftState: "current",
        markerStatus: "mismatch",
        reasons: [reason],
      });
    }
    await write(dir, { [HUB_MANAGED_MARKER]: MARKER_BODY, "a.md": "edited" });
    expect(await inspect({ markerNonce })).toMatchObject({
      driftState: "drifted",
      reasons: ["tree-digest-mismatch", "marker-mismatch"],
    });
  });

  it.skipIf(!CAN_DENY_READS)("does not call an unreadable marker a fake one", async () => {
    await mark();
    await fs.chmod(path.join(dir, HUB_MANAGED_MARKER), 0o000);
    expect(await inspect({ markerNonce: "n".repeat(48) })).toMatchObject({
      driftState: "current",
      markerStatus: "missing",
      reasons: ["marker-unreadable"],
    });
    await fs.chmod(dir, 0o000);
    try {
      expect(await inspect()).toMatchObject({
        driftState: "unverified",
        markerStatus: "not-expected",
        reasons: ["unreadable-dir:.", "marker-unreadable"],
      });
    } finally {
      await fs.chmod(dir, 0o755);
    }
  });
});

describe("CatalogService before the first import", () => {
  it("answers every read without creating a catalog", async () => {
    const service = new World().service();
    const health = {
      initialized: false,
      suspended: false,
      suspendReason: null,
      schemaVersion: null,
      deviceId: null,
      skillCount: 0,
      revisionCount: 0,
      installationCount: 0,
      objectCount: 0,
      totalObjectBytes: 0,
    };
    expect(await service.getHealth()).toEqual(health);
    expect(await service.listSkills()).toEqual({ health, skills: [] });
    expect(await service.lookupInstallationByRealPath(homeDir)).toBeNull();
    expect(await service.listManagedRealPaths()).toBeNull();
    await expect(service.getSkillDetail("x")).rejects.toThrow(serviceError("skill-not-found"));
    await expect(service.getRevisionDetail("x")).rejects.toThrow(
      serviceError("revision-not-found"),
    );
    expect(await exists(context.configDir)).toBe(false);

    expect((await service.verifyInstallations()).results).toEqual([]);
    await expect(service.verifyInstallations({ installationIds: ["x"] })).rejects.toThrow(
      serviceError("installation-not-found"),
    );
    await expect(service.retireSkill({ skillId: "x", confirm: true })).rejects.toThrow(
      serviceError("skill-not-found"),
    );
    expect(await service.runFsck()).toMatchObject({ ok: true, issues: [] });
    expect(await exists(context.catalogDbFile)).toBe(false);
  });

  it("suspends when the database is gone but its content is not", async () => {
    const world = new World();
    const { id } = await world.observe(await makeSkill());
    await world.service().importFromInstance({ instanceId: id, confirm: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      await fs.rm(`${context.catalogDbFile}${suffix}`, { force: true });
    }
    const service = world.service();
    const reason = "catalog database is missing or empty while catalog artifacts exist";
    expect(await service.getHealth()).toMatchObject({ suspended: true, suspendReason: reason });
    await expect(service.importFromInstance({ instanceId: id, confirm: true })).rejects.toThrow(
      serviceError("catalog-suspended"),
    );
    await expect(service.lookupInstallationByRealPath(homeDir)).rejects.toThrow(
      serviceError("catalog-suspended"),
    );
    // Not called orphans: with a restored database they are what it refers to.
    expect(await service.runFsck()).toMatchObject({
      ok: false,
      orphanManifestDigests: [],
      orphanObjectDigests: [],
      issues: [{ code: "db-integrity-failed", message: reason }],
    });
    expect(await exists(context.catalogDbFile)).toBe(false);
  });
});

describe("CatalogService.importFromInstance", () => {
  it("goes from observing to retiring without touching the source", async () => {
    const world = new World();
    const service = world.service();
    const dir = await makeSkill();
    const { id: instanceId } = await world.observe(dir);
    const before = await fingerprint(dir);

    const first = await service.importFromInstance({ instanceId, confirm: true });
    expect(Object.keys(first).sort()).toEqual([
      "reusedObjectCount",
      "revision",
      "skill",
      "source",
      "storedObjectCount",
      "warnings",
    ]);
    expect(await fingerprint(dir)).toEqual(before);
    expect(first.source).toMatchObject({ kind: "local-unmanaged", localOrigin: dir });
    const { skillId } = first.skill;

    await expect(
      service.importFromInstance({ instanceId, skillId, confirm: true }),
    ).rejects.toThrow(serviceError("duplicate-revision"));

    await write(dir, { "notes.md": "more" });
    const second = await service.importFromInstance({ instanceId, skillId, confirm: true });
    expect(second.revision.parentRevisionIds).toEqual([first.revision.revisionId]);

    const { health, skills } = await service.listSkills();
    expect(health).toMatchObject({ initialized: true, skillCount: 1, revisionCount: 2 });
    expect(skills).toMatchObject([
      { skillId, revisionCount: 2, headRevision: { revisionId: second.revision.revisionId } },
    ]);
    expect(await service.getRevisionDetail(first.revision.revisionId)).toMatchObject({
      revision: first.revision,
      manifest: { treeDigest: first.revision.treeDigest, entries: [{ path: "SKILL.md" }] },
    });

    await expect(service.retireSkill({ skillId, confirm: false })).rejects.toThrow(
      serviceError("confirm-required"),
    );
    expect(await service.retireSkill({ skillId, confirm: true })).toMatchObject({
      lifecycleState: "retired",
    });
    await write(dir, { "notes.md": "even more" });
    await expect(
      service.importFromInstance({ instanceId, skillId, confirm: true }),
    ).rejects.toThrow(serviceError("skill-retired"));
    expect(await service.getSkillDetail(skillId)).toMatchObject({
      skill: { lifecycleState: "retired" },
      revisions: [second.revision, first.revision],
      installations: [],
      sources: [second.source, first.source],
    });
    expect((await service.runFsck()).issues).toEqual([]);
    expect(await stagingEntries()).toEqual([]);
  });

  it("needs a confirmation and an instance of the current snapshot", async () => {
    const world = new World();
    const dir = await makeSkill();
    const unconfirmed = { instanceId: "x", confirm: false } as unknown as { confirm: true };
    await expect(
      world.service().importFromInstance({ instanceId: "x", ...unconfirmed }),
    ).rejects.toThrow(serviceError("confirm-required"));
    await expect(
      world.service().importFromInstance({ instanceId: "x", confirm: true }),
    ).rejects.toThrow(/run a scan first/);
    await world.observe(dir);
    // A path is not an id.
    for (const instanceId of ["x", dir]) {
      await expect(
        world.service().importFromInstance({ instanceId, confirm: true }),
      ).rejects.toThrow(serviceError("instance-not-found"));
    }
    expect(await exists(context.catalogDbFile)).toBe(false);
  });

  it.skipIf(!IS_POSIX)("refuses links, and a directory that changed since the scan", async () => {
    const world = new World();
    const dir = await makeSkill();
    const link = path.join(homeDir, ".claude/skills/link");
    const broken = path.join(homeDir, ".claude/skills/broken");
    await fs.symlink(await addSkill(homeDir, "elsewhere", "target"), link);
    await fs.symlink(path.join(homeDir, "nowhere"), broken);
    const refused = async (instanceId: string, code: string) =>
      expect(world.service().importFromInstance({ instanceId, confirm: true })).rejects.toThrow(
        serviceError(code),
      );
    await refused((await world.observe(link)).id, "unsupported-instance");
    await refused((await world.observe(broken)).id, "unsupported-instance");

    const { id } = await world.observe(dir);
    await fs.rename(dir, `${dir}-moved`);
    await refused(id, "instance-changed");
    await fs.writeFile(dir, "a file");
    await refused(id, "instance-changed");
    await fs.unlink(dir);
    await fs.symlink(`${dir}-moved`, dir);
    await refused(id, "instance-changed");
    await fs.unlink(dir);
    await fs.symlink(await addSkill(await newHome(), "skills", "secret"), dir);
    await refused(id, "outside-boundary");
    expect(await exists(context.catalogDbFile)).toBe(false);
  });

  it("needs read-content outside home, and an approval that still stands", async () => {
    const world = new World();
    const outside = await newHome();
    const dir = await addSkill(outside, "skills", "outside");
    const root = await world.approvedRoots.add(outside);
    const { id } = await world.observe(dir);
    const importIt = () => world.service().importFromInstance({ instanceId: id, confirm: true });

    await expect(importIt()).rejects.toThrow(serviceError("permission-denied"));
    const { grant } = await world.grant(outside, "scan", "install-managed");
    await expect(importIt()).rejects.toThrow(serviceError("permission-denied"));
    await world.permissions.revoke(grant.id);
    await world.grant(outside, "read-content");
    expect((await importIt()).skill.slug).toBe("outside");

    // Revoked by another process, which this one only sees on disk.
    const other = new ApprovedRootStore(context.approvedRootsFile, homeDir, HOST_OS);
    await other.load();
    await other.remove(root.id);
    await expect(importIt()).rejects.toThrow(serviceError("outside-boundary"));
  });

  it("returns package refusals as service errors with their own code", async () => {
    const world = new World();
    const { id } = await world.observe(await makeSkill("demo", { "node_modules/x.js": "x" }));
    await expect(
      world.service().importFromInstance({ instanceId: id, confirm: true }),
    ).rejects.toThrow(serviceError("rejected-directory"));
    await expect(
      world.service({ maxBytes: 1 }).importFromInstance({ instanceId: id, confirm: true }),
    ).rejects.toThrow(serviceError("max-bytes-exceeded"));
    expect(await stagingEntries()).toEqual([]);
  });
});

describe("CatalogService.adoptInPlace", () => {
  it("needs install-managed on a narrower root than home", async () => {
    const world = new World();
    const dir = await makeSkill();
    const { id } = await world.observe(dir);
    const adopt = () => world.service().adoptInPlace({ instanceId: id, confirm: true });
    await expect(world.service().adoptInPlace({ instanceId: id, confirm: false })).rejects.toThrow(
      serviceError("confirm-required"),
    );
    await expect(adopt()).rejects.toThrow(serviceError("permission-denied"));
    await world.grant(path.dirname(dir), "archive-owned", "read-content");
    await expect(adopt()).rejects.toThrow(serviceError("permission-denied"));
    expect(await exists(context.catalogDbFile)).toBe(false);
    await world.grant(dir, "install-managed");
    expect((await adopt()).installation.driftState).toBe("current");
  });

  it("needs read-content as well where home does not imply it", async () => {
    const world = new World();
    const outside = await newHome();
    const dir = await addSkill(outside, "skills", "outside");
    await world.approvedRoots.add(outside);
    const { id } = await world.observe(dir);
    const { grant } = await world.grant(outside, "install-managed");
    const adopt = () => world.service().adoptInPlace({ instanceId: id, confirm: true });
    await expect(adopt()).rejects.toThrow(/read-content/);
    await world.permissions.revoke(grant.id);
    await world.grant(outside, "install-managed", "read-content");
    expect((await adopt()).installation).toMatchObject({ scope: "custom", platformId: null });
  });

  it("refuses sources managed by someone else, whatever was granted", async () => {
    const world = new World();
    const plugin = await makeSkill("plugins/demo");
    const vendor = await addSkill(homeDir, ".claude/skills/.system", "demo");
    const builtin = await makeSkill("builtin");
    await world.grant(path.join(homeDir, ".claude/skills"), "install-managed", "read-content");
    const refused = async (instanceId: string) => {
      await expect(
        world.service().adoptInPlace({ instanceId, confirm: true, writeMarker: true }),
      ).rejects.toThrow(serviceError("protected-source"));
    };
    expect((await world.observe(plugin)).ownership).toBe("plugin-managed");
    await refused((await world.observe(plugin)).id);
    expect((await world.observe(vendor)).ownership).toBe("vendor-managed");
    await refused((await world.observe(vendor)).id);

    // What only the scan recognized stays protected, and so does a plugin route.
    const instance = await world.observe(builtin);
    instance.ownership = "system-builtin";
    await refused(instance.id);
    const { id } = await world.observe(builtin);
    world.snapshot!.observations.push({
      ...world.snapshot!.observations.find((entry) => entry.instanceId === id)!,
      sourceKind: "plugin",
    });
    await refused(id);

    expect(await exists(context.catalogDbFile)).toBe(false);
    for (const dir of [plugin, vendor, builtin]) {
      expect(await fs.readdir(dir)).toEqual(["SKILL.md"]);
    }
  });

  it("manages the directory as it is, by database record alone", async () => {
    const world = new World();
    const service = world.service();
    const dir = await makeSkill();
    const before = await fingerprint(dir);
    const { skill, revision, installation, reusedRevision, warnings } = await world.adopt(dir);
    expect(await fingerprint(dir)).toEqual(before);
    expect({ reusedRevision, warnings }).toEqual({ reusedRevision: false, warnings: [] });
    expect(installation).toMatchObject({
      skillId: skill.skillId,
      installedRevisionId: revision.revisionId,
      installedTreeDigest: revision.treeDigest,
      lexicalPath: dir,
      realPath: dir,
      scope: "global",
      deployMode: "adopted-in-place",
      markerNonce: null,
      driftState: "current",
      lastVerifiedAt: expect.any(String),
    });
    expect(await service.lookupInstallationByRealPath(dir)).toEqual(installation);
    expect(await service.lookupInstallationByRealPath(path.dirname(dir))).toBeNull();
    expect(await service.listManagedRealPaths()).toEqual(
      new Set([normalizePathForId(dir, HOST_OS)]),
    );
    expect((await service.verifyInstallations()).results).toMatchObject([
      { driftState: "current", markerStatus: "not-expected", reasons: [] },
    ]);
    const { id: instanceId } = await world.observe(dir);
    await expect(service.adoptInPlace({ instanceId, confirm: true })).rejects.toThrow(
      serviceError("installation-exists"),
    );
    expect(await withStore((store) => eventTypes(store))).toEqual([
      ...CREATED,
      "skill_created",
      "revision_imported",
      "installation_managed",
    ]);

    // A new revision taken from a managed directory says where it came from.
    await write(dir, { "a.md": "edited" });
    const { source } = await service.importFromInstance({
      instanceId,
      skillId: skill.skillId,
      confirm: true,
    });
    expect(source.kind).toBe("hub-managed");
  });

  it("writes a marker that verifies and does not count as drift", async () => {
    const world = new World();
    const dir = await makeSkill("demo", { [HUB_MANAGED_MARKER]: MARKER_BODY });
    const { installation } = await world.adopt(dir, { writeMarker: true });
    expect(installation.markerNonce).toMatch(/^[0-9a-f]{48}$/);
    expect(await readHubManagedMarker(dir)).toEqual({
      status: "ok",
      payload: {
        schemaVersion: 1,
        skillId: installation.skillId,
        installationId: installation.installationId,
        markerNonce: installation.markerNonce,
        installedTreeDigest: installation.installedTreeDigest,
        createdAt: installation.createdAt,
      },
    });
    expect((await world.service().verifyInstallations()).results).toMatchObject([
      { driftState: "current", markerStatus: "verified", reasons: [] },
    ]);
    const nonce = installation.markerNonce!;
    expect(JSON.stringify(await withStore((store) => store.listEvents()))).not.toContain(nonce);
  });

  it("attaches to a revision that was imported before", async () => {
    const world = new World();
    const service = world.service();
    const dir = await makeSkill();
    const { id: instanceId } = await world.observe(dir);
    const first = await service.importFromInstance({ instanceId, confirm: true });
    const { skillId } = first.skill;
    // The head moves on while this copy keeps the earlier content.
    const newer = await makeSkill("newer", { "a.md": "a" });
    const second = await service.importFromInstance({
      instanceId: (await world.observe(newer)).id,
      skillId,
      confirm: true,
    });
    const adopted = await world.adopt(dir, { skillId });
    expect(adopted).toMatchObject({
      reusedRevision: true,
      skill: { skillId, headRevisionId: second.revision.revisionId },
      revision: first.revision,
      source: first.source,
      installation: { installedRevisionId: first.revision.revisionId },
    });
    expect((await service.getSkillDetail(skillId)).revisions).toHaveLength(2);

    // Content the skill does not have yet becomes its next revision.
    await write(newer, { "a.md": "b" });
    expect(await world.adopt(newer, { skillId })).toMatchObject({
      reusedRevision: false,
      revision: { parentRevisionIds: [second.revision.revisionId] },
    });
    expect((await service.listSkills()).skills).toMatchObject([
      { revisionCount: 3, installationCount: 2, driftCounts: { current: 2 } },
    ]);
  });

  it("stays managed when the marker cannot be written", async () => {
    const world = new World();
    const dir = await makeSkill();
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === HUB_MANAGED_MARKER) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return realRename(from, to);
    });
    const { installation, warnings } = await world.adopt(dir, { writeMarker: true });
    expect(warnings).toEqual([expect.stringContaining("EACCES")]);
    expect(await fs.readdir(dir)).toEqual(["SKILL.md"]);
    expect(await world.service().lookupInstallationByRealPath(dir)).toEqual(installation);
    expect((await world.service().verifyInstallations()).results).toMatchObject([
      { driftState: "current", markerStatus: "missing", reasons: ["marker-missing"] },
    ]);
    expect(await withStore((store) => eventTypes(store))).not.toContain("fake_marker_detected");
  });

  it("commits nothing when the original changes while it is being adopted", async () => {
    const world = new World();
    const dir = await makeSkill();
    const original = ObjectStore.prototype.storeDirectoryPackage;
    vi.spyOn(ObjectStore.prototype, "storeDirectoryPackage").mockImplementation(async function (
      this: ObjectStore,
      ...args
    ) {
      const stored = await original.apply(this, args);
      await write(dir, { "late.md": "x" });
      return stored;
    });
    await expect(world.adopt(dir)).rejects.toThrow(serviceError("changed-during-import"));
    expect(await world.service().getHealth()).toMatchObject({
      initialized: true,
      skillCount: 0,
      installationCount: 0,
    });
    expect(await stagingEntries()).toEqual([]);
  });

  it("warns about a marker that is not its own", async () => {
    const world = new World();
    const dir = await makeSkill("demo", { [HUB_MANAGED_MARKER]: MARKER_BODY });
    const { warnings } = await world.adopt(dir);
    expect(warnings).toEqual([expect.stringContaining("did not write")]);
    expect(await fs.readFile(path.join(dir, HUB_MANAGED_MARKER), "utf8")).toBe(MARKER_BODY);
  });
});

describe("CatalogService.verifyInstallations", () => {
  it("stores each state and records an event only when it is entered", async () => {
    const world = new World();
    const service = world.service();
    const dir = await makeSkill("demo", { "a.md": "a" });
    const { installation } = await world.adopt(dir);
    const { installationId } = installation;
    const verify = async () => {
      const { results } = await service.verifyInstallations({ installationIds: [installationId] });
      const [events, stored] = await withStore((store) => [
        store.listEvents().filter((event) => event.eventType === "drift_detected"),
        store.getInstallation(installationId)!,
      ]);
      expect(stored).toMatchObject({
        driftState: results[0]!.driftState,
        lastVerifiedAt: results[0]!.checkedAt,
      });
      return { check: results[0]!, stored, transitions: events.map(({ detail }) => detail) };
    };

    const current = await verify();
    expect(current.check).toMatchObject({ previousState: "current", driftState: "current" });
    expect(current.stored.updatedAt).toBe(installation.updatedAt);
    expect(current.transitions).toEqual([]);

    await write(dir, { "a.md": "edited" });
    const drifted = await verify();
    expect(drifted.check).toMatchObject({ previousState: "current", driftState: "drifted" });
    expect(drifted.transitions).toHaveLength(1);
    expect(drifted.stored.updatedAt).toBe(drifted.check.checkedAt);
    expect((await verify()).transitions).toHaveLength(1);

    await fs.rename(dir, `${dir}-moved`);
    const missing = await verify();
    expect(missing.transitions).toMatchObject([
      { from: "drifted", to: "missing", reasons: ["path-missing"], installationId },
      { from: "current", to: "drifted", reasons: ["tree-digest-mismatch"] },
    ]);

    await fs.rename(`${dir}-moved`, dir);
    await write(dir, { "a.md": "a" });
    const healed = await verify();
    expect(healed.check).toMatchObject({ previousState: "missing", driftState: "current" });
    expect(healed.transitions).toHaveLength(2);

    await expect(
      service.verifyInstallations({ installationIds: [installationId, "nope"] }),
    ).rejects.toThrow(serviceError("installation-not-found"));
  });

  it("records a fake marker, but not one it could not read", async () => {
    const world = new World();
    const dir = await makeSkill();
    await world.adopt(dir, { writeMarker: true });
    const marker = path.join(dir, HUB_MANAGED_MARKER);
    const fakes = async () => {
      const { results } = await world.service().verifyInstallations();
      const types = await withStore((store) => eventTypes(store));
      return [
        results[0]!.reasons,
        types.filter((eventType) => eventType === "fake_marker_detected").length,
      ];
    };
    if (CAN_DENY_READS) {
      await fs.chmod(marker, 0o000);
      expect(await fakes()).toEqual([["marker-unreadable"], 0]);
      await fs.chmod(marker, 0o644);
    }
    await fs.writeFile(marker, MARKER_BODY);
    expect(await fakes()).toEqual([["marker-mismatch"], 1]);
  });

  it("records a fake marker once, until it has been genuine or gone in between", async () => {
    const world = new World();
    const dir = await makeSkill();
    const { installation } = await world.adopt(dir, { writeMarker: true });
    const marker = path.join(dir, HUB_MANAGED_MARKER);
    const genuine = await fs.readFile(marker, "utf8");
    const verify = async (over: Partial<CatalogServiceDeps> = {}) => {
      const { results } = await world.service(over).verifyInstallations();
      return withStore((store) => ({
        found: results[0]!.markerStatus,
        stored: store.getInstallation(installation.installationId)!.lastMarkerStatus,
        events: eventTypes(store).filter((type) => type === "fake_marker_detected").length,
      }));
    };
    expect(installation.lastMarkerStatus).toBeNull();
    expect(await verify()).toEqual({ found: "verified", stored: "verified", events: 0 });

    const mismatch = { found: "mismatch", stored: "mismatch" };
    await fs.writeFile(marker, MARKER_BODY);
    expect(await verify()).toEqual({ ...mismatch, events: 1 });
    await fs.writeFile(marker, `${MARKER_BODY} `);
    expect(await verify()).toEqual({ ...mismatch, events: 1 });

    await fs.writeFile(marker, genuine);
    expect(await verify()).toEqual({ found: "verified", stored: "verified", events: 1 });
    await fs.writeFile(marker, MARKER_BODY);
    expect(await verify()).toEqual({ ...mismatch, events: 2 });
    await fs.rm(marker);
    expect(await verify()).toEqual({ found: "missing", stored: "missing", events: 2 });
    await fs.writeFile(marker, MARKER_BODY);
    expect(await verify()).toEqual({ ...mismatch, events: 3 });
  });

  it("keeps what it knew of a marker that it could not look at", async () => {
    const world = new World();
    const outside = await newHome();
    const dir = await addSkill(outside, "skills", "outside");
    const root = await world.approvedRoots.add(outside);
    const { grant } = await world.grant(outside, "install-managed", "read-content");
    const { id } = await world.observe(dir);
    await world.service().adoptInPlace({ instanceId: id, confirm: true });
    const marker = path.join(dir, HUB_MANAGED_MARKER);
    await fs.writeFile(marker, MARKER_BODY);
    const verify = async () => {
      const { results } = await world.service().verifyInstallations();
      return withStore((store) => [
        results[0]!.reasons.join(),
        store.listInstallations()[0]!.lastMarkerStatus,
        eventTypes(store).filter((type) => type === "fake_marker_detected").length,
      ]);
    };
    expect(await verify()).toEqual(["marker-mismatch", "mismatch", 1]);
    if (CAN_DENY_READS) {
      await fs.chmod(marker, 0o000);
      expect(await verify()).toEqual(["marker-unreadable", "mismatch", 1]);
      await fs.chmod(marker, 0o644);
      await fs.chmod(path.dirname(dir), 0o000);
      expect(await verify()).toEqual(["path-unreadable:EACCES", "mismatch", 1]);
      await fs.chmod(path.dirname(dir), 0o755);
    }
    await world.permissions.revoke(grant.id);
    expect(await verify()).toEqual(["read-not-permitted", "mismatch", 1]);
    await world.approvedRoots.remove(root.id);
    expect(await verify()).toEqual(["outside-boundary", "mismatch", 1]);
    await world.approvedRoots.add(outside);
    await world.grant(outside, "read-content");
    // The same fake marker as before, so there is nothing new to report.
    expect(await verify()).toEqual(["marker-mismatch", "mismatch", 1]);

    // Without a directory there is no marker, which does not have to be assumed.
    await fs.rename(dir, `${dir}-moved`);
    expect(await verify()).toEqual(["path-missing", "not-expected", 1]);
    await fs.rename(`${dir}-moved`, dir);
    expect(await verify()).toEqual(["marker-mismatch", "mismatch", 2]);
  });

  it("does not read what is no longer approved", async () => {
    const world = new World();
    const outside = await newHome();
    const dir = await addSkill(outside, "skills", "outside");
    const root = await world.approvedRoots.add(outside);
    const { grant } = await world.grant(outside, "install-managed", "read-content");
    const { id } = await world.observe(dir);
    await world.service().adoptInPlace({ instanceId: id, confirm: true });
    const reasons = async () =>
      (await world.service().verifyInstallations()).results.map((check) => check.reasons);
    expect(await reasons()).toEqual([[]]);
    await world.permissions.revoke(grant.id);
    expect(await reasons()).toEqual([["read-not-permitted"]]);
    await world.approvedRoots.remove(root.id);
    expect(await reasons()).toEqual([["outside-boundary"]]);
  });
});

describe("detectUntrackedMarker", () => {
  it("reports markers without a record", async () => {
    const world = new World();
    const managed = await makeSkill("managed");
    await world.adopt(managed, { writeMarker: true });
    const fake = await makeSkill("fake", { [HUB_MANAGED_MARKER]: MARKER_BODY });
    const plain = await makeSkill("plain");
    const { store } = await openCatalog();
    expect(await detectUntrackedMarker(managed, store, HOST_OS)).toBe(false);
    expect(await detectUntrackedMarker(plain, store, HOST_OS)).toBe(false);
    expect(await detectUntrackedMarker(path.join(plain, "gone"), store, HOST_OS)).toBe(false);
    expect(await detectUntrackedMarker(fake, store, HOST_OS)).toBe(true);
    // Copying a managed directory copies its marker, which is valid but not its own.
    const copy = path.join(homeDir, "copy");
    await fs.cp(managed, copy, { recursive: true });
    expect(await detectUntrackedMarker(copy, store, HOST_OS)).toBe(true);
    expect(await detectUntrackedMarker(managed, null, HOST_OS)).toBe(true);
    if (IS_POSIX) {
      const alias = path.join(homeDir, "alias");
      await fs.symlink(managed, alias);
      expect(await detectUntrackedMarker(alias, store, HOST_OS)).toBe(false);
    }
    if (CAN_DENY_READS) {
      await fs.chmod(path.join(fake, HUB_MANAGED_MARKER), 0o000);
      expect(await detectUntrackedMarker(fake, store, HOST_OS)).toBe(false);
    }
  });
});

describe("CatalogService on a catalog in trouble", () => {
  it("refuses every change while suspended, but still answers", async () => {
    const world = new World();
    const service = world.service();
    const dir = await makeSkill();
    const { installation, skill } = await world.adopt(dir);
    await withStore((_, db) => db.suspend("for a test"));
    const other = await world.observe(await makeSkill("other"));
    await world.grant(other.lexicalPath, "install-managed");
    const stored = await objectStore.listObjectDigests();
    const request = { instanceId: other.id, confirm: true } as const;

    for (const change of [
      () => service.importFromInstance(request),
      () => service.adoptInPlace(request),
      () => service.retireSkill({ skillId: skill.skillId, confirm: true }),
      () => service.verifyInstallations(),
      () => service.withLockedCatalog(() => Promise.reject(new Error("must not run"))),
    ]) {
      const error: unknown = await change().catch((caught: unknown) => caught);
      expect(error).toEqual(serviceError("catalog-suspended"));
      expect((error as Error).cause).toBeInstanceOf(CatalogSuspendedError);
    }
    expect(await objectStore.listObjectDigests()).toEqual(stored);
    expect(await stagingEntries()).toEqual([]);

    expect(await service.listSkills()).toMatchObject({
      health: { suspended: true, suspendReason: "for a test" },
      skills: [{ skillId: skill.skillId }],
    });
    expect((await service.getSkillDetail(skill.skillId)).installations).toEqual([installation]);
    // It vouches for nothing, but does not call a managed directory unmanaged.
    await expect(service.lookupInstallationByRealPath(dir)).rejects.toThrow(
      serviceError("catalog-suspended"),
    );
    await expect(service.listManagedRealPaths()).rejects.toThrow(serviceError("catalog-suspended"));
    expect((await service.runFsck()).ok).toBe(true);
    expect(await withStore((store) => eventTypes(store))).not.toContain("fsck_completed");
  });

  it("leaves a damaged file as it is", async () => {
    const world = new World();
    const service = world.service();
    const { id: instanceId } = await world.observe(await makeSkill());
    await fs.mkdir(context.configDir, { recursive: true });
    await fs.writeFile(context.catalogDbFile, "this is no database at all");
    await expect(service.importFromInstance({ instanceId, confirm: true })).rejects.toThrow(
      serviceError("catalog-suspended"),
    );
    expect(await service.listSkills()).toMatchObject({
      health: { initialized: false, suspended: true },
      skills: [],
    });
    for (const read of [
      () => service.getSkillDetail("x"),
      () => service.lookupInstallationByRealPath(homeDir),
      () => service.listManagedRealPaths(),
    ]) {
      await expect(read()).rejects.toThrow(serviceError("catalog-suspended"));
    }
    expect(await service.runFsck()).toMatchObject({
      ok: false,
      issues: [{ code: "db-integrity-failed" }],
    });
    expect(await fs.readFile(context.catalogDbFile, "utf8")).toBe("this is no database at all");
  });
});

describe("CatalogService.runFsck", () => {
  it("records a pass over a healthy and over a damaged store", async () => {
    const world = new World();
    const service = world.service();
    const { id } = await world.observe(await makeSkill());
    const { revision } = await service.importFromInstance({ instanceId: id, confirm: true });
    expect(await service.runFsck()).toMatchObject({
      ok: true,
      checkedRevisions: 1,
      checkedManifests: 1,
      checkedObjects: 1,
      issues: [],
    });
    await fs.rm(objectStore.manifestPath(revision.treeDigest));
    expect((await service.runFsck()).ok).toBe(false);
    const events = await withStore((store) => store.listEvents({ limit: 2 }));
    expect(events).toMatchObject([
      { eventType: "fsck_completed", detail: { ok: false, errorCount: 1 } },
      { eventType: "fsck_completed", detail: { ok: true, errorCount: 0, checkedRevisions: 1 } },
    ]);
    await expect(service.getRevisionDetail(revision.revisionId)).rejects.toThrow(
      serviceError("manifest-missing"),
    );
  });
});

describe("CatalogService.withLockedCatalog", () => {
  it("creates the catalog, holds the lock and passes errors through", async () => {
    const service = new World().service({ lock: { timeoutMs: 50, retryIntervalMs: 5 } });
    const skillId = randomUUID();
    await service.withLockedCatalog(async ({ store, objectStore: objects }) => {
      expect(objects).toBeInstanceOf(ObjectStore);
      store.createSkill({ skillId, slug: "a", displayName: "A", now: NOW });
      // Not reentrant, while reads never wait.
      await expect(service.runFsck()).rejects.toThrow(serviceError("catalog-busy"));
      expect((await service.getSkillDetail(skillId)).skill.slug).toBe("a");
    });
    const own = new CatalogStoreError("skill-not-found", "mine");
    await expect(service.withLockedCatalog(() => Promise.reject(own))).rejects.toBe(own);
    // Released after a failure, too.
    await service.withLockedCatalog(async () => undefined);

    await withCatalogLock(context, () =>
      expect(service.withLockedCatalog(async () => undefined)).rejects.toThrow(
        serviceError("catalog-busy"),
      ),
    );
  });

  it("deploys a stored revision that then verifies as current", async () => {
    const world = new World();
    const service = world.service();
    const { id } = await world.observe(await makeSkill("demo", { "scripts/a.sh": "x" }));
    const { skill, revision } = await service.importFromInstance({ instanceId: id, confirm: true });
    const dest = path.join(homeDir, ".claude/skills/deployed");
    await service.withLockedCatalog(async ({ store, objectStore: objects }) => {
      await extractSkillToDirectory(objects, revision.treeDigest, dest);
      store.createInstallation({
        installationId: randomUUID(),
        skillId: skill.skillId,
        installedRevisionId: revision.revisionId,
        installedTreeDigest: revision.treeDigest,
        lexicalPath: dest,
        realPath: dest,
        rootId: null,
        platformId: "claude-code",
        scope: "global",
        deployMode: "copy",
        markerNonce: null,
        driftState: "unverified",
        lastVerifiedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    expect((await service.verifyInstallations()).results).toMatchObject([
      { lexicalPath: dest, previousState: "unverified", driftState: "current" },
    ]);
  });
});
