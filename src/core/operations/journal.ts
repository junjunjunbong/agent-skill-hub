import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  BackupMappingRecord,
  JournalErrorInfo,
  JournalRecord,
  OperationCatalogRef,
  OperationKind,
  OperationState,
  RecoveryReport,
} from "../../shared/contracts/operations.js";
import type {
  InstanceLinkType,
  SkillOwnershipKind,
  WriteAuthority,
} from "../../shared/contracts/skills.js";
import {
  backupCorruptFile,
  createSerialQueue,
  withFileLock,
  writeFileAtomic,
  type FileLockOptions,
} from "../storage/atomic.js";

/**
 * Legal state changes. Work starts only after JOURNAL_PREPARED, so every state
 * from there on can end in recovery. COMMITTED still leads to a rollback the
 * user asks for later, which keeps apply and undo in one auditable record.
 *
 * ROLLBACK_BLOCKED is not an end either: the backup is still in the archive, so
 * the rollback can be repeated once whatever stood in its way is gone.
 */
export const ALLOWED_TRANSITIONS: Record<OperationState, readonly OperationState[]> = {
  PLANNED: ["PREFLIGHTED", "FAILED"],
  PREFLIGHTED: ["CONFIRMED", "FAILED"],
  CONFIRMED: ["JOURNAL_PREPARED", "FAILED"],
  JOURNAL_PREPARED: [
    "BACKUP_READY",
    "APPLYING",
    "FAILED",
    "RECOVERY_REQUIRED",
    "ROLLED_BACK",
    "ROLLBACK_BLOCKED",
  ],
  BACKUP_READY: ["APPLYING", "FAILED", "RECOVERY_REQUIRED", "ROLLED_BACK", "ROLLBACK_BLOCKED"],
  APPLYING: ["VERIFIED", "FAILED", "RECOVERY_REQUIRED", "ROLLED_BACK", "ROLLBACK_BLOCKED"],
  VERIFIED: ["COMMITTED", "RECOVERY_REQUIRED", "ROLLED_BACK", "ROLLBACK_BLOCKED"],
  FAILED: ["RECOVERY_REQUIRED", "ROLLED_BACK", "ROLLBACK_BLOCKED"],
  RECOVERY_REQUIRED: ["ROLLED_BACK", "ROLLBACK_BLOCKED", "COMMITTED", "FAILED"],
  COMMITTED: ["ROLLED_BACK", "ROLLBACK_BLOCKED"],
  ROLLED_BACK: [],
  ROLLBACK_BLOCKED: ["ROLLED_BACK", "ROLLBACK_BLOCKED"],
};

/** States that still need someone to act, and what to do about each. */
const PENDING_ACTIONS: Partial<Record<OperationState, string>> = {
  JOURNAL_PREPARED:
    "Interrupted before the backup was confirmed; verify the targets, then roll back.",
  BACKUP_READY: "Interrupted after the backup and before applying; roll back.",
  APPLYING: "Interrupted while changing files; compare targets with backups, then roll back.",
  VERIFIED: "Applied and verified but not committed; commit through recovery or roll back.",
  FAILED: "The operation failed; inspect the recorded error, then roll back.",
  RECOVERY_REQUIRED: "Manual recovery required; roll back or confirm the applied result.",
  ROLLBACK_BLOCKED:
    "The rollback was blocked; clear the cause named in the recorded error, then roll back again.",
};

export type JournalErrorCode =
  | "invalid-operation-id"
  | "invalid-record"
  | "duplicate-operation"
  | "operation-not-found"
  | "backup-mapping-not-found"
  | "not-a-corrupt-file"
  | "quarantine-failed"
  | "journal-corrupt"
  | "journal-suspended"
  | "illegal-transition";

export class JournalError extends Error {
  constructor(
    readonly code: JournalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "JournalError";
  }
}

export class JournalTransitionError extends JournalError {
  constructor(
    readonly operationId: string,
    readonly from: OperationState,
    readonly to: OperationState,
  ) {
    super("illegal-transition", `operation ${operationId} cannot move from ${from} to ${to}`);
    this.name = "JournalTransitionError";
  }
}

