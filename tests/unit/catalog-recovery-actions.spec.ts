import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogService,
  CatalogStore,
  HUB_MANAGED_MARKER,
  ObjectStore,
  openCatalogDatabase,
  readHubManagedMarker,
  withCatalogLock,
  type CatalogAcceptRequest,
  type CatalogServiceDeps,
} from "../../src/core/catalog/index.js";
import {
  HOME_TARGET_ROOT_ID,
  OperationJournal,
  OperationService,
  type OperationHooks,
  type OperationServiceDeps,
  type PlanRequest,
} from "../../src/core/operations/index.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import { ApprovedRootStore } from "../../src/core/storage/approved-roots.js";
import type { ManagedInstallationDto } from "../../src/shared/contracts/catalog.js";
import type { OperationPermission, OperationState } from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

/**
 * The two ways out for an installation that no longer is what the catalog
 * recorded: stop managing it, or keep what is there as a new revision. Neither
 * may touch the user's files.
 */

const IS_POSIX = process.platform !== "win32";
const HOST_OS = toSupportedOs(process.platform);
const SLOW = { timeout: 30_000 };
const UNKNOWN = "11111111-2222-4333-8444-555555555555";

const homes: TmpHome[] = [];
let homeDir: string;
let context: AppContext;

beforeEach(async () => {
  homeDir = await newHome();
  context = createAppContext({ homeDir });
});

afterAll(async () => {
  await Promise.all(homes.map((home) => home.cleanup()));
});

async function newHome(): Promise<string> {
  const home = await makeTmpHome("agent-skill-hub-recovery-");
  homes.push(home);
  return home.homeDir;
}

const exists = (target: string): Promise<boolean> =>
  fs.lstat(target).then(
    () => true,
    () => false,
  );

/** Path, identity, mode, times and content of everything below a directory. */
async function fingerprint(dir: string): Promise<Record<string, unknown>> {
  const found: Record<string, unknown> = {};
  for (const rel of ["", ...(await fs.readdir(dir, { recursive: true }))].sort()) {
    const absolute = path.join(dir, rel);
    const { mode, mtimeMs, ino } = await fs.lstat(absolute);
    const isFile = (await fs.lstat(absolute)).isFile();
    found[rel] = { mode, mtimeMs, ino, content: isFile ? await fs.readFile(absolute, "utf8") : "" };
  }
  return found;
}

class Crash extends Error {}

/** Ends the run right after `state`, or after the change of its item within it. */
function crashAt(state: OperationState, atItem = false): OperationHooks {
  return {
    afterState: (reached, itemId) => {
      if (reached === state && (itemId !== undefined) === atItem) {
        throw new Crash(`crashed at ${state}`);
      }
    },
  };
}

const serviceError = (code: string) =>
  expect.objectContaining({ name: "CatalogServiceError", code });

class World {
  readonly permissions = new PermissionPolicyStore(context.permissionsFile, { homeDir });
  readonly approvedRoots = new ApprovedRootStore(context.approvedRootsFile, homeDir, HOST_OS);
  readonly targetRoot = path.join(homeDir, ".claude", "skills");
  snapshot: ScanSnapshot | null = null;
  skillId = "";

  service(over: Partial<CatalogServiceDeps> = {}): CatalogService {
    return new CatalogService({ ...this.deps(), ...over });
  }

  private deps(): CatalogServiceDeps {
    return {
      context,
      permissions: this.permissions,
      projects: { list: () => [] },
      approvedRoots: this.approvedRoots,
      getSnapshot: () => this.snapshot,
    };
  }

  operations(over: Partial<OperationServiceDeps> = {}): OperationService {
    return new OperationService({
      ...this.deps(),
      permissions: this.permissions,
      journal: new OperationJournal(context),
      catalog: this.service(),
      ...over,
    });
  }

  /** Applies a plan whose process ends as `hooks` say, and leaves it like that. */
  async interrupt(request: PlanRequest, hooks: OperationHooks): Promise<void> {
    const operations = this.operations({ hooks });
    const plan = await operations.plan(request);
    expect(plan.blockers).toEqual([]);
    await expect(
      operations.apply({
        planId: plan.planId,
        expectedPlanDigest: plan.planDigest,
        confirm: true,
      }),
    ).rejects.toThrow(Crash);
  }

