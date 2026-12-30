import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  nodeOperationFs,
  type OperationFs,
  type OperationHooks,
} from "../../src/core/operations/executor.js";
import {
  JournalSuspendedError,
  JournalTransitionError,
  OperationJournal,
} from "../../src/core/operations/journal.js";
import { computePlanDigest, exportPlanJson } from "../../src/core/operations/planner.js";
import {
  MAX_STORED_PLANS,
  OperationService,
  type OperationServiceDeps,
} from "../../src/core/operations/service.js";
import { computeTreeDigest } from "../../src/core/identity/tree-digest.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { FileLockTimeoutError } from "../../src/core/storage/atomic.js";
import type {
  JournalRecord,
  OperationExecutionResult,
  OperationKind,
  OperationPlan,
  OperationState,
} from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";
/** Mode bits do not restrict root, so permission tests prove nothing there. */
const honorsModeBits = isPosix && process.getuid?.() !== 0;

const homes: TmpHome[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

interface World {
  homeDir: string;
  archiveDir: string;
  recordsDir: string;
  /** An approved root outside the home directory. */
  extraRoot: string;
  /** Mutable, so a test can revoke the approval. */
  approvedRoots: { path: string }[];
  /** Two real skills in `<home>/.agents/skills`. */
  demo: string;
  other: string;
  /** Path of an entry in `<home>/.claude/skills`. */
  claude: (name: string) => string;
  journal: OperationJournal;
  service: (over?: Partial<OperationServiceDeps>) => OperationService;
  scan: () => Promise<ScanSnapshot>;
  /** Scans, then plans for the instances at these paths. */
  plan: (kind: OperationKind, ...lexicalPaths: string[]) => Promise<OperationPlan>;
  planRestore: (operationId: string) => Promise<OperationPlan>;
  /** Applies with the plan's own digest, as a user who confirmed it would. */
  apply: (
    plan: OperationPlan,
    over?: Partial<OperationServiceDeps>,
  ) => Promise<OperationExecutionResult>;
}

async function newWorld(): Promise<World> {
  const [home, extra] = [await makeTmpHome(), await makeTmpHome()];
  homes.push(home, extra);
  const { homeDir } = home;
  const context = createAppContext({ homeDir });
  const [demo, other] = [
    await addSkill(homeDir, ".agents/skills", "demo"),
    await addSkill(homeDir, ".agents/skills", "other"),
  ];
  await fs.writeFile(path.join(demo, "run.sh"), "echo one\n", "utf8");
  const claudeRoot = await makeDir(homeDir, ".claude/skills");

  const permissions = new PermissionPolicyStore(context.permissionsFile);
  await permissions.save({
    schemaVersion: 1,
    policyVersion: 1,
    grants: [path.dirname(demo), claudeRoot, extra.homeDir].map((rootPath) => ({
      id: rootPath,
      rootPath,
      realPath: rootPath,
      permissions: ["unlink-owned", "archive-owned", "restore-owned"],
      grantedAt: "2026-12-30T00:00:00.000Z",
    })),
  });

  const approvedRoots = [{ path: extra.homeDir }];
  let snapshot: ScanSnapshot | null = null;
  const scan = async (): Promise<ScanSnapshot> => {
    snapshot = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
      approvedRoots: [
        { id: "extra", path: extra.homeDir, realPath: extra.homeDir, addedAt: "2026-12-30" },
      ],
      cache: new SkillMdCache(null),
    });
    return snapshot;
  };
  const journal = new OperationJournal(context);
  const service: World["service"] = (over = {}) =>
    new OperationService({
      context,
      journal,
      permissions,
      projects: { list: () => [] },
      approvedRoots: { list: () => approvedRoots },
      getSnapshot: () => snapshot,
      ...over,
    });
  const unblocked = (plan: OperationPlan): OperationPlan => {
    expect(plan.blockers).toEqual([]);
    return plan;
  };
  return {
    homeDir,
    archiveDir: context.archiveDir,
    recordsDir: path.join(context.journalDir, "records"),
    extraRoot: extra.homeDir,
    approvedRoots,
    demo,
    other,
    claude: (name) => path.join(claudeRoot, name),
    journal,
    service,
    scan,
    plan: async (kind, ...lexicalPaths) => {
      const { instances } = await scan();
      const selectedInstanceIds = lexicalPaths.map((lexicalPath) => {
        const target = instances.find((entry) => entry.lexicalPath === lexicalPath);
        expect(target, `not scanned: ${lexicalPath}`).toBeDefined();
        return target!.id;
      });
      return unblocked(await service().plan({ kind, selectedInstanceIds }));
    },
    planRestore: async (operationId) => {
      await scan();
      return unblocked(await service().plan({ kind: "restore", restoreOperationId: operationId }));
    },
    apply: (plan, over) =>
      service(over).apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true }),
  };
}

async function exists(entryPath: string): Promise<boolean> {
  return fs.lstat(entryPath).then(
    () => true,
    () => false,
  );
}

async function digestOf(dirPath: string): Promise<string> {
  const { digest } = await computeTreeDigest(dirPath);
  expect(digest).not.toBeNull();
  return digest!;
}

