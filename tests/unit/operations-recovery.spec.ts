import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  JournalSuspendedError,
  nodeOperationFs,
  OperationJournal,
  OperationService,
  type OperationFs,
  type OperationHooks,
  type OperationServiceDeps,
} from "../../src/core/operations/index.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import type {
  OperationExecutionResult,
  OperationKind,
  OperationPlan,
  OperationState,
} from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

/**
 * Fault injection and crash recovery for the operation executor (Astra §4.3).
 * Files are compared entry by entry around every fault: whatever goes wrong,
 * nothing may be lost, overwritten or left half done without a record of it.
 */

const isPosix = process.platform !== "win32";

/**
 * Every test has a home of its own and mostly waits for the disk, so they run
 * side by side. Only the tests that mock the shared `fs` module must not.
 */
const PARALLEL = { concurrent: true, timeout: 20_000 };

const homes: TmpHome[] = [];

// Not after each test: others may still be running on their homes.
afterAll(async () => {
  await Promise.all(homes.map((home) => home.cleanup()));
});

/** Relative path of every entry below a directory with its content or link target. */
type Contents = Record<string, string>;

async function contentsOf(dir: string): Promise<Contents> {
  const contents: Contents = {};
  const visit = async (current: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      const key = path.relative(dir, entryPath);
      if (entry.isSymbolicLink()) {
        contents[key] = `-> ${await fs.readlink(entryPath)}`;
      } else if (entry.isDirectory()) {
        contents[key] = "<dir>";
        await visit(entryPath);
      } else {
        contents[key] = await fs.readFile(entryPath, "utf8");
      }
    }
  };
  await visit(dir);
  return contents;
}

function withoutFolders(contents: Contents): Contents {
  return Object.fromEntries(Object.entries(contents).filter(([, content]) => content !== "<dir>"));
}

/** Everything the user could lose: the skill folders and the archive. */
interface Disk {
  agents: Contents;
  claude: Contents;
  archive: Contents;
}

interface World {
  context: AppContext;
  recordsDir: string;
  /** Three real skills in `<home>/.agents/skills`. */
  skills: [string, string, string];
  /** Creates a link in `<home>/.claude/skills`. */
  link: (name: string, target: string) => Promise<string>;
  journal: OperationJournal;
  service: (over?: Partial<OperationServiceDeps>) => OperationService;
  /** Scans, then plans for the instances at these paths. */
  plan: (kind: OperationKind, ...lexicalPaths: string[]) => Promise<OperationPlan>;
  planRestore: (operationId: string) => Promise<OperationPlan>;
  apply: (
    plan: OperationPlan,
    over?: Partial<OperationServiceDeps>,
  ) => Promise<OperationExecutionResult>;
  disk: () => Promise<Disk>;
}

async function newWorld(): Promise<World> {
  const home = await makeTmpHome("agent-skill-hub-recovery-");
  homes.push(home);
  const { homeDir } = home;
  const context = createAppContext({ homeDir });
  const skills: World["skills"] = [
    await addSkill(homeDir, ".agents/skills", "one"),
    await addSkill(homeDir, ".agents/skills", "three"),
    await addSkill(homeDir, ".agents/skills", "two"),
  ];
  for (const skillDir of skills) {
    await fs.writeFile(path.join(skillDir, "run.sh"), "echo one\n", "utf8");
  }
  const agentsRoot = path.dirname(skills[0]);
  const claudeRoot = await makeDir(homeDir, ".claude/skills");
  const permissions = new PermissionPolicyStore(context.permissionsFile);
  await permissions.save({
    schemaVersion: 1,
    policyVersion: 1,
    grants: [agentsRoot, claudeRoot].map((rootPath) => ({
      id: rootPath,
      rootPath,
      realPath: rootPath,
      permissions: ["unlink-owned", "archive-owned", "restore-owned"],
      grantedAt: "2026-12-30T00:00:00.000Z",
    })),
  });

  let snapshot: ScanSnapshot | null = null;
  const scan = async (): Promise<ScanSnapshot> => {
    snapshot = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: [],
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
      approvedRoots: { list: () => [] },
      getSnapshot: () => snapshot,
      ...over,
    });
  const unblocked = (plan: OperationPlan): OperationPlan => {
    expect(plan.blockers).toEqual([]);
    return plan;
  };
  return {
    context,
    recordsDir: path.join(context.journalDir, "records"),
    skills,
    link: async (name, target) => {
      const linkPath = path.join(claudeRoot, name);
      await fs.symlink(target, linkPath);
      return linkPath;
    },
    journal,
    service,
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
    disk: async () => ({
      agents: await contentsOf(agentsRoot),
      claude: await contentsOf(claudeRoot),
      archive: await contentsOf(context.archiveDir),
    }),
  };
}