  grant(rootPath: string, ...permissions: OperationPermission[]) {
    return this.permissions.grant({ rootPath, permissions });
  }

  private async instanceAt(lexicalPath: string): Promise<string> {
    this.snapshot = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      approvedRoots: this.approvedRoots.list(),
      cache: new SkillMdCache(null),
    });
    const found = this.snapshot.instances.find((entry) => entry.lexicalPath === lexicalPath);
    expect(found, `not scanned: ${lexicalPath}`).toBeDefined();
    return found!.id;
  }

  /** Imports `demo` as a new skill. */
  async import(): Promise<string> {
    const source = await addSkill(homeDir, ".agents/skills", "demo");
    await fs.writeFile(path.join(source, "a.md"), "original\n");
    const instanceId = await this.instanceAt(source);
    const { skill, revision } = await this.service().importFromInstance({
      instanceId,
      confirm: true,
    });
    this.skillId = skill.skillId;
    return revision.revisionId;
  }

  async commit(request: PlanRequest) {
    const operations = this.operations();
    const plan = await operations.plan(request);
    expect(plan.blockers).toEqual([]);
    const result = await operations.apply({
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    });
    expect(result).toMatchObject({ state: "COMMITTED", errors: [] });
    return result;
  }

  /** Installs a revision as `~/.claude/skills/<name>`. */
  async deploy(revisionId: string, name = "demo", over: Partial<PlanRequest> = {}) {
    await makeDir(homeDir, ".claude/skills");
    const dir = path.join(this.targetRoot, name);
    const result = await this.commit({
      kind: "deploy-managed",
      skillId: this.skillId,
      revisionId,
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: `.claude/skills/${name}`,
      ...over,
    });
    const installation = await this.service().lookupInstallationByRealPath(dir);
    return { result, dir, installation: installation! };
  }

  /** One managed copy of `demo`, with the grants to deploy and to update it. */
  static async create(over: Partial<PlanRequest> = {}) {
    const world = new World();
    await makeDir(homeDir, ".claude/skills");
    await world.grant(world.targetRoot, "install-managed", "update-managed");
    const revisionId = await world.import();
    return { world, revisionId, ...(await world.deploy(revisionId, "demo", over)) };
  }

  accept({ installationId }: ManagedInstallationDto, over: Partial<CatalogAcceptRequest> = {}) {
    return this.service().acceptCurrentContent({ installationId, confirm: true, ...over });
  }

  forget({ installationId }: ManagedInstallationDto) {
    return this.service().forgetInstallation({ installationId, confirm: true });
  }

  async verify({ installationId }: ManagedInstallationDto) {
    const { results } = await this.service().verifyInstallations({
      installationIds: [installationId],
    });
    return results[0]!;
  }

  async head(): Promise<string | null> {
    return (await this.service().getSkillDetail(this.skillId)).skill.headRevisionId;
  }

  async withStore<T>(fn: (store: CatalogStore) => T): Promise<T> {
    const db = await openCatalogDatabase({
      dbFile: context.catalogDbFile,
      backupsDir: context.catalogBackupsDir,
    });
    try {
      return fn(new CatalogStore(db));
    } finally {
      db.close();
    }
  }

  /** Newest first. */
  events(limit: number) {
    return this.withStore((store) => store.listEvents({ limit }));
  }

  /** Everything the catalog holds, to prove that a refusal changed none of it. */
  state() {
    return this.withStore((store) => ({
      detail: store.listRevisionsForSkill(this.skillId),
      skill: store.getSkill(this.skillId),
      installations: store.listInstallations(),
      events: store.listEvents(),
    }));
  }
}

const edit = (dir: string, content = "edited\n") => fs.writeFile(path.join(dir, "a.md"), content);

async function addVenv(dir: string): Promise<void> {
  for (const venv of [path.join(dir, ".venv"), path.join(dir, "tools", "node_modules")]) {
    await fs.mkdir(venv, { recursive: true });
    await fs.writeFile(path.join(venv, "file"), "environment\n");
    if (IS_POSIX) {
      await fs.symlink("file", path.join(venv, "link"));
    }
  }
}