/** One record exists but cannot be trusted. The file is left exactly as found. */
export class JournalCorruptError extends JournalError {
  constructor(
    readonly fileName: string,
    readonly detail: string,
  ) {
    super("journal-corrupt", `journal record ${fileName} is corrupted: ${detail}`);
    this.name = "JournalCorruptError";
  }
}

/** Mutations are refused until every corrupted record has been resolved. */
export class JournalSuspendedError extends JournalError {
  constructor(readonly corruptedFiles: readonly string[]) {
    super(
      "journal-suspended",
      `operations are suspended until corrupted journal records are resolved: ${corruptedFiles.join(", ")}`,
    );
    this.name = "JournalSuspendedError";
  }
}

const OPERATION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const RECORD_SUFFIX = ".json";

export function isValidOperationId(operationId: string): boolean {
  return OPERATION_ID_PATTERN.test(operationId);
}

/**
 * Enum schema that stops compiling when the contract gains or loses a member.
 * A forgotten member would otherwise make healthy records look corrupted.
 */
function enumOf<T extends string>(members: Record<T, unknown>) {
  return z.enum(Object.keys(members) as T[]);
}

export const operationKindSchema = enumOf<OperationKind>({
  "unlink-symlink": true,
  "remove-broken-symlink": true,
  archive: true,
  restore: true,
  "deploy-managed": true,
  "update-managed": true,
});
const stateSchema = enumOf<OperationState>(ALLOWED_TRANSITIONS);
const linkTypeSchema = enumOf<InstanceLinkType>({
  directory: true,
  symlink: true,
  junction: true,
  file: true,
  unknown: true,
});
const ownershipSchema = enumOf<SkillOwnershipKind>({
  "hub-managed": true,
  "local-unmanaged": true,
  "external-repository": true,
  "vendor-managed": true,
  "plugin-managed": true,
  "system-builtin": true,
  unknown: true,
});
const writeAuthoritySchema = enumOf<WriteAuthority>({
  writable: true,
  "read-only": true,
  protected: true,
});
const timestampSchema = z.iso.datetime();
const pathSchema = z.string().min(1);
const treeDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const markerNonceSchema = z.string().min(16).max(256);

const catalogRefSchema: z.ZodType<OperationCatalogRef> = z.strictObject({
  skillId: z.string().min(1),
  revisionId: z.string().min(1),
  treeDigest: treeDigestSchema,
  installationId: z.string().min(1).nullable(),
  writeMarker: z.boolean(),
  previousTreeDigest: treeDigestSchema.nullable(),
  rootId: z.string().min(1).nullable(),
  platformId: z.string().min(1).nullable(),
  scope: z.enum(["global", "project", "custom"]),
  markerNonce: markerNonceSchema.nullable(),
  previousRevisionId: z.string().min(1).nullable().optional(),
  previousMarkerNonce: markerNonceSchema.nullable().optional(),
});

export const operationItemSchema = z.strictObject({
  itemId: z.string().min(1),
  kind: operationKindSchema,
  target: z.strictObject({
    instanceId: z.string().min(1).nullable(),
    lexicalPath: pathSchema,
    resolvedPath: pathSchema.nullable(),
    linkType: linkTypeSchema,
    symlinkTarget: z.string().nullable(),
    treeDigest: z.string().min(1).nullable(),
    skillMdHash: z.string().min(1).nullable(),
    rootId: z.string().min(1).nullable(),
    ownership: ownershipSchema,
    writeAuthority: writeAuthoritySchema,
  }),
  destinationPath: pathSchema.nullable(),
  backupPath: pathSchema.nullable(),
  affectedInstanceIds: z.array(z.string()),
  affectedPlatformIds: z.array(z.string()),
  unknownExternalDependents: z.boolean(),
  warnings: z.array(z.string()),
  // Whether a kind needs one is checked before a plan is applied, not here:
  // records of Phase 7 have none and must stay readable.
  catalogRef: catalogRefSchema.optional(),
});

const backupMappingSchema = z.strictObject({
  itemId: z.string().min(1),
  sourcePath: pathSchema,
  backupPath: pathSchema,
  restoredAt: timestampSchema.nullable(),
  linkType: linkTypeSchema,
  symlinkTarget: z.string().nullable(),
  treeDigest: z.string().min(1).nullable(),
});

