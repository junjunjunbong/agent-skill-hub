import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  computePlanDigest,
  nodeOperationFs,
  OperationJournal,
  OperationService,
  verifyPlanIntegrity,
  type OperationFs,
  type OperationServiceDeps,
} from "../../src/core/operations/index.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { classifyOwnership, findDeepestApprovedRoot } from "../../src/core/policy/ownership.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import { ApprovedRootStore } from "../../src/core/storage/approved-roots.js";
import { ConfigStore } from "../../src/core/storage/config-store.js";
import { ProjectsManager } from "../../src/core/storage/projects.js";
import { buildServer } from "../../src/server/app.js";
import type {
  JournalRecord,
  OperationExecutionResult,
  OperationKind,
  OperationPermission,
  OperationPlan,
} from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import { authedInject } from "../helpers/session.js";
import { addSkill, makeDir, makeTmpHome } from "../helpers/tmp-home.js";

/** Regression tests for the CR2 cross-review, numbered like its findings. */

const isPosix = process.platform !== "win32";
const MUTATIONS: OperationPermission[] = ["unlink-owned", "archive-owned", "restore-owned"];

/** Every test has a home of its own, so all but those with global mocks run side by side. */
const PARALLEL = { concurrent: true, timeout: 20_000 };

const cleanups: (() => unknown)[] = [];

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
});

async function newDir(): Promise<string> {
  const home = await makeTmpHome("agent-skill-hub-cr2-");
  cleanups.push(home.cleanup);
  return home.homeDir;
}

/** The core stack on one home; several on the same home act like several processes. */
interface Hub {
  homeDir: string;
  context: AppContext;
  projects: ProjectsManager;
  approvedRoots: ApprovedRootStore;
  journal: OperationJournal;
  scan: () => Promise<ScanSnapshot>;
  /** Replaces all grants. */
  grant: (permissions: OperationPermission[], ...rootPaths: string[]) => Promise<void>;
  service: (over?: Partial<OperationServiceDeps>) => OperationService;
  plan: (kind: OperationKind, ...lexicalPaths: string[]) => Promise<OperationPlan>;
  planRestore: (operationId: string) => Promise<OperationPlan>;
  apply: (
    plan: OperationPlan,
    over?: Partial<OperationServiceDeps>,
  ) => Promise<OperationExecutionResult>;
  /** Plans and applies; fails the test unless the operation is committed. */
  commit: (kind: OperationKind, ...lexicalPaths: string[]) => Promise<OperationExecutionResult>;
  commitRestore: (operationId: string) => Promise<OperationExecutionResult>;
  load: (operationId: string) => Promise<JournalRecord>;
}

async function newHub(existingHome?: string): Promise<Hub> {
  const homeDir = existingHome ?? (await newDir());
  const context = createAppContext({ homeDir });
  const configStore = new ConfigStore(context.configFile);
  const projects = new ProjectsManager(configStore, (await configStore.load()).config, context.os);
  const approvedRoots = new ApprovedRootStore(context.approvedRootsFile, homeDir, context.os);
  await approvedRoots.load();
  const permissions = new PermissionPolicyStore(context.permissionsFile);
  const journal = new OperationJournal(context);

  let snapshot: ScanSnapshot | null = null;
  const scan: Hub["scan"] = async () => {
    snapshot = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: projects.list(),
      approvedRoots: approvedRoots.list(),
      cache: new SkillMdCache(null),
    });
    return snapshot;
  };
  const service: Hub["service"] = (over = {}) =>
    new OperationService({
      context,
      journal,
      permissions,
      projects,
      approvedRoots,
      getSnapshot: () => snapshot,
      ...over,
    });
  const plan: Hub["plan"] = async (kind, ...lexicalPaths) => {
    const { instances } = await scan();
    const selectedInstanceIds = lexicalPaths.map((lexicalPath) => {
      const target = instances.find((entry) => entry.lexicalPath === lexicalPath);
      expect(target, `not scanned: ${lexicalPath}`).toBeDefined();
      return target!.id;
    });
    return service().plan({ kind, selectedInstanceIds });
  };
  const planRestore: Hub["planRestore"] = async (operationId) => {
    await scan();
    return service().plan({ kind: "restore", restoreOperationId: operationId });
  };
  const apply: Hub["apply"] = (toApply, over) =>
    service(over).apply({
      plan: toApply,
      expectedPlanDigest: toApply.planDigest,
      confirm: true,
    });
  const committed = async (toApply: OperationPlan): Promise<OperationExecutionResult> => {
    expect(toApply.blockers).toEqual([]);
    const result = await apply(toApply);
    expect(result).toMatchObject({ state: "COMMITTED", errors: [] });
    return result;
  };
  return {
    homeDir,
    context,
    projects,
    approvedRoots,
    journal,
    scan,
    grant: async (granted, ...rootPaths) => {
      const { policy } = await permissions.load();
      await permissions.save({
        schemaVersion: 1,
        policyVersion: policy.policyVersion + 1,
        grants: rootPaths.map((rootPath) => ({
          id: rootPath,
          rootPath,
          realPath: rootPath,
          permissions: granted,
          grantedAt: "2026-12-30T00:00:00.000Z",
        })),
      });
    },
    service,
    plan,
    planRestore,
    apply,
    commit: async (kind, ...lexicalPaths) => committed(await plan(kind, ...lexicalPaths)),
    commitRestore: async (operationId) => committed(await planRestore(operationId)),
    load: async (operationId) => {
      const record = await journal.load(operationId);
      expect(record).not.toBeNull();
      return record!;
    },
  };
}

