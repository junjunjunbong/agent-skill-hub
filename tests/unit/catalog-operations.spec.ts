import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  CatalogService,
  CatalogStore,
  openCatalogDatabase,
  readHubManagedMarker,
  withCatalogLock,
} from "../../src/core/catalog/index.js";
import {
  computePlanDigest,
  HOME_TARGET_ROOT_ID,
  listPendingStagingDirNames,
  nodeOperationFs,
  operationItemSchema,
  OperationJournal,
  OperationService,
  permissionForOperation,
  planOperation,
  preflightPlan,
  STAGING_PREFIX,
  type OperationFs,
  type OperationHooks,
  type OperationServiceDeps,
  type PlanRequest,
} from "../../src/core/operations/index.js";
import { rootIdFor } from "../../src/core/paths.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import {
  DEFAULT_PERMISSION_POLICY,
  PermissionPolicyStore,
} from "../../src/core/policy/permissions.js";
import {
  createHubManagedLookup,
  runScan,
  type RunScanOptions,
} from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import { ApprovedRootStore } from "../../src/core/storage/approved-roots.js";
import type { ManagedInstallationDto } from "../../src/shared/contracts/catalog.js";
import type {
  OperationExecutionResult,
  OperationPermission,
  OperationPlan,
  OperationState,
} from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../src/shared/contracts/skills.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

/**
 * Installing and updating catalog revisions through the operation journal. The
 * catalog and the disk must agree after every outcome, and no edit a user made
 * to an installed copy may ever be overwritten or moved out of sight.
 */

const IS_POSIX = process.platform !== "win32";
const CAN_DENY = IS_POSIX && process.getuid?.() !== 0;
const HOST_OS = toSupportedOs(process.platform);
/**
 * Each test has its own home, but running them concurrently inside one worker
 * floods the single-threaded synchronous `node:sqlite` WAL + `fsync` loop and
 * hits per-test timeouts on shared Windows runners.
 */
const PARALLEL = { timeout: 30_000 };
const MANAGED_GRANTS: OperationPermission[] = ["install-managed", "update-managed"];
const FAKE_MARKER = JSON.stringify({ shipped: "by a download" });

const homes: TmpHome[] = [];

afterAll(async () => {
  await Promise.all(homes.map((home) => home.cleanup()));
});

const exists = (target: string): Promise<boolean> =>
  fs.lstat(target).then(
    () => true,
    () => false,
  );

/** Relative path of everything below a directory with its content or link target. */
async function contentsOf(dir: string): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  const names = await fs.readdir(dir, { recursive: true }).catch(() => [] as string[]);
  for (const name of names.sort()) {
    const stats = await fs.lstat(path.join(dir, name));
    contents[name.split(path.sep).join("/")] = stats.isSymbolicLink()
      ? "<link>"
      : stats.isDirectory()
        ? "<dir>"
        : await fs.readFile(path.join(dir, name), "utf8");
  }
  return contents;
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

const errorCodes = (result: OperationExecutionResult) => result.errors.map(({ code }) => code);

class World {
  readonly journal: OperationJournal;
  readonly permissions: PermissionPolicyStore;
  readonly approvedRoots: ApprovedRootStore;
  readonly catalog: CatalogService;
  /** `~/.claude/skills`, where everything is installed. */
  readonly targetRoot: string;
  snapshot: ScanSnapshot | null = null;
  skillId = "";
  /** The first and the second version of the skill `demo`. */
  revisions: [string, string] = ["", ""];

  private constructor(
    readonly context: AppContext,
    readonly sourceDir: string,
  ) {
    const { homeDir } = context;
    this.targetRoot = path.join(homeDir, ".claude", "skills");
    this.journal = new OperationJournal(context);
    this.permissions = new PermissionPolicyStore(context.permissionsFile, { homeDir });
    this.approvedRoots = new ApprovedRootStore(context.approvedRootsFile, homeDir, HOST_OS);
    this.catalog = new CatalogService({
      context,
      permissions: this.permissions,
      projects: { list: () => [] },
      approvedRoots: this.approvedRoots,
      getSnapshot: () => this.snapshot,
    });
  }

  /** A catalog with two revisions of one skill, and grants to install it. */
  static async create(grants = MANAGED_GRANTS): Promise<World> {
    const home = await makeTmpHome("agent-skill-hub-managed-");
    homes.push(home);
    const { homeDir } = home;
    const sourceDir = await addSkill(homeDir, ".agents/skills", "demo");
    await makeDir(homeDir, ".claude/skills");
    const world = new World(createAppContext({ homeDir }), sourceDir);
    await fs.mkdir(path.join(sourceDir, "scripts"));
    await fs.writeFile(path.join(sourceDir, "scripts", "run.sh"), "echo one\n", { mode: 0o755 });
    const first = await world.import();
    world.skillId = first.skill.skillId;
    await fs.writeFile(path.join(sourceDir, "scripts", "run.sh"), "echo two\n");
    await fs.writeFile(path.join(sourceDir, "NEW.md"), "new in two\n");
    const second = await world.import(world.skillId);
    world.revisions = [first.revision.revisionId, second.revision.revisionId];
    if (grants.length > 0) {
      await world.permissions.grant({ rootPath: world.targetRoot, permissions: grants });
    }
    return world;
  }

  async import(skillId?: string, dir = this.sourceDir) {
    const { id } = await this.observe(dir);
    return this.catalog.importFromInstance({
      instanceId: id,
      confirm: true,
      ...(skillId === undefined ? {} : { skillId }),
    });
  }

  async scan(over: Partial<RunScanOptions> = {}): Promise<ScanSnapshot> {
    this.snapshot = await runScan({
      context: this.context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      approvedRoots: this.approvedRoots.list(),
      cache: new SkillMdCache(null),
      ...over,
    });
    return this.snapshot;
  }

  async observe(lexicalPath: string, over?: Partial<RunScanOptions>): Promise<SkillInstanceDto> {
    const { instances } = await this.scan(over);
    const instance = instances.find((entry) => entry.lexicalPath === lexicalPath);
    expect(instance, `not scanned: ${lexicalPath}`).toBeDefined();
    return instance!;
  }

  service(over: Partial<OperationServiceDeps> = {}): OperationService {
    return new OperationService({
      context: this.context,
      journal: this.journal,
      permissions: this.permissions,
      projects: { list: () => [] },
      approvedRoots: this.approvedRoots,
      getSnapshot: () => this.snapshot,
      catalog: this.catalog,
      ...over,
    });
  }

  planDeploy(over: Partial<PlanRequest> = {}): Promise<OperationPlan> {
    return this.service().plan({
      kind: "deploy-managed",
      skillId: this.skillId,
      revisionId: this.revisions[0],
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
      ...over,
    });
  }

  planUpdate(
    installationId: string,
    over: Partial<PlanRequest> = {},
    deps: Partial<OperationServiceDeps> = {},
  ): Promise<OperationPlan> {
    return this.service(deps).plan({
      kind: "update-managed",
      installationId,
      revisionId: this.revisions[1],
      ...over,
    });
  }

  apply(
    plan: OperationPlan,
    over: Partial<OperationServiceDeps> = {},
  ): Promise<OperationExecutionResult> {
    return this.service(over).apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true });
  }

  async commit(plan: OperationPlan): Promise<OperationExecutionResult> {
    expect(plan.blockers).toEqual([]);
    const result = await this.apply(plan);
    expect(result.errors).toEqual([]);
    expect(result.state).toBe("COMMITTED");
    return result;
  }

  /** Installs the first revision as `~/.claude/skills/<name>`. */
  async deploy(over: Partial<PlanRequest> = {}) {
    const result = await this.commit(await this.planDeploy(over));
    const [dir = ""] = result.changedPaths;
    const installation = await this.record(dir);
    expect(installation).not.toBeNull();
    return { result, dir, installation: installation! };
  }

  /** Installs the first revision and updates it to the second. */
  async deployAndUpdate(over: Partial<PlanRequest> = {}) {
    const deployed = await this.deploy(over);
    const plan = await this.planUpdate(deployed.installation.installationId);
    return { ...deployed, plan, updated: await this.commit(plan) };
  }

  record(dir: string): Promise<ManagedInstallationDto | null> {
    return this.catalog.lookupInstallationByRealPath(dir);
  }

  async drift(installationId: string) {
    const { results } = await this.catalog.verifyInstallations({
      installationIds: [installationId],
    });
    return results[0]!;
  }

  events(): Promise<{ eventType: string; detail: Record<string, unknown> }[]> {
    return this.withStore((store) => store.listEvents().reverse());
  }

  /** Makes the catalog refuse to vouch for anything from now on. */
  async suspendCatalog(): Promise<void> {
    await this.withStore((store) =>
      store.transaction(() => {
        store.setMeta("suspended", "true");
        store.setMeta("suspend_reason", "for the test");
      }),
    );
  }

  async withStore<T>(fn: (store: CatalogStore) => T): Promise<T> {
    const db = await openCatalogDatabase({
      dbFile: this.context.catalogDbFile,
      backupsDir: this.context.catalogBackupsDir,
    });
    try {
      return fn(new CatalogStore(db));
    } finally {
      db.close();
    }
  }

  async expectVersion(dir: string, version: 1 | 2): Promise<void> {
    const run = await fs.readFile(path.join(dir, "scripts", "run.sh"), "utf8");
    expect(run).toBe(version === 1 ? "echo one\n" : "echo two\n");
    expect(await exists(path.join(dir, "NEW.md"))).toBe(version === 2);
  }

  async expectNoStaging(): Promise<void> {
    const names = await fs.readdir(this.targetRoot);
    expect(names.filter((name) => name.startsWith(STAGING_PREFIX))).toEqual([]);
  }
}

/** Refused before anything was journaled or changed. */
async function expectRefused(
  world: World,
  plan: OperationPlan,
  blocker: string | RegExp,
): Promise<void> {
  expect(plan.blockers.join("\n")).toMatch(blocker);
  const before = await contentsOf(world.context.homeDir);
  const result = await world.apply(plan);
  expect(result.state).toBe("FAILED");
  expect(errorCodes(result)).toContain("plan-has-blockers");
  expect(await contentsOf(world.context.homeDir)).toEqual(before);
}