/** Where the plan puts the backup of its nth item. */
function backupOf(plan: OperationPlan, index = 0): string {
  return plan.items[index]!.backupPath!;
}

/** Signs a changed plan again, as anyone who can edit the file could. */
function resign(plan: OperationPlan, change: Partial<OperationPlan>): OperationPlan {
  const altered = { ...plan, ...change };
  return { ...altered, planDigest: computePlanDigest(altered) };
}

function statesOf(record: JournalRecord | null): OperationState[] {
  return record?.history.map((entry) => entry.state) ?? [];
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

/** The real filesystem, except that the nth call of one method fails instead. */
function failing(method: "rename" | "symlink" | "unlink", code: string, nth = 1): OperationFs {
  let calls = 0;
  const guard = async (): Promise<void> => {
    calls += 1;
    if (calls === nth) {
      throw errnoError(code);
    }
  };
  return {
    ...nodeOperationFs,
    [method]: async (...args: [string, string, "dir"]) => {
      await guard();
      await (nodeOperationFs[method] as (...params: unknown[]) => Promise<void>)(...args);
    },
  };
}

class Crash extends Error {}

/** Ends the run right after `state`, or after the nth item's change within it. */
function crashAt(state: OperationState, nthItem = 0): OperationHooks {
  let items = 0;
  return {
    afterState: (reached, itemId) => {
      if (reached !== state) {
        return;
      }
      items += itemId === undefined ? 0 : 1;
      if (nthItem === 0 ? itemId === undefined : items === nthItem) {
        throw new Crash(`crashed at ${state}`);
      }
    },
  };
}

async function linkSkill(world: World, name: string, target: string): Promise<string> {
  await fs.symlink(target, world.claude(name));
  return world.claude(name);
}

const FULL_HISTORY: OperationState[] = [
  "PLANNED",
  "PREFLIGHTED",
  "CONFIRMED",
  "JOURNAL_PREPARED",
  "BACKUP_READY",
  "APPLYING",
  "VERIFIED",
  "COMMITTED",
];

describe("executePlan", () => {
  it("archives a directory with its content intact", async () => {
    const world = await newWorld();
    const before = await digestOf(world.demo);
    const plan = await world.plan("archive", world.demo);
    const result = await world.apply(plan);

    expect(result).toMatchObject({
      state: "COMMITTED",
      changedPaths: [world.demo],
      restoredPaths: [],
      errors: [],
    });
    expect(await exists(world.demo)).toBe(false);
    expect(path.relative(world.archiveDir, backupOf(plan))).not.toMatch(/^\.\./);
    expect(await digestOf(backupOf(plan))).toBe(before);

    const record = await world.journal.load(result.operationId);
    expect(record).toEqual(result.journal);
    expect(statesOf(record)).toEqual(FULL_HISTORY);
    expect(record?.planDigest).toBe(plan.planDigest);
    expect(record?.backupMappings).toEqual([
      {
        itemId: plan.items[0]!.itemId,
        sourcePath: world.demo,
        backupPath: backupOf(plan),
        restoredAt: null,
        linkType: "directory",
        symlinkTarget: null,
        treeDigest: before,
      },
    ]);
  });

  it("journals the intent before it touches anything", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const seen: unknown[] = [];
    await world.apply(plan, {
      hooks: {
        afterState: async (state, itemId) => {
          if (state === "JOURNAL_PREPARED" && itemId === undefined) {
            const [record] = await world.journal.list();
            seen.push(record?.state, record?.backupMappings[0]?.backupPath);
            seen.push(await exists(world.demo), await exists(world.archiveDir));
          }
        },
      },
    });
    expect(seen).toEqual(["JOURNAL_PREPARED", backupOf(plan), true, false]);
  });

  it("restores an archived directory and marks the original backup as restored", async () => {
    const world = await newWorld();
    const before = await digestOf(world.demo);
    const archivePlan = await world.plan("archive", world.demo);
    const archived = await world.apply(archivePlan);
    const restored = await world.apply(await world.planRestore(archived.operationId));

    expect(restored).toMatchObject({
      state: "COMMITTED",
      changedPaths: [world.demo],
      restoredPaths: [world.demo],
      errors: [],
    });
    expect(statesOf(restored.journal)).toEqual(FULL_HISTORY);
    expect(await digestOf(world.demo)).toBe(before);
    expect(await exists(backupOf(archivePlan))).toBe(false);
    // Emptied archive directories do not pile up.
    expect(await fs.readdir(world.archiveDir)).toEqual([]);

    const origin = await world.journal.load(archived.operationId);
    expect(origin?.state).toBe("COMMITTED");
    expect(origin?.backupMappings[0]?.restoredAt).toEqual(expect.any(String));
  });

  it("refuses without an explicit confirmation of exactly this plan", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const service = world.service();
    const attempts = [
      { expectedPlanDigest: plan.planDigest, confirm: false, code: "confirmation-required" },
      { expectedPlanDigest: "0".repeat(64), confirm: true, code: "digest-mismatch" },
      // What an untyped caller could send.
      { expectedPlanDigest: undefined as never, confirm: true, code: "digest-mismatch" },
      {
        expectedPlanDigest: plan.planDigest,
        confirm: "yes" as never,
        code: "confirmation-required",
      },
    ];
    for (const { code, ...confirmation } of attempts) {
      const result = await service.apply({ plan, ...confirmation });
      expect(result.state).toBe("FAILED");
      expect(result.errors.map((error) => error.code)).toEqual([code]);
      expect(result.changedPaths).toEqual([]);
    }
    expect(await exists(world.demo)).toBe(true);
    // Refusals leave no trace, in the journal or in the archive.
    expect(await world.journal.list()).toEqual([]);
    expect(await exists(world.archiveDir)).toBe(false);
  });

  it("refuses an occupied archive destination", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    await fs.mkdir(backupOf(plan), { recursive: true });
    const result = await world.apply(plan);
    expect(result.state).toBe("FAILED");
    expect(result.errors.map((error) => error.code)).toEqual(["destination-exists"]);
    expect(await fs.readdir(backupOf(plan))).toEqual([]);
    expect(await exists(world.demo)).toBe(true);
    expect(await world.journal.list()).toEqual([]);
  });

  it("does not overwrite a destination that appears after preflight", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const result = await world.apply(plan, {
      hooks: {
        afterState: async (state) => {
          if (state === "APPLYING") {
            await fs.mkdir(backupOf(plan), { recursive: true });
          }
        },
      },
    });
    expect(result.state).toBe("ROLLED_BACK");
    expect(result.errors.map((error) => error.code)).toEqual(["destination-exists"]);
    expect((await fs.readdir(world.demo)).sort()).toEqual(["SKILL.md", "run.sh"]);
  });

  it("refuses a plan file that was altered and signed again", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo, world.other);
    const [first, second] = plan.items;
    const altered: Partial<OperationPlan>[] = [
      { kind: "unlink-symlink" },
      { items: [first!, { ...second!, itemId: first!.itemId }] },
      { os: plan.os === "linux" ? "darwin" : "linux" },
    ];
    for (const change of altered) {
      const result = await world.apply(resign(plan, change));
      expect(result.state).toBe("FAILED");
      expect(result.errors.map((error) => error.code)).toEqual(["invalid-plan"]);
    }
    expect(await world.journal.list()).toEqual([]);
  });

  it("restores only what the journal lists, and only to its recorded place", async () => {
    const world = await newWorld();
    const archived = await world.apply(await world.plan("archive", world.demo));
    const plan = await world.planRestore(archived.operationId);
    const [item] = plan.items;
    const elsewhere = path.join(path.dirname(world.demo), "elsewhere");
    for (const change of [{ destinationPath: elsewhere }, { itemId: "item-unknown" }]) {
      const result = await world.apply(resign(plan, { items: [{ ...item!, ...change }] }));
      expect(result.errors.map((error) => error.code)).toEqual(["backup-not-journaled"]);
    }
    expect(await exists(elsewhere)).toBe(false);
    expect(await exists(item!.backupPath!)).toBe(true);
  });

  it("lets only one of two concurrent applies run", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    // Separate journals, as in the server and a CLI process.
    const context = createAppContext({ homeDir: world.homeDir });
    const results = await Promise.all([
      world.apply(plan, { journal: new OperationJournal(context) }),
      world.apply(plan, { journal: new OperationJournal(context) }),
    ]);
    expect(results.map((result) => result.state).sort()).toEqual(["COMMITTED", "FAILED"]);
    expect(await world.journal.list()).toHaveLength(1);
  });

  it("changes nothing while another process holds the operation lock", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    await new OperationJournal(createAppContext({ homeDir: world.homeDir })).withOperationLock(
      async () => {
        await expect(world.apply(plan, { lock: { timeoutMs: 60 } })).rejects.toBeInstanceOf(
          FileLockTimeoutError,
        );
      },
    );
    expect(await exists(world.demo)).toBe(true);
    expect(await world.journal.list()).toEqual([]);
  });

  describe("when a step fails", () => {
    it("refuses a cross-volume move without leaving partial state", async () => {
      const world = await newWorld();
      const before = await digestOf(world.demo);
      const result = await world.apply(await world.plan("archive", world.demo), {
        fs: failing("rename", "EXDEV"),
      });
      expect(result.state).toBe("ROLLED_BACK");
      expect(result.errors.map((error) => error.code)).toEqual(["cross-volume-unsupported"]);
      expect(result).toMatchObject({ changedPaths: [], restoredPaths: [] });
      expect(result.journal.error?.code).toBe("cross-volume-unsupported");
      expect(await digestOf(world.demo)).toBe(before);
      expect(await fs.readdir(world.archiveDir)).toEqual([]);
    });

    it.each(["ENOSPC", "EACCES", "EXDEV"])(
      "puts the first item back when the second fails with %s",
      async (code) => {
        const world = await newWorld();
        const before = [await digestOf(world.demo), await digestOf(world.other)];
        const result = await world.apply(await world.plan("archive", world.demo, world.other), {
          fs: failing("rename", code, 2),
        });
        expect(result.state).toBe("ROLLED_BACK");
        expect(result.errors).toHaveLength(1);
        expect(result.restoredPaths).toEqual([world.demo]);
        expect([await digestOf(world.demo), await digestOf(world.other)]).toEqual(before);
        expect(statesOf(result.journal).slice(-3)).toEqual(["APPLYING", "FAILED", "ROLLED_BACK"]);
        expect(result.journal.backupMappings.map((mapping) => mapping.restoredAt)).toEqual([
          expect.any(String),
          null,
        ]);
        expect(await fs.readdir(world.archiveDir)).toEqual([]);
        expect((await world.journal.inspectHealth()).pendingOperations).toEqual([]);
      },
    );

    it("asks for recovery when undoing fails too, and finishes once it can", async () => {
      const world = await newWorld();
      const plan = await world.plan("archive", world.demo, world.other);
      let renames = 0;
      const result = await world.apply(plan, {
        fs: {
          ...nodeOperationFs,
          rename: async (from, to) => {
            renames += 1;
            if (renames > 1) {
              throw errnoError("EIO");
            }
            await nodeOperationFs.rename(from, to);
          },
        },
      });
      expect(result.state).toBe("RECOVERY_REQUIRED");
      expect(result.errors.map((error) => error.code)).toEqual(["EIO", "EIO"]);
      expect(await exists(backupOf(plan))).toBe(true);

      const recovered = await world.service().recover();
      expect(recovered.actions).toMatchObject([
        { fromState: "RECOVERY_REQUIRED", toState: "RECOVERY_REQUIRED" },
      ]);
      expect((await world.service().rollback(result.operationId)).state).toBe("ROLLED_BACK");
      expect(await exists(world.demo)).toBe(true);
      expect(await exists(world.other)).toBe(true);
    });

    it("keeps content that changed while it was being moved", async () => {
      const world = await newWorld();
      const plan = await world.plan("archive", world.demo);
      const result = await world.apply(plan, {
        fs: {
          ...nodeOperationFs,
          rename: async (from, to) => {
            await nodeOperationFs.rename(from, to);
            await fs.writeFile(path.join(to, "late.txt"), "late", "utf8");
          },
        },
      });
      expect(result.state).toBe("RECOVERY_REQUIRED");
      expect(result.errors[0]?.code).toBe("backup-changed");
      expect(await fs.readFile(path.join(backupOf(plan), "late.txt"), "utf8")).toBe("late");
    });

    it("stops without further changes when the journal can no longer be written", async () => {
      const world = await newWorld();
      const plan = await world.plan("archive", world.demo, world.other);
      const corrupt = path.join(world.recordsDir, "op-bad.json");
      const run = world.apply(plan, {
        hooks: {
          afterState: async (state, itemId) => {
            if (state === "APPLYING" && itemId === plan.items[0]!.itemId) {
              await fs.writeFile(corrupt, "{", "utf8");
            }
          },
        },
      });
      await expect(run).rejects.toBeInstanceOf(JournalSuspendedError);
      expect(await exists(backupOf(plan))).toBe(true);
      expect(await exists(world.other)).toBe(true);

      await world.service().quarantineCorrupt("op-bad.json");
      const [action] = (await world.service().recover()).actions;
      expect(action).toMatchObject({ fromState: "APPLYING", toState: "RECOVERY_REQUIRED" });
      expect((await world.service().rollback(action!.operationId)).state).toBe("ROLLED_BACK");
      expect(await exists(world.demo)).toBe(true);
    });
  });

  describe.runIf(isPosix)("with symlinks", () => {
    it("unlinks a link and leaves its target completely untouched", async () => {
      const world = await newWorld();
      const linkPath = await linkSkill(world, "demo", "../../.agents/skills/demo");
      const [before, stats] = [await digestOf(world.demo), await fs.stat(world.demo)];
      const plan = await world.plan("unlink-symlink", linkPath);
      const result = await world.apply(plan);

      expect(result).toMatchObject({ state: "COMMITTED", changedPaths: [linkPath] });
      expect(statesOf(await world.journal.load(result.operationId))).toEqual(FULL_HISTORY);
      expect(await exists(linkPath)).toBe(false);
      expect(await fs.readlink(backupOf(plan))).toBe("../../.agents/skills/demo");
      expect(await digestOf(world.demo)).toBe(before);
      expect((await fs.stat(world.demo)).mtimeMs).toBe(stats.mtimeMs);
      expect(result.journal.backupMappings[0]).toMatchObject({
        linkType: "symlink",
        symlinkTarget: "../../.agents/skills/demo",
        restoredAt: null,
      });
    });

    it("removes a broken link and keeps a copy", async () => {
      const world = await newWorld();
      const linkPath = await linkSkill(world, "broken", "./gone");
      const plan = await world.plan("remove-broken-symlink", linkPath);
      const result = await world.apply(plan);
      expect(result.state).toBe("COMMITTED");
      expect(await exists(linkPath)).toBe(false);
      expect(await fs.readlink(backupOf(plan))).toBe("./gone");
    });

    it.each(["unlink-symlink", "archive"] as const)(
      "restores a link removed by %s",
      async (kind) => {
        const world = await newWorld();
        const linkPath = await linkSkill(world, "demo", "../../.agents/skills/demo");
        const removed = await world.apply(await world.plan(kind, linkPath));
        expect(await exists(linkPath)).toBe(false);
        const restored = await world.apply(await world.planRestore(removed.operationId));
        expect(restored.state).toBe("COMMITTED");
        expect(await fs.readlink(linkPath)).toBe("../../.agents/skills/demo");
        expect(await fs.realpath(linkPath)).toBe(world.demo);
        const origin = await world.journal.load(removed.operationId);
        expect(origin?.backupMappings[0]?.restoredAt).toEqual(expect.any(String));
      },
    );

    it.each([
      ["symlink", "ENOSPC"],
      ["unlink", "EACCES"],
    ] as const)("keeps both links when %s fails for the second", async (method, code) => {
      const world = await newWorld();
      const links = [
        await linkSkill(world, "one", world.demo),
        await linkSkill(world, "two", world.other),
      ];
      const result = await world.apply(await world.plan("unlink-symlink", ...links), {
        fs: failing(method, code, 2),
      });
      expect(result.state).toBe("ROLLED_BACK");
      expect(result.errors.map((error) => error.code)).toEqual([code]);
      expect(await fs.readlink(links[0]!)).toBe(world.demo);
      expect(await fs.readlink(links[1]!)).toBe(world.other);
    });

    it("does not remove a link that was re-pointed after preflight", async () => {
      const world = await newWorld();
      const linkPath = await linkSkill(world, "demo", world.demo);
      const result = await world.apply(await world.plan("unlink-symlink", linkPath), {
        hooks: {
          afterState: async (state) => {
            if (state === "APPLYING") {
              await fs.unlink(linkPath);
              await fs.symlink(world.other, linkPath);
            }
          },
        },
      });
      expect(result.errors[0]?.code).toBe("target-changed");
      expect(await fs.readlink(linkPath)).toBe(world.other);
    });

    it("undoes the first restore when the second fails", async () => {
      const world = await newWorld();
      const linkPath = await linkSkill(world, "demo", world.demo);
      const plan = await world.plan("archive", world.other, linkPath);
      const archived = await world.apply(plan);
      const restorePlan = await world.planRestore(archived.operationId);
      const result = await world.apply(restorePlan, { fs: failing("symlink", "ENOSPC") });
      expect(result.state).toBe("ROLLED_BACK");
      expect(await exists(world.other)).toBe(false);
      expect(await exists(backupOf(plan, 0))).toBe(true);
      expect(await exists(backupOf(plan, 1))).toBe(true);
      const origin = await world.journal.load(archived.operationId);
      expect(origin?.backupMappings.map((mapping) => mapping.restoredAt)).toEqual([null, null]);
      // The backups are still good for another attempt.
      const retried = await world.apply(await world.planRestore(archived.operationId));
      expect(retried.state).toBe("COMMITTED");
    });
  });
});