function errorCodes(result: OperationExecutionResult): string[] {
  return result.errors.map((error) => error.code);
}

function backupOf({ journal }: OperationExecutionResult, index = 0): string {
  return journal.items[index]!.backupPath!;
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

async function exists(entryPath: string): Promise<boolean> {
  return fs.lstat(entryPath).then(
    () => true,
    () => false,
  );
}

/** A home with two skills in `.agents/skills`, both fully granted. */
async function hubWithSkills() {
  const hub = await newHub();
  const demo = await addSkill(hub.homeDir, ".agents/skills", "demo");
  const other = await addSkill(hub.homeDir, ".agents/skills", "other");
  const claudeRoot = await makeDir(hub.homeDir, ".claude/skills");
  const roots = [path.dirname(demo), claudeRoot] as const;
  await hub.grant(MUTATIONS, ...roots);
  return { hub, demo, other, roots, linkPath: path.join(claudeRoot, "demo") };
}

/** Drops all blockers and signs the plan again, as anyone who can edit a plan file could. */
function forge(plan: OperationPlan): OperationPlan {
  const altered = { ...plan, blockers: [] };
  return { ...altered, planDigest: computePlanDigest(altered) };
}

describe("HIGH 1: a blocked rollback can be repeated", PARALLEL, () => {
  it.each(["the place was taken", "the containing directory was gone"])(
    "succeeds after a rollback failed because %s",
    async (cause) => {
      const { hub, demo } = await hubWithSkills();
      const archived = await hub.commit("archive", demo);
      const { operationId } = archived;
      const parent = path.dirname(demo);
      const isOccupied = cause === "the place was taken";
      if (isOccupied) {
        await fs.writeFile(demo, "mine", "utf8");
      } else {
        await fs.rename(parent, `${parent}-moved`);
      }

      const code = isOccupied ? "source-occupied" : "parent-missing";
      // Repeating it too early is harmless and stays blocked.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const blocked = await hub.service().rollback(operationId);
        expect(blocked.state).toBe("ROLLBACK_BLOCKED");
        expect(errorCodes(blocked)).toEqual([code]);
      }
      expect((await hub.service().journalHealth()).pendingOperations).toEqual([
        expect.objectContaining({
          operationId,
          state: "ROLLBACK_BLOCKED",
          actionRequired: expect.stringContaining("roll back again"),
        }),
      ]);
      // Recovery leaves the decision to the user.
      expect((await hub.service().recover()).actions).toEqual([]);

      if (isOccupied) {
        await fs.rm(demo);
      } else {
        await fs.rename(`${parent}-moved`, parent);
      }
      const retried = await hub.service().rollback(operationId);
      expect(retried).toMatchObject({
        state: "ROLLED_BACK",
        restoredPaths: [demo],
        errors: [],
        journal: { error: null },
      });
      expect(await exists(path.join(demo, "SKILL.md"))).toBe(true);
      expect(await exists(backupOf(archived))).toBe(false);
      expect((await hub.service().journalHealth()).pendingOperations).toEqual([]);
    },
  );

  it("continues with the items that were still missing", async () => {
    const { hub, demo, other } = await hubWithSkills();
    const { operationId } = await hub.commit("archive", demo, other);
    await fs.mkdir(demo);
    const blocked = await hub.service().rollback(operationId);
    expect(blocked).toMatchObject({ state: "ROLLBACK_BLOCKED", restoredPaths: [other] });
    await fs.rmdir(demo);
    const retried = await hub.service().rollback(operationId);
    expect(retried).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [demo] });
    expect(await exists(path.join(other, "SKILL.md"))).toBe(true);
  });

  it("also covers a half-applied operation whose first rollback failed", async () => {
    const { hub, demo, other } = await hubWithSkills();
    const failingAfter = (allowed: number): OperationFs => {
      let renames = 0;
      return {
        ...nodeOperationFs,
        rename: async (from, to) => {
          renames += 1;
          if (renames > allowed) {
            throw errnoError("EIO");
          }
          await nodeOperationFs.rename(from, to);
        },
      };
    };
    const plan = await hub.plan("archive", demo, other);
    const failed = await hub.apply(plan, { fs: failingAfter(1) });
    expect(failed.state).toBe("RECOVERY_REQUIRED");
    const blocked = await hub.service({ fs: failingAfter(0) }).rollback(failed.operationId);
    expect(blocked.state).toBe("ROLLBACK_BLOCKED");
    expect((await hub.service().rollback(failed.operationId)).state).toBe("ROLLED_BACK");
    expect(await exists(path.join(demo, "SKILL.md"))).toBe(true);
  });
});