export const journalRecordSchema: z.ZodType<JournalRecord> = z
  .strictObject({
    schemaVersion: z.literal(1),
    operationId: z.string().regex(OPERATION_ID_PATTERN),
    planId: z.string().min(1),
    planDigest: z.string().regex(/^[a-f0-9]{64}$/),
    kind: operationKindSchema,
    state: stateSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    items: z.array(operationItemSchema),
    completedSteps: z.array(z.string().min(1)),
    backupMappings: z.array(backupMappingSchema),
    error: z.strictObject({ code: z.string().min(1), message: z.string() }).nullable(),
    history: z
      .array(
        z.strictObject({ state: stateSchema, at: timestampSchema, note: z.string().optional() }),
      )
      .min(1),
  })
  // Only agreement is checked, not that past steps were legal: a later change
  // to the transition table must not turn old records into corrupted ones.
  .refine((record) => record.history.at(-1)?.state === record.state, {
    path: ["history"],
    error: "last history entry does not match the record state",
  });

export interface TransitionOptions {
  note?: string;
  /** Added to `completedSteps` once; repeating a step is harmless. */
  completedStep?: string;
  /** Added, or replaces the mapping already recorded for the same item. */
  backupMapping?: BackupMappingRecord;
  /** Null clears a recorded error; omit it to keep the current one. */
  error?: JournalErrorInfo | null;
}

interface JournalScan {
  records: Map<string, JournalRecord>;
  corruptedFiles: string[];
}

/**
 * Durable intent log for filesystem operations, one JSON file per operation
 * under `<journalDir>/records/`.
 *
 * Unlike the caches in this app it never heals itself: these records are the
 * only proof of where a user's files went. One unreadable record suspends all
 * journal writes until someone resolves it (Astra §6 item 12). That is
 * re-evaluated from disk for each call, so damage seen by one process also
 * stops the others.
 *
 * Writes are serialized within this instance only. Callers hold
 * `withOperationLock` around a whole operation to exclude other processes; the
 * methods do not take that lock themselves because it is not reentrant.
 */
export class OperationJournal {
  private readonly recordsDir: string;
  private readonly lockFilePath: string;
  private readonly serialize = createSerialQueue();

  /** An `AppContext` satisfies this. */
  constructor(dirs: { journalDir: string; locksDir: string }) {
    this.recordsDir = path.join(dirs.journalDir, "records");
    this.lockFilePath = path.join(dirs.locksDir, "operations.lock");
  }

  /** Runs `fn` as the only operation on this machine. Do not nest. */
  withOperationLock<T>(fn: () => Promise<T>, opts?: FileLockOptions): Promise<T> {
    return withFileLock(this.lockFilePath, fn, opts);
  }

  /** Reports corrupted records and operations that were left unfinished or blocked. */
  async inspectHealth(): Promise<RecoveryReport> {
    const { records, corruptedFiles } = await this.scan();
    return {
      suspended: corruptedFiles.length > 0,
      corruptedFiles,
      pendingOperations: newestFirst(records.values()).flatMap((record) => {
        const actionRequired = pendingAction(record);
        return actionRequired === null
          ? []
          : [
              {
                operationId: record.operationId,
                state: record.state,
                updatedAt: record.updatedAt,
                actionRequired,
              },
            ];
      }),
    };
  }

  /** Persists a new record in the state it carries. Never replaces one. */
  async create(record: JournalRecord): Promise<JournalRecord> {
    assertOperationId(record.operationId);
    const valid = validateForWrite(record);
    return this.serialize(async () => {
      await this.scanForWrite();
      if (await this.entryExists(`${valid.operationId}${RECORD_SUFFIX}`)) {
        throw new JournalError(
          "duplicate-operation",
          `operation ${valid.operationId} is already journaled`,
        );
      }
      return this.persist(valid);
    });
  }

  /** Null when never journaled; throws JournalCorruptError when unusable. */
  async load(operationId: string): Promise<JournalRecord | null> {
    assertOperationId(operationId);
    return this.readRecord(`${operationId}${RECORD_SUFFIX}`);
  }