describe("rollbackOperation", () => {
  it("brings a committed archive back", async () => {
    const world = await newWorld();
    const before = await digestOf(world.demo);
    const archived = await world.apply(await world.plan("archive", world.demo, world.other));
    const result = await world.service().rollback(archived.operationId);
    expect(result).toMatchObject({
      operationId: archived.operationId,
      state: "ROLLED_BACK",
      restoredPaths: [world.other, world.demo],
      errors: [],
    });
    expect(await digestOf(world.demo)).toBe(before);
    expect(await exists(world.other)).toBe(true);
    expect(result.journal.backupMappings.every((mapping) => mapping.restoredAt !== null)).toBe(
      true,
    );
    expect(await fs.readdir(world.archiveDir)).toEqual([]);
    await expect(world.service().rollback(archived.operationId)).rejects.toBeInstanceOf(
      JournalTransitionError,
    );
  });

  it("leaves a recreated target alone and still brings back the others", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo, world.other);
    const archived = await world.apply(plan);
    await addSkill(world.homeDir, ".agents/skills", "demo");
    await fs.writeFile(path.join(world.demo, "mine.txt"), "new work", "utf8");

    const result = await world.service().rollback(archived.operationId);
    expect(result.state).toBe("ROLLBACK_BLOCKED");
    expect(result.errors.map((error) => error.code)).toEqual(["source-occupied"]);
    expect(result.errors[0]?.message).toContain(backupOf(plan));
    expect(result.restoredPaths).toEqual([world.other]);
    expect((await fs.readdir(world.demo)).sort()).toEqual(["SKILL.md", "mine.txt"]);
    expect(await exists(path.join(backupOf(plan), "run.sh"))).toBe(true);
    expect(await exists(world.other)).toBe(true);
    expect((await world.journal.load(archived.operationId))?.error?.code).toBe("source-occupied");
  });

  it("does not mistake an empty directory at the original place for a free one", async () => {
    const world = await newWorld();
    const archived = await world.apply(await world.plan("archive", world.demo));
    await fs.mkdir(world.demo);
    const result = await world.service().rollback(archived.operationId);
    expect(result.state).toBe("ROLLBACK_BLOCKED");
    expect(await fs.readdir(world.demo)).toEqual([]);
  });

  it("blocks on a backup that was edited or removed", async () => {
    for (const [tamper, code] of [
      [(dir: string) => fs.writeFile(path.join(dir, "run.sh"), "echo two\n"), "backup-changed"],
      [(dir: string) => fs.rm(dir, { recursive: true }), "backup-missing"],
    ] as const) {
      const world = await newWorld();
      const plan = await world.plan("archive", world.demo);
      const archived = await world.apply(plan);
      await tamper(backupOf(plan));
      const result = await world.service().rollback(archived.operationId);
      expect(result.state).toBe("ROLLBACK_BLOCKED");
      expect(result.errors.map((error) => error.code)).toEqual([code]);
      expect(await exists(world.demo)).toBe(false);
    }
  });

  it("blocks when the original place is no longer approved", async () => {
    const world = await newWorld();
    const external = await addSkill(world.extraRoot, "", "external");
    const plan = await world.plan("archive", external);
    const archived = await world.apply(plan);
    world.approvedRoots.splice(0);
    const result = await world.service().rollback(archived.operationId);
    expect(result.errors.map((error) => error.code)).toEqual(["outside-boundary"]);
    expect(result.state).toBe("ROLLBACK_BLOCKED");
    expect(await exists(external)).toBe(false);
    expect(await exists(backupOf(plan))).toBe(true);
  });

  it.runIf(honorsModeBits)("blocks when the containing directory is read-only", async () => {
    const world = await newWorld();
    const archived = await world.apply(await world.plan("archive", world.demo));
    const parent = path.dirname(world.demo);
    await fs.chmod(parent, 0o555);
    try {
      const result = await world.service().rollback(archived.operationId);
      expect(result.state).toBe("ROLLBACK_BLOCKED");
      expect(result.errors.map((error) => error.code)).toEqual(["parent-not-writable"]);
    } finally {
      await fs.chmod(parent, 0o755);
    }
  });

  it("refuses to roll back across volumes", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const archived = await world.apply(plan);
    const service = world.service({ fs: failing("rename", "EXDEV") });
    const result = await service.rollback(archived.operationId);
    expect(result.state).toBe("ROLLBACK_BLOCKED");
    expect(result.errors.map((error) => error.code)).toEqual(["cross-volume-unsupported"]);
    expect(await exists(backupOf(plan))).toBe(true);
  });

  it("finishes a rollback that was interrupted before it was journaled", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const archived = await world.apply(plan);
    await fs.rename(backupOf(plan), world.demo);
    const result = await world.service().rollback(archived.operationId);
    expect(result.state).toBe("ROLLED_BACK");
    expect(result.journal.backupMappings[0]?.restoredAt).toEqual(expect.any(String));
  });

  it("undoes a restore so that it can be restored again", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const archived = await world.apply(plan);
    const restored = await world.apply(await world.planRestore(archived.operationId));
    const result = await world.service().rollback(restored.operationId);
    expect(result).toMatchObject({ state: "ROLLED_BACK", changedPaths: [world.demo] });
    expect(await exists(world.demo)).toBe(false);
    expect(await exists(backupOf(plan))).toBe(true);
    const again = await world.apply(await world.planRestore(archived.operationId));
    expect(again.state).toBe("COMMITTED");
    expect(await exists(world.demo)).toBe(true);
  });

  it("does not undo a restore whose original operation is closed", async () => {
    const world = await newWorld();
    const archived = await world.apply(await world.plan("archive", world.demo));
    const restored = await world.apply(await world.planRestore(archived.operationId));
    // Everything is restored already, so this only closes the record.
    expect((await world.service().rollback(archived.operationId)).state).toBe("ROLLED_BACK");
    const result = await world.service().rollback(restored.operationId);
    expect(result.state).toBe("ROLLBACK_BLOCKED");
    expect(result.errors.map((error) => error.code)).toEqual(["backup-not-journaled"]);
    expect(await exists(world.demo)).toBe(true);
  });

  it.runIf(isPosix)("brings a link back, but never over a new entry", async () => {
    const world = await newWorld();
    const linkPath = await linkSkill(world, "demo", world.demo);
    const first = await world.apply(await world.plan("unlink-symlink", linkPath));
    expect((await world.service().rollback(first.operationId)).state).toBe("ROLLED_BACK");
    expect(await fs.readlink(linkPath)).toBe(world.demo);

    const second = await world.apply(await world.plan("unlink-symlink", linkPath));
    await fs.symlink(world.other, linkPath);
    const blocked = await world.service().rollback(second.operationId);
    expect(blocked.state).toBe("ROLLBACK_BLOCKED");
    expect(await fs.readlink(linkPath)).toBe(world.other);
  });

  it("rejects an unknown operation", async () => {
    const world = await newWorld();
    await expect(world.service().rollback("op-unknown")).rejects.toMatchObject({
      code: "operation-not-found",
    });
  });
});

