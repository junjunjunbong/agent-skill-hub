import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_DIGEST_EXCLUSIONS,
  CATALOG_VERIFICATION_DIGEST_EXCLUSIONS,
  CatalogService,
  extractSkillToDirectory,
  inspectManagedInstallation,
  ObjectStore,
  verifyDirectoryMatchesManifest,
} from "../../src/core/catalog/index.js";
import {
  HOME_TARGET_ROOT_ID,
  OperationJournal,
  OperationService,
  preflightPlan,
  type PlanRequest,
} from "../../src/core/operations/index.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import type { ManagedInstallationDto } from "../../src/shared/contracts/catalog.js";
import type { OperationPlan } from "../../src/shared/contracts/operations.js";
import type { TreeDigestManifestEntry } from "../../src/shared/contracts/skills.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

/**
 * Revisions from macOS or Linux on Windows, which cannot store their executable
 * bits. Everything runs with `os: "win32"`, so files are written and digested as
 * they are there. Only the rules for paths and grants stay those of the machine
 * that runs the tests, because its paths have no drive letter; on Windows itself
 * these mocks change nothing.
 */
vi.mock("../../src/core/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/paths.js")>();
  const { toSupportedOs } = await import("../../src/shared/os.js");
  const host = toSupportedOs(process.platform);
  return {
    ...actual,
    pathModuleFor: () => actual.pathModuleFor(host),
    normalizePathForId: (value: string) => actual.normalizePathForId(value, host),
    rootIdFor: (value: string) => actual.rootIdFor(value, host),
    isPathInside: (base: string, target: string) => actual.isPathInside(base, target, host),
  } satisfies typeof actual;
});
vi.mock("../../src/core/policy/permissions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/policy/permissions.js")>();
  const { toSupportedOs } = await import("../../src/shared/os.js");
  const host = toSupportedOs(process.platform);
  return {
    ...actual,
    hasPermission: (policy, target, permission, _os, opts) =>
      actual.hasPermission(policy, target, permission, host, opts),
    checkOperationAllowed: (params) => actual.checkOperationAllowed({ ...params, os: host }),
  } satisfies typeof actual;
});

const SLOW = { timeout: 30_000 };
const NOW = "2026-12-30T00:00:00.000Z";
const RUN = "scripts/run.sh";
const VERSIONS = [
  { "SKILL.md": "---\nname: demo\n---\n", "notes.md": "notes\n", [RUN]: "echo one\n" },
  { "SKILL.md": "---\nname: demo\n---\n", "notes.md": "notes\n", [RUN]: "echo two\n" },
] as const;

/** Every change that has nothing to do with the executable bit. */
const TAMPERING: [what: string, tamper: (dir: string) => Promise<void>][] = [
  ["one byte of the same size", (dir) => fs.writeFile(path.join(dir, RUN), "echo onf\n")],
  ["a longer file", (dir) => fs.appendFile(path.join(dir, RUN), "\n")],
  ["an added file", (dir) => fs.writeFile(path.join(dir, "added.md"), "")],
  ["a removed file", (dir) => fs.rm(path.join(dir, "notes.md"))],
  ["a renamed file", (dir) => fs.rename(path.join(dir, "notes.md"), path.join(dir, "note.md"))],
];

const homes: TmpHome[] = [];
let homeDir: string;
let context: AppContext;
let objectStore: ObjectStore;

beforeEach(async () => {
  const home = await makeTmpHome("agent-skill-hub-windows-");
  homes.push(home);
  homeDir = home.homeDir;
  context = createAppContext({ homeDir, os: "win32" });
  objectStore = new ObjectStore({
    objectsDir: context.catalogObjectsDir,
    manifestsDir: context.catalogManifestsDir,
  });
});

afterAll(async () => {
  await Promise.all(homes.map((home) => home.cleanup()));
});

/** Stores a package as an import on macOS or Linux does, where the script is executable. */
async function storeFromPosix(files: Readonly<Record<string, string>>) {
  const entries: TreeDigestManifestEntry[] = [];
  for (const [entryPath, content] of Object.entries(files)) {
    const { digest, sizeBytes } = await objectStore.writeObject(Buffer.from(content));
    entries.push({
      path: entryPath,
      type: "file",
      sizeBytes,
      digest,
      executable: entryPath === RUN,
    });
  }
  const { treeDigest } = await objectStore.writeManifest(entries);
  return objectStore.readManifest(treeDigest);
}