/** The plan with every blocker removed, as someone editing a plan file could do. */
function unblocked(plan: OperationPlan, change?: (plan: OperationPlan) => void): OperationPlan {
  const forged = { ...structuredClone(plan), blockers: [] };
  change?.(forged);
  return { ...forged, planDigest: computePlanDigest(forged) };
}

describe("contracts", () => {
  it("maps the managed kinds onto their grants", () => {
    expect(permissionForOperation("deploy-managed")).toBe("install-managed");
    expect(permissionForOperation("update-managed")).toBe("update-managed");
  });

  it("keeps items without a catalog reference valid and checks one that is there", async () => {
    const world = await World.create();
    const [item] = (await world.planDeploy()).items;
    expect(operationItemSchema.parse(item)).toEqual(item);
    const { catalogRef, ...phase7 } = item!;
    expect(operationItemSchema.parse(phase7)).toEqual(phase7);
    for (const over of [{ treeDigest: "short" }, { scope: "plugin" }, { extra: 1 }]) {
      const broken = { ...item, catalogRef: { ...catalogRef, ...over } };
      expect(operationItemSchema.safeParse(broken).success).toBe(false);
    }
  });

  it("blocks the managed kinds in the planner that knows no catalog", () => {
    const plan = planOperation({
      snapshot: null,
      kind: "deploy-managed",
      archiveDir: "/home/x/.agent-skill-hub/archive",
      policy: DEFAULT_PERMISSION_POLICY,
    });
    expect(plan.items).toEqual([]);
    expect(plan.blockers).toEqual([expect.stringContaining("No skill catalog is configured")]);
  });
});