describe("HIGH 2: an interrupted rollback of a restore keeps the backup usable", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(isPosix ? (["directory", "symlink"] as const) : (["directory"] as const))(
    "can bring a %s back after the journal write failed",
    async (type) => {
      const { hub, demo, linkPath } = await hubWithSkills();
      const target = type === "symlink" ? linkPath : demo;
      if (type === "symlink") {
        await fs.symlink(demo, linkPath);
      }
      const archived = await hub.commit("archive", target);
      const restored = await hub.commitRestore(archived.operationId);

      // The entry is back in the archive, but clearing `restoredAt` fails.
      const recordsDir = path.join(hub.context.journalDir, "records");
      const rename = fs.rename;
      const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (path.dirname(String(to)) === recordsDir) {
          throw errnoError("ENOSPC");
        }
        await rename(from, to);
      });
      await expect(hub.service().rollback(restored.operationId)).rejects.toMatchObject({
        code: "ENOSPC",
      });
      spy.mockRestore();
      expect(await exists(target)).toBe(false);
      expect(await exists(backupOf(archived))).toBe(true);
      const stale = await hub.load(archived.operationId);
      expect(stale.backupMappings[0]?.restoredAt).not.toBeNull();

      const retried = await hub.service().rollback(restored.operationId);
      // Nothing moved this time, and the result does not claim otherwise.
      expect(retried).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [], errors: [] });
      const origin = await hub.load(archived.operationId);
      expect(origin).toMatchObject({ state: "COMMITTED", backupMappings: [{ restoredAt: null }] });

      await hub.commitRestore(archived.operationId);
      expect(await exists(path.join(target, "SKILL.md"))).toBe(true);
    },
  );
});

