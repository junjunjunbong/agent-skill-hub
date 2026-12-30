import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  JournalCorruptError,
  JournalSuspendedError,
  JournalTransitionError,
  OperationJournal,
} from "../../src/core/operations/journal.js";
import { FileLockTimeoutError } from "../../src/core/storage/atomic.js";
import type {
  BackupMappingRecord,
  JournalRecord,
  OperationState,
} from "../../src/shared/contracts/operations.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";
const CREATED_AT = "2026-12-30T00:00:00.000Z";

const homes: TmpHome[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

interface Fixture {
  journal: OperationJournal;
  dirs: { journalDir: string; locksDir: string };
  recordsDir: string;
}

async function newJournal(): Promise<Fixture> {
  const home = await makeTmpHome();
  homes.push(home);
  const dirs = {
    journalDir: path.join(home.homeDir, "journal"),
    locksDir: path.join(home.homeDir, "locks"),
  };
  return {
    journal: new OperationJournal(dirs),
    dirs,
    recordsDir: path.join(dirs.journalDir, "records"),
  };
}

function mapping(over: Partial<BackupMappingRecord> = {}): BackupMappingRecord {
  return {
    itemId: "item-1",
    sourcePath: "/home/u/.claude/skills/demo",
    backupPath: "/home/u/.agent-skill-hub/archive/demo/scan/demo-1",
    restoredAt: null,
    linkType: "directory",
    symlinkTarget: null,
    treeDigest: "d".repeat(64),
    ...over,
  };
}

function record(operationId: string, over: Partial<JournalRecord> = {}): JournalRecord {
  const state = over.state ?? "PLANNED";
  const { sourcePath, backupPath } = mapping();
  return {
    schemaVersion: 1,
    operationId,
    planId: "plan-1",
    planDigest: "a".repeat(64),
    kind: "archive",
    state,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    items: [
      {
        itemId: "item-1",
        kind: "archive",
        target: {
          instanceId: "instance-1",
          lexicalPath: sourcePath,
          resolvedPath: sourcePath,
          linkType: "directory",
          symlinkTarget: null,
          treeDigest: "d".repeat(64),
          skillMdHash: "e".repeat(64),
          rootId: "root-1",
          ownership: "local-unmanaged",
          writeAuthority: "writable",
        },
        destinationPath: backupPath,
        backupPath,
        affectedInstanceIds: ["instance-1"],
        affectedPlatformIds: ["claude-code"],
        unknownExternalDependents: false,
        warnings: [],
      },
    ],
    completedSteps: [],
    backupMappings: [],
    error: null,
    history: [{ state, at: CREATED_AT }],
    ...over,
  };
}

/** Plants a file the way a crash, a bad disk or an editor would leave it. */
async function plant(recordsDir: string, fileName: string, body: string): Promise<string> {
  await fs.mkdir(recordsDir, { recursive: true });
  const filePath = path.join(recordsDir, fileName);
  await fs.writeFile(filePath, body, "utf8");
  return filePath;
}

describe("OperationJournal lifecycle", () => {
  it("persists every step from PLANNED to COMMITTED before returning", async () => {
    const { journal, dirs } = await newJournal();
    await journal.create(record("op-1"));
    const steps: OperationState[] = [
      "PREFLIGHTED",
      "CONFIRMED",
      "JOURNAL_PREPARED",
      "BACKUP_READY",
      "APPLYING",
      "VERIFIED",
      "COMMITTED",
    ];
    for (const state of steps) {
      const returned = await journal.transition("op-1", state, {
        note: `to ${state}`,
        completedStep: `step:${state}`,
        ...(state === "BACKUP_READY" ? { backupMapping: mapping() } : {}),
      });
      // A second instance only sees what reached the disk.
      expect(await new OperationJournal(dirs).load("op-1")).toEqual(returned);
    }

    const final = await journal.load("op-1");
    expect(final?.state).toBe("COMMITTED");
    expect(final?.history.map((entry) => entry.state)).toEqual(["PLANNED", ...steps]);
    expect(final?.history.at(-1)?.note).toBe("to COMMITTED");
    expect(final?.completedSteps).toEqual(steps.map((state) => `step:${state}`));
    expect(final?.backupMappings).toEqual([mapping()]);
    expect(final?.createdAt).toBe(CREATED_AT);
    expect(final?.updatedAt).toBe(final?.history.at(-1)?.at);
    expect((await journal.inspectHealth()).pendingOperations).toEqual([]);
  });

  it("allows undoing a committed operation once, and retrying a blocked rollback", async () => {
    const { journal } = await newJournal();
    await journal.create(record("op-1", { state: "COMMITTED" }));
    await journal.transition("op-1", "ROLLED_BACK");
    await expect(journal.transition("op-1", "APPLYING")).rejects.toBeInstanceOf(
      JournalTransitionError,
    );
    expect(ALLOWED_TRANSITIONS.ROLLED_BACK).toEqual([]);

    await journal.create(record("op-2", { state: "COMMITTED" }));
    await journal.transition("op-2", "ROLLBACK_BLOCKED");
    await expect(journal.transition("op-2", "COMMITTED")).rejects.toBeInstanceOf(
      JournalTransitionError,
    );
    await journal.transition("op-2", "ROLLBACK_BLOCKED");
    expect((await journal.transition("op-2", "ROLLED_BACK")).state).toBe("ROLLED_BACK");
    expect(ALLOWED_TRANSITIONS.ROLLBACK_BLOCKED).toEqual(["ROLLED_BACK", "ROLLBACK_BLOCKED"]);
  });

  it("refuses an illegal transition and leaves the record untouched", async () => {
    const { journal } = await newJournal();
    const created = await journal.create(record("op-1"));
    await expect(journal.transition("op-1", "APPLYING")).rejects.toMatchObject({
      name: "JournalTransitionError",
      operationId: "op-1",
      from: "PLANNED",
      to: "APPLYING",
    });
    expect(await journal.load("op-1")).toEqual(created);
  });

  it("records an error, keeps it across transitions and clears it on request", async () => {
    const { journal } = await newJournal();
    await journal.create(record("op-1", { state: "APPLYING" }));
    const error = { code: "EIO", message: "disk error" };
    await journal.transition("op-1", "FAILED", { error });
    expect((await journal.transition("op-1", "RECOVERY_REQUIRED")).error).toEqual(error);
    expect((await journal.transition("op-1", "ROLLED_BACK", { error: null })).error).toBeNull();
  });

  it("lets only one of two overlapping transitions win", async () => {
    const { journal } = await newJournal();
    await journal.create(record("op-1"));
    const outcomes = await Promise.allSettled([
      journal.transition("op-1", "PREFLIGHTED", { note: "first" }),
      journal.transition("op-1", "PREFLIGHTED", { note: "second" }),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
    expect((await journal.load("op-1"))?.history.map((entry) => entry.note)).toEqual([
      undefined,
      "first",
    ]);
  });

  it("lists records newest first and reports a missing journal as empty", async () => {
    const { journal } = await newJournal();
    expect(await journal.list()).toEqual([]);
    expect(await journal.load("op-1")).toBeNull();
    expect(await journal.inspectHealth()).toEqual({
      suspended: false,
      corruptedFiles: [],
      pendingOperations: [],
    });
    await journal.create(record("op-old", { createdAt: "2026-12-28T00:00:00.000Z" }));
    await journal.create(record("op-new", { createdAt: "2026-12-30T00:00:00.000Z" }));
    await journal.create(record("op-mid", { createdAt: "2026-12-29T00:00:00.000Z" }));
    expect((await journal.list()).map((entry) => entry.operationId)).toEqual([
      "op-new",
      "op-mid",
      "op-old",
    ]);
  });

  it.runIf(isPosix)("keeps records private to the owner", async () => {
    const { journal, recordsDir } = await newJournal();
    await journal.create(record("op-1"));
    await journal.transition("op-1", "PREFLIGHTED");
    const { mode } = await fs.stat(path.join(recordsDir, "op-1.json"));
    expect(mode & 0o777).toBe(0o600);
  });

  it("excludes a second holder of the operation lock", async () => {
    const { journal, dirs } = await newJournal();
    await journal.withOperationLock(async () => {
      expect(await fs.readdir(dirs.locksDir)).toEqual(["operations.lock"]);
      await expect(
        new OperationJournal(dirs).withOperationLock(async () => undefined, { timeoutMs: 20 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);
      // Journal writes work while the caller holds the lock.
      await journal.create(record("op-1"));
    });
    expect(await fs.readdir(dirs.locksDir)).toEqual([]);
  });
});

describe("OperationJournal input validation", () => {
  it("refuses a duplicate operation id without overwriting the record", async () => {
    const { journal } = await newJournal();
    const first = await journal.create(record("op-1"));
    await expect(journal.create(record("op-1", { planId: "plan-2" }))).rejects.toMatchObject({
      code: "duplicate-operation",
    });
    expect(await journal.load("op-1")).toEqual(first);
  });

  it.each(["../evil", "a/b", "a\\b", "", "a.b", "a\0b", "op-1\n", "x".repeat(81)])(
    "refuses the operation id %j everywhere",
    async (operationId) => {
      const { journal, dirs } = await newJournal();
      const refusal = { code: "invalid-operation-id" };
      await expect(journal.create(record(operationId))).rejects.toMatchObject(refusal);
      await expect(journal.load(operationId)).rejects.toMatchObject(refusal);
      await expect(journal.transition(operationId, "FAILED")).rejects.toMatchObject(refusal);
      await expect(journal.updateBackupMapping(operationId, "item-1", {})).rejects.toMatchObject(
        refusal,
      );
      await expect(fs.readdir(dirs.journalDir)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("refuses records a later read would call corrupted", async () => {
    const { journal } = await newJournal();
    const invalid: JournalRecord[] = [
      record("op-1", { planDigest: "short" }),
      record("op-1", { state: "APPLYING", history: [{ state: "PLANNED", at: CREATED_AT }] }),
      { ...record("op-1"), extra: true } as JournalRecord,
    ];
    for (const entry of invalid) {
      await expect(journal.create(entry)).rejects.toMatchObject({ code: "invalid-record" });
    }
    expect(await journal.load("op-1")).toBeNull();
  });

  it("reports an unknown operation instead of creating one", async () => {
    const { journal } = await newJournal();
    await expect(journal.transition("op-1", "FAILED")).rejects.toMatchObject({
      code: "operation-not-found",
    });
  });
});

describe("OperationJournal corruption handling", () => {
  it.each<[string, string]>([
    ["truncated JSON", '{"schemaVersion": 1, "operationId": "op-bad"'],
    ["an empty file", ""],
    ["a schema violation", JSON.stringify({ ...record("op-bad"), state: "DONE" })],
    ["another operation's record", JSON.stringify(record("op-other"))],
  ])("suspends mutations and preserves the file: %s", async (_label, body) => {
    const { journal, recordsDir } = await newJournal();
    const healthy = await journal.create(record("op-1"));
    const badPath = await plant(recordsDir, "op-bad.json", body);

    const health = await journal.inspectHealth();
    expect(health.suspended).toBe(true);
    expect(health.corruptedFiles).toEqual(["op-bad.json"]);

    await expect(journal.create(record("op-2"))).rejects.toMatchObject({
      name: "JournalSuspendedError",
      corruptedFiles: ["op-bad.json"],
    });
    await expect(journal.transition("op-1", "PREFLIGHTED")).rejects.toBeInstanceOf(
      JournalSuspendedError,
    );
    await expect(journal.updateBackupMapping("op-1", "item-1", {})).rejects.toBeInstanceOf(
      JournalSuspendedError,
    );
    await expect(journal.load("op-bad")).rejects.toBeInstanceOf(JournalCorruptError);
    await expect(journal.list({ strict: true })).rejects.toBeInstanceOf(JournalSuspendedError);

    // Healthy records stay readable, and nothing on disk was touched.
    expect(await journal.list()).toEqual([healthy]);
    expect(await fs.readFile(badPath, "utf8")).toBe(body);
    expect((await fs.readdir(recordsDir)).sort()).toEqual(["op-1.json", "op-bad.json"]);
  });

  it("treats an unreadable entry as corrupted, not as absent", async () => {
    const { journal, recordsDir } = await newJournal();
    await fs.mkdir(path.join(recordsDir, "op-dir.json"), { recursive: true });
    if (isPosix) {
      await fs.symlink(path.join(recordsDir, "missing"), path.join(recordsDir, "op-link.json"));
    }
    expect((await journal.inspectHealth()).corruptedFiles).toEqual([
      "op-dir.json",
      ...(isPosix ? ["op-link.json"] : []),
    ]);
  });

  it("ignores the temp file of a write that was never published", async () => {
    const { journal, recordsDir } = await newJournal();
    await journal.create(record("op-1"));
    await plant(recordsDir, "op-1.json.tmp-123-456-abcd", "{");
    expect((await journal.inspectHealth()).suspended).toBe(false);
    expect((await journal.transition("op-1", "PREFLIGHTED")).state).toBe("PREFLIGHTED");
  });

  it("resumes only after an explicit quarantine, which keeps the content", async () => {
    const { journal, recordsDir } = await newJournal();
    await journal.create(record("op-1"));
    await plant(recordsDir, "op-bad.json", "{ broken");

    const movedTo = await journal.quarantineCorruptFile("op-bad.json");
    expect(path.dirname(movedTo)).toBe(recordsDir);
    expect(await fs.readFile(movedTo, "utf8")).toBe("{ broken");
    expect((await fs.readdir(recordsDir)).sort()).toEqual(["op-1.json", path.basename(movedTo)]);

    expect(await journal.inspectHealth()).toMatchObject({ suspended: false, corruptedFiles: [] });
    expect((await journal.transition("op-1", "PREFLIGHTED")).state).toBe("PREFLIGHTED");
  });

  it("never quarantines a healthy record or a path outside the journal", async () => {
    const { journal, dirs, recordsDir } = await newJournal();
    await journal.create(record("op-1"));
    const outside = path.join(dirs.journalDir, "outside.json");
    await fs.writeFile(outside, "{ broken", "utf8");
    for (const name of ["op-1.json", "../outside.json", outside, "missing.json", ""]) {
      await expect(journal.quarantineCorruptFile(name)).rejects.toMatchObject({
        code: "not-a-corrupt-file",
      });
    }
    expect(await fs.readdir(recordsDir)).toEqual(["op-1.json"]);
    expect(await fs.readFile(outside, "utf8")).toBe("{ broken");
  });
});

describe("OperationJournal recovery information", () => {
  it("reports exactly the operations left unfinished or blocked", async () => {
    const { journal } = await newJournal();
    const states = Object.keys(ALLOWED_TRANSITIONS) as OperationState[];
    for (const state of states) {
      await journal.create(record(`op-${state}`, { state }));
    }
    const { suspended, pendingOperations } = await journal.inspectHealth();
    expect(suspended).toBe(false);
    expect(pendingOperations.map((entry) => entry.state).sort()).toEqual([
      "APPLYING",
      "BACKUP_READY",
      "FAILED",
      "JOURNAL_PREPARED",
      "RECOVERY_REQUIRED",
      "ROLLBACK_BLOCKED",
      "VERIFIED",
    ]);
    expect(pendingOperations.find((entry) => entry.state === "APPLYING")).toEqual({
      operationId: "op-APPLYING",
      state: "APPLYING",
      updatedAt: CREATED_AT,
      actionRequired: expect.stringContaining("roll back"),
    });
  });

  it("tells a failure before any change apart from one that needs a rollback", async () => {
    const { journal } = await newJournal();
    await journal.create(record("op-early"));
    await journal.transition("op-early", "FAILED");
    await journal.create(record("op-late", { state: "JOURNAL_PREPARED" }));
    await journal.transition("op-late", "FAILED");
    const actions = new Map(
      (await journal.inspectHealth()).pendingOperations.map((entry) => [
        entry.operationId,
        entry.actionRequired,
      ]),
    );
    expect(actions.get("op-early")).toMatch(/before any file was changed/);
    expect(actions.get("op-late")).toMatch(/inspect the recorded error/);
  });

  it("persists backup mapping updates without changing state or identity", async () => {
    const { journal, dirs } = await newJournal();
    await journal.create(
      record("op-1", {
        state: "COMMITTED",
        backupMappings: [mapping(), mapping({ itemId: "item-2" })],
      }),
    );
    const restoredAt = "2026-12-30T01:00:00.000Z";
    await journal.updateBackupMapping("op-1", "item-1", { restoredAt, itemId: "item-9" });

    const reloaded = await new OperationJournal(dirs).load("op-1");
    expect(reloaded?.backupMappings).toEqual([
      mapping({ restoredAt }),
      mapping({ itemId: "item-2" }),
    ]);
    expect(reloaded?.state).toBe("COMMITTED");
    expect(reloaded?.history).toHaveLength(1);
    await expect(
      journal.updateBackupMapping("op-1", "item-3", { restoredAt }),
    ).rejects.toMatchObject({ code: "backup-mapping-not-found" });
  });
});