describe("deploy-managed", PARALLEL, () => {
  it("installs independent copies and records them", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    expect(plan).toMatchObject({ kind: "deploy-managed", riskLevel: "medium", blockers: [] });
    expect(plan.warnings.join()).toContain("contains scripts");
    const dir = path.join(world.targetRoot, "demo");
    expect(plan.items[0]).toMatchObject({
      destinationPath: dir,
      backupPath: null,
      target: { lexicalPath: dir, linkType: "directory", treeDigest: null },
      catalogRef: {
        installationId: null,
        previousTreeDigest: null,
        writeMarker: false,
        markerNonce: null,
        scope: "global",
        platformId: "claude-code",
      },
    });
    // Planning changes nothing.
    expect(await fs.readdir(world.targetRoot)).toEqual([]);

    const { changedPaths, journal } = await world.commit(plan);
    expect(changedPaths).toEqual([dir]);
    expect(journal.backupMappings).toEqual([]);
    expect(journal.history.map(({ state }) => state)).toEqual([
      "PLANNED",
      "PREFLIGHTED",
      "CONFIRMED",
      "JOURNAL_PREPARED",
      "BACKUP_READY",
      "APPLYING",
      "VERIFIED",
      "COMMITTED",
    ]);

    await world.expectVersion(dir, 1);
    await world.expectNoStaging();
    expect(Object.values(await contentsOf(dir))).not.toContain("<link>");
    expect(await exists(path.join(dir, ".hub-managed.json"))).toBe(false);
    // Not a hard link either: editing the copy must not reach the object store.
    const skillMd = path.join(dir, "SKILL.md");
    expect((await fs.stat(skillMd)).nlink).toBe(1);
    const digest = createHash("sha256")
      .update(await fs.readFile(skillMd))
      .digest("hex");
    await fs.appendFile(skillMd, "edited\n");
    const object = path.join(world.context.catalogObjectsDir, digest.slice(0, 2), digest);
    expect(await fs.readFile(object, "utf8")).not.toContain("edited");

    const installation = await world.record(dir);
    expect(installation).toMatchObject({
      skillId: world.skillId,
      installedRevisionId: world.revisions[0],
      lexicalPath: dir,
      realPath: dir,
      deployMode: "copy",
      driftState: "current",
      markerNonce: null,
      scope: "global",
      platformId: "claude-code",
    });
    const events = await world.events();
    expect(events.at(-1)).toMatchObject({
      eventType: "installation_managed",
      detail: { installationId: installation!.installationId, operationId: journal.operationId },
    });
  });

  it.runIf(IS_POSIX)("keeps executable bits", async () => {
    const world = await World.create();
    const { dir } = await world.deploy();
    expect((await fs.stat(path.join(dir, "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
    expect((await fs.stat(path.join(dir, "SKILL.md"))).mode & 0o111).toBe(0);
  });

  it("writes the marker on request, which leaves the copy current", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy({ writeMarker: true });
    expect(await readHubManagedMarker(dir)).toEqual({
      status: "ok",
      payload: expect.objectContaining({
        installationId: installation.installationId,
        skillId: world.skillId,
        markerNonce: installation.markerNonce,
        installedTreeDigest: installation.installedTreeDigest,
      }),
    });
    expect(installation.markerNonce).toMatch(/^[0-9a-f]{48}$/);
    expect(await world.drift(installation.installationId)).toMatchObject({
      driftState: "current",
      markerStatus: "verified",
    });
  });

  it("finds the target by the id of a scanned or an approved root", async () => {
    const world = await World.create();
    const { roots } = await world.scan();
    const claudeRoot = roots.find((root) => root.path === world.targetRoot)!;
    const byRoot = await world.planDeploy({
      targetRootId: claudeRoot.rootId,
      relativePath: "by-root",
    });
    expect(byRoot.blockers).toEqual([]);
    expect(byRoot.items[0]!.destinationPath).toBe(path.join(world.targetRoot, "by-root"));

    const outside = await makeTmpHome("agent-skill-hub-approved-");
    homes.push(outside);
    const approved = await world.approvedRoots.add(outside.homeDir);
    await world.permissions.grant({ rootPath: outside.homeDir, permissions: MANAGED_GRANTS });
    for (const targetRootId of [approved.id, rootIdFor(outside.homeDir, HOST_OS)]) {
      const plan = await world.planDeploy({ targetRootId, relativePath: "demo" });
      expect(plan.blockers).toEqual([]);
      expect(plan.items[0]).toMatchObject({
        destinationPath: path.join(outside.homeDir, "demo"),
        catalogRef: { scope: "custom", platformId: null },
      });
    }
    const { dir, installation } = await world.deploy({
      targetRootId: approved.id,
      relativePath: "demo",
    });
    await world.expectVersion(dir, 1);
    expect(installation.scope).toBe("custom");
  });

  it("installs into a project, but not once its path leads somewhere else", async () => {
    const world = await World.create();
    const project = await makeTmpHome("agent-skill-hub-project-");
    homes.push(project);
    const projectPath = path.join(project.homeDir, "app");
    await makeDir(projectPath, ".claude/skills");
    await world.permissions.grant({ rootPath: project.homeDir, permissions: MANAGED_GRANTS });
    const id = rootIdFor(projectPath, HOST_OS);
    const service = world.service({ projects: { list: () => [{ id, path: projectPath }] } });
    const request: PlanRequest = {
      kind: "deploy-managed",
      skillId: world.skillId,
      revisionId: world.revisions[0],
      targetRootId: id,
      relativePath: ".claude/skills/demo",
    };
    const plan = await service.plan(request);
    expect(plan.blockers).toEqual([]);
    expect(plan.items[0]!.catalogRef).toMatchObject({ scope: "project", rootId: id });
    const apply = () => service.apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true });
    if (IS_POSIX) {
      const moved = path.join(project.homeDir, "moved");
      await fs.rename(projectPath, moved);
      await fs.symlink(moved, projectPath);
      expect(errorCodes(await apply())).toEqual(["outside-boundary"]);
      await fs.unlink(projectPath);
      await fs.rename(moved, projectPath);
    }
    expect((await apply()).state).toBe("COMMITTED");
    await world.expectVersion(path.join(projectPath, ".claude", "skills", "demo"), 1);
  });

  it("refuses without an install-managed grant, also when it is gone by now", async () => {
    const world = await World.create(["update-managed", "archive-owned"]);
    await expectRefused(world, await world.planDeploy(), /needs install-managed/);

    const [grant] = (await world.permissions.load()).policy.grants;
    await world.permissions.revoke(grant!.id);
    const { grant: added } = await world.permissions.grant({
      rootPath: world.targetRoot,
      permissions: MANAGED_GRANTS,
    });
    const plan = await world.planDeploy();
    expect(plan.blockers).toEqual([]);
    await world.permissions.revoke(added.id);
    expect(errorCodes(await world.apply(plan))).toEqual(["policy-changed"]);
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
  });

  it("refuses a destination that exists in any form", async () => {
    const world = await World.create();
    await makeDir(world.targetRoot, "taken");
    const refusal = /something already exists at this path/;
    await expectRefused(
      world,
      await world.planDeploy({ relativePath: ".claude/skills/taken" }),
      refusal,
    );
    if (IS_POSIX) {
      await fs.symlink("./nowhere", path.join(world.targetRoot, "dangling"));
      await expectRefused(
        world,
        await world.planDeploy({ relativePath: ".claude/skills/dangling" }),
        refusal,
      );
    }
    const plan = await world.planDeploy();
    expect(plan.blockers).toEqual([]);
    const mine = await addSkill(world.context.homeDir, ".claude/skills", "demo");
    const before = await contentsOf(mine);
    expect(errorCodes(await world.apply(plan))).toEqual(["destination-exists"]);
    expect(await contentsOf(mine)).toEqual(before);
  });

  it("leaves alone what appears at the destination while the copy is staged", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    const dir = path.join(world.targetRoot, "demo");
    const result = await world.apply(plan, {
      hooks: {
        afterState: async (state) => {
          if (state === "BACKUP_READY") {
            await makeDir(world.targetRoot, "demo");
            await fs.writeFile(path.join(dir, "mine.txt"), "mine\n");
          }
        },
      },
    });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["destination-exists"]);
    expect(await contentsOf(dir)).toEqual({ "mine.txt": "mine\n" });
    expect(await world.record(dir)).toBeNull();
    await world.expectNoStaging();
  });

  it("refuses relative paths that are not plain names on every OS", async () => {
    const world = await World.create();
    for (const [relativePath, reason] of [
      ["../escape", "traversal"],
      [".claude/skills/../../escape", "traversal"],
      ["/etc/demo", "absolute"],
      ["C:/demo", "absolute"],
      [".claude\\skills\\demo", "backslash"],
      [".claude/skills/CON", "reserved-name"],
      [".claude/skills/a:b", "invalid-character"],
      [".claude/skills/demo.", "trailing-dot-or-space"],
      [".claude//demo", "empty"],
      ["", "empty"],
    ] as const) {
      const plan = await world.planDeploy({ relativePath });
      expect(plan.items).toEqual([]);
      expect(plan.blockers).toEqual([expect.stringContaining(`not safe (${reason})`)]);
      await expectRefused(world, plan, /not safe/);
    }
  });

  it("refuses protected locations, the Hub's own state and missing parents", async () => {
    const world = await World.create();
    const { homeDir } = world.context;
    for (const [rel, refusal] of [
      [".claude/plugins", /managed by a plugin, vendor or system/],
      [".codex/skills/.system", /managed by a plugin, vendor or system/],
      [".agent-skill-hub/archive", /overlaps the Hub's own state/],
    ] as const) {
      const rootPath = await makeDir(homeDir, rel);
      await world.permissions.grant({ rootPath, permissions: MANAGED_GRANTS });
      const relativePath = `${rel}/x`;
      await expectRefused(world, await world.planDeploy({ relativePath }), refusal);
    }
    await expectRefused(
      world,
      await world.planDeploy({ relativePath: ".claude/skills/none/demo" }),
      /containing directory no longer exists/,
    );
  });

  it.runIf(IS_POSIX)("refuses a parent that leads out of every boundary", async () => {
    const world = await World.create();
    const outside = await makeTmpHome("agent-skill-hub-outside-");
    homes.push(outside);
    await fs.symlink(outside.homeDir, path.join(world.targetRoot, "out"));
    await world.permissions.grant({ rootPath: outside.homeDir, permissions: MANAGED_GRANTS });
    await expectRefused(
      world,
      await world.planDeploy({ relativePath: ".claude/skills/out/demo" }),
      /not inside an approved boundary/,
    );
    expect(await fs.readdir(outside.homeDir)).toEqual([]);
  });

  it.runIf(CAN_DENY)("refuses a parent that is not writable", async () => {
    const world = await World.create();
    await fs.chmod(world.targetRoot, 0o555);
    try {
      expect((await world.planDeploy()).blockers.join()).toContain("directory is not writable");
    } finally {
      await fs.chmod(world.targetRoot, 0o755);
    }
  });

  it("refuses ids that do not fit together", async () => {
    const world = await World.create();
    const other = await world.import(
      undefined,
      await addSkill(world.context.homeDir, ".agents/skills", "other"),
    );
    for (const [over, refusal] of [
      [{ skillId: other.skill.skillId }, /does not belong to skill/],
      [{ revisionId: other.revision.revisionId }, /does not belong to skill/],
      [{ revisionId: "nope" }, /no such revision/],
      [{ targetRootId: "nope" }, /Unknown target root/],
      [{ targetRootId: world.targetRoot }, /Unknown target root/],
      [{ relativePath: undefined }, /are needed/],
    ] as const) {
      await expectRefused(world, await world.planDeploy(over), refusal);
    }
  });

  it("refuses a retired skill, also when it was retired after planning", async () => {
    const world = await World.create();
    const early = await world.planDeploy();
    await world.catalog.retireSkill({ skillId: world.skillId, confirm: true });
    await expectRefused(world, await world.planDeploy(), /is retired/);
    expect(errorCodes(await world.apply(early))).toEqual(["catalog-changed"]);
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
  });

  it("refuses a suspended catalog, also when it was suspended after planning", async () => {
    const world = await World.create();
    const early = await world.planDeploy();
    await world.suspendCatalog();
    await expectRefused(world, await world.planDeploy(), /suspended: for the test/);
    expect(errorCodes(await world.apply(early))).toEqual(["catalog-suspended"]);
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
  });

  it("refuses without confirmation, with another digest or without a catalog", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    const request = { plan, expectedPlanDigest: plan.planDigest };
    const unconfirmed = await world.service().apply({ ...request, confirm: false });
    expect(errorCodes(unconfirmed)).toEqual(["confirmation-required"]);
    const mismatched = await world
      .service()
      .apply({ plan, expectedPlanDigest: "0".repeat(64), confirm: true });
    expect(errorCodes(mismatched)).toEqual(["digest-mismatch"]);
    const service = world.service({ catalog: undefined });
    const refusal = { name: "OperationServiceError", code: "catalog-not-configured" };
    await expect(service.plan({ kind: "deploy-managed" })).rejects.toMatchObject(refusal);
    await expect(service.plan({ kind: "update-managed" })).rejects.toMatchObject(refusal);
    await expect(service.apply({ ...request, confirm: true })).rejects.toMatchObject(refusal);
    expect(await world.journal.list()).toEqual([]);
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
  });

  it("refuses forged plans", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    const forgeries: [string, (plan: OperationPlan) => void][] = [
      ["invalid-plan", ({ items }) => delete items[0]!.catalogRef],
      ["invalid-plan", ({ items }) => (items[0]!.itemId = "../../escape")],
      ["invalid-plan", ({ items }) => (items[0]!.catalogRef!.installationId = "some-id")],
      ["invalid-plan", ({ items }) => (items[0]!.catalogRef!.writeMarker = true)],
      ["invalid-plan", ({ items }) => (items[0]!.destinationPath = world.targetRoot)],
      ["catalog-changed", ({ items }) => (items[0]!.catalogRef!.treeDigest = "a".repeat(64))],
      ["catalog-changed", ({ items }) => (items[0]!.catalogRef!.skillId = "nope")],
      [
        "outside-boundary",
        ({ items }) => {
          items[0]!.destinationPath = path.resolve("/hub-forged");
          items[0]!.target.lexicalPath = path.resolve("/hub-forged");
        },
      ],
      [
        "invalid-destination",
        ({ items }) => {
          const place = path.join(world.targetRoot, `${STAGING_PREFIX}x`);
          items[0]!.destinationPath = place;
          items[0]!.target.lexicalPath = place;
        },
      ],
      [
        "invalid-plan",
        (forged) => {
          forged.kind = "archive";
          forged.items[0]!.kind = "archive";
        },
      ],
    ];
    for (const [code, forge] of forgeries) {
      const result = await world.apply(unblocked(plan, forge));
      expect([result.state, ...new Set(errorCodes(result))]).toEqual(["FAILED", code]);
    }
    expect(await world.journal.list()).toEqual([]);
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
  });

  it("refuses a place the catalog still has a record of", async () => {
    const world = await World.create();
    const { dir } = await world.deploy();
    await fs.rm(dir, { recursive: true });
    await expectRefused(world, await world.planDeploy(), /already has a managed installation/);
  });

  it("refuses a place inside or around another installation", async () => {
    const world = await World.create();
    await makeDir(world.targetRoot, "group");
    const { dir } = await world.deploy({ relativePath: ".claude/skills/group/demo" });
    const overlap = /overlaps a managed installation/;
    const inside = { relativePath: ".claude/skills/group/demo/nested" };
    await expectRefused(world, await world.planDeploy(inside), overlap);
    // The record counts even while the directory is gone.
    await fs.rm(path.dirname(dir), { recursive: true });
    const around = { relativePath: ".claude/skills/group" };
    await expectRefused(world, await world.planDeploy(around), overlap);
    // Beside it, a name that merely starts the same is fine.
    await makeDir(world.targetRoot, "group");
    const beside = { relativePath: ".claude/skills/group/demo-2" };
    expect((await world.planDeploy(beside)).blockers).toEqual([]);
  });

  it("undoes the files when the catalog refuses the record", async () => {
    const world = await World.create();
    const dir = path.join(world.targetRoot, "demo");
    const plan = await world.planDeploy();
    let calls = 0;
    const failing = Object.create(world.catalog) as CatalogService;
    failing.withLockedCatalog = (fn) => {
      calls += 1;
      // The first call stages the copy, the second one records it.
      return calls === 2
        ? Promise.reject(Object.assign(new Error("injected"), { code: "catalog-busy" }))
        : world.catalog.withLockedCatalog(fn);
    };
    const result = await world.apply(plan, { catalog: failing });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["catalog-busy"]);
    expect(result.journal.error).toMatchObject({ code: "catalog-busy" });
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
    await world.expectNoStaging();
    // Nothing stands in the way of trying again.
    await world.commit(await world.planDeploy());
  });

  it("stays managed when only the marker cannot be written", async () => {
    const world = await World.create();
    const dir = path.join(world.targetRoot, "demo");
    const result = await world.apply(await world.planDeploy({ writeMarker: true }), {
      hooks: {
        afterState: async (state, itemId) => {
          if (state === "VERIFIED" && itemId !== undefined) {
            // A directory of that name cannot be replaced by a file.
            await makeDir(dir, ".hub-managed.json/x");
          }
        },
      },
    });
    expect(result).toMatchObject({ state: "COMMITTED", errors: [] });
    expect(result.journal.history.at(-1)?.note).toContain("marker file could not be written");
    expect(await world.record(dir)).toMatchObject({ driftState: "current" });
  });
});