describe("MEDIUM 3: one answer to which approval covers an entry", () => {
  const os = "linux";
  const project = (rootPath: string) => ({ path: rootPath });
  const boundariesOf = (...entries: [lexical: string, real: string][]) => ({
    lexical: entries.map(([lexical]) => lexical),
    real: entries.map(([, real]) => real),
  });

  it("picks the deepest root whatever the order, across both kinds", () => {
    const [outer, inner] = [project("/srv/dev"), project("/srv/dev/plugins/my-app")];
    const target = "/srv/dev/plugins/my-app/.claude/skills/deploy";
    const boundaries = boundariesOf([outer.path, outer.path], [inner.path, inner.path]);
    const expected = { approvedRootPath: inner.path, approvedRootRealPath: inner.path };
    for (const projects of [
      [outer, inner],
      [inner, outer],
    ]) {
      expect(
        findDeepestApprovedRoot(target, { projects, approvedRoots: [], boundaries, os }),
      ).toEqual({ scope: "project", ...expected });
    }
    expect(
      findDeepestApprovedRoot(target, {
        projects: [outer],
        approvedRoots: [inner],
        boundaries,
        os,
      }),
    ).toEqual({ scope: "custom", ...expected });
    expect(
      findDeepestApprovedRoot("/srv/development/x", {
        projects: [outer],
        approvedRoots: [],
        boundaries,
        os,
      }),
    ).toEqual({ scope: "global", approvedRootPath: null, approvedRootRealPath: null });
  });

  it("lets a root that is not live vouch for nothing", () => {
    const [outer, gone] = [project("/srv/dev"), project("/srv/dev/plugins/my-app")];
    const target = `${gone.path}/.claude/skills/deploy`;
    const match = findDeepestApprovedRoot(target, {
      projects: [gone, outer],
      approvedRoots: [],
      boundaries: boundariesOf([outer.path, outer.path]),
      os,
    });
    expect(match).toMatchObject({ approvedRootPath: outer.path });
    const { ownership } = classifyOwnership({
      ...match,
      lexicalPath: target,
      resolvedPath: target,
      linkType: "directory",
      sourceKinds: [],
      issues: [],
      os,
      fsWritable: true,
    });
    expect(ownership).toBe("plugin-managed");
  });

  /** `<home>/dev/plugins/my-app` with one skill, approved as the caller likes. */
  async function pluginsApp() {
    const hub = await newHub();
    const app = await makeDir(hub.homeDir, "dev/plugins/my-app");
    const deploy = await addSkill(app, ".claude/skills", "deploy");
    await hub.grant(MUTATIONS, path.dirname(deploy));
    return { hub, app, deploy, skills: path.dirname(deploy) };
  }

  it("archives and restores in a project nested in another one", PARALLEL, async () => {
    const { hub, app, deploy } = await pluginsApp();
    await hub.projects.add(path.join(hub.homeDir, "dev"));
    await hub.projects.add(app);
    const { operationId } = await hub.commit("archive", deploy);
    await hub.commitRestore(operationId);
    expect(await exists(path.join(deploy, "SKILL.md"))).toBe(true);
  });

  it.skipIf(!isPosix)("archives and restores through a link", PARALLEL, async () => {
    const { hub, app } = await pluginsApp();
    const alias = path.join(hub.homeDir, "work");
    await fs.symlink(app, alias);
    await hub.projects.add(alias);
    const deploy = path.join(alias, ".claude", "skills", "deploy");
    const { operationId } = await hub.commit("archive", deploy);
    await hub.commitRestore(operationId);
    expect(await exists(path.join(deploy, "SKILL.md"))).toBe(true);
  });

  it.skipIf(!isPosix)("removes and restores a broken link", PARALLEL, async () => {
    const { hub, app, skills } = await pluginsApp();
    await hub.projects.add(app);
    const broken = path.join(skills, "broken");
    await fs.symlink("./gone", broken);
    const { operationId } = await hub.commit("remove-broken-symlink", broken);
    expect(await exists(broken)).toBe(false);
    await hub.commitRestore(operationId);
    expect(await fs.readlink(broken)).toBe("./gone");
  });

  it.skipIf(!isPosix)("still refuses a link into a plugin cache", PARALLEL, async () => {
    const { hub, app, skills } = await pluginsApp();
    await hub.projects.add(app);
    const cached = await addSkill(hub.homeDir, ".claude/plugins/cache/pack", "vendored");
    const linkPath = path.join(skills, "vendored");
    await fs.symlink(cached, linkPath);
    for (const kind of ["archive", "unlink-symlink"] as const) {
      const plan = await hub.plan(kind, linkPath);
      expect(plan.blockers).toEqual([expect.stringContaining("managed by a plugin")]);
      expect(errorCodes(await hub.apply(forge(plan)))).toEqual(["ownership-changed"]);
    }
    expect(await fs.readlink(linkPath)).toBe(cached);
  });

  it.skipIf(!isPosix)("gains nothing from a root repointed after approval", PARALLEL, async () => {
    const { hub, app } = await pluginsApp();
    const alias = path.join(hub.homeDir, "work");
    await fs.symlink(app, alias);
    await hub.projects.add(alias);
    const deploy = path.join(alias, ".claude", "skills", "deploy");
    const { operationId } = await hub.commit("archive", deploy);

    // Still inside the home, so only the approval itself can tell them apart.
    const pack = await makeDir(hub.homeDir, ".claude/plugins/pack");
    const packSkills = await makeDir(pack, ".claude/skills");
    await hub.grant(MUTATIONS, packSkills);
    await fs.unlink(alias);
    await fs.symlink(pack, alias);
    const plan = await hub.planRestore(operationId);
    expect(plan.blockers).not.toEqual([]);
    expect(errorCodes(await hub.apply(forge(plan)))).toEqual(["ownership-changed"]);
    expect(await fs.readdir(packSkills)).toEqual([]);
  });
});