describe("forgetInstallation", SLOW, () => {
  it("removes the record and nothing else, whatever state the directory is in", async () => {
    const { world, dir, installation, revisionId } = await World.create({ writeMarker: true });
    await edit(dir);
    await addVenv(dir);
    expect((await world.verify(installation)).driftState).toBe("drifted");
    const before = await fingerprint(dir);

    const { installationId } = installation;
    const forgotten = await world.forget(installation);
    expect(forgotten).toEqual({
      installationId,
      skillId: world.skillId,
      lexicalPath: dir,
      forgottenAt: expect.any(String),
    });
    expect(await fingerprint(dir)).toEqual(before);
    expect(await world.service().lookupInstallationByRealPath(dir)).toBeNull();
    expect(await world.events(1)).toMatchObject([
      {
        eventType: "installation_forgotten",
        skillId: world.skillId,
        revisionId,
        createdAt: forgotten.forgottenAt,
        detail: {
          installationId,
          lexicalPath: dir,
          previousDriftState: "drifted",
          previousRevisionId: revisionId,
        },
      },
    ]);
    const { revisions, installations } = await world.service().getSkillDetail(world.skillId);
    expect(revisions).toHaveLength(1);
    expect(installations).toEqual([]);
    await expect(world.forget(installation)).rejects.toThrow(
      serviceError("installation-not-found"),
    );
  });

  it("works for a directory that is gone and frees its place", async () => {
    const { world, dir, installation, revisionId } = await World.create();
    await fs.rm(dir, { recursive: true });
    const blocked = await world.operations().plan({
      kind: "deploy-managed",
      skillId: world.skillId,
      revisionId,
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
    });
    expect(blocked.blockers).toEqual([expect.stringContaining("already has a managed")]);
    await world.forget(installation);
    expect(await exists(dir)).toBe(false);
    const again = await world.deploy(revisionId);
    expect(again.installation.installationId).not.toBe(installation.installationId);
  });

  it("needs a confirmation, an existing record and a catalog that can be trusted", async () => {
    const service = new World().service();
    await expect(
      service.forgetInstallation({ installationId: UNKNOWN, confirm: true }),
    ).rejects.toThrow(serviceError("installation-not-found"));
    expect(await exists(context.catalogDbFile)).toBe(false);

    const { world, installation } = await World.create();
    const { installationId } = installation;
    const before = await world.state();
    for (const confirm of [false, undefined, "true"]) {
      await expect(
        world.service().forgetInstallation({ installationId, confirm: confirm as boolean }),
      ).rejects.toThrow(serviceError("confirm-required"));
    }
    await expect(
      world.service().forgetInstallation({ installationId: UNKNOWN, confirm: true }),
    ).rejects.toThrow(serviceError("installation-not-found"));
    expect(await world.state()).toEqual(before);

    await world.withStore((store) => store.setMeta("suspended", "true"));
    await expect(world.forget(installation)).rejects.toThrow(serviceError("catalog-suspended"));
  });
});