describe("a catalog that fails while the operation is recorded", PARALLEL, () => {
  /** Another process locks the catalog once the files are in place, for good. */
  async function applyWhileLocked(world: World, plan: OperationPlan) {
    const { context, permissions, approvedRoots } = world;
    const impatient = new CatalogService({
      context,
      permissions,
      projects: { list: () => [] },
      approvedRoots,
      getSnapshot: () => world.snapshot,
      lock: { timeoutMs: 50, retryIntervalMs: 5 },
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding: Promise<void> = Promise.resolve();
    const result = await world.apply(plan, {
      catalog: impatient,
      hooks: {
        afterState: (state, itemId) =>
          state === "VERIFIED" && itemId === undefined
            ? new Promise<void>((locked) => {
                holding = withCatalogLock(context, () => {
                  locked();
                  return released;
                });
              })
            : undefined,
      },
    });
    // Nothing waited for the other process to finish.
    expect(await exists(context.catalogLockFile)).toBe(true);
    release();
    await holding;
    return result;
  }

  it("takes a deployed copy back while the catalog stays locked", async () => {
    const world = await World.create();
    const dir = path.join(world.targetRoot, "demo");
    const result = await applyWhileLocked(world, await world.planDeploy());
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["catalog-busy"]);
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
    expect((await world.journal.inspectHealth()).pendingOperations).toEqual([]);
    await world.expectNoStaging();
    await world.commit(await world.planDeploy());
  });

  it("puts the old version back while the catalog stays locked", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const plan = await world.planUpdate(installation.installationId);
    const result = await applyWhileLocked(world, plan);
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["catalog-busy"]);
    await world.expectVersion(dir, 1);
    expect(await world.record(dir)).toEqual(installation);
    expect(result.journal.backupMappings[0]?.restoredAt).not.toBeNull();
    expect((await world.journal.inspectHealth()).pendingOperations).toEqual([]);
    await world.commit(await world.planUpdate(installation.installationId));
  });

  it("takes the record back as well when it was entered before the failure", async () => {
    const world = await World.create();
    const dir = path.join(world.targetRoot, "demo");
    const plan = await world.planDeploy();
    let calls = 0;
    const failing = Object.create(world.catalog) as CatalogService;
    failing.withLockedCatalog = async (fn) => {
      calls += 1;
      const value = await world.catalog.withLockedCatalog(fn);
      if (calls === 2) {
        expect(await world.record(dir)).not.toBeNull();
        throw Object.assign(new Error("injected"), { code: "EIO" });
      }
      return value;
    };
    const result = await world.apply(plan, { catalog: failing });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["EIO"]);
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
  });
});

describe("update-managed", PARALLEL, () => {
  it("archives the old copy, installs the new one and moves the record", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy({ writeMarker: true });
    // Regenerable files are no drift, and they leave with the old copy.
    await makeDir(dir, "__pycache__");
    const plan = await world.planUpdate(installation.installationId);
    const { archiveDir } = world.context;
    const [item] = plan.items;
    expect(plan).toMatchObject({ kind: "update-managed", riskLevel: "medium", blockers: [] });
    expect(item).toMatchObject({
      target: { lexicalPath: dir, ownership: "hub-managed", writeAuthority: "writable" },
      backupPath: path.join(archiveDir, plan.planId, `${item!.itemId}-demo`),
      catalogRef: {
        installationId: installation.installationId,
        previousTreeDigest: installation.installedTreeDigest,
        previousRevisionId: world.revisions[0],
        previousMarkerNonce: installation.markerNonce,
        writeMarker: true,
      },
    });

    const result = await world.commit(plan);
    await world.expectVersion(dir, 2);
    await world.expectVersion(item!.backupPath!, 1);
    await world.expectNoStaging();
    expect(await exists(path.join(dir, "__pycache__"))).toBe(false);
    expect(Object.values(await contentsOf(dir))).not.toContain("<link>");
    expect(result.journal.backupMappings).toEqual([
      expect.objectContaining({ sourcePath: dir, backupPath: item!.backupPath, restoredAt: null }),
    ]);

    const updated = await world.record(dir);
    expect(updated).toMatchObject({
      installationId: installation.installationId,
      installedRevisionId: world.revisions[1],
      installedTreeDigest: item!.catalogRef!.treeDigest,
      markerNonce: item!.catalogRef!.markerNonce,
      driftState: "current",
    });
    expect(updated!.markerNonce).not.toBe(installation.markerNonce);
    expect(await world.drift(installation.installationId)).toMatchObject({
      driftState: "current",
      markerStatus: "verified",
    });
    expect((await world.events()).map(({ eventType }) => eventType)).toContain(
      "installation_updated",
    );
  });

  it("reports a fake marker again once the directory was exchanged", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const { installationId } = installation;
    const marker = path.join(dir, ".hub-managed.json");
    const fakes = async () => {
      await world.drift(installationId);
      return (await world.events()).filter(({ eventType }) => eventType === "fake_marker_detected")
        .length;
    };
    await fs.writeFile(marker, FAKE_MARKER);
    expect([await fakes(), await fakes()]).toEqual([1, 1]);
    await world.commit(await world.planUpdate(installationId));
    expect((await world.record(dir))?.lastMarkerStatus).toBeNull();
    await fs.writeFile(marker, FAKE_MARKER);
    expect([await fakes(), await fakes()]).toEqual([2, 2]);
  });

  it("keeps the marker off unless there was one, and private directories private", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    if (IS_POSIX) {
      await fs.chmod(dir, 0o700);
    }
    await world.commit(await world.planUpdate(installation.installationId));
    expect(await exists(path.join(dir, ".hub-managed.json"))).toBe(false);
    if (IS_POSIX) {
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it("refuses without an update-managed grant", async () => {
    const world = await World.create(["install-managed", "archive-owned", "restore-owned"]);
    const { dir, installation } = await world.deploy();
    await expectRefused(
      world,
      await world.planUpdate(installation.installationId),
      /needs update-managed/,
    );
    await world.expectVersion(dir, 1);
  });

  it("never overwrites local edits", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const early = await world.planUpdate(installation.installationId);
    expect(early.blockers).toEqual([]);
    await fs.appendFile(path.join(dir, "SKILL.md"), "my own notes\n");
    const edited = await contentsOf(dir);

    // The record still says current, so only the content gives the edit away.
    expect((await world.record(dir))?.driftState).toBe("current");
    await expectRefused(
      world,
      await world.planUpdate(installation.installationId),
      /content changed/,
    );
    expect(errorCodes(await world.apply(early))).toEqual(["content-changed"]);
    expect((await world.drift(installation.installationId)).driftState).toBe("drifted");
    await expectRefused(
      world,
      await world.planUpdate(installation.installationId),
      /content changed/,
    );
    expect(await contentsOf(dir)).toEqual(edited);
  });

  it("notices an edit made after preflight", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const skillMd = path.join(dir, "SKILL.md");
    const plan = await world.planUpdate(installation.installationId);
    const result = await world.apply(plan, {
      hooks: {
        afterState: (state) =>
          state === "BACKUP_READY" ? fs.appendFile(skillMd, "late\n") : undefined,
      },
    });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["target-changed"]);
    expect(await fs.readFile(skillMd, "utf8")).toContain("late");
    await world.expectNoStaging();
  });

  it("puts an edit back that was made just before the move", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const skillMd = path.join(dir, "SKILL.md");
    const plan = await world.planUpdate(installation.installationId);
    const fsWithLateEdit: OperationFs = {
      ...nodeOperationFs,
      rename: async (from, to) => {
        if (from === dir) {
          await fs.appendFile(skillMd, "late\n");
        }
        await nodeOperationFs.rename(from, to);
      },
    };
    const result = await world.apply(plan, { fs: fsWithLateEdit });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["target-changed"]);
    expect(await fs.readFile(skillMd, "utf8")).toContain("late");
    expect(await exists(plan.items[0]!.backupPath!)).toBe(false);
  });

  it("refuses an installation that is missing, replaced or unverified", async () => {
    const world = await World.create();
    const names = ["missing", "replaced", "unverified"] as const;
    const [missing, replaced, unverified] = [
      await world.deploy({ relativePath: `.claude/skills/${names[0]}` }),
      await world.deploy({ relativePath: `.claude/skills/${names[1]}` }),
      await world.deploy({ relativePath: `.claude/skills/${names[2]}` }),
    ];
    await fs.rm(missing.dir, { recursive: true });
    await fs.rm(replaced.dir, { recursive: true });
    await fs.writeFile(replaced.dir, "a file now\n");
    await world.withStore((store) =>
      store.updateInstallationDrift(
        unverified.installation.installationId,
        "unverified",
        null,
        new Date().toISOString(),
      ),
    );
    for (const [{ installation }, refusal] of [
      [missing, /no longer exists/],
      [replaced, /no longer a directory/],
      [unverified, /recorded as unverified/],
    ] as const) {
      await expectRefused(world, await world.planUpdate(installation.installationId), refusal);
    }
    expect(await fs.readFile(replaced.dir, "utf8")).toBe("a file now\n");
  });

  it.runIf(IS_POSIX)("refuses an installation swapped for a link", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const elsewhere = path.join(world.context.homeDir, "elsewhere");
    await fs.rename(dir, elsewhere);
    await fs.symlink(elsewhere, dir);
    await expectRefused(
      world,
      await world.planUpdate(installation.installationId),
      /no longer a directory/,
    );
    await world.expectVersion(elsewhere, 1);
  });

  it("takes no marker for a record", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy({ writeMarker: true });
    const plan = await world.planUpdate(installation.installationId);
    // The marker stays behind, genuine nonce and all, but the record is gone.
    await world.withStore((store) => store.deleteInstallation(installation.installationId));
    expect((await readHubManagedMarker(dir)).status).toBe("ok");
    await expectRefused(
      world,
      await world.planUpdate(installation.installationId),
      /not a managed installation/,
    );
    expect(errorCodes(await world.apply(plan))).toEqual(["catalog-changed"]);
    await world.expectVersion(dir, 1);
  });

  it("refuses revisions that cannot be installed over this one", async () => {
    const world = await World.create();
    const { installation } = await world.deploy();
    const other = await world.import(
      undefined,
      await addSkill(world.context.homeDir, ".agents/skills", "other"),
    );
    const { installationId } = installation;
    for (const [over, refusal] of [
      [{ revisionId: other.revision.revisionId }, /not a managed installation of the skill/],
      [{ revisionId: "nope" }, /no such revision/],
      [{ revisionId: world.revisions[0] }, /already installed/],
      [{ installationId: "nope" }, /not a managed installation/],
      [{ revisionId: undefined }, /are needed/],
    ] as const) {
      await expectRefused(world, await world.planUpdate(installationId, over), refusal);
    }
    await world.catalog.retireSkill({ skillId: world.skillId, confirm: true });
    await expectRefused(world, await world.planUpdate(installationId), /is retired/);
  });

  it("refuses a plan that was overtaken by another update", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const { installationId } = installation;
    const stale = await world.planUpdate(installationId);
    await world.commit(await world.planUpdate(installationId));
    expect(errorCodes(await world.apply(stale))).toEqual(["catalog-changed"]);
    await world.expectVersion(dir, 2);
    // Going back to an older revision is an update too, and says so.
    const back = await world.planUpdate(installationId, { revisionId: world.revisions[0] });
    expect(back.warnings.join()).toContain("older than the one that is installed");
    await world.commit(back);
    await world.expectVersion(dir, 1);
  });

  it.each([1, 2])("puts everything back when rename %i fails", async (nth) => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const before = await contentsOf(dir);
    let calls = 0;
    const result = await world.apply(await world.planUpdate(installation.installationId), {
      fs: {
        ...nodeOperationFs,
        rename: async (from, to) => {
          calls += 1;
          if (calls === nth) {
            throw Object.assign(new Error("injected"), { code: "EPERM" });
          }
          await nodeOperationFs.rename(from, to);
        },
      },
    });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["EPERM"]);
    expect(await contentsOf(dir)).toEqual(before);
    expect(await world.record(dir)).toEqual(installation);
    expect(await contentsOf(world.context.archiveDir)).toEqual({});
    await world.expectNoStaging();
  });
});