describe("MEDIUM 4: rollbacks need current grants", PARALLEL, () => {
  type Case = [
    undo: string,
    kind: OperationKind,
    isRestored: boolean,
    needed: OperationPermission,
    posixOnly: boolean,
  ];
  const cases: Case[] = [
    ["an archive", "archive", false, "restore-owned", false],
    ["an unlink", "unlink-symlink", false, "restore-owned", true],
    ["the removal of a broken link", "remove-broken-symlink", false, "restore-owned", true],
    ["the restore of an archived directory", "archive", true, "archive-owned", false],
    ["the restore of an unlinked link", "unlink-symlink", true, "unlink-owned", true],
  ];

  it.each(cases.filter(([, , , , posixOnly]) => isPosix || !posixOnly))(
    "undoing %s (%s, restored: %s) needs %s",
    async (_label, kind, isRestored, needed) => {
      const { hub, demo, roots, linkPath } = await hubWithSkills();
      const target = kind === "archive" ? demo : linkPath;
      if (kind !== "archive") {
        await fs.symlink(kind === "unlink-symlink" ? demo : "./gone", linkPath);
      }
      const removed = await hub.commit(kind, target);
      const { operationId } = isRestored ? await hub.commitRestore(removed.operationId) : removed;
      const before = await hub.load(operationId);

      const refusals: [OperationPermission[], ...string[]][] = [
        [[], ...roots],
        [MUTATIONS.filter((permission) => permission !== needed), ...roots],
        // Too broad to count, as for every other change.
        [MUTATIONS, hub.homeDir],
      ];
      for (const [granted, ...rootPaths] of refusals) {
        await hub.grant(granted, ...rootPaths);
        const refused = await hub.service().rollback(operationId);
        expect(errorCodes(refused)).toEqual(["permission-denied"]);
        expect(refused.errors[0]?.message).toContain(`needs ${needed}`);
        expect(refused).toMatchObject({ state: "COMMITTED", changedPaths: [], restoredPaths: [] });
        expect(await hub.load(operationId)).toEqual(before);
        expect(await exists(target)).toBe(isRestored);
      }

      await hub.grant([needed], ...roots);
      expect(await hub.service().rollback(operationId)).toMatchObject({
        state: "ROLLED_BACK",
        restoredPaths: [target],
      });
      expect(await exists(target)).toBe(!isRestored);
    },
  );

  it("leaves an operation that awaits recovery as it is, too", async () => {
    const { hub, demo, other, roots } = await hubWithSkills();
    const plan = await hub.plan("archive", demo, other);
    await expect(
      hub.apply(plan, {
        hooks: {
          afterState: (state, itemId) => {
            if (state === "APPLYING" && itemId === plan.items[0]!.itemId) {
              throw new Error("crashed");
            }
          },
        },
      }),
    ).rejects.toThrow("crashed");
    const [action] = (await hub.service().recover()).actions;
    expect(action?.toState).toBe("RECOVERY_REQUIRED");
    const before = await hub.load(action!.operationId);

    await hub.grant(["archive-owned"], ...roots);
    const refused = await hub.service().rollback(action!.operationId);
    expect(refused.state).toBe("RECOVERY_REQUIRED");
    expect(errorCodes(refused)).toEqual(["permission-denied", "permission-denied"]);
    expect(await hub.load(action!.operationId)).toEqual(before);

    await hub.grant(["restore-owned"], ...roots);
    expect((await hub.service().rollback(action!.operationId)).state).toBe("ROLLED_BACK");
    expect(await exists(path.join(demo, "SKILL.md"))).toBe(true);
  });

  it("undoes a failed apply automatically without a further grant", async () => {
    const { hub, demo, other, roots } = await hubWithSkills();
    await hub.grant(["archive-owned"], ...roots);
    let renames = 0;
    const result = await hub.apply(await hub.plan("archive", demo, other), {
      fs: {
        ...nodeOperationFs,
        rename: async (from, to) => {
          renames += 1;
          if (renames === 2) {
            throw errnoError("ENOSPC");
          }
          await nodeOperationFs.rename(from, to);
        },
      },
    });
    expect(result).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [demo] });
    expect(errorCodes(result)).toEqual(["ENOSPC"]);
  });
});