function errorCodes(result: OperationExecutionResult): string[] {
  return result.errors.map((error) => error.code);
}

function backupOf(plan: OperationPlan, index = 0): string {
  return plan.items[index]!.backupPath!;
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

type Mutation = "mkdir" | "rename" | "symlink" | "unlink" | "rmdir";

/**
 * The real filesystem, except that the nth call of one method fails instead.
 * Changes that went through are logged as `method path`.
 */
function faultyFs(fault?: { method: Mutation; code: string; nth: number }): {
  fs: OperationFs;
  log: string[];
} {
  const log: string[] = [];
  let calls = 0;
  const wrap =
    <Args extends unknown[], Result>(
      method: Mutation,
      run: (...args: Args) => Promise<Result>,
    ): ((...args: Args) => Promise<Result>) =>
    async (...args) => {
      if (method === fault?.method) {
        calls += 1;
        if (calls === fault.nth) {
          throw errnoError(fault.code);
        }
      }
      const result = await run(...args);
      log.push(`${method} ${String(args[0])}`);
      return result;
    };
  return {
    log,
    fs: {
      ...nodeOperationFs,
      mkdir: wrap("mkdir", nodeOperationFs.mkdir),
      rename: wrap("rename", nodeOperationFs.rename),
      symlink: wrap("symlink", nodeOperationFs.symlink),
      unlink: wrap("unlink", nodeOperationFs.unlink),
      rmdir: wrap("rmdir", nodeOperationFs.rmdir),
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

/** Archives and returns the plan of the way back. */
async function archiveThenPlanRestore(world: World, ...targets: string[]) {
  const archivePlan = await world.plan("archive", ...targets);
  const archived = await world.apply(archivePlan);
  expect(archived.state).toBe("COMMITTED");
  return {
    archivePlan,
    archivedId: archived.operationId,
    restorePlan: await world.planRestore(archived.operationId),
  };
}

/** The operation was undone completely and is closed in the journal. */
async function expectCleanRefusal(
  world: World,
  result: OperationExecutionResult,
  code: string,
  before: Disk,
): Promise<void> {
  expect(errorCodes(result)).toEqual([code]);
  expect(result).toMatchObject({ state: "ROLLED_BACK", changedPaths: [] });
  expect(await world.disk()).toEqual(before);
  const record = await world.journal.load(result.operationId);
  expect(record).toMatchObject({ state: "ROLLED_BACK", error: { code } });
  expect(record?.history.slice(-2).map((entry) => entry.state)).toEqual(["FAILED", "ROLLED_BACK"]);
  expect(await world.journal.inspectHealth()).toEqual({
    suspended: false,
    corruptedFiles: [],
    pendingOperations: [],
  });
}

describe("1 and 2: moves across volumes (EXDEV)", PARALLEL, () => {
  it.each([
    ["the only item", 1, 1],
    ["the second of two items", 2, 2],
    ["the last of three items", 3, 3],
  ])("refuses to archive when %s would leave its volume", async (_label, count, nth) => {
    const world = await newWorld();
    const plan = await world.plan("archive", ...world.skills.slice(0, count));
    const before = await world.disk();
    const { fs: faulty, log } = faultyFs({ method: "rename", code: "EXDEV", nth });
    const result = await world.apply(plan, { fs: faulty });

    await expectCleanRefusal(world, result, "cross-volume-unsupported", before);
    expect(result.restoredPaths.sort()).toEqual(world.skills.slice(0, nth - 1).sort());
    // Moved there and back, and nothing was copied as a substitute for moving.
    expect(log.filter((entry) => entry.startsWith("rename"))).toHaveLength(2 * (nth - 1));
    // The refusal is about the volume, not the plan: it works once that is solved.
    expect((await world.apply(plan)).state).toBe("COMMITTED");
  });

  it.each([1, 2])("keeps the backups when item %i cannot be restored", async (nth) => {
    const world = await newWorld();
    const { archivedId, restorePlan } = await archiveThenPlanRestore(
      world,
      world.skills[0],
      world.skills[1],
    );
    const before = await world.disk();
    const { fs: faulty } = faultyFs({ method: "rename", code: "EXDEV", nth });
    const result = await world.apply(restorePlan, { fs: faulty });

    await expectCleanRefusal(world, result, "cross-volume-unsupported", before);
    expect(result.errors[0]?.message).toContain("another volume");
    const origin = await world.journal.load(archivedId);
    expect(origin?.state).toBe("COMMITTED");
    expect(origin?.backupMappings.map((mapping) => mapping.restoredAt)).toEqual([null, null]);
    expect((await world.apply(await world.planRestore(archivedId))).state).toBe("COMMITTED");
  });
});

describe("3: disk full and permission denied halfway", PARALLEL, () => {
  const codes = ["ENOSPC", "EACCES"];
  const archiveFaults = codes.flatMap((code) =>
    (["mkdir", "rename"] as const).flatMap((method) =>
      [2, 3].map((nth) => [code, method, nth] as const),
    ),
  );

  it.each(archiveFaults)(
    "undoes a three-item archive on %s in %s #%i",
    async (code, method, nth) => {
      const world = await newWorld();
      const plan = await world.plan("archive", ...world.skills);
      const before = await world.disk();
      const { fs: faulty } = faultyFs({ method, code, nth });
      const result = await world.apply(plan, { fs: faulty });
      await expectCleanRefusal(world, result, code, before);
      expect(result.restoredPaths).toHaveLength(method === "rename" ? nth - 1 : 0);
    },
  );

  const unlinkFaults = codes.flatMap((code) =>
    (["symlink", "unlink"] as const).flatMap((method) =>
      [2, 3].map((nth) => [code, method, nth] as const),
    ),
  );

  it.skipIf(!isPosix).each(unlinkFaults)(
    "undoes a three-item unlink on %s in %s #%i",
    async (code, method, nth) => {
      const world = await newWorld();
      const links = await Promise.all(
        world.skills.map((skillDir) => world.link(path.basename(skillDir), skillDir)),
      );
      const plan = await world.plan("unlink-symlink", ...links);
      const { agents, claude } = await world.disk();
      const { fs: faulty } = faultyFs({ method, code, nth });
      const result = await world.apply(plan, { fs: faulty });

      // The copies of the links made as backups stay in the archive, by design.
      const { archive } = await world.disk();
      await expectCleanRefusal(world, result, code, { agents, claude, archive });
      expect(result.restoredPaths).toHaveLength(method === "unlink" ? nth - 1 : 0);
      expect((await world.apply(await world.plan("unlink-symlink", ...links))).state).toBe(
        "COMMITTED",
      );
    },
  );
});

describe("4: a crash at every journal transition", PARALLEL, () => {
  type Point = [state: OperationState, nthItem: number];
  /** The state itself, and for some the moment one item's change is on disk. */
  const POINTS: Point[] = [
    ["JOURNAL_PREPARED", 0],
    ["JOURNAL_PREPARED", 1],
    ["BACKUP_READY", 0],
    ["APPLYING", 0],
    ["APPLYING", 1],
    ["VERIFIED", 0],
  ];
  const [undone, manual, done] = ["ROLLED_BACK", "RECOVERY_REQUIRED", "COMMITTED"] as const;

  interface Scenario {
    /** Plans the operation under test, after whatever it needs first. */
    prepare: (world: World) => Promise<OperationPlan>;
    /** What recovery has to conclude at each of `POINTS`. */
    expected: OperationState[];
    posixOnly?: boolean;
  }

  const scenarios: Record<string, Scenario> = {
    archive: {
      prepare: (world) => world.plan("archive", world.skills[0]),
      expected: [undone, undone, undone, undone, done, done],
    },
    // The backup of a link is a copy, so from then on both exist side by side
    // until the link is removed. Recovery leaves that to the user.
    "unlink-symlink": {
      prepare: async (world) =>
        world.plan("unlink-symlink", await world.link("one", world.skills[0])),
      expected: [undone, manual, manual, manual, done, done],
      posixOnly: true,
    },
    "remove-broken-symlink": {
      prepare: async (world) =>
        world.plan("remove-broken-symlink", await world.link("broken", "./gone")),
      expected: [undone, manual, manual, manual, done, done],
      posixOnly: true,
    },
    "restore of a directory": {
      prepare: async (world) => (await archiveThenPlanRestore(world, world.skills[0])).restorePlan,
      expected: [undone, undone, undone, undone, done, done],
    },
    "restore of a link": {
      prepare: async (world) => {
        const linkPath = await world.link("one", world.skills[0]);
        return (await archiveThenPlanRestore(world, linkPath)).restorePlan;
      },
      expected: [undone, undone, undone, undone, done, done],
      posixOnly: true,
    },
  };

  const matrix = Object.entries(scenarios)
    .filter(([, { posixOnly }]) => isPosix || posixOnly !== true)
    .flatMap(([name, { expected }]) =>
      POINTS.map(([state, nthItem], index) => [name, state, nthItem, expected[index]!] as const),
    );

  it.each(matrix)("%s, %s (item %i) ends as %s", async (name, state, nthItem, expected) => {
    const world = await newWorld();
    const plan = await scenarios[name]!.prepare(world);
    const before = await world.disk();
    await expect(world.apply(plan, { hooks: crashAt(state, nthItem) })).rejects.toBeInstanceOf(
      Crash,
    );
    const [crashed] = await world.journal.list();
    expect(crashed).toMatchObject({ planId: plan.planId, state });

    const interrupted = await world.disk();
    const report = await world.service().recover();
    expect(report.suspended).toBe(false);
    expect(report.actions).toEqual([
      expect.objectContaining({
        operationId: crashed!.operationId,
        fromState: state,
        toState: expected,
      }),
    ]);
    expect((await world.journal.load(crashed!.operationId))?.state).toBe(expected);
    expect(report.pendingOperations).toHaveLength(expected === manual ? 1 : 0);
    // Recovery decides from what is on disk but never changes any of it.
    expect(await world.disk()).toEqual(interrupted);
    if (expected === undone) {
      // Folders prepared in the archive may stay behind, but nothing inside them.
      expect(withoutFolders(interrupted.archive)).toEqual(withoutFolders(before.archive));
      expect({ ...interrupted, archive: null }).toEqual({ ...before, archive: null });
    }

    // Asking again changes nothing, neither the verdict nor the files.
    const again = await world.service().recover();
    expect(again.actions.map((action) => action.toState)).toEqual(
      expected === manual ? [manual] : [],
    );

    // Whatever recovery concluded, the state before the operation is reachable.
    if (expected !== undone) {
      const rolledBack = await world.service().rollback(crashed!.operationId);
      expect(rolledBack).toMatchObject({ state: "ROLLED_BACK", errors: [] });
      const { agents, claude, archive } = await world.disk();
      expect({ agents, claude }).toEqual({ agents: before.agents, claude: before.claude });
      expect(archive).toMatchObject(before.archive);
    }
  });

  it.each([
    ["archive", false],
    ["restore", true],
  ])("hands a half-applied two-item %s to the user", async (_label, isRestore) => {
    const world = await newWorld();
    const targets = [world.skills[0], world.skills[1]] as const;
    const plan = isRestore
      ? (await archiveThenPlanRestore(world, ...targets)).restorePlan
      : await world.plan("archive", ...targets);
    const before = await world.disk();
    await expect(world.apply(plan, { hooks: crashAt("APPLYING", 1) })).rejects.toBeInstanceOf(
      Crash,
    );
    const interrupted = await world.disk();
    const [action] = (await world.service().recover()).actions;
    expect(action?.toState).toBe("RECOVERY_REQUIRED");
    expect(action?.note).toContain(`${targets[0]}: applied`);
    expect(action?.note).toContain(`${targets[1]}: untouched`);
    expect(await world.disk()).toEqual(interrupted);

    const result = await world.service().rollback(action!.operationId);
    expect(result).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [targets[0]] });
    expect(await world.disk()).toEqual(before);
  });

  it.skipIf(!isPosix)(
    "recovers after the process itself was killed",
    async () => {
      // A thrown error still releases the lock on its way out; SIGKILL does not.
      const world = await newWorld();
      const plan = await world.plan("archive", world.skills[0], world.skills[1]);
      const before = await world.disk();
      const planFile = path.join(world.context.configDir, "plan.json");
      await fs.writeFile(planFile, JSON.stringify(plan), "utf8");
      const moduleUrl = (rel: string) =>
        JSON.stringify(pathToFileURL(path.resolve("src", rel)).href);
      const script = `
      import fs from "node:fs/promises";
      import { OperationJournal, OperationService } from ${moduleUrl("core/operations/index.ts")};
      import { PermissionPolicyStore } from ${moduleUrl("core/policy/permissions.ts")};
      import { createAppContext } from ${moduleUrl("core/storage/app-context.ts")};
      const [homeDir, planFile] = process.argv.slice(-2);
      const context = createAppContext({ homeDir });
      const plan = JSON.parse(await fs.readFile(planFile, "utf8"));
      await new OperationService({
        context,
        journal: new OperationJournal(context),
        permissions: new PermissionPolicyStore(context.permissionsFile),
        projects: { list: () => [] },
        approvedRoots: { list: () => [] },
        getSnapshot: () => null,
        hooks: {
          afterState: (state, itemId) => {
            if (state === "APPLYING" && itemId !== undefined) {
              process.kill(process.pid, "SIGKILL");
            }
          },
        },
      }).apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true });`;
      const child = spawn(
        process.execPath,
        [
          ...["--import", "tsx", "--input-type=module", "-e", script, "--"],
          ...[world.context.homeDir, planFile],
        ],
        { stdio: "inherit" },
      );
      expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);
      expect(await fs.readdir(world.context.locksDir)).toEqual(["operations.lock"]);

      const service = world.service({ lock: { timeoutMs: 5_000, staleMs: 0 } });
      const [action] = (await service.recover()).actions;
      expect(action).toMatchObject({ fromState: "APPLYING", toState: "RECOVERY_REQUIRED" });
      expect((await service.rollback(action!.operationId)).state).toBe("ROLLED_BACK");
      expect(await world.disk()).toEqual(before);
      expect(await fs.readdir(world.context.locksDir)).toEqual([]);
    },
    30_000,
  );
});

describe("5: source and backup both exist and differ", PARALLEL, () => {
  const edited = "echo two\n";

  it.each([
    ["the source was recreated differently", true, false],
    ["the backup was changed", false, true],
    ["both were changed", true, true],
  ])("leaves both alone when %s", async (_label, changeSource, changeBackup) => {
    const world = await newWorld();
    const [source] = world.skills;
    const plan = await world.plan("archive", source);
    await expect(world.apply(plan, { hooks: crashAt("APPLYING", 1) })).rejects.toBeInstanceOf(
      Crash,
    );
    const backup = backupOf(plan);
    await fs.cp(backup, source, { recursive: true });
    if (changeSource) {
      await fs.writeFile(path.join(source, "run.sh"), edited, "utf8");
    }
    if (changeBackup) {
      await fs.writeFile(path.join(backup, "run.sh"), edited, "utf8");
    }

    const ambiguous = await world.disk();
    const { log, fs: watched } = faultyFs();
    const report = await world.service({ fs: watched }).recover();
    const [action] = report.actions;
    expect(action).toMatchObject({ fromState: "APPLYING", toState: "RECOVERY_REQUIRED" });
    expect(action?.note).toContain("its content differs");
    expect(report.pendingOperations.map((entry) => entry.state)).toEqual(["RECOVERY_REQUIRED"]);
    expect(await world.disk()).toEqual(ambiguous);
    expect(log).toEqual([]);

    // Not even an explicit rollback picks one of them over the other.
    await world.service().rollback(action!.operationId);
    expect(await world.disk()).toEqual(ambiguous);
  });
});

describe("6: corrupted journal records", PARALLEL, () => {
  const damages: Record<string, (raw: string) => string> = {
    "truncated JSON": (raw) => raw.slice(0, Math.floor(raw.length / 2)),
    "an empty file": () => "",
    "a wrong schemaVersion": (raw) => raw.replace('"schemaVersion": 1', '"schemaVersion": 2'),
    "an unknown state": (raw) => raw.replaceAll('"COMMITTED"', '"TELEPORTED"'),
  };

  it.each(Object.keys(damages))("suspend every operation (%s)", async (damage) => {
    const world = await newWorld();
    const [first, second, third] = world.skills;
    const pending = await world.plan("archive", second);
    const healthy = await world.apply(await world.plan("archive", third));
    const broken = await world.apply(await world.plan("archive", first));
    const fileName = `${broken.operationId}.json`;
    const filePath = path.join(world.recordsDir, fileName);
    const raw = await fs.readFile(filePath, "utf8");
    const damaged = damages[damage]!(raw);
    expect(damaged).not.toBe(raw);
    await fs.writeFile(filePath, damaged, "utf8");
    const before = await world.disk();

    const service = world.service();
    const refusals = [
      () => world.apply(pending),
      () => service.rollback(broken.operationId),
      // The damage may concern any operation, so the healthy ones wait too.
      () => service.rollback(healthy.operationId),
    ];
    for (const refused of refusals) {
      const error: unknown = await refused().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(JournalSuspendedError);
      expect(error).toMatchObject({ code: "journal-suspended", corruptedFiles: [fileName] });
    }
    // Recovery refuses too, but by contract reports the suspension instead of
    // rejecting: its result is what tells the user which file to resolve.
    expect(await service.recover()).toEqual({
      suspended: true,
      corruptedFiles: [fileName],
      pendingOperations: [],
      actions: [],
    });
    expect(await fs.readFile(filePath, "utf8")).toBe(damaged);
    expect((await fs.readdir(world.recordsDir)).sort()).toEqual(
      [fileName, `${healthy.operationId}.json`].sort(),
    );
    expect(await world.disk()).toEqual(before);

    // Only the reported file can be moved aside, and it is kept as it was.
    await expect(
      world.journal.quarantineCorruptFile(`${healthy.operationId}.json`),
    ).rejects.toMatchObject({ code: "not-a-corrupt-file" });
    const movedTo = await world.journal.quarantineCorruptFile(fileName);
    expect(await fs.readFile(movedTo, "utf8")).toBe(damaged);
    expect((await service.rollback(healthy.operationId)).state).toBe("ROLLED_BACK");
    expect((await world.apply(pending)).state).toBe("COMMITTED");
  });

  it("stop a recovery from touching an operation that is pending", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skills[0]);
    await expect(world.apply(plan, { hooks: crashAt("APPLYING", 1) })).rejects.toBeInstanceOf(
      Crash,
    );
    const [crashed] = await world.journal.list();
    await fs.writeFile(path.join(world.recordsDir, "op-bad.json"), "{", "utf8");
    const report = await world.service().recover();
    expect(report).toMatchObject({ suspended: true, corruptedFiles: ["op-bad.json"], actions: [] });
    expect(await world.journal.load(crashed!.operationId)).toEqual(crashed);

    await world.service().quarantineCorrupt("op-bad.json");
    expect((await world.service().recover()).actions).toMatchObject([{ toState: "COMMITTED" }]);
  });
});