describe("rollback", PARALLEL, () => {
  it("removes a deployed installation and its record", async () => {
    const world = await World.create();
    const { dir, installation, result } = await world.deploy({ writeMarker: true });
    const rolledBack = await world.service().rollback(result.operationId);
    expect(rolledBack).toMatchObject({ state: "ROLLED_BACK", errors: [] });
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
    expect(await world.record(dir)).toBeNull();
    expect((await world.events()).at(-1)).toMatchObject({
      eventType: "installation_removed",
      detail: { installationId: installation.installationId },
    });
    // The place is free again for the same skill.
    await world.deploy();
  });

  it("blocks when a deployed copy was edited, until the edit is gone", async () => {
    const world = await World.create();
    const { dir, installation, result } = await world.deploy();
    const skillMd = path.join(dir, "SKILL.md");
    const original = await fs.readFile(skillMd, "utf8");
    await fs.writeFile(skillMd, "mine now\n");
    const blocked = await world.service().rollback(result.operationId);
    expect(blocked.state).toBe("ROLLBACK_BLOCKED");
    expect(errorCodes(blocked)).toEqual(["target-changed"]);
    expect(await fs.readFile(skillMd, "utf8")).toBe("mine now\n");
    expect(await world.record(dir)).toEqual(installation);

    await fs.writeFile(skillMd, original);
    expect((await world.service().rollback(result.operationId)).state).toBe("ROLLED_BACK");
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
  });

  it("only removes the record when the deployed copy is gone already", async () => {
    const world = await World.create();
    const { dir, result } = await world.deploy();
    await fs.rm(dir, { recursive: true });
    expect((await world.service().rollback(result.operationId)).state).toBe("ROLLED_BACK");
    expect(await world.record(dir)).toBeNull();
  });

  it("leaves a directory alone that was forgotten since", async () => {
    const world = await World.create();
    const { dir, installation, result } = await world.deploy({ writeMarker: true });
    const { installationId } = installation;
    await world.catalog.forgetInstallation({ installationId, confirm: true });
    const before = await contentsOf(world.context.homeDir);
    // Asking again does not change the answer.
    for (let round = 0; round < 2; round += 1) {
      const blocked = await world.service().rollback(result.operationId);
      expect(blocked).toMatchObject({ state: "ROLLBACK_BLOCKED", restoredPaths: [] });
      expect(errorCodes(blocked)).toEqual(["catalog-changed"]);
    }
    await world.expectVersion(dir, 1);
    const after = await contentsOf(world.context.homeDir);
    const isUserFile = ([name]: [string, string]) => !name.startsWith(".agent-skill-hub");
    expect(Object.entries(after).filter(isUserFile)).toEqual(
      Object.entries(before).filter(isUserFile),
    );
    expect(await exists(path.join(world.context.archiveDir, "rolled-back"))).toBe(false);
    expect((await world.events()).at(-1)?.eventType).toBe("installation_forgotten");
  });

  it("can be repeated when it ended before the journal knew that it was done", async () => {
    const world = await World.create();
    const { dir, result } = await world.deploy();
    const crash = vi.spyOn(world.journal, "transition").mockRejectedValueOnce(new Crash("crashed"));
    await expect(world.service().rollback(result.operationId)).rejects.toThrow(Crash);
    crash.mockRestore();
    // Copy and record are gone, which must not be taken for a forgotten one.
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
    expect(await world.service().rollback(result.operationId)).toMatchObject({
      state: "ROLLED_BACK",
      errors: [],
    });
  });

  it("restores the previous version of an update with its record and marker", async () => {
    const world = await World.create();
    const { dir, installation, plan, updated } = await world.deployAndUpdate({
      writeMarker: true,
    });
    const rolledBack = await world.service().rollback(updated.operationId);
    expect(rolledBack).toMatchObject({
      state: "ROLLED_BACK",
      errors: [],
      restoredPaths: [dir],
      journal: { backupMappings: [{ restoredAt: expect.any(String) }] },
    });
    await world.expectVersion(dir, 1);
    expect(await exists(plan.items[0]!.backupPath!)).toBe(false);
    expect(await world.record(dir)).toMatchObject({
      installationId: installation.installationId,
      installedRevisionId: world.revisions[0],
      installedTreeDigest: installation.installedTreeDigest,
      markerNonce: installation.markerNonce,
      driftState: "current",
    });
    expect(await world.drift(installation.installationId)).toMatchObject({
      driftState: "current",
      markerStatus: "verified",
    });
    // The version that was taken away is kept, like everything else.
    const archived = await contentsOf(world.context.archiveDir);
    expect(Object.keys(archived).some((name) => name.endsWith("/NEW.md"))).toBe(true);
  });

  it("blocks when an updated copy was edited", async () => {
    const world = await World.create();
    const { dir, plan, updated } = await world.deployAndUpdate();
    await fs.appendFile(path.join(dir, "NEW.md"), "mine\n");
    const [edited, record] = [await contentsOf(dir), await world.record(dir)];
    const blocked = await world.service().rollback(updated.operationId);
    expect(blocked.state).toBe("ROLLBACK_BLOCKED");
    expect(errorCodes(blocked)).toEqual(["target-changed"]);
    expect(await contentsOf(dir)).toEqual(edited);
    expect(await world.record(dir)).toEqual(record);
    await world.expectVersion(plan.items[0]!.backupPath!, 1);
  });

  it("keeps the new version in place when the old one cannot be put back", async () => {
    const world = await World.create();
    const { dir, plan, updated } = await world.deployAndUpdate();
    const { backupPath } = plan.items[0]!;
    const failing: OperationFs = {
      ...nodeOperationFs,
      rename: (from, to) =>
        from === backupPath
          ? Promise.reject(Object.assign(new Error("injected"), { code: "EPERM" }))
          : nodeOperationFs.rename(from, to),
    };
    const blocked = await world.service({ fs: failing }).rollback(updated.operationId);
    expect(blocked.state).toBe("ROLLBACK_BLOCKED");
    await world.expectVersion(dir, 2);
    expect((await world.record(dir))?.installedRevisionId).toBe(world.revisions[1]);
    expect((await world.service().rollback(updated.operationId)).state).toBe("ROLLED_BACK");
    await world.expectVersion(dir, 1);
  });

  it("goes newest first: a deployment that was updated since is not rolled back", async () => {
    const world = await World.create();
    const { dir, result, updated } = await world.deployAndUpdate();
    expect((await world.service().rollback(result.operationId)).state).toBe("ROLLBACK_BLOCKED");
    await world.expectVersion(dir, 2);
    for (const { operationId } of [updated, result]) {
      expect((await world.service().rollback(operationId)).state).toBe("ROLLED_BACK");
    }
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
  });

  it("goes by the record even when two revisions have the same content", async () => {
    const world = await World.create();
    await fs.writeFile(path.join(world.sourceDir, "scripts", "run.sh"), "echo one\n");
    await fs.rm(path.join(world.sourceDir, "NEW.md"));
    const third = (await world.import(world.skillId)).revision;
    const { dir, installation, result } = await world.deploy();
    expect(third.treeDigest).toBe(installation.installedTreeDigest);
    const plan = await world.planUpdate(installation.installationId, {
      revisionId: third.revisionId,
    });
    const updated = await world.commit(plan);
    expect((await world.record(dir))?.installedRevisionId).toBe(third.revisionId);
    // The files match what was deployed, but the record has moved on.
    expect(errorCodes(await world.service().rollback(result.operationId))).toEqual([
      "catalog-changed",
    ]);
    expect((await world.service().rollback(updated.operationId)).state).toBe("ROLLED_BACK");
    expect((await world.record(dir))?.installedRevisionId).toBe(world.revisions[0]);
  });

  it("needs the grant that applying needed, and the catalog", async () => {
    const world = await World.create();
    const { dir, updated } = await world.deployAndUpdate();
    const refused = await world.service({ catalog: undefined }).rollback(updated.operationId);
    expect(refused.state).toBe("COMMITTED");
    expect(errorCodes(refused)).toEqual(["catalog-unavailable"]);

    const [grant] = (await world.permissions.load()).policy.grants;
    await world.permissions.revoke(grant!.id);
    await world.permissions.grant({
      rootPath: world.targetRoot,
      permissions: ["restore-owned", "archive-owned", "install-managed"],
    });
    const denied = await world.service().rollback(updated.operationId);
    expect(denied.state).toBe("COMMITTED");
    expect(errorCodes(denied)).toEqual(["permission-denied"]);
    expect(denied.errors[0]!.message).toContain("update-managed");
    await world.expectVersion(dir, 2);
  });

  it("is the only way back: a restore would leave the catalog behind", async () => {
    const world = await World.create();
    const { dir, plan, updated } = await world.deployAndUpdate();
    await world.permissions.revoke((await world.permissions.load()).policy.grants[0]!.id);
    await world.permissions.grant({
      rootPath: world.targetRoot,
      permissions: ["restore-owned", "archive-owned"],
    });
    const restore = await world
      .service()
      .plan({ kind: "restore", restoreOperationId: updated.operationId });
    expect(restore.blockers.join()).toContain("roll it back instead");

    await fs.rm(dir, { recursive: true });
    const forged = unblocked(restore, (copy) => {
      copy.items = structuredClone(plan.items);
      copy.items[0]!.kind = "restore";
      delete copy.items[0]!.catalogRef;
    });
    expect(errorCodes(await world.apply(forged))).toEqual(["backup-not-journaled"]);
    expect(await exists(dir)).toBe(false);
  });
});