describe("MEDIUM 5: approvals revoked by another process", PARALLEL, () => {
  it.each(["approvedRoots", "projects"] as const)(
    "no longer authorize an operation (%s)",
    async (list) => {
      const first = await newHub();
      const external = await newDir();
      const skillDir = await addSkill(external, ".claude/skills", "demo");
      const { id } = await first[list].add(external);
      await first.grant(MUTATIONS, external);
      const plan = await first.plan("archive", skillDir);
      expect(plan.blockers).toEqual([]);

      const second = await newHub(first.homeDir);
      await second[list].remove(id);
      expect(first[list].list()).toHaveLength(1);
      expect(errorCodes(await first.apply(plan))).toEqual(["outside-boundary"]);
      expect(first[list].list()).toEqual([]);
      expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);

      // And the other way round: a new approval counts without a restart.
      await second[list].add(external);
      expect((await first.apply(plan)).state).toBe("COMMITTED");
    },
  );

  it.each(["approvedRoots", "projects"] as const)(
    "end access to SKILL.md in a running server (%s)",
    async (list) => {
      const other = await newHub();
      const external = await newDir();
      const skillDir = await addSkill(external, ".claude/skills", "demo");
      const { id } = await other[list].add(external);
      const app: FastifyInstance = await buildServer({ context: other.context });
      cleanups.push(() => app.close());
      const inject = await authedInject(app);
      const { instances } = await app.scanService.scan();
      const target = instances.find((entry) => entry.lexicalPath === skillDir);
      const url = `/api/v1/instances/${target!.id}/skill-md`;
      expect((await inject({ method: "GET", url })).statusCode).toBe(200);
      await other[list].remove(id);
      const refused = await inject({ method: "GET", url });
      expect(refused.statusCode).toBe(403);
      expect(refused.body).not.toContain("test fixture skill");
    },
  );

  it.each(["approvedRoots", "projects"] as const)(
    "refresh() fails closed and never touches the file (%s)",
    async (list) => {
      const hub = await newHub();
      const store = hub[list];
      const file = list === "projects" ? hub.context.configFile : hub.context.approvedRootsFile;
      await store.add(await newDir());
      const valid = await fs.readFile(file, "utf8");
      await store.refresh();
      expect(store.list()).toHaveLength(1);

      for (const damaged of ["{ torn", valid.replace('"schemaVersion": 1', '"schemaVersion": 2')]) {
        await fs.writeFile(file, damaged, "utf8");
        await store.refresh();
        expect(store.list()).toEqual([]);
        expect(await fs.readFile(file, "utf8")).toBe(damaged);
        await fs.writeFile(file, valid, "utf8");
        await store.refresh();
        expect(store.list()).toHaveLength(1);
      }

      // Unreadable is neither missing nor empty: callers get an error instead.
      await fs.rm(file);
      await fs.mkdir(file);
      await expect(store.refresh()).rejects.toMatchObject({ code: expect.any(String) });
      expect(store.list()).toHaveLength(1);
      await fs.rmdir(file);
      await store.refresh();
      expect(store.list()).toEqual([]);
      const siblings = await fs.readdir(path.dirname(file));
      expect(siblings.filter((entry) => /corrupt|lock|tmp/.test(entry))).toEqual([]);
    },
  );
});