describe("while an operation is unfinished", SLOW, () => {
  /** One installation, a newer revision for it, and what updates it to that. */
  async function updatable() {
    const created = await World.create();
    const { world, installation } = created;
    const newer = await world.service().importFromInstance({
      instanceId: await editedSource(world),
      skillId: world.skillId,
      confirm: true,
    });
    const update: PlanRequest = {
      kind: "update-managed",
      installationId: installation.installationId,
      revisionId: newer.revision.revisionId,
    };
    return { ...created, newer: newer.revision, update };
  }

  /** Neither way out is open, and trying changes neither the catalog nor the disk. */
  async function expectPending(world: World, installation: ManagedInstallationDto) {
    const dir = installation.lexicalPath;
    const [state, files] = [await world.state(), await fingerprint(dir)];
    await expect(world.forget(installation)).rejects.toThrow(serviceError("operation-pending"));
    await expect(world.accept(installation)).rejects.toThrow(serviceError("operation-pending"));
    expect(await world.state()).toEqual(state);
    expect(await fingerprint(dir)).toEqual(files);
    expect(await fs.readdir(context.locksDir)).toEqual([]);
  }

  it("refuses both for an interrupted update, until that is recovered", async () => {
    const { world, dir, revisionId, installation, newer, update } = await updatable();
    const other = await world.deploy(revisionId, "other");
    await world.interrupt(update, crashAt("APPLYING", true));
    // The new copy is in place, while the record still names the old one.
    expect(await fs.readFile(path.join(dir, "a.md"), "utf8")).toBe("a newer version\n");
    expect((await world.verify(installation)).driftState).toBe("drifted");
    await expectPending(world, installation);
    await expect(world.forget(installation)).rejects.toThrow(/op-.+APPLYING.+recover/);

    // What the operation has nothing to do with is not held up.
    await edit(other.dir);
    expect((await world.accept(other.installation)).installation.driftState).toBe("current");
    await world.forget(other.installation);

    expect((await world.operations().recover()).actions).toMatchObject([{ toState: "COMMITTED" }]);
    expect(await world.service().lookupInstallationByRealPath(dir)).toMatchObject({
      installedRevisionId: newer.revisionId,
    });
    await edit(dir);
    expect((await world.accept(installation)).revision.parentRevisionIds).toEqual([
      newer.revisionId,
    ]);
    await world.forget(installation);
  });

  it.each<[OperationState, boolean]>([
    ["CONFIRMED", false],
    ["JOURNAL_PREPARED", true],
    ["BACKUP_READY", false],
    ["APPLYING", false],
    ["VERIFIED", false],
    ["VERIFIED", true],
  ])("refuses both for an update that ended at %s (item: %s)", async (state, atItem) => {
    const { world, installation, update } = await updatable();
    await world.interrupt(update, crashAt(state, atItem));
    await expectPending(world, installation);
  });

  it("refuses both for an update that failed but was not undone yet", async () => {
    const { world, dir, installation, update } = await updatable();
    await world.interrupt(update, {
      afterState: async (state) => {
        if (state === "BACKUP_READY") {
          await edit(dir);
        }
        await crashAt("FAILED").afterState?.(state);
      },
    });
    expect((await world.operations().listJournal())[0]?.state).toBe("FAILED");
    await expectPending(world, installation);
    await world.operations().recover();
    expect((await world.accept(installation)).installation.driftState).toBe("current");
  });

  it("knows a deployment by its place, since its plan names no installation", async () => {
    const { world, revisionId } = await World.create();
    await world.interrupt(
      {
        kind: "deploy-managed",
        skillId: world.skillId,
        revisionId,
        targetRootId: HOME_TARGET_ROOT_ID,
        relativePath: ".claude/skills/late",
      },
      crashAt("VERIFIED", true),
    );
    const dir = path.join(world.targetRoot, "late");
    const installation = await world.service().lookupInstallationByRealPath(dir);
    await expectPending(world, installation!);
  });

  it("refuses both while a damaged record could be of any operation", async () => {
    const { world, installation } = await World.create();
    await fs.writeFile(path.join(context.journalDir, "records", "op-damaged.json"), "{");
    await expectPending(world, installation);
    await world.operations().quarantineCorrupt("op-damaged.json");
    await world.forget(installation);
  });

  it("takes the operation lock first and the catalog lock inside it", async () => {
    const { world, dir, installation } = await World.create();
    await edit(dir);
    const operationsLock = path.join(context.locksDir, "operations.lock");
    const { installationId } = installation;
    const impatient = world.service({ lock: { timeoutMs: 300, retryIntervalMs: 5 } });
    const actions = [
      () => impatient.forgetInstallation({ installationId, confirm: true }),
      () => impatient.acceptCurrentContent({ installationId, confirm: true }),
    ];
    const before = await world.state();
    for (const act of actions) {
      await withCatalogLock(context, async () => {
        const waiting = expect(act()).rejects.toThrow(serviceError("catalog-busy"));
        await vi.waitFor(async () => expect(await exists(operationsLock)).toBe(true));
        await waiting;
      });
      await new OperationJournal(context).withOperationLock(async () => {
        let isCatalogLocked = false;
        const waiting = act().catch((error: unknown) => error);
        const timer = setInterval(() => {
          void exists(context.catalogLockFile).then((found) => (isCatalogLocked ||= found));
        }, 5);
        expect(await waiting).toEqual(serviceError("catalog-busy"));
        clearInterval(timer);
        expect(isCatalogLocked).toBe(false);
      });
    }
    expect(await world.state()).toEqual(before);
    expect(await fs.readdir(context.locksDir)).toEqual([]);
  });
});