describe("recoverPendingOperations", () => {
  type CrashCase = [state: OperationState, nthItem: number, recovered: OperationState];

  /** Crashes one apply, recovers from the disk alone and returns both views. */
  async function crashAndRecover(world: World, plan: OperationPlan, hooks: OperationHooks) {
    await expect(world.apply(plan, { hooks })).rejects.toBeInstanceOf(Crash);
    const [crashed] = await world.journal.list();
    const report = await world.service().recover();
    const [action] = report.actions;
    const record = await world.journal.load(crashed!.operationId);
    expect(report.actions).toHaveLength(1);
    expect(report.suspended).toBe(false);
    expect(action).toMatchObject({ operationId: crashed!.operationId, fromState: crashed!.state });
    expect(record?.state).toBe(action?.toState);
    return { action: action!, record: record!, report };
  }

  it.each<CrashCase>([
    ["CONFIRMED", 0, "ROLLED_BACK"],
    ["JOURNAL_PREPARED", 0, "ROLLED_BACK"],
    ["BACKUP_READY", 0, "ROLLED_BACK"],
    ["APPLYING", 0, "ROLLED_BACK"],
    ["APPLYING", 1, "COMMITTED"],
    ["VERIFIED", 0, "COMMITTED"],
  ])("resolves an archive that crashed at %s (item %i) as %s", async (state, nth, expected) => {
    const world = await newWorld();
    const before = await digestOf(world.demo);
    const plan = await world.plan("archive", world.demo);
    const { action, report } = await crashAndRecover(world, plan, crashAt(state, nth));

    expect(action.toState).toBe(expected);
    expect(report.pendingOperations).toEqual([]);
    if (expected === "ROLLED_BACK") {
      expect(action.note).toBe("no filesystem mutation had occurred");
    }
    const isApplied = expected === "COMMITTED";
    expect(await exists(world.demo)).toBe(!isApplied);
    expect(await digestOf(isApplied ? backupOf(plan) : world.demo)).toBe(before);
    expect((await world.service().recover()).actions).toEqual([]);
    if (isApplied) {
      expect((await world.service().rollback(action.operationId)).state).toBe("ROLLED_BACK");
      expect(await digestOf(world.demo)).toBe(before);
    }
  });

  it.runIf(isPosix).each<CrashCase>([
    ["JOURNAL_PREPARED", 0, "ROLLED_BACK"],
    ["JOURNAL_PREPARED", 1, "RECOVERY_REQUIRED"],
    ["BACKUP_READY", 0, "RECOVERY_REQUIRED"],
    ["APPLYING", 0, "RECOVERY_REQUIRED"],
    ["APPLYING", 1, "COMMITTED"],
    ["VERIFIED", 0, "COMMITTED"],
  ])("resolves an unlink that crashed at %s (item %i) as %s", async (state, nth, expected) => {
    const world = await newWorld();
    const linkPath = await linkSkill(world, "demo", world.demo);
    const plan = await world.plan("unlink-symlink", linkPath);
    const { action, report } = await crashAndRecover(world, plan, crashAt(state, nth));

    expect(action.toState).toBe(expected);
    expect(await exists(linkPath)).toBe(expected !== "COMMITTED");
    if (expected === "RECOVERY_REQUIRED") {
      // The copy exists beside the link, which recovery does not second-guess.
      expect(action.note).toContain("is present and unchanged, while its backup");
      expect(report.pendingOperations).toHaveLength(1);
      expect((await world.service().rollback(action.operationId)).state).toBe("ROLLED_BACK");
      expect(await fs.readlink(linkPath)).toBe(world.demo);
    }
    expect(await exists(path.join(world.demo, "SKILL.md"))).toBe(true);
  });

  describe.each(isPosix ? ["directory", "link"] : ["directory"])("of a %s restore", (type) => {
    it.each<CrashCase>([
      ["JOURNAL_PREPARED", 0, "ROLLED_BACK"],
      ["BACKUP_READY", 0, "ROLLED_BACK"],
      ["APPLYING", 0, "ROLLED_BACK"],
      ["APPLYING", 1, "COMMITTED"],
      ["VERIFIED", 0, "COMMITTED"],
    ])("resolves a crash at %s (item %i) as %s", async (state, nth, expected) => {
      const world = await newWorld();
      const target =
        type === "link" ? await linkSkill(world, "demo", world.demo) : path.join(world.demo);
      const archived = await world.apply(await world.plan("archive", target));
      const plan = await world.planRestore(archived.operationId);
      const { action } = await crashAndRecover(world, plan, crashAt(state, nth));

      expect(action.toState).toBe(expected);
      const isApplied = expected === "COMMITTED";
      expect(await exists(target)).toBe(isApplied);
      const origin = await world.journal.load(archived.operationId);
      expect(origin?.backupMappings[0]?.restoredAt !== null).toBe(isApplied);
      if (!isApplied) {
        const retried = await world.apply(await world.planRestore(archived.operationId));
        expect(retried.state).toBe("COMMITTED");
      }
    });
  });

  it("leaves a half-applied operation to the user, who can roll it back", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo, world.other);
    const { action, record } = await crashAndRecover(world, plan, crashAt("APPLYING", 1));
    expect(action.toState).toBe("RECOVERY_REQUIRED");
    expect(action.note).toContain(`${world.demo}: applied`);
    expect(action.note).toContain(`${world.other}: untouched`);
    expect(record.error?.code).toBe("recovery-required");
    // Recovery itself moved nothing.
    expect(await exists(world.demo)).toBe(false);
    expect(await exists(world.other)).toBe(true);

    const result = await world.service().rollback(action.operationId);
    expect(result).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [world.demo] });
    expect(await exists(world.demo)).toBe(true);
    expect(await exists(world.other)).toBe(true);
  });

  it("does not guess when source and backup disagree with the record", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    await expect(world.apply(plan, { hooks: crashAt("APPLYING", 1) })).rejects.toThrow(Crash);
    await fs.writeFile(path.join(backupOf(plan), "run.sh"), "echo two\n", "utf8");
    await addSkill(world.homeDir, ".agents/skills", "demo");
    const [action] = (await world.service().recover()).actions;
    expect(action?.toState).toBe("RECOVERY_REQUIRED");
    expect(action?.note).toContain("its content differs");
    expect(await fs.readFile(path.join(backupOf(plan), "run.sh"), "utf8")).toBe("echo two\n");
    expect(await exists(path.join(world.demo, "SKILL.md"))).toBe(true);
  });

  it("keeps the evidence a later rollback needs after committing", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const { action } = await crashAndRecover(world, plan, crashAt("APPLYING", 1));
    expect(action.toState).toBe("COMMITTED");
    // With the backup gone, a new entry must not pass for one that never moved.
    await fs.rm(backupOf(plan), { recursive: true });
    await fs.mkdir(world.demo);
    const result = await world.service().rollback(action.operationId);
    expect(result.state).toBe("ROLLBACK_BLOCKED");
  });

  it("closes an operation whose automatic undo was cut short", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const { action } = await crashAndRecover(world, plan, {
      afterState: async (state) => {
        if (state === "BACKUP_READY") {
          await fs.writeFile(path.join(world.demo, "run.sh"), "echo two\n", "utf8");
        }
        if (state === "FAILED") {
          await fs.writeFile(path.join(world.demo, "run.sh"), "echo one\n", "utf8");
          throw new Crash("crashed at FAILED");
        }
      },
    });
    expect(action).toMatchObject({ fromState: "FAILED", toState: "ROLLED_BACK" });
  });

  it("suspends every mutation on a corrupted record and never touches the file", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.demo);
    const archived = await world.apply(await world.plan("archive", world.other));
    const corrupt = path.join(world.recordsDir, "op-bad.json");
    await fs.writeFile(corrupt, "{ torn", "utf8");

    const service = world.service();
    await expect(world.apply(plan)).rejects.toBeInstanceOf(JournalSuspendedError);
    await expect(service.rollback(archived.operationId)).rejects.toBeInstanceOf(
      JournalSuspendedError,
    );
    expect(await service.recover()).toMatchObject({
      suspended: true,
      corruptedFiles: ["op-bad.json"],
      actions: [],
    });
    expect(await fs.readFile(corrupt, "utf8")).toBe("{ torn");
    expect(await exists(world.demo)).toBe(true);
    expect(await exists(world.other)).toBe(false);

    const movedTo = await service.quarantineCorrupt("op-bad.json");
    expect(await fs.readFile(movedTo, "utf8")).toBe("{ torn");
    expect((await world.apply(plan)).state).toBe("COMMITTED");
  });
});