describe.skipIf(!isPosix)("MEDIUM 6: undoing the restore of an unverifiable directory", () => {
  /** A link inside a skill leaves it without a digest to compare. */
  async function withUnverifiable() {
    const setup = await hubWithSkills();
    await fs.symlink("./SKILL.md", path.join(setup.demo, "alias.md"));
    return setup;
  }

  it("does not move a directory that was swapped in", PARALLEL, async () => {
    const { hub, demo } = await withUnverifiable();
    const archived = await hub.commit("archive", demo);
    expect(archived.journal.items[0]?.target.treeDigest).toBeNull();
    const restored = await hub.commitRestore(archived.operationId);
    await fs.rename(demo, `${demo}-original`);
    await addSkill(hub.homeDir, ".agents/skills", "demo");
    await fs.writeFile(path.join(demo, "mine.txt"), "new work", "utf8");

    const result = await hub.service().rollback(restored.operationId);
    expect(result).toMatchObject({ state: "ROLLBACK_BLOCKED", restoredPaths: [] });
    expect(errorCodes(result)).toEqual(["target-unverified"]);
    expect(await fs.readFile(path.join(demo, "mine.txt"), "utf8")).toBe("new work");
    expect(await exists(backupOf(archived))).toBe(false);
  });

  it.each([false, true])(
    "undoes a failed restore only with its own directory (swapped: %s)",
    PARALLEL,
    async (isSwapped) => {
      const { hub, demo, other } = await withUnverifiable();
      const archived = await hub.commit("archive", demo, other);
      const plan = await hub.planRestore(archived.operationId);
      let renames = 0;
      const result = await hub.apply(plan, {
        fs: {
          ...nodeOperationFs,
          rename: async (from, to) => {
            renames += 1;
            if (renames === 2) {
              if (isSwapped) {
                await fs.rename(demo, `${demo}-original`);
                await fs.mkdir(demo);
              }
              throw errnoError("ENOSPC");
            }
            await nodeOperationFs.rename(from, to);
          },
        },
      });
      expect(result.state).toBe(isSwapped ? "RECOVERY_REQUIRED" : "ROLLED_BACK");
      expect(errorCodes(result)).toEqual(isSwapped ? ["ENOSPC", "target-unverified"] : ["ENOSPC"]);
      expect(await exists(demo)).toBe(isSwapped);
      expect(await exists(backupOf(archived))).toBe(!isSwapped);
    },
  );
});

describe("LOW 8: a corrupted permissions.json", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is named in every plan until grants exist again", async () => {
    const { hub, demo, roots } = await hubWithSkills();
    const emitted = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const { instances } = await hub.scan();
    const request = {
      kind: "archive",
      selectedInstanceIds: [instances.find((entry) => entry.lexicalPath === demo)!.id],
    } as const;
    const service = hub.service();
    const healthy = await service.plan(request);

    const file = hub.context.permissionsFile;
    const damaged = (await fs.readFile(file, "utf8")).replace('"grants"', '"grant"');
    await fs.writeFile(file, damaged, "utf8");
    const warning = expect.stringContaining("permissions.json was corrupted");
    expect(healthy.warnings).not.toContainEqual(warning);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const plan = await service.plan(request);
      expect(plan.warnings).toContainEqual(warning);
      expect(plan.blockers).toEqual([expect.stringContaining("needs archive-owned")]);
      // Part of what the user confirms, not an afterthought.
      expect(verifyPlanIntegrity(plan)).toBe(true);
    }
    expect(emitted).toHaveBeenCalledExactlyOnceWith(warning);
    const backup = (await fs.readdir(hub.context.configDir)).find((entry) =>
      entry.startsWith("permissions.json.corrupt-"),
    );
    expect(await fs.readFile(path.join(hub.context.configDir, backup!), "utf8")).toBe(damaged);

    await hub.grant(MUTATIONS, ...roots);
    expect(await service.plan(request)).toMatchObject({
      warnings: healthy.warnings,
      blockers: [],
    });
  });
});