  /**
   * Every readable record, newest first. Corrupted ones cannot be returned;
   * pass `strict` to throw on them, or read them from `inspectHealth()`.
   */
  async list(opts: { strict?: boolean } = {}): Promise<JournalRecord[]> {
    const { records, corruptedFiles } = await this.scan();
    if (opts.strict === true && corruptedFiles.length > 0) {
      throw new JournalSuspendedError(corruptedFiles);
    }
    return newestFirst(records.values());
  }

  /** Moves an operation to `nextState`; durable once this resolves. */
  async transition(
    operationId: string,
    nextState: OperationState,
    opts: TransitionOptions = {},
  ): Promise<JournalRecord> {
    return this.update(operationId, (record, at) => {
      if (!ALLOWED_TRANSITIONS[record.state].includes(nextState)) {
        throw new JournalTransitionError(operationId, record.state, nextState);
      }
      const { note, completedStep, backupMapping, error } = opts;
      return {
        ...record,
        state: nextState,
        completedSteps:
          completedStep === undefined
            ? record.completedSteps
            : withStep(record.completedSteps, completedStep),
        backupMappings:
          backupMapping === undefined
            ? record.backupMappings
            : [
                ...record.backupMappings.filter(({ itemId }) => itemId !== backupMapping.itemId),
                backupMapping,
              ],
        error: error === undefined ? record.error : error,
        history: [
          ...record.history,
          { state: nextState, at, ...(note === undefined ? {} : { note }) },
        ],
      };
    });
  }

  /**
   * Records progress within the current state, e.g. one of several items done.
   * Repeating a step is harmless.
   */
  async recordCompletedStep(operationId: string, completedStep: string): Promise<JournalRecord> {
    return this.update(operationId, (record) => ({
      ...record,
      completedSteps: withStep(record.completedSteps, completedStep),
    }));
  }

  /**
   * The operation that created a backup. A restore keeps the item id and backup
   * path of what it undoes but not the operation id, so it is found by those.
   */
  async findBackupOrigin(itemId: string, backupPath: string): Promise<JournalRecord | null> {
    const records = await this.list();
    return (
      records.find(
        (record) =>
          record.kind !== "restore" &&
          record.backupMappings.some(
            (mapping) => mapping.itemId === itemId && mapping.backupPath === backupPath,
          ),
      ) ?? null
    );
  }

  /** Changes one recorded mapping, e.g. to set `restoredAt`, without a state change. */
  async updateBackupMapping(
    operationId: string,
    itemId: string,
    patch: Partial<BackupMappingRecord>,
  ): Promise<JournalRecord> {
    return this.update(operationId, (record) => {
      if (!record.backupMappings.some((mapping) => mapping.itemId === itemId)) {
        throw new JournalError(
          "backup-mapping-not-found",
          `operation ${operationId} has no backup mapping for item ${itemId}`,
        );
      }
      return {
        ...record,
        backupMappings: record.backupMappings.map((mapping) =>
          mapping.itemId === itemId ? { ...mapping, ...patch, itemId } : mapping,
        ),
      };
    });
  }

  /**
   * Moves one corrupted record aside and returns its new path. Only for an
   * explicit user decision: nothing in the app calls this on its own. The name
   * must be one `inspectHealth()` reports, so neither a healthy record nor a
   * path outside the journal can be moved.
   */
  async quarantineCorruptFile(fileName: string): Promise<string> {
    return this.serialize(async () => {
      const { corruptedFiles } = await this.scan();
      if (!corruptedFiles.includes(fileName)) {
        throw new JournalError(
          "not-a-corrupt-file",
          `not a corrupted journal record: ${JSON.stringify(fileName)}`,
        );
      }
      const movedTo = await backupCorruptFile(path.join(this.recordsDir, fileName));
      if (movedTo === null) {
        throw new JournalError("quarantine-failed", `could not move ${fileName} aside`);
      }
      return movedTo;
    });
  }