describe("OperationService", () => {
  it("applies a stored plan by id and an exported one from JSON", async () => {
    const world = await newWorld();
    const service = world.service();
    const { instances } = await world.scan();
    const target = instances.find((entry) => entry.lexicalPath === world.demo)!;
    const stored = await service.plan({ kind: "archive", selectedInstanceIds: [target.id] });
    expect(service.getPlan(stored.planId)).toEqual(stored);
    const byId = await service.apply({
      planId: stored.planId,
      expectedPlanDigest: stored.planDigest,
      confirm: true,
    });
    expect(byId.state).toBe("COMMITTED");

    const exported = await world.plan("archive", world.other);
    const fromFile = await service.apply({
      plan: JSON.parse(exportPlanJson(exported)),
      expectedPlanDigest: exported.planDigest,
      confirm: true,
    });
    expect(fromFile.state).toBe("COMMITTED");
  });

  it("rejects an unknown plan id and anything that is not a plan", async () => {
    const service = (await newWorld()).service();
    const confirmation = { expectedPlanDigest: "0".repeat(64), confirm: true };
    expect(service.getPlan("plan-unknown")).toBeNull();
    await expect(service.apply({ planId: "plan-unknown", ...confirmation })).rejects.toMatchObject({
      code: "plan-not-found",
    });
    for (const plan of [null, {}, { schemaVersion: 1, items: "all" }]) {
      await expect(service.apply({ plan, ...confirmation })).rejects.toMatchObject({
        code: "invalid-plan",
      });
    }
  });

  it("keeps a bounded number of plans", async () => {
    const service = (await newWorld()).service();
    const planIds: string[] = [];
    for (let index = 0; index <= MAX_STORED_PLANS; index += 1) {
      planIds.push((await service.plan({ kind: "archive", selectedInstanceIds: ["x"] })).planId);
    }
    expect(service.getPlan(planIds[0]!)).toBeNull();
    expect(service.getPlan(planIds[1]!)).not.toBeNull();
    expect(service.getPlan(planIds.at(-1)!)).not.toBeNull();
  });

  it("refuses to apply a plan that was made for reading only", async () => {
    const world = await newWorld();
    const plan = resign(await world.plan("archive", world.demo), { dryRunOnly: true });
    const result = await world.apply(plan);
    expect(result.errors.map((error) => error.code)).toEqual(["dry-run-only"]);
    expect(await exists(world.demo)).toBe(true);
  });
});