describe("the command line", PARALLEL, () => {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

  /** Runs the real command in its own process. */
  async function cli(homeDir: string, ...args: string[]) {
    const argv = ["--import", "tsx", "src/cli/index.ts", ...args, "--home", homeDir];
    try {
      const output = await promisify(execFile)(process.execPath, argv, { cwd: repoRoot });
      return { code: 0, ...output };
    } catch (error) {
      const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
      return { code, stdout, stderr };
    }
  }

  it("MEDIUM 7: moves a corrupted record aside only with --confirm", async () => {
    const { hub, demo } = await hubWithSkills();
    const { operationId } = await hub.commit("archive", demo);
    const recordsDir = path.join(hub.context.journalDir, "records");
    await fs.writeFile(path.join(recordsDir, "op-bad.json"), "{ torn", "utf8");
    const quarantine = ["journal", "--quarantine"];

    const [unconfirmed, healthy, outside] = await Promise.all([
      cli(hub.homeDir, ...quarantine, "op-bad.json"),
      cli(hub.homeDir, ...quarantine, `${operationId}.json`, "--confirm"),
      cli(hub.homeDir, ...quarantine, "../../permissions.json", "--confirm"),
    ]);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain("--confirm");
    for (const refused of [healthy, outside]) {
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("not a corrupted journal record");
    }
    expect((await fs.readdir(recordsDir)).sort()).toEqual(
      ["op-bad.json", `${operationId}.json`].sort(),
    );
    expect(await exists(hub.context.permissionsFile)).toBe(true);

    const moved = await cli(hub.homeDir, ...quarantine, "op-bad.json", "--confirm");
    expect(moved).toMatchObject({ code: 0, stderr: "" });
    expect(moved.stdout).toMatch(/moved op-bad\.json aside to .*op-bad\.json\.corrupt-/);
    expect(moved.stdout).toContain(operationId);
    expect((await hub.service().rollback(operationId)).state).toBe("ROLLED_BACK");
  });

  it.skipIf(!isPosix)("LOW 9: escapes control characters in untrusted paths", async () => {
    const hub = await newHub();
    const name = "a\ndigest: forged\u001b[2K\u009b1A\u007f\u202eb";
    const escaped = "a\\u000adigest: forged\\u001b[2K\\u009b1A\\u007f\\u202eb";
    const skillDir = path.join(await makeDir(hub.homeDir, ".agents/skills"), name);
    await fs.mkdir(skillDir);
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: x\ndescription: y\n---\n");
    await hub.grant(MUTATIONS, path.dirname(skillDir));
    const snapshot = await hub.scan();
    await new SnapshotStore(hub.context.snapshotsDir).save(snapshot);
    const { id } = snapshot.instances.find((entry) => entry.lexicalPath === skillDir)!;
    const expectSafe = (output: string): void => {
      // eslint-disable-next-line no-control-regex
      expect(output).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
      expect(output).not.toMatch(/^digest: forged/m);
    };

    const planning = ["plan", "--kind", "archive", "--instance", id];
    const planned = await cli(hub.homeDir, ...planning);
    expect(planned.code).toBe(0);
    expectSafe(planned.stdout);
    expectSafe(planned.stderr);
    expect(planned.stderr).toContain(escaped);
    // Still the same plan, including the path as it really is.
    const plan = JSON.parse(planned.stdout) as OperationPlan;
    expect(plan.items[0]?.target.lexicalPath).toBe(skillDir);
    expect(verifyPlanIntegrity(plan)).toBe(true);

    const planFile = path.join(hub.homeDir, "plan.json");
    await fs.writeFile(planFile, planned.stdout, "utf8");
    const applied = await cli(
      hub.homeDir,
      ...["apply", "--plan", planFile, "--digest", plan.planDigest, "--confirm"],
    );
    const journal = await cli(hub.homeDir, "journal");
    const [record] = await hub.journal.list();
    await fs.mkdir(skillDir);
    const rollback = ["rollback", record!.operationId];
    const unconfirmed = await cli(hub.homeDir, ...rollback);
    expect(unconfirmed).toMatchObject({ code: 1, stdout: "" });
    expect(unconfirmed.stderr).toContain("--confirm");
    expect(await hub.journal.list()).toEqual([record]);
    const blocked = await cli(hub.homeDir, ...rollback, "--confirm");
    await fs.rmdir(skillDir);
    const rolledBack = await cli(hub.homeDir, ...rollback, "--confirm");
    expect([applied.code, journal.code, blocked.code, rolledBack.code]).toEqual([0, 0, 1, 0]);
    expect(blocked.stderr).toContain("source-occupied");
    for (const output of [applied.stdout, journal.stdout, blocked.stderr, rolledBack.stdout]) {
      expect(output).toContain(escaped);
      expectSafe(output);
    }
  });
});