describe("environments that a skill creates when it is used", PARALLEL, () => {
  /** As `python -m venv` and `npm install` leave them, links included. */
  async function use(dir: string, owner: string): Promise<void> {
    const files = {
      ".venv/pyvenv.cfg": owner,
      "scripts/node_modules/dep/index.js": owner,
      "tools/VENV/pyvenv.cfg": owner,
    };
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(dir, ...rel.split("/"));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    if (IS_POSIX) {
      await fs.symlink("/usr/bin/python3", path.join(dir, ".venv", "python"));
      await fs.symlink("../dep/index.js", path.join(dir, "scripts", "node_modules", "dep", "bin"));
    }
  }

  const ownerOf = (dir: string): Promise<string | null> =>
    fs.readFile(path.join(dir, ".venv", "pyvenv.cfg"), "utf8").catch(() => null);

  it("leaves an installation current and says what was not compared", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const { installationId } = installation;
    expect(await world.drift(installationId)).not.toHaveProperty("runtimeDirsPresent");
    await use(dir, "first");
    expect(await world.drift(installationId)).toMatchObject({
      driftState: "current",
      reasons: [],
      runtimeDirsPresent: [".venv", "scripts/node_modules", "tools/VENV"],
    });

    // They hide nothing beside them.
    await fs.appendFile(path.join(dir, "SKILL.md"), "edited\n");
    expect(await world.drift(installationId)).toMatchObject({
      driftState: "drifted",
      runtimeDirsPresent: [".venv", "scripts/node_modules", "tools/VENV"],
    });
    await expectRefused(world, await world.planUpdate(installationId), /content changed/);
  });

  it("still counts a repository as a change", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    await fs.mkdir(path.join(dir, ".git"));
    await fs.writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const { installationId } = installation;
    expect((await world.drift(installationId)).driftState).toBe("drifted");
    await expectRefused(world, await world.planUpdate(installationId), /content changed/);
  });

  it.runIf(IS_POSIX)("does not take a link for one of them", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    await fs.symlink("/usr", path.join(dir, "node_modules"));
    const check = await world.drift(installation.installationId);
    expect(check).toMatchObject({
      driftState: "unverified",
      reasons: ["internal-symlink:node_modules"],
    });
    expect(check).not.toHaveProperty("runtimeDirsPresent");
  });

  it("is named by the plan of an update, which takes it into the archive", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const { installationId } = installation;
    const aboutRuntimeDirs = ({ warnings }: OperationPlan) =>
      warnings.filter((warning) => warning.includes("runtime directories"));
    expect(aboutRuntimeDirs(await world.planUpdate(installationId))).toEqual([]);
    await use(dir, "first");
    const plan = await world.planUpdate(installationId);
    expect(plan.blockers).toEqual([]);
    const warning =
      "Local runtime directories will move into the archive with the old copy and need " +
      "recreating after the update: .venv, scripts/node_modules, tools/VENV";
    expect(plan.items[0]!.warnings).toContain(warning);
    expect(aboutRuntimeDirs(plan)).toEqual([`${dir}: ${warning}`]);
    // It is part of what the user confirms.
    expect(plan.planDigest).toBe(computePlanDigest(plan));
  });

  it("does not keep an update or its rollback from working", async () => {
    const world = await World.create();
    const { result, dir, installation } = await world.deploy();
    await use(dir, "first");
    const plan = await world.planUpdate(installation.installationId);
    const updated = await world.commit(plan);
    await world.expectVersion(dir, 2);
    // It belongs to the old version, and goes with it.
    expect(await ownerOf(dir)).toBeNull();
    expect(await ownerOf(plan.items[0]!.backupPath!)).toBe("first");

    await use(dir, "second");
    expect((await world.service().rollback(updated.operationId)).state).toBe("ROLLED_BACK");
    await world.expectVersion(dir, 1);
    expect(await ownerOf(dir)).toBe("first");
    expect((await world.drift(installation.installationId)).driftState).toBe("current");

    expect((await world.service().rollback(result.operationId)).state).toBe("ROLLED_BACK");
    expect(await exists(dir)).toBe(false);
    expect(await world.record(dir)).toBeNull();
  });

  it("does not keep an interrupted update from being settled", async () => {
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    await use(dir, "first");
    const plan = await world.planUpdate(installation.installationId);
    await expect(world.apply(plan, { hooks: crashAt("APPLYING", true) })).rejects.toBeInstanceOf(
      Crash,
    );
    await use(dir, "second");
    expect((await world.service().recover()).actions).toMatchObject([{ toState: "COMMITTED" }]);
    await world.expectVersion(dir, 2);
    expect(await world.record(dir)).toMatchObject({ installedRevisionId: world.revisions[1] });
  });

  it("does not accept one in a copy that nobody can have used yet", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    const result = await world.apply(plan, {
      hooks: {
        afterState: async (state) => {
          if (state === "BACKUP_READY") {
            const [staged = ""] = await fs.readdir(world.targetRoot);
            expect(staged).toContain(STAGING_PREFIX);
            await use(path.join(world.targetRoot, staged), "planted");
          }
        },
      },
    });
    expect(result.state).toBe("ROLLED_BACK");
    expect(errorCodes(result)).toEqual(["staging-changed"]);
    expect(await fs.readdir(world.targetRoot)).toEqual([]);
  });

  it("is still refused on import", async () => {
    const world = await World.create();
    await use(world.sourceDir, "source");
    await expect(world.import(world.skillId)).rejects.toMatchObject({
      code: "rejected-directory",
    });
  });
});