  private async update(
    operationId: string,
    change: (record: JournalRecord, at: string) => JournalRecord,
  ): Promise<JournalRecord> {
    assertOperationId(operationId);
    return this.serialize(async () => {
      const record = (await this.scanForWrite()).records.get(operationId);
      if (record === undefined) {
        throw new JournalError("operation-not-found", `operation ${operationId} is not journaled`);
      }
      const at = new Date().toISOString();
      return this.persist(validateForWrite({ ...change(record, at), updatedAt: at }));
    });
  }

  private async persist(record: JournalRecord): Promise<JournalRecord> {
    const filePath = path.join(this.recordsDir, `${record.operationId}${RECORD_SUFFIX}`);
    await writeFileAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return record;
  }

  /** Asks the filesystem, which may fold case where the scanned ids do not. */
  private async entryExists(fileName: string): Promise<boolean> {
    try {
      await fs.lstat(path.join(this.recordsDir, fileName));
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  private async scanForWrite(): Promise<JournalScan> {
    const scan = await this.scan();
    if (scan.corruptedFiles.length > 0) {
      throw new JournalSuspendedError(scan.corruptedFiles);
    }
    return scan;
  }

  /**
   * Reads every `*.json` entry. Other names are not records: a crash can leave
   * an unpublished temp file, and quarantined records keep a `.bak` name.
   */
  private async scan(): Promise<JournalScan> {
    let names: string[];
    try {
      names = await fs.readdir(this.recordsDir);
    } catch (error) {
      if (isNotFound(error)) {
        return { records: new Map(), corruptedFiles: [] };
      }
      // An unlistable journal must not pass for an empty one.
      throw error;
    }
    const scan: JournalScan = { records: new Map(), corruptedFiles: [] };
    for (const name of names.filter((entry) => entry.endsWith(RECORD_SUFFIX)).sort()) {
      try {
        const record = await this.readRecord(name);
        if (record !== null) {
          scan.records.set(record.operationId, record);
        }
      } catch (error) {
        if (!(error instanceof JournalCorruptError)) {
          throw error;
        }
        scan.corruptedFiles.push(name);
      }
    }
    return scan;
  }

  private async readRecord(fileName: string): Promise<JournalRecord | null> {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(this.recordsDir, fileName), "utf8");
    } catch (error) {
      if (isNotFound(error) && !(await this.entryExists(fileName))) {
        return null;
      }
      // Includes a dangling link: something is there, yet no record can be read.
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      throw new JournalCorruptError(fileName, `unreadable (${code})`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new JournalCorruptError(fileName, "not valid JSON");
    }
    const result = journalRecordSchema.safeParse(parsed);
    if (!result.success) {
      throw new JournalCorruptError(fileName, describeIssues(result.error));
    }
    if (`${result.data.operationId}${RECORD_SUFFIX}` !== fileName) {
      throw new JournalCorruptError(fileName, "file name does not match its operation id");
    }
    return result.data;
  }
}

function withStep(steps: readonly string[], step: string): string[] {
  return steps.includes(step) ? [...steps] : [...steps, step];
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function assertOperationId(operationId: string): void {
  if (!isValidOperationId(operationId)) {
    throw new JournalError(
      "invalid-operation-id",
      `invalid operation id: ${JSON.stringify(operationId)}`,
    );
  }
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "record"}: ${issue.message}`)
    .join("; ");
}

/** Refuses to write what a later read would have to call corrupted. */
function validateForWrite(record: JournalRecord): JournalRecord {
  const result = journalRecordSchema.safeParse(record);
  if (!result.success) {
    throw new JournalError(
      "invalid-record",
      `invalid journal record: ${describeIssues(result.error)}`,
    );
  }
  return result.data;
}

function newestFirst(records: Iterable<JournalRecord>): JournalRecord[] {
  return [...records].sort(
    (left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
      (left.operationId < right.operationId ? -1 : 1),
  );
}

function pendingAction(record: JournalRecord): string | null {
  if (
    record.state === "FAILED" &&
    !record.history.some(({ state }) => state === "JOURNAL_PREPARED")
  ) {
    return "Failed before any file was changed; mark it as rolled back to close it.";
  }
  return PENDING_ACTIONS[record.state] ?? null;
}