describe("verifyDirectoryMatchesManifest", () => {
  const exclusions = CATALOG_VERIFICATION_DIGEST_EXCLUSIONS;

  /** The first version, written out as Windows does. */
  async function extracted() {
    const manifest = await storeFromPosix(VERSIONS[0]);
    const dir = path.join(homeDir, "copy");
    await extractSkillToDirectory(objectStore, manifest.treeDigest, dir, { os: "win32" });
    return { manifest, dir };
  }

  it("lets Windows, and only Windows, do without the executable bit", async () => {
    const { manifest, dir } = await extracted();
    const onWindows = await verifyDirectoryMatchesManifest(dir, manifest, {
      os: "win32",
      exclusions,
    });
    expect(onWindows.matches).toBe(true);
    expect(onWindows.live).toMatchObject({ complete: true });
    expect(onWindows.live.digest).not.toBe(manifest.treeDigest);
    for (const os of ["darwin", "linux"] as const) {
      const { matches } = await verifyDirectoryMatchesManifest(dir, manifest, { os, exclusions });
      expect(matches, os).toBe(false);
    }
    // Without the entries nothing says that the bit is all that is missing.
    const { treeDigest } = manifest;
    const blind = { os: "win32", exclusions } as const;
    expect((await verifyDirectoryMatchesManifest(dir, { treeDigest }, blind)).matches).toBe(false);
    const exact = { treeDigest: onWindows.live.digest! };
    expect((await verifyDirectoryMatchesManifest(dir, exact, blind)).matches).toBe(true);
  });

  it.runIf(process.platform !== "win32")("accepts the bit where it can be stored", async () => {
    const manifest = await storeFromPosix(VERSIONS[0]);
    const dir = path.join(homeDir, "copy");
    await extractSkillToDirectory(objectStore, manifest.treeDigest, dir, { os: "linux" });
    expect((await fs.stat(path.join(dir, RUN))).mode & 0o777).toBe(0o755);
    const opts = { os: "linux", exclusions } as const;
    const verified = await verifyDirectoryMatchesManifest(dir, manifest, opts);
    expect(verified).toMatchObject({ matches: true, live: { digest: manifest.treeDigest } });
    await fs.chmod(path.join(dir, RUN), 0o644);
    expect((await verifyDirectoryMatchesManifest(dir, manifest, opts)).matches).toBe(false);
  });

  it.each(TAMPERING)("still notices %s", async (_what, tamper) => {
    const { manifest, dir } = await extracted();
    await tamper(dir);
    const opts = { os: "win32", exclusions } as const;
    expect((await verifyDirectoryMatchesManifest(dir, manifest, opts)).matches).toBe(false);
  });

  it("never accepts what it could not read or may not read", async () => {
    const { manifest, dir } = await extracted();
    const opts = { os: "win32", exclusions } as const;
    const outside = await verifyDirectoryMatchesManifest(dir, manifest, {
      ...opts,
      boundaryRealDirs: [path.join(homeDir, "elsewhere")],
    });
    expect(outside).toMatchObject({
      matches: false,
      live: { incompleteReasons: ["outside-boundary"] },
    });
    const gone = await verifyDirectoryMatchesManifest(path.join(homeDir, "no"), manifest, opts);
    expect(gone.matches).toBe(false);
  });

  it("treats environments as the exclusions say", async () => {
    const { manifest, dir } = await extracted();
    await fs.mkdir(path.join(dir, ".venv"));
    await fs.writeFile(path.join(dir, ".venv", "pyvenv.cfg"), "home = /usr\n");
    const matches = async (over: { exclusions: typeof CATALOG_DIGEST_EXCLUSIONS }) =>
      (await verifyDirectoryMatchesManifest(dir, manifest, { os: "win32", ...over })).matches;
    expect(await matches({ exclusions })).toBe(true);
    expect(await matches({ exclusions: CATALOG_DIGEST_EXCLUSIONS })).toBe(false);
  });

  it("is what extraction verifies its own result with", async () => {
    const { treeDigest } = await storeFromPosix(VERSIONS[0]);
    const dir = path.join(homeDir, "copy");
    const realOpen = fs.open.bind(fs);
    // The last file is followed by one that nobody asked for.
    vi.spyOn(fs, "open").mockImplementation(async (target, ...rest) => {
      if (target === path.join(dir, RUN) && rest[0] === "wx") {
        await fs.writeFile(path.join(dir, "added.md"), "");
      }
      return realOpen(target, ...rest);
    });
    try {
      await expect(
        extractSkillToDirectory(objectStore, treeDigest, dir, { os: "win32" }),
      ).rejects.toMatchObject({ code: "digest-mismatch" });
    } finally {
      vi.restoreAllMocks();
    }
    await expect(fs.lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("inspectManagedInstallation", () => {
  it("needs the manifest to accept a copy without its bits", async () => {
    const { treeDigest } = await storeFromPosix(VERSIONS[0]);
    const dir = path.join(homeDir, "copy");
    await extractSkillToDirectory(objectStore, treeDigest, dir, { os: "win32" });
    const installation: ManagedInstallationDto = {
      installationId: "inst-1",
      skillId: "skill-1",
      installedRevisionId: "rev-1",
      installedTreeDigest: treeDigest,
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
    const state = async (store?: ObjectStore) => {
      const opts = { os: "win32", ...(store === undefined ? {} : { objectStore: store }) } as const;
      return (await inspectManagedInstallation(installation, opts)).driftState;
    };
    expect(await state(objectStore)).toBe("current");
    expect(await state()).toBe("drifted");
    for (const [what, tamper] of TAMPERING) {
      await fs.rm(dir, { recursive: true });
      await extractSkillToDirectory(objectStore, treeDigest, dir, { os: "win32" });
      await tamper(dir);
      expect(await state(objectStore), what).toBe("drifted");
    }
    await fs.rm(dir, { recursive: true });
    await extractSkillToDirectory(objectStore, treeDigest, dir, { os: "win32" });
    await fs.rm(objectStore.manifestPath(treeDigest), { force: true });
    expect(await state(objectStore)).toBe("drifted");
  });
});

describe("managed operations", SLOW, () => {
  /** Both versions in the catalog, and services that take this machine for Windows. */
  class World {
    readonly permissions = new PermissionPolicyStore(context.permissionsFile, { homeDir });
    readonly deps = {
      context,
      permissions: this.permissions,
      projects: { list: () => [] },
      approvedRoots: { list: () => [] },
      getSnapshot: () => null,
    };
    readonly catalog = new CatalogService(this.deps);
    readonly operations = new OperationService({
      ...this.deps,
      journal: new OperationJournal(context),
      catalog: this.catalog,
    });
    readonly dir = path.join(homeDir, ".claude", "skills", "demo");
    readonly skillId = randomUUID();
    readonly revisionIds: string[] = [];

    static async create(): Promise<World> {
      const world = new World();
      const rootPath = await makeDir(homeDir, ".claude/skills");
      await world.permissions.grant({
        rootPath,
        permissions: ["install-managed", "update-managed"],
      });
      await world.catalog.withLockedCatalog(async ({ store }) => {
        const { skillId } = world;
        store.createSkill({ skillId, slug: "demo", displayName: "Demo", now: NOW });
        for (const files of VERSIONS) {
          const { treeDigest, entries } = await storeFromPosix(files);
          const revisionId = randomUUID();
          store.insertRevision({
            revisionId,
            skillId,
            parentRevisionIds: world.revisionIds.slice(-1),
            treeDigest,
            manifestFormat: 1,
            skillMdHash: entries.find((entry) => entry.path === "SKILL.md")!.digest,
            fileCount: entries.length,
            totalBytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
            entryName: "demo",
            hasScripts: true,
            hasHooks: false,
            hasMcpConfig: false,
            sourceId: null,
            note: null,
            createdAt: NOW,
          });
          store.setHeadRevision(skillId, revisionId, NOW);
          world.revisionIds.push(revisionId);
        }
      });
      return world;
    }

    apply(plan: OperationPlan) {
      return this.operations.apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true });
    }

    async commit(request: PlanRequest): Promise<string> {
      const plan = await this.operations.plan(request);
      expect(plan).toMatchObject({ os: "win32", blockers: [] });
      const result = await this.apply(plan);
      expect(result).toMatchObject({ state: "COMMITTED", errors: [] });
      return result.operationId;
    }

    deploy(): Promise<string> {
      return this.commit({
        kind: "deploy-managed",
        skillId: this.skillId,
        revisionId: this.revisionIds[0],
        targetRootId: HOME_TARGET_ROOT_ID,
        relativePath: ".claude/skills/demo",
      });
    }

    async updateRequest(): Promise<PlanRequest> {
      const installation = await this.catalog.lookupInstallationByRealPath(this.dir);
      return {
        kind: "update-managed",
        installationId: installation!.installationId,
        revisionId: this.revisionIds[1],
      };
    }

    async driftState() {
      return (await this.catalog.verifyInstallations()).results.map((check) => check.driftState);
    }

    async preflight(plan: OperationPlan) {
      return preflightPlan({
        plan,
        expectedPlanDigest: plan.planDigest,
        policy: (await this.permissions.load()).policy,
        homeDir,
        projectPaths: [],
        approvedRootPaths: [],
        archiveDir: context.archiveDir,
        stateDir: context.configDir,
        catalog: this.catalog,
        lookupInstallationByRealPath: (realPath) =>
          this.catalog.lookupInstallationByRealPath(realPath),
      });
    }

    run(): Promise<string> {
      return fs.readFile(path.join(this.dir, RUN), "utf8");
    }
  }

  it("deploys, verifies, updates and rolls back copies without their bits", async () => {
    const world = await World.create();
    const deployed = await world.deploy();
    const { mode } = await fs.stat(path.join(world.dir, RUN));
    expect(mode & 0o111).toBe(0);
    expect(await world.driftState()).toEqual(["current"]);

    const plan = await world.operations.plan(await world.updateRequest());
    expect(plan.blockers).toEqual([]);
    expect(await world.preflight(plan)).toMatchObject({ ok: true, failures: [] });
    const updated = await world.commit(await world.updateRequest());
    expect(await world.run()).toBe("echo two\n");
    expect(await world.driftState()).toEqual(["current"]);

    expect(await world.operations.rollback(updated)).toMatchObject({
      state: "ROLLED_BACK",
      errors: [],
    });
    expect(await world.run()).toBe("echo one\n");
    expect(await world.driftState()).toEqual(["current"]);
    expect(await world.operations.rollback(deployed)).toMatchObject({
      state: "ROLLED_BACK",
      errors: [],
    });
    expect(await fs.readdir(path.dirname(world.dir))).toEqual([]);
  });

  it.each(TAMPERING)("neither updates over nor rolls back %s", async (_what, tamper) => {
    const world = await World.create();
    const deployed = await world.deploy();
    const stale = await world.operations.plan(await world.updateRequest());
    expect(stale.blockers).toEqual([]);
    await tamper(world.dir);

    expect(await world.preflight(stale)).toMatchObject({
      ok: false,
      failures: [{ code: "content-changed" }],
    });
    const applied = await world.apply(stale);
    expect(applied).toMatchObject({ state: "FAILED", errors: [{ code: "content-changed" }] });
    const { blockers } = await world.operations.plan(await world.updateRequest());
    expect(blockers).toEqual([expect.stringContaining("content changed")]);
    expect(await world.operations.rollback(deployed)).toMatchObject({
      state: "ROLLBACK_BLOCKED",
      errors: [{ code: "target-changed" }],
    });
    expect(await world.driftState()).toEqual(["drifted"]);
    // The change is still where it was made.
    expect(await world.catalog.lookupInstallationByRealPath(world.dir)).not.toBeNull();
    expect((await fs.lstat(world.dir)).isDirectory()).toBe(true);
  });

  it("does not roll an update back over an edit", async () => {
    const world = await World.create();
    await world.deploy();
    const updated = await world.commit(await world.updateRequest());
    await fs.writeFile(path.join(world.dir, RUN), "echo twp\n");
    expect(await world.operations.rollback(updated)).toMatchObject({
      state: "ROLLBACK_BLOCKED",
      errors: [{ code: "target-changed" }],
    });
    expect(await world.run()).toBe("echo twp\n");
  });

  it("keeps the bits of the files that are still there when an edit is accepted", async () => {
    const world = await World.create();
    await world.deploy();
    const { installationId } = (await world.catalog.lookupInstallationByRealPath(world.dir))!;
    const accept = async () => {
      const { revision } = await world.catalog.acceptCurrentContent({
        installationId,
        confirm: true,
      });
      const { entries } = await objectStore.readManifest(revision.treeDigest);
      return {
        revision,
        files: Object.fromEntries(entries.map((entry) => [entry.path, entry.executable])),
      };
    };
    await fs.writeFile(path.join(world.dir, RUN), "echo mine\n");
    await fs.writeFile(path.join(world.dir, "scripts", "new.sh"), "echo new\n");
    const first = await accept();
    expect(first.files).toEqual({
      "SKILL.md": false,
      "notes.md": false,
      [RUN]: true,
      "scripts/new.sh": false,
    });
    expect(await world.driftState()).toEqual(["current"]);
    expect(await world.catalog.runFsck()).toMatchObject({
      ok: true,
      orphanManifestDigests: [],
    });

    // They also outlast the next edit, but not the file itself.
    await fs.appendFile(path.join(world.dir, "notes.md"), "mine\n");
    const second = await accept();
    expect(second.files).toEqual(first.files);
    expect(second.revision.parentRevisionIds).toEqual([first.revision.revisionId]);
    await fs.rename(path.join(world.dir, RUN), path.join(world.dir, "scripts", "moved.sh"));
    expect((await accept()).files).toEqual({
      "SKILL.md": false,
      "notes.md": false,
      "scripts/moved.sh": false,
      "scripts/new.sh": false,
    });
    expect(await world.driftState()).toEqual(["current"]);
  });

  it("accepts nothing while it cannot tell an edit from missing bits", async () => {
    const world = await World.create();
    await world.deploy();
    const installation = (await world.catalog.lookupInstallationByRealPath(world.dir))!;
    const { installationId, installedTreeDigest } = installation;
    const accept = () => world.catalog.acceptCurrentContent({ installationId, confirm: true });
    const realOpen = fs.open.bind(fs);
    let failures = 0;
    vi.spyOn(fs, "open").mockImplementation(async (target, ...rest) => {
      if (target === path.join(world.dir, "notes.md") && failures === 0) {
        failures += 1;
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      }
      return realOpen(target, ...rest);
    });
    try {
      await expect(accept()).rejects.toMatchObject({ code: "unreadable" });
    } finally {
      vi.restoreAllMocks();
    }
    expect(failures).toBe(1);
    await fs.rm(objectStore.manifestPath(installedTreeDigest), { force: true });
    await expect(accept()).rejects.toMatchObject({ code: "manifest-missing" });
    expect(await world.catalog.lookupInstallationByRealPath(world.dir)).toEqual(installation);
    expect((await world.catalog.getSkillDetail(world.skillId)).revisions).toHaveLength(2);
  });

  it("does not take missing bits for an edit that could be accepted", async () => {
    const world = await World.create();
    await world.deploy();
    const { installationId } = (await world.catalog.lookupInstallationByRealPath(world.dir))!;
    const accept = () => world.catalog.acceptCurrentContent({ installationId, confirm: true });
    await expect(accept()).rejects.toMatchObject({ code: "duplicate-revision" });
    await fs.appendFile(path.join(world.dir, "notes.md"), "mine\n");
    const { installation, revision } = await accept();
    expect(revision.parentRevisionIds).toEqual([world.revisionIds[0]]);
    expect(installation).toMatchObject({
      installedRevisionId: revision.revisionId,
      driftState: "current",
    });
    expect(await world.driftState()).toEqual(["current"]);
  });
});