describe("7: a tampered backup", PARALLEL, () => {
  it.each(["rollback", "restore"])("is not put back by a %s", async (way) => {
    const world = await newWorld();
    const [source] = world.skills;
    const { archivePlan, archivedId, restorePlan } = await archiveThenPlanRestore(world, source);
    const script = path.join(backupOf(archivePlan), "run.sh");
    const { size, atime, mtime, mtimeMs } = await fs.stat(script);
    // utimes may round, so the timestamp is pinned before and after the edit.
    await fs.utimes(script, atime, mtime);
    const pinned = await fs.stat(script);
    await fs.writeFile(script, "echo two\n", "utf8");
    await fs.utimes(script, atime, mtime);
    const tampered = await fs.stat(script);
    expect(tampered.size).toBe(size);
    expect(tampered.mtimeMs).toBe(pinned.mtimeMs);
    expect(Math.abs(tampered.mtimeMs - mtimeMs)).toBeLessThan(1);

    const before = await world.disk();
    if (way === "rollback") {
      const result = await world.service().rollback(archivedId);
      expect(result).toMatchObject({ state: "ROLLBACK_BLOCKED", restoredPaths: [] });
      expect(errorCodes(result)).toEqual(["backup-changed"]);
      expect((await world.journal.load(archivedId))?.state).toBe("ROLLBACK_BLOCKED");
    } else {
      const result = await world.apply(restorePlan);
      expect(result.state).toBe("FAILED");
      expect(errorCodes(result)).toEqual(["content-changed"]);
    }
    expect(await world.disk()).toEqual(before);
  });
});