describe("acceptCurrentContent", SLOW, () => {
  it("makes an edit the installed revision without touching a file", async () => {
    const { world, dir, installation, revisionId } = await World.create();
    await edit(dir);
    await fs.mkdir(path.join(dir, "docs"));
    await fs.writeFile(path.join(dir, "docs", "more.md"), "more\n");
    expect((await world.verify(installation)).driftState).toBe("drifted");
    const before = await fingerprint(dir);

    const accepted = await world.accept(installation, { note: "keep\u202e my edit" });
    expect(await fingerprint(dir)).toEqual(before);
    const { revision, source } = accepted;
    expect(Object.keys(accepted).sort()).toEqual([
      "installation",
      "reusedObjectCount",
      "revision",
      "source",
      "storedObjectCount",
      "warnings",
    ]);
    expect(accepted).toMatchObject({
      storedObjectCount: 2,
      reusedObjectCount: 1,
      warnings: [],
      revision: {
        skillId: world.skillId,
        parentRevisionIds: [revisionId],
        fileCount: 3,
        note: "keep my edit",
        sourceId: source.sourceId,
      },
      source: { kind: "local-unmanaged", localOrigin: dir, trustState: "local-trusted" },
      installation: {
        installationId: installation.installationId,
        installedRevisionId: revision.revisionId,
        installedTreeDigest: revision.treeDigest,
        deployMode: "copy",
        driftState: "current",
        markerNonce: null,
      },
    });
    expect(await world.service().lookupInstallationByRealPath(dir)).toEqual(accepted.installation);
    expect(await world.head()).toBe(revision.revisionId);
    expect(await world.events(2)).toMatchObject([
      {
        eventType: "installation_accepted",
        revisionId: revision.revisionId,
        detail: {
          installationId: installation.installationId,
          previousDriftState: "drifted",
          previousRevisionId: revisionId,
          treeDigest: revision.treeDigest,
        },
      },
      { eventType: "revision_imported", revisionId: revision.revisionId },
    ]);
    expect(await world.verify(installation)).toMatchObject({ driftState: "current", reasons: [] });
    expect(await world.service().runFsck()).toMatchObject({ ok: true, issues: [] });
    expect(await fs.readdir(context.catalogStagingDir)).toEqual([]);

    // It can be updated and rolled back again, which its drift had prevented.
    const updated = await world.commit({
      kind: "update-managed",
      installationId: installation.installationId,
      revisionId,
    });
    expect(await fs.readFile(path.join(dir, "a.md"), "utf8")).toBe("original\n");
    await world.operations().rollback(updated.operationId);
    expect(await fs.readFile(path.join(dir, "a.md"), "utf8")).toBe("edited\n");
  });

  it("leaves environments out with a warning, but refuses a repository", async () => {
    const { world, dir, installation } = await World.create();
    await edit(dir);
    await addVenv(dir);
    const { revision, warnings } = await world.accept(installation);
    expect(warnings).toEqual(["skipped-runtime-dirs:.venv,tools/node_modules"]);
    const { manifest } = await world.service().getRevisionDetail(revision.revisionId);
    expect(manifest.entries.map((entry) => entry.path)).toEqual(["SKILL.md", "a.md"]);
    expect(await fs.readFile(path.join(dir, ".venv", "file"), "utf8")).toBe("environment\n");
    expect(await world.verify(installation)).toMatchObject({
      driftState: "current",
      runtimeDirsPresent: [".venv", "tools/node_modules"],
    });

    await edit(dir, "edited again\n");
    await fs.mkdir(path.join(dir, ".git"));
    const before = await world.state();
    await expect(world.accept(installation)).rejects.toThrow(serviceError("rejected-directory"));
    expect(await world.state()).toEqual(before);
  });

  it("refuses content that was not edited, also with an environment beside it", async () => {
    const { world, dir, installation } = await World.create();
    const before = await world.state();
    await expect(world.accept(installation)).rejects.toThrow(serviceError("duplicate-revision"));
    await addVenv(dir);
    await expect(world.accept(installation)).rejects.toThrow(serviceError("duplicate-revision"));
    expect(await world.state()).toEqual(before);
  });

  it("does not take the head away from a revision that was imported since", async () => {
    const { world, dir, installation, revisionId } = await World.create();
    const newer = await world.service().importFromInstance({
      instanceId: await editedSource(world),
      skillId: world.skillId,
      confirm: true,
    });
    await edit(dir);
    const { revision } = await world.accept(installation);
    // It descends from what was installed, not from what happens to be the head.
    expect(revision.parentRevisionIds).toEqual([revisionId]);
    expect(await world.head()).toBe(newer.revision.revisionId);
  });

  it("uses a revision again when the same edit was accepted elsewhere", async () => {
    const { world, dir, installation, revisionId } = await World.create();
    const twin = await world.deploy(revisionId, "twin");
    await edit(dir);
    await edit(twin.dir);
    const first = await world.accept(installation);
    const second = await world.accept(twin.installation);
    expect(second).toMatchObject({
      revision: first.revision,
      source: first.source,
      storedObjectCount: 0,
      installation: { installedRevisionId: first.revision.revisionId, driftState: "current" },
    });
    expect((await world.service().getSkillDetail(world.skillId)).revisions).toHaveLength(2);
    expect((await world.events(1))[0]?.eventType).toBe("installation_accepted");

    // Going back to the content of an earlier revision is an edit like any other.
    await edit(dir, "original\n");
    const back = await world.accept(first.installation);
    expect(back.revision.parentRevisionIds).toEqual([first.revision.revisionId]);
    expect(back.revision.treeDigest).toBe(installation.installedTreeDigest);
  });

  it("says where a note went when the revision that is used again has its own", async () => {
    const { world, dir, installation, revisionId } = await World.create();
    const twin = await world.deploy(revisionId, "twin");
    await edit(dir);
    await edit(twin.dir);
    const first = await world.accept(installation, { note: "first" });
    expect(first.warnings).toEqual([]);
    expect((await world.events(1))[0]?.detail).not.toHaveProperty("note");

    // As long as a note can get in JSON, which writes half a surrogate pair as six characters.
    const note = `second\u202e ${"\ud800".repeat(2_000)}`;
    const second = await world.accept(twin.installation, { note });
    expect(second.revision).toEqual(first.revision);
    expect(second.revision.note).toBe("first");
    expect(second.warnings).toEqual(["reused existing revision; note recorded in event only"]);
    const [event] = await world.events(1);
    expect(event).toMatchObject({
      eventType: "installation_accepted",
      revisionId: first.revision.revisionId,
      detail: { note: expect.stringMatching(/^second /) },
    });
    expect(event!.detail["note"]).toHaveLength(1_000);
  });

  it("does not take a file that could not be read for an edit", async () => {
    const { world, dir, installation } = await World.create();
    await edit(dir);
    const before = await world.state();
    const realOpen = fs.open.bind(fs);
    let failures = 0;
    // Only the first time, so that the copy that would follow could be made.
    vi.spyOn(fs, "open").mockImplementation(async (target, ...rest) => {
      if (target === path.join(dir, "a.md") && failures === 0) {
        failures += 1;
        throw Object.assign(new Error("try again"), { code: "EIO" });
      }
      return realOpen(target, ...rest);
    });
    try {
      const error: unknown = await world.accept(installation).catch((caught: unknown) => caught);
      expect(error).toEqual(serviceError("unreadable"));
      expect((error as Error).message).toContain("unreadable-file:a.md");
    } finally {
      vi.restoreAllMocks();
    }
    expect(failures).toBe(1);
    expect(await world.state()).toEqual(before);
    expect((await world.accept(installation)).installation.driftState).toBe("current");
  });

  it("writes the marker again if there is one, and only then", async () => {
    const { world, dir, installation } = await World.create({ writeMarker: true });
    expect((await world.verify(installation)).markerStatus).toBe("verified");
    await edit(dir);
    const accepted = await world.accept(installation);
    expect(accepted.warnings).toEqual([]);
    expect(accepted.installation).toMatchObject({
      markerNonce: installation.markerNonce,
      lastMarkerStatus: "verified",
    });
    expect(await readHubManagedMarker(dir)).toMatchObject({
      status: "ok",
      payload: {
        installationId: installation.installationId,
        installedTreeDigest: accepted.revision.treeDigest,
      },
    });
    expect(await world.verify(installation)).toMatchObject({
      driftState: "current",
      markerStatus: "verified",
    });

    const plain = await world.deploy(accepted.revision.revisionId, "plain");
    await edit(plain.dir, "another edit\n");
    await world.accept(plain.installation);
    expect(await exists(path.join(plain.dir, HUB_MANAGED_MARKER))).toBe(false);
  });

  it("stays accepted when only the marker cannot be written", async () => {
    const { world, dir, installation } = await World.create({ writeMarker: true });
    await edit(dir);
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === HUB_MANAGED_MARKER) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return realRename(from, to);
    });
    try {
      const accepted = await world.accept(installation);
      expect(accepted.warnings).toEqual([expect.stringContaining("EACCES")]);
      expect(accepted.installation).toMatchObject({
        installedRevisionId: accepted.revision.revisionId,
        driftState: "current",
        lastMarkerStatus: null,
      });
    } finally {
      vi.restoreAllMocks();
    }

    // The marker still is the Hub's own and only outdated, so nobody forged it.
    const fakes = async () =>
      (await world.events(100)).filter(({ eventType }) => eventType === "fake_marker_detected")
        .length;
    const stale = { markerStatus: "mismatch", reasons: ["marker-digest-stale"] };
    for (let round = 0; round < 2; round += 1) {
      expect(await world.verify(installation)).toMatchObject({ driftState: "current", ...stale });
      expect(await fakes()).toBe(0);
    }
    // One that does not know the nonce is still noticed, also right after that.
    const marker = path.join(dir, HUB_MANAGED_MARKER);
    const own = await fs.readFile(marker, "utf8");
    await fs.writeFile(marker, own.replace(installation.markerNonce!, "0".repeat(48)));
    expect((await world.verify(installation)).reasons).toEqual(["marker-mismatch"]);
    expect(await fakes()).toBe(1);
  });

  it("commits nothing when the directory changes while it is copied", async () => {
    const { world, dir, installation } = await World.create();
    await edit(dir);
    const before = await world.state();
    const original = ObjectStore.prototype.storeDirectoryPackage;
    vi.spyOn(ObjectStore.prototype, "storeDirectoryPackage").mockImplementation(async function (
      this: ObjectStore,
      ...args
    ) {
      const stored = await original.apply(this, args);
      await edit(dir, "later still\n");
      return stored;
    });
    try {
      await expect(world.accept(installation)).rejects.toThrow(
        serviceError("changed-during-import"),
      );
    } finally {
      vi.restoreAllMocks();
    }
    expect(await world.state()).toEqual(before);
    expect(await fs.readdir(context.catalogStagingDir)).toEqual([]);
  });

  it("needs both grants as they are on disk right now", async () => {
    const world = new World();
    const outside = await newHome();
    const rootPath = await makeDir(outside, "skills");
    const approved = await world.approvedRoots.add(outside);
    const { grant } = await world.grant(rootPath, "install-managed");
    const revisionId = await world.import();
    await world.commit({
      kind: "deploy-managed",
      skillId: world.skillId,
      revisionId,
      targetRootId: approved.id,
      relativePath: "skills/demo",
    });
    const dir = path.join(rootPath, "demo");
    const installation = (await world.service().lookupInstallationByRealPath(dir))!;
    await edit(dir);
    const before = await world.state();
    const refused = async (code: string, message: RegExp) => {
      const error: unknown = await world.accept(installation).catch((caught: unknown) => caught);
      expect(error).toEqual(serviceError(code));
      expect((error as Error).message).toMatch(message);
      expect(await world.state()).toEqual(before);
    };
    await refused("permission-denied", /read-content/);
    await world.permissions.revoke(grant.id);
    const reading = await world.grant(rootPath, "read-content");
    await refused("permission-denied", /update-managed/);
    await world.permissions.revoke(reading.grant.id);
    await world.grant(rootPath, "update-managed");
    await refused("permission-denied", /read-content/);
    await world.grant(outside, "read-content");

    // Revoked by another process, which this one only sees on disk.
    const other = new ApprovedRootStore(context.approvedRootsFile, homeDir, HOST_OS);
    await other.load();
    await other.remove(approved.id);
    await refused("outside-boundary", /not inside an approved directory/);
    await world.approvedRoots.add(outside);
    expect((await world.accept(installation)).installation.driftState).toBe("current");
  });

  it("refuses a directory that is gone or is another one now", async () => {
    const { world, dir, installation } = await World.create();
    await edit(dir);
    const before = await world.state();
    const refused = async (code: string) => {
      await expect(world.accept(installation), code).rejects.toThrow(serviceError(code));
      expect(await world.state()).toEqual(before);
    };
    await fs.rename(dir, `${dir}-moved`);
    await refused("source-not-found");
    await fs.writeFile(dir, "a file\n");
    await refused("source-not-directory");
    await fs.rm(dir);
    if (IS_POSIX) {
      await fs.symlink(`${dir}-moved`, dir);
      await refused("source-not-directory");
      await fs.rm(dir);
      await fs.symlink(await addSkill(await newHome(), "skills", "secret"), dir);
      await refused("outside-boundary");
      await fs.rm(dir);
      // The parent leads elsewhere, although the directory itself is a real one.
      await fs.rename(world.targetRoot, `${world.targetRoot}-old`);
      await addSkill(homeDir, "other", "demo");
      await fs.symlink(path.join(homeDir, "other"), world.targetRoot);
      await refused("instance-changed");
    }
  });

  it("refuses a place that someone else manages, whatever the record says", async () => {
    const { world, dir, installation } = await World.create();
    const plugin = path.join(world.targetRoot, "plugins", "demo");
    await fs.mkdir(path.dirname(plugin));
    await fs.rename(dir, plugin);
    await edit(plugin);
    await world.withStore((store) => {
      store.deleteInstallation(installation.installationId);
      store.createInstallation({ ...installation, lexicalPath: plugin, realPath: plugin });
    });
    const before = await world.state();
    await expect(world.accept(installation)).rejects.toThrow(serviceError("protected-source"));
    expect(await world.state()).toEqual(before);
  });

  it("refuses a retired skill, a missing confirmation and an unknown record", async () => {
    const service = new World().service();
    await expect(
      service.acceptCurrentContent({ installationId: UNKNOWN, confirm: true }),
    ).rejects.toThrow(serviceError("installation-not-found"));
    expect(await exists(context.catalogDbFile)).toBe(false);

    const { world, dir, installation } = await World.create();
    await edit(dir);
    const unconfirmed = world.accept(installation, { confirm: false });
    await expect(unconfirmed).rejects.toThrow(serviceError("confirm-required"));
    await expect(world.accept({ ...installation, installationId: UNKNOWN })).rejects.toThrow(
      serviceError("installation-not-found"),
    );
    await world.service().retireSkill({ skillId: world.skillId, confirm: true });
    const before = await world.state();
    await expect(world.accept(installation)).rejects.toThrow(serviceError("skill-retired"));
    expect(await world.state()).toEqual(before);
    await world.withStore((store) => store.setMeta("suspended", "true"));
    await expect(world.accept(installation)).rejects.toThrow(serviceError("catalog-suspended"));
  });

  it("refuses what an import would refuse", async () => {
    const { world, dir, installation } = await World.create();
    await edit(dir);
    const before = await world.state();
    if (IS_POSIX) {
      await fs.symlink("a.md", path.join(dir, "link.md"));
      await expect(world.accept(installation)).rejects.toThrow(serviceError("internal-symlink"));
      await expect(world.accept(installation)).rejects.toThrow(/could not be read completely/);
      await fs.rm(path.join(dir, "link.md"));
    }
    await expect(
      world.service({ maxBytes: 1 }).acceptCurrentContent({
        installationId: installation.installationId,
        confirm: true,
      }),
    ).rejects.toThrow(serviceError("max-bytes-exceeded"));
    await fs.rm(path.join(dir, "SKILL.md"));
    await expect(world.accept(installation)).rejects.toThrow(serviceError("missing-skill-md"));
    expect(await world.state()).toEqual(before);
  });
});

/** Edits the directory that `demo` was imported from and returns its instance. */
async function editedSource(world: World): Promise<string> {
  const source = path.join(homeDir, ".agents", "skills", "demo");
  await edit(source, "a newer version\n");
  const found = world.snapshot!.instances.find((entry) => entry.lexicalPath === source);
  return found!.id;
}