describe("crash recovery", PARALLEL, () => {
  const undone = "ROLLED_BACK";
  const done = "COMMITTED";
  const points: [OperationState, boolean, typeof undone | typeof done][] = [
    ["CONFIRMED", false, undone],
    ["JOURNAL_PREPARED", false, undone],
    ["JOURNAL_PREPARED", true, undone],
    ["BACKUP_READY", false, undone],
    ["APPLYING", false, undone],
    ["APPLYING", true, done],
    ["VERIFIED", false, done],
    ["VERIFIED", true, done],
  ];

  it.each(points)("settles a deployment that ended at %s (item: %s) as %s", async (...point) => {
    const [state, atItem, expected] = point;
    const world = await World.create();
    const dir = path.join(world.targetRoot, "demo");
    const plan = await world.planDeploy({ writeMarker: true });
    await expect(world.apply(plan, { hooks: crashAt(state, atItem) })).rejects.toThrow(Crash);

    const { actions, pendingOperations } = await world.service().recover();
    expect(actions).toEqual([expect.objectContaining({ fromState: state, toState: expected })]);
    expect(pendingOperations).toEqual([]);
    await world.expectNoStaging();
    const installation = await world.record(dir);
    if (expected === undone) {
      expect(await exists(dir)).toBe(false);
      expect(installation).toBeNull();
      await world.commit(await world.planDeploy());
      return;
    }
    await world.expectVersion(dir, 1);
    expect(await world.drift(installation!.installationId)).toMatchObject({
      driftState: "current",
      markerStatus: "verified",
    });
    const events = (await world.events()).filter((e) => e.eventType === "installation_managed");
    expect(events).toHaveLength(1);
    const { operationId } = actions[0]!;
    expect((await world.service().rollback(operationId)).state).toBe("ROLLED_BACK");
    expect(await exists(dir)).toBe(false);
  });

  it.each(points)("settles an update that ended at %s (item: %s) as %s", async (...point) => {
    const [state, atItem, expected] = point;
    const world = await World.create();
    const { dir, installation } = await world.deploy();
    const plan = await world.planUpdate(installation.installationId);
    await expect(world.apply(plan, { hooks: crashAt(state, atItem) })).rejects.toThrow(Crash);

    const { actions } = await world.service().recover();
    expect(actions).toEqual([expect.objectContaining({ fromState: state, toState: expected })]);
    await world.expectNoStaging();
    const version = expected === undone ? 1 : 2;
    await world.expectVersion(dir, version);
    expect((await world.record(dir))?.installedRevisionId).toBe(world.revisions[version - 1]);
    expect((await world.drift(installation.installationId)).driftState).toBe("current");
  });

  /** As if the process had ended between the two renames of an update. */
  async function interruptBetweenRenames(world: World) {
    const { dir, installation } = await world.deploy();
    const plan = await world.planUpdate(installation.installationId);
    await expect(world.apply(plan, { hooks: crashAt("APPLYING") })).rejects.toThrow(Crash);
    const { backupPath } = plan.items[0]!;
    await fs.rename(dir, backupPath!);
    const { operationId } = (await world.journal.list())[0]!;
    return { dir, installation, operationId, backupPath: backupPath! };
  }

  it("brings the old copy back when nothing had taken its place yet", async () => {
    const world = await World.create();
    const { dir, installation, operationId } = await interruptBetweenRenames(world);
    const { actions } = await world.service().recover();
    expect(actions).toEqual([
      expect.objectContaining({
        toState: "ROLLED_BACK",
        note: expect.stringContaining("previous version was put back"),
      }),
    ]);
    await world.expectVersion(dir, 1);
    await world.expectNoStaging();
    expect(await world.record(dir)).toEqual(installation);
    const record = await world.journal.load(operationId);
    expect(record?.backupMappings[0]?.restoredAt).not.toBeNull();
  });

  it("does not do so without a grant, but keeps the copy safe for a rollback", async () => {
    const world = await World.create();
    const { dir, operationId, backupPath } = await interruptBetweenRenames(world);
    const [grant] = (await world.permissions.load()).policy.grants;
    await world.permissions.revoke(grant!.id);
    const { actions } = await world.service().recover();
    expect(actions[0]).toMatchObject({ toState: "RECOVERY_REQUIRED" });
    expect(actions[0]!.note).toContain("update-managed");
    await world.expectVersion(backupPath, 1);

    await world.permissions.grant({ rootPath: world.targetRoot, permissions: MANAGED_GRANTS });
    expect((await world.service().rollback(operationId)).state).toBe("ROLLED_BACK");
    await world.expectVersion(dir, 1);
    await world.expectNoStaging();
  });

  it("leaves it to the user when something else has taken the place", async () => {
    const world = await World.create();
    const { dir, backupPath } = await interruptBetweenRenames(world);
    await addSkill(world.context.homeDir, ".claude/skills", "demo");
    const mine = await contentsOf(dir);
    const { actions } = await world.service().recover();
    expect(actions[0]).toMatchObject({ toState: "RECOVERY_REQUIRED" });
    expect(await contentsOf(dir)).toEqual(mine);
    await world.expectVersion(backupPath, 1);
  });

  it("does not claim an edited copy as installed", async () => {
    const world = await World.create();
    const dir = path.join(world.targetRoot, "demo");
    const plan = await world.planDeploy();
    await expect(world.apply(plan, { hooks: crashAt("VERIFIED") })).rejects.toThrow(Crash);
    await fs.appendFile(path.join(dir, "SKILL.md"), "mine\n");
    const { actions } = await world.service().recover();
    expect(actions[0]).toMatchObject({ toState: "RECOVERY_REQUIRED" });
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toContain("mine");
    expect(await world.record(dir)).toBeNull();
  });

  it("removes a half-written staging directory and nothing beside it", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    await expect(world.apply(plan, { hooks: crashAt("JOURNAL_PREPARED") })).rejects.toThrow(Crash);
    const [record] = await world.journal.list();
    const staging = `${STAGING_PREFIX}${record!.operationId}-${plan.items[0]!.itemId}`;
    await fs.writeFile(path.join(await makeDir(world.targetRoot, staging), "SKILL.md"), "half");
    const foreign = `${STAGING_PREFIX}op-of-someone-else`;
    await makeDir(world.targetRoot, foreign);
    expect((await world.service().recover()).actions[0]).toMatchObject({ toState: "ROLLED_BACK" });
    expect(await fs.readdir(world.targetRoot)).toEqual([foreign]);
  });

  it("waits for the catalog, then finishes", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    await expect(world.apply(plan, { hooks: crashAt("VERIFIED") })).rejects.toThrow(Crash);
    const waiting = await world.service({ catalog: undefined }).recover();
    expect(waiting.actions[0]).toMatchObject({
      toState: "RECOVERY_REQUIRED",
      note: expect.stringContaining("no skill catalog is configured"),
    });
    expect((await world.service().recover()).actions[0]).toMatchObject({
      fromState: "RECOVERY_REQUIRED",
      toState: "COMMITTED",
    });
    expect(await world.record(path.join(world.targetRoot, "demo"))).not.toBeNull();
  });
});

// Not side by side: these replace a function of the filesystem for a while.
describe("a target on another volume than the archive", { timeout: 30_000 }, () => {
  async function onAnotherVolume<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const stat = fs.stat.bind(fs);
    const spy = vi.spyOn(fs, "stat").mockImplementation((async (target: string) => {
      const stats = await stat(target);
      stats.dev += target === dir ? 1 : 0;
      return stats;
    }) as typeof fs.stat);
    try {
      return await fn();
    } finally {
      spy.mockRestore();
    }
  }

  it("refuses to deploy what it could not roll back, before changing anything", async () => {
    const world = await World.create();
    const { homeDir, archiveDir } = world.context;
    const early = await world.planDeploy();
    expect(early.blockers).toEqual([]);
    // The volume of the archive is known before there is an archive.
    expect(await exists(archiveDir)).toBe(false);
    const before = await contentsOf(homeDir);
    const changes: string[] = [];
    const recording = { ...nodeOperationFs };
    for (const name of ["mkdir", "rename", "symlink", "unlink", "rmdir", "removeTree"] as const) {
      recording[name] = async () => void changes.push(name);
    }

    await onAnotherVolume(world.targetRoot, async () => {
      await expectRefused(world, await world.planDeploy(), /on another volume than the archive/);
      const result = await world.apply(early, { fs: recording });
      expect(result.state).toBe("FAILED");
      expect(errorCodes(result)).toEqual(["cross-volume-unsupported"]);
    });
    expect(changes).toEqual([]);
    expect(await contentsOf(homeDir)).toEqual(before);
    expect(await world.journal.list()).toEqual([]);
    // Nothing but the volume was in the way.
    await world.commit(await world.planDeploy());
  });

  it("follows an archive that is itself somewhere else", async () => {
    const world = await World.create();
    const { archiveDir } = world.context;
    await fs.mkdir(archiveDir, { recursive: true });
    await onAnotherVolume(archiveDir, async () => {
      expect((await world.planDeploy()).blockers.join()).toContain("another volume");
    });
    expect((await world.planDeploy()).blockers).toEqual([]);
  });

  it("keeps copy and record when a rollback cannot cross volumes", async () => {
    const world = await World.create();
    const { dir, installation, result } = await world.deploy();
    const crossing: OperationFs = {
      ...nodeOperationFs,
      rename: () => Promise.reject(Object.assign(new Error("injected"), { code: "EXDEV" })),
    };
    const blocked = await world.service({ fs: crossing }).rollback(result.operationId);
    expect(blocked.state).toBe("ROLLBACK_BLOCKED");
    expect(errorCodes(blocked)).toEqual(["cross-volume-unsupported"]);
    await world.expectVersion(dir, 1);
    expect(await world.record(dir)).toEqual(installation);
  });
});

describe("a suspended catalog", PARALLEL, () => {
  it("lets nothing pass for unmanaged", async () => {
    const world = await World.create([...MANAGED_GRANTS, "archive-owned", "unlink-owned"]);
    const { dir } = await world.deploy();
    const { id } = await world.observe(dir);
    const archive = { kind: "archive", selectedInstanceIds: [id] } as const;
    const early = await world.service().plan(archive);
    expect(early.blockers).toEqual([]);
    expect(early.items[0]!.target.ownership).toBe("hub-managed");

    await world.suspendCatalog();
    const refused = await world.service().plan(archive);
    expect(refused.items).toEqual([]);
    await expectRefused(world, refused, /unknown whether the Hub manages.*suspended: for the test/);
    const before = await contentsOf(world.targetRoot);
    const result = await world.apply(early);
    expect(result.state).toBe("FAILED");
    expect(errorCodes(result)).toEqual(["catalog-suspended"]);
    expect(await contentsOf(world.targetRoot)).toEqual(before);

    if (IS_POSIX) {
      // A link that leads nowhere is not managed by anyone, so it can still go.
      const broken = path.join(world.targetRoot, "broken");
      await fs.symlink("./nowhere", broken);
      const link = await world.observe(broken);
      await world.commit(
        await world.service().plan({
          kind: "remove-broken-symlink",
          selectedInstanceIds: [link.id],
        }),
      );
    }
  });

  it("does not stop a scan, which then neither believes a marker nor calls it fake", async () => {
    const world = await World.create();
    const { dir: marked } = await world.deploy({ writeMarker: true });
    const plain = await addSkill(world.context.homeDir, ".claude/skills", "plain");
    await world.suspendCatalog();
    const lookupHubManagedVerified = createHubManagedLookup(world.catalog, HOST_OS);
    const seen = await world.observe(marked, { lookupHubManagedVerified });
    expect(seen).toMatchObject({
      ownership: "unknown",
      writeAuthority: "writable",
      readOnly: false,
      readOnlyReasons: ["hub-marker-unverified"],
    });
    const other = world.snapshot!.instances.find(({ lexicalPath }) => lexicalPath === plain);
    expect(other).toMatchObject({ ownership: "local-unmanaged", readOnlyReasons: [] });
  });
});