describe("8: the journal itself cannot be written", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The disk is full for the nth journal write; later writes work again. */
  function failJournalWrite(world: World, nth: number, onFailure: () => void): void {
    const rename = fs.rename;
    let writes = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.dirname(String(to)) === world.recordsDir) {
        writes += 1;
        if (writes === nth) {
          onFailure();
          throw errnoError("ENOSPC");
        }
      }
      await rename(from, to);
    });
  }

  type WriteCase = [
    write: string,
    nth: number,
    moved: number,
    journaled: OperationState | null,
    recovered: OperationState | null,
  ];

  it.each<WriteCase>([
    ["create", 1, 0, null, null],
    ["JOURNAL_PREPARED", 2, 0, "CONFIRMED", "ROLLED_BACK"],
    ["BACKUP_READY", 3, 0, "JOURNAL_PREPARED", "ROLLED_BACK"],
    ["APPLYING", 4, 0, "BACKUP_READY", "ROLLED_BACK"],
    ["the first completed item", 5, 1, "APPLYING", "RECOVERY_REQUIRED"],
    ["the second completed item", 6, 2, "APPLYING", "COMMITTED"],
    ["VERIFIED", 7, 2, "APPLYING", "COMMITTED"],
    ["COMMITTED", 8, 2, "VERIFIED", "COMMITTED"],
  ])("stops an archive at once when %s fails", async (_write, nth, moved, journaled, recovered) => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skills[0], world.skills[1]);
    const before = await world.disk();
    const { fs: watched, log } = faultyFs();
    let logged: string[] = [];
    failJournalWrite(world, nth, () => {
      logged = [...log];
    });
    await expect(world.apply(plan, { fs: watched })).rejects.toMatchObject({ code: "ENOSPC" });

    // Not one more change after the failure, not even to undo earlier ones.
    expect(log).toEqual(logged);
    expect(log.filter((entry) => entry.startsWith("rename"))).toEqual(
      world.skills.slice(0, moved).map((skillDir) => `rename ${skillDir}`),
    );
    const [record] = await world.journal.list();
    expect(record?.state ?? null).toBe(journaled);
    // The failed write left the previous record in place and no temp file.
    expect(await fs.readdir(world.recordsDir)).toHaveLength(journaled === null ? 0 : 1);

    vi.restoreAllMocks();
    const { actions } = await world.service().recover();
    expect(actions.map((action) => action.toState)).toEqual(recovered === null ? [] : [recovered]);
    if (recovered === "RECOVERY_REQUIRED" || recovered === "COMMITTED") {
      const { state } = await world.service().rollback(record!.operationId);
      expect(state).toBe("ROLLED_BACK");
    }
    const after = await world.disk();
    expect({ agents: after.agents, claude: after.claude }).toEqual({
      agents: before.agents,
      claude: before.claude,
    });
  });

  it("does not undo anything when the failure of a step cannot be recorded", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skills[0], world.skills[1]);
    const before = await world.disk();
    const { fs: faulty, log } = faultyFs({ method: "rename", code: "EXDEV", nth: 2 });
    // Writes 1 to 5 as above; the 6th is the transition to FAILED.
    failJournalWrite(world, 6, () => undefined);
    await expect(world.apply(plan, { fs: faulty })).rejects.toMatchObject({ code: "ENOSPC" });
    expect(log.filter((entry) => entry.startsWith("rename"))).toEqual([
      `rename ${world.skills[0]}`,
    ]);

    vi.restoreAllMocks();
    const [action] = (await world.service().recover()).actions;
    expect(action).toMatchObject({ fromState: "APPLYING", toState: "RECOVERY_REQUIRED" });
    expect((await world.service().rollback(action!.operationId)).state).toBe("ROLLED_BACK");
    expect(await world.disk()).toEqual(before);
  });

  it("stops a rollback after the item it could not record, and can finish later", async () => {
    const world = await newWorld();
    const before = await world.disk();
    const plan = await world.plan("archive", world.skills[0], world.skills[1]);
    const { operationId } = await world.apply(plan);
    const { fs: watched, log } = faultyFs();
    failJournalWrite(world, 1, () => undefined);
    await expect(world.service({ fs: watched }).rollback(operationId)).rejects.toMatchObject({
      code: "ENOSPC",
    });
    // Items are undone last to first, so the first one is still archived.
    expect(log.filter((entry) => entry.startsWith("rename"))).toEqual([
      `rename ${backupOf(plan, 1)}`,
    ]);
    expect((await world.journal.load(operationId))?.state).toBe("COMMITTED");

    vi.restoreAllMocks();
    const result = await world.service().rollback(operationId);
    expect(result).toMatchObject({ state: "ROLLED_BACK", errors: [] });
    expect(await world.disk()).toEqual(before);
  });
});