describe("scans and managed copies", PARALLEL, () => {
  it("reads the catalog once, however many skills there are", async () => {
    const world = await World.create();
    const { dir } = await world.deploy();
    for (const name of ["a", "b", "c"]) {
      await addSkill(world.context.homeDir, ".claude/skills", name);
    }
    const listManagedRealPaths = vi.fn(() => world.catalog.listManagedRealPaths());
    const seen = await world.observe(dir, {
      lookupHubManagedVerified: createHubManagedLookup({ listManagedRealPaths }, HOST_OS),
    });
    expect(seen.ownership).toBe("hub-managed");
    expect(world.snapshot!.instances.length).toBeGreaterThan(4);
    expect(listManagedRealPaths).toHaveBeenCalledTimes(1);
  });

  it("does not take the markers of identical copies for a conflict", async () => {
    const world = await World.create([...MANAGED_GRANTS, "archive-owned", "restore-owned"]);
    // The source has the content of the second revision as well.
    const over = { revisionId: world.revisions[1], writeMarker: true };
    const copies = [
      await world.deploy({ ...over, relativePath: ".claude/skills/one" }),
      await world.deploy({ ...over, relativePath: ".claude/skills/two" }),
    ];
    expect(new Set(copies.map(({ installation }) => installation.markerNonce)).size).toBe(2);
    const { instances } = await world.scan();
    const found = [world.sourceDir, ...copies.map(({ dir }) => dir)].map((dir) =>
      instances.find(({ lexicalPath }) => lexicalPath === dir)!,
    );
    expect(new Set(found.map(({ treeDigest }) => treeDigest)).size).toBe(1);
    const rules = found.flatMap(({ issues }) => issues.map(({ ruleId }) => ruleId));
    expect(rules).toContain("H005");
    expect(rules).not.toContain("H006");

    // Whatever verifies a digest from a scan has to leave out the same.
    const plan = await world.service().plan({
      kind: "archive",
      selectedInstanceIds: [found[1]!.id],
    });
    const { operationId } = await world.commit(plan);
    expect((await world.service().rollback(operationId)).state).toBe("ROLLED_BACK");
    expect((await readHubManagedMarker(copies[0]!.dir)).status).toBe("ok");
  });

  it("leaves out the copy being staged, and nothing else with such a name", async () => {
    const world = await World.create();
    const plan = await world.planDeploy();
    await expect(world.apply(plan, { hooks: crashAt("BACKUP_READY") })).rejects.toThrow(Crash);
    const [record] = await world.journal.list();
    const staged = `${STAGING_PREFIX}${record!.operationId}-${plan.items[0]!.itemId}`;
    const evil = `${STAGING_PREFIX}evil`;
    await addSkill(world.context.homeDir, ".claude/skills", evil);
    const namesFound = async () => {
      const ignoredDirNames = await listPendingStagingDirNames(world.journal);
      const { instances } = await world.scan({ ignoredDirNames });
      return instances
        .filter(({ lexicalPath }) => path.dirname(lexicalPath) === world.targetRoot)
        .map(({ lexicalPath }) => path.basename(lexicalPath))
        .sort();
    };
    expect(await exists(path.join(world.targetRoot, staged, "SKILL.md"))).toBe(true);
    expect([...(await listPendingStagingDirNames(world.journal))]).toEqual([staged]);
    expect(await namesFound()).toEqual([evil]);

    // Once only the user can decide, what was left has to be seen.
    await world.journal.transition(record!.operationId, "FAILED");
    await world.journal.transition(record!.operationId, "RECOVERY_REQUIRED");
    expect(await namesFound()).toEqual([evil, staged].sort());
    const unreadable = { list: () => Promise.reject(new Error("injected")) };
    expect(await listPendingStagingDirNames(unreadable)).toEqual(new Set());
  });
});

describe("the catalog decides what is hub-managed", PARALLEL, () => {
  it("downgrades a fake marker in a scan, but only when there is a catalog to ask", async () => {
    const world = await World.create();
    const fake = await addSkill(world.context.homeDir, ".claude/skills", "fake");
    await fs.writeFile(path.join(fake, ".hub-managed.json"), FAKE_MARKER);
    const { dir: real } = await world.deploy();

    expect((await world.observe(fake)).ownership).toBe("hub-managed");
    const lookup = vi.fn(() => false);
    const judged = await world.observe(fake, { lookupHubManagedVerified: lookup });
    expect(judged).toMatchObject({
      ownership: "local-unmanaged",
      writeAuthority: "writable",
      readOnly: false,
      readOnlyReasons: ["fake-or-untracked-hub-marker"],
    });
    const { observations } = world.snapshot!;
    expect(observations.find(({ instanceId }) => instanceId === judged.id)?.ownership).toBe(
      "local-unmanaged",
    );
    expect(lookup).toHaveBeenCalledWith(fake);

    const lookupHubManagedVerified = async (realPath: string) =>
      (await world.record(realPath)) !== null;
    // No marker was written, and none is needed.
    expect((await world.observe(real, { lookupHubManagedVerified })).ownership).toBe("hub-managed");
    expect((await world.observe(fake, { lookupHubManagedVerified })).ownership).toBe(
      "local-unmanaged",
    );
    // A lookup that fails vouches for nothing, and says nothing about a marker.
    const failing = () => Promise.reject(new Error("injected"));
    expect((await world.observe(real, { lookupHubManagedVerified: failing })).ownership).toBe(
      "local-unmanaged",
    );
    expect(await world.observe(fake, { lookupHubManagedVerified: failing })).toMatchObject({
      ownership: "unknown",
      readOnlyReasons: ["hub-marker-unverified"],
    });
  });

  it("does not let a record release a protected source", async () => {
    const world = await World.create();
    const dir = await addSkill(world.context.homeDir, ".codex/skills/.system", "bundled");
    const seen = await world.observe(dir, { lookupHubManagedVerified: () => true });
    expect(seen).toMatchObject({ ownership: "vendor-managed", writeAuthority: "protected" });
  });

  it("settles the other kinds too, whatever the snapshot had concluded", async () => {
    const world = await World.create();
    const [grant] = (await world.permissions.load()).policy.grants;
    await world.permissions.revoke(grant!.id);
    await world.permissions.grant({
      rootPath: world.targetRoot,
      permissions: ["install-managed", "archive-owned", "restore-owned"],
    });
    const fake = await addSkill(world.context.homeDir, ".claude/skills", "fake");
    await fs.writeFile(path.join(fake, ".hub-managed.json"), FAKE_MARKER);
    const { dir: real } = await world.deploy();
    // This scan has no catalog, so it gets both of them wrong.
    const instances = [await world.observe(fake), await world.observe(real)];
    expect(instances.map(({ ownership }) => ownership)).toEqual(["hub-managed", "local-unmanaged"]);

    const plan = await world.service().plan({
      kind: "archive",
      selectedInstanceIds: instances.map(({ id }) => id),
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.items.map(({ target }) => target.ownership)).toEqual([
      "local-unmanaged",
      "hub-managed",
    ]);
    const { operationId } = await world.commit(plan);
    const restore = await world
      .service()
      .plan({ kind: "restore", restoreOperationId: operationId });
    await world.commit(restore);
    await world.expectVersion(real, 1);
  });

  it("asks the lookup in preflight for every kind", async () => {
    const world = await World.create(["archive-owned"]);
    const { homeDir, archiveDir } = world.context;
    const fake = await addSkill(homeDir, ".claude/skills", "fake");
    await fs.writeFile(path.join(fake, ".hub-managed.json"), FAKE_MARKER);
    const { id } = await world.observe(fake);
    const plan = await world.service({ catalog: undefined }).plan({
      kind: "archive",
      selectedInstanceIds: [id],
    });
    expect(plan.items[0]!.target.ownership).toBe("hub-managed");
    const input = {
      plan,
      policy: (await world.permissions.load()).policy,
      homeDir,
      projectPaths: [],
      approvedRootPaths: [],
      archiveDir,
    };
    expect((await preflightPlan(input)).ok).toBe(true);
    const { failures } = await preflightPlan({
      ...input,
      lookupInstallationByRealPath: () => null,
    });
    expect(failures.map(({ code }) => code)).toEqual(["ownership-changed"]);
  });

  it("decides nothing when the catalog cannot answer", async () => {
    const world = await World.create(["archive-owned"]);
    const { id } = await world.observe(
      await addSkill(world.context.homeDir, ".claude/skills", "a"),
    );
    const broken = Object.create(world.catalog) as CatalogService;
    broken.lookupInstallationByRealPath = () =>
      Promise.reject(Object.assign(new Error("locked"), { name: "CatalogServiceError" }));
    await expect(
      world.service({ catalog: broken }).plan({ kind: "archive", selectedInstanceIds: [id] }),
    ).rejects.toMatchObject({ name: "OperationServiceError", code: "catalog-unavailable" });
  });
});

describe("lock order", PARALLEL, () => {
  it("takes the catalog lock only inside the operation lock", async () => {
    const world = await World.create();
    const operationsLock = path.join(world.context.locksDir, "operations.lock");
    const seen: [operation: boolean, catalog: boolean][] = [];
    const observed = Object.create(world.catalog) as CatalogService;
    observed.withLockedCatalog = async (fn) => {
      seen.push([await exists(operationsLock), await exists(world.context.catalogLockFile)]);
      return world.catalog.withLockedCatalog(fn);
    };
    const over = { catalog: observed };
    const deployPlan = await world.planDeploy();
    const deployed = await world.apply(deployPlan, over);
    const { installationId } = (await world.record(path.join(world.targetRoot, "demo")))!;
    // Planning reads without any lock.
    const updatePlan = await world.planUpdate(installationId, {}, over);
    const updated = await world.apply(updatePlan, over);
    await world.service(over).rollback(updated.operationId);
    await world.service(over).rollback(deployed.operationId);
    // Two each to stage and to record, and one for each rollback.
    expect(seen).toEqual(Array.from({ length: 6 }, () => [true, false]));
  });

  it("does not deadlock with changes to the catalog going on beside it", async () => {
    const world = await World.create();
    const names = ["a", "b", "c", "d"];
    const plans = await Promise.all(
      names.map((name) => world.planDeploy({ relativePath: `.claude/skills/${name}` })),
    );
    const lock = { timeoutMs: 25_000, retryIntervalMs: 5 };
    const [results] = await Promise.all([
      Promise.all(plans.map((plan) => world.apply(plan, { lock }))),
      (async () => {
        for (let round = 0; round < 6; round += 1) {
          await world.catalog.verifyInstallations();
          await world.catalog.runFsck();
        }
      })(),
    ]);
    expect(results.map(({ state }) => state)).toEqual(names.map(() => "COMMITTED"));
    const { installations } = await world.catalog.getSkillDetail(world.skillId);
    expect(installations.map(({ lexicalPath }) => path.basename(lexicalPath)).sort()).toEqual(
      names,
    );
    expect(await fs.readdir(world.context.locksDir)).toEqual([]);
  });
});
